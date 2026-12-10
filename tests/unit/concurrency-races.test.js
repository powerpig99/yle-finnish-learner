/**
 * Concurrency, race-condition, and reliability regression tests covering RC-1..RC-11 and BUG-1..BUG-5.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, test } = require('node:test');

const ROOT = path.resolve(__dirname, '../..');

function readSource(relativePath) {
    return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function jsonResponse(payload, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() {
            return payload;
        },
        async text() {
            return JSON.stringify(payload);
        },
    };
}

function createEventBus() {
    const listeners = new Map();
    return {
        addEventListener(type, fn) {
            if (!listeners.has(type)) {
                listeners.set(type, new Set());
            }
            listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
            listeners.get(type)?.delete(fn);
        },
        dispatchEvent(event) {
            const handlers = listeners.get(event.type);
            if (!handlers) return true;
            for (const fn of Array.from(handlers)) {
                fn(event);
            }
            return true;
        },
    };
}

describe('RC-1: MV3 background service worker provider config races', () => {
    function buildBackgroundRaceHarness({ getStorageImpl, tabs = [] } = {}) {
        const storageListeners = [];
        const messageListeners = [];
        const sentTabMessages = [];
        const context = {
            console: { ...console, error: () => {}, warn: () => {}, info: () => {} },
            fetch: async () => {
                throw new Error('fetch not mocked');
            },
            setTimeout,
            clearTimeout,
            AbortController,
            chrome: {
                storage: {
                    sync: {
                        get: getStorageImpl,
                        set: async () => {},
                    },
                    onChanged: {
                        addListener: (fn) => storageListeners.push(fn),
                    },
                },
                runtime: {
                    onMessage: {
                        addListener: (fn) => messageListeners.push(fn),
                    },
                    openOptionsPage: () => {},
                    lastError: null,
                },
                tabs: {
                    query: async () => tabs,
                    sendMessage: async (tabId, msg) => {
                        sentTabMessages.push({ tabId, msg });
                        return { success: true, count: 42 };
                    },
                },
                downloads: {
                    download: (_opts, cb) => cb && cb(1),
                },
            },
        };
        const utilsSource = readSource('utils.js');
        const bgSource = readSource('background.js');
        context.importScripts = (file) => {
            if (file === 'utils.js') {
                vm.runInContext(utilsSource, context, { filename: 'utils.js' });
            }
        };
        vm.createContext(context);
        vm.runInContext(bgSource, context, { filename: 'background.js' });
        context.sleep = async () => {};
        return { context, storageListeners, messageListeners, sentTabMessages };
    }

    test('cold-start message awaits provider config before routing translation', async () => {
        let resolveStorage;
        const requestedUrls = [];
        const requestedHeaders = [];
        const { context } = buildBackgroundRaceHarness({
            getStorageImpl: () => new Promise((resolve) => {
                resolveStorage = resolve;
            }),
        });
        context.fetch = async (url, options = {}) => {
            requestedUrls.push(String(url));
            requestedHeaders.push(options.headers || {});
            return jsonResponse({
                candidates: [{ content: { parts: [{ text: 'Hello' }] } }],
            });
        };

        // Trigger translation immediately before initial chrome.storage.sync.get settles
        const translationPromise = context.translateBatchWithContext(['Moi'], 'EN-US', true);

        // Now resolve cold-start storage load with Gemini config
        resolveStorage({
            translationProvider: 'gemini',
            geminiApiKey: 'secret-gemini-key',
        });

        const result = await translationPromise;
        assert.equal(result[0], true);
        assert.equal(result[1][0], 'Hello');
        assert.match(requestedUrls[0], /generativelanguage\.googleapis\.com/);
        assert.equal(requestedUrls[0].includes('secret-gemini-key'), false, 'Gemini key should be in header, not URL');
        assert.equal(requestedHeaders[0]['x-goog-api-key'], 'secret-gemini-key');
    });

    test('provider switch mid-retry keeps original immutable snapshot without leaking keys across providers', async () => {
        let storageState = {
            translationProvider: 'claude',
            claudeApiKey: 'claude-key-A',
            geminiApiKey: 'gemini-key-B',
        };
        const { context, storageListeners } = buildBackgroundRaceHarness({
            getStorageImpl: async () => ({ ...storageState }),
        });

        const calls = [];
        context.fetch = async (url, options = {}) => {
            calls.push({ url: String(url), headers: options.headers || {} });
            if (calls.length === 1) {
                // Simulate user switching to Gemini while Claude 429 retry is pending
                storageState = {
                    ...storageState,
                    translationProvider: 'gemini',
                };
                for (const listener of storageListeners) {
                    listener({ translationProvider: { oldValue: 'claude', newValue: 'gemini' } }, 'sync');
                }
                return jsonResponse({ error: { message: 'rate limit' } }, 429);
            }
            return jsonResponse({ content: [{ text: 'Hello' }] });
        };

        const result = await context.translateBatchWithContext(['Moi'], 'EN-US', true);
        assert.equal(result[0], true);
        assert.equal(calls.length, 2);
        assert.match(calls[0].url, /api\.anthropic\.com/);
        assert.match(calls[1].url, /api\.anthropic\.com/);
        assert.equal(calls[0].headers['x-api-key'], 'claude-key-A');
        assert.equal(calls[1].headers['x-api-key'], 'claude-key-A', 'Retry must keep Claude key, not leaked Gemini key');
    });

    test('multi-tab cache clear hits IndexedDB on one tab and clears memory only on siblings', async () => {
        const { context, sentTabMessages } = buildBackgroundRaceHarness({
            getStorageImpl: async () => ({}),
            tabs: [{ id: 10 }, { id: 20 }, { id: 30 }],
        });

        const result = await context.clearSubtitleCachesInTabs();
        assert.deepEqual({ ...result }, { count: 42, noYleTabOpen: false });
        assert.equal(sentTabMessages.filter((m) => m.msg.action === 'clearSubtitleCache').length, 1);
        assert.deepEqual(
            sentTabMessages.filter((m) => m.msg.action === 'clearSubtitleMemoryCache').map((m) => m.tabId),
            [20, 30]
        );
    });

    test('cache clear reports noYleTabOpen when zero YLE tabs are open', async () => {
        const { context } = buildBackgroundRaceHarness({
            getStorageImpl: async () => ({}),
            tabs: [],
        });

        const result = await context.clearWordTranslationCache();
        assert.deepEqual({ ...result }, { count: 0, noYleTabOpen: true });
    });

    test('all 35 options.js target languages have explicit display names in utils.js', () => {
        const utilsContext = {};
        vm.createContext(utilsContext);
        vm.runInContext(readSource('utils.js'), utilsContext, { filename: 'utils.js' });

        const optionsContext = {
            chrome: { storage: { sync: { get: async () => ({}), set: async () => {} } } },
            document: { addEventListener: () => {} },
        };
        vm.createContext(optionsContext);
        vm.runInContext(`${readSource('extension-options-page/options.js')}\nglobalThis.__LANGUAGES = LANGUAGES;`, optionsContext, { filename: 'options.js' });

        assert.equal(optionsContext.__LANGUAGES.length, 35);
        for (const lang of optionsContext.__LANGUAGES) {
            const displayName = utilsContext.getLanguageName(lang.code);
            assert.notEqual(displayName, lang.code, `Missing language display name for ${lang.code}`);
        }
    });
});

describe('RC-2: Transient SW termination does not poison extension context', () => {
    function buildUtilsApiHarness() {
        let sendCalls = 0;
        let sendImpl = async () => [true, ['ok']];
        let runtimeId = 'test-ext-id';
        const context = {
            console: { ...console, error: () => {}, warn: () => {}, info: () => {} },
            targetLanguage: 'EN-US',
            setTimeout,
            clearTimeout,
            chrome: {
                runtime: {
                    get id() {
                        return runtimeId;
                    },
                    sendMessage: async (msg) => {
                        sendCalls += 1;
                        return sendImpl(msg, sendCalls);
                    },
                },
                storage: {
                    sync: { get: async () => ({}), set: async () => {} },
                },
            },
        };
        vm.createContext(context);
        vm.runInContext(readSource('utils.js'), context, { filename: 'utils.js' });
        vm.runInContext(readSource('content/translation-api.js'), context, { filename: 'translation-api.js' });
        context.sleep = async () => {};
        return {
            context,
            setSendImpl: (fn) => { sendImpl = fn; },
            setRuntimeId: (id) => { runtimeId = id; },
            getSendCalls: () => sendCalls,
        };
    }

    test('recovers from transient "message channel closed" without invalidating context', async () => {
        const harness = buildUtilsApiHarness();
        harness.setSendImpl(async (_msg, attempt) => {
            if (attempt === 1) {
                throw new Error('The message channel closed before a response was received.');
            }
            return [true, ['Hello']];
        });

        const result = await harness.context.fetchBatchTranslation(['Moi']);
        assert.deepEqual(result, [true, ['Hello']]);
        assert.equal(harness.getSendCalls(), 2);
        assert.equal(harness.context.isExtensionContextValid(), true);
    });

    test('stops immediately without retrying when extension context is genuinely invalidated', async () => {
        const harness = buildUtilsApiHarness();
        harness.setSendImpl(async () => {
            harness.setRuntimeId(undefined);
            throw new Error('Extension context invalidated.');
        });

        const result = await harness.context.fetchBatchTranslation(['Moi']);
        assert.equal(result[0], false);
        assert.match(result[1], /Extension context invalidated/);
        assert.equal(harness.getSendCalls(), 1);
        assert.equal(harness.context.isExtensionContextValid(), false);
    });
});

describe('RC-5: Stale batch chunk abort, permanent error fast-fail, and visible subtitle priority', () => {
    function buildQueueHarness() {
        const dispatchedEvents = [];
        const fetchCalls = [];
        let shouldTranslateFlag = true;
        const context = {
            console: { ...console, error: () => {}, warn: () => {}, info: () => {} },
            Date,
            Map,
            Set,
            subtitleState: new Map(),
            toTranslationKey: (t) => String(t || '').replace(/\n/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase(),
            dualSubEnabled: true,
            shouldTranslate: () => shouldTranslateFlag,
            fetchBatchTranslation: async (texts, lang) => {
                fetchCalls.push({ texts: [...texts], lang });
                return [true, texts.map((t) => `${lang}:${t}`)];
            },
            currentMovieName: 'Movie A',
            targetLanguage: 'EN-US',
            detectedSourceLanguage: 'fi',
            normalizeLanguageCode: (c) => String(c || 'en').toLowerCase().split('-')[0],
            globalDatabaseInstance: null,
            saveSubtitlesBatch: async () => 0,
            fullSubtitles: [],
            ControlIntegration: { setSubtitles: () => {} },
            getCurrentTranslationProvider: () => 'gemini',
            showBatchTranslationIndicator: () => {},
            updateBatchTranslationIndicator: () => {},
            hideBatchTranslationIndicator: () => {},
            sleep: async () => {},
            document: { dispatchEvent: (e) => dispatchedEvents.push(e) },
            CustomEvent: class CustomEvent {
                constructor(type, init = {}) {
                    this.type = type;
                    this.detail = init.detail;
                }
            },
        };
        vm.createContext(context);
        vm.runInContext(readSource('content/translation-queue.js'), context, { filename: 'translation-queue.js' });
        return {
            context,
            fetchCalls,
            dispatchedEvents,
            setShouldTranslate: (v) => { shouldTranslateFlag = v; },
        };
    }

    test('aborts remaining chunks immediately when navigation advances generation mid-batch', async () => {
        const { context, fetchCalls } = buildQueueHarness();
        const subtitles = Array.from({ length: 25 }, (_, i) => ({
            text: `rivi numero ${i + 1}`,
            startTime: i,
            endTime: i + 0.9,
        }));

        let resolveChunk1;
        context.fetchBatchTranslation = async (texts, lang) => {
            fetchCalls.push({ texts: [...texts], lang });
            if (fetchCalls.length === 1) {
                return await new Promise((resolve) => {
                    resolveChunk1 = () => resolve([true, texts.map((t) => `en:${t}`)]);
                });
            }
            return [true, texts.map((t) => `en:${t}`)];
        };

        const batchPromise = context.handleBatchTranslation(subtitles);
        await Promise.resolve();

        // User navigates away while chunk 1 is in flight
        context.resetNavigationSubtitleTimeline();
        resolveChunk1();
        await batchPromise;

        // Chunks 2 and 3 must NOT be fetched
        assert.equal(fetchCalls.length, 1);
    });

    test('does not retry permanent 401/API-key errors 4 times', async () => {
        const { context, fetchCalls } = buildQueueHarness();
        context.fetchBatchTranslation = async (texts) => {
            fetchCalls.push([...texts]);
            return [false, 'Invalid Claude API key'];
        };

        await context.handleBatchTranslation([{ text: 'Hei maailma', startTime: 1, endTime: 2 }]);
        assert.equal(fetchCalls.length, 1);
        assert.equal(context.subtitleState.get('hei maailma')?.status, 'failed');
    });

    test('merges navigation timings without calling translation API when shouldTranslate is false', async () => {
        const { context, fetchCalls, setShouldTranslate } = buildQueueHarness();
        setShouldTranslate(false);

        await context.handleBatchTranslation([{ text: 'Hei maailma', startTime: 10, endTime: 12 }]);
        assert.equal(context.fullSubtitles.length, 1);
        assert.equal(fetchCalls.length, 0);
    });

    test('preempts remaining prefetch chunks for high-priority visible subtitle translation', async () => {
        const { context, fetchCalls } = buildQueueHarness();
        const subtitles = Array.from({ length: 20 }, (_, i) => ({
            text: `prefetched line ${i + 1}`,
            startTime: i,
            endTime: i + 0.9,
        }));

        let resolveChunk1;
        context.fetchBatchTranslation = async (texts, lang) => {
            fetchCalls.push([...texts]);
            if (fetchCalls.length === 1) {
                return await new Promise((resolve) => {
                    resolveChunk1 = () => resolve([true, texts.map((t) => `${lang}:${t}`)]);
                });
            }
            return [true, texts.map((t) => `${lang}:${t}`)];
        };

        const prefetchPromise = context.handleBatchTranslation(subtitles);
        await Promise.resolve();

        // Visible subtitle requested while chunk 1 is still in flight
        await context.requestVisibleSubtitleTranslation('urgent visible line');

        resolveChunk1();
        await prefetchPromise;

        assert.equal(fetchCalls.length, 3);
        assert.deepEqual(fetchCalls[1], ['urgent visible line'], 'Visible subtitle must jump ahead of chunk 2');
    });
});

describe('RC-6: hideTooltip() timer isolation & word translation targetLanguage snapshot', () => {
    test('rapidly switching from Word A to Word B removes Word A and keeps Word B alive past 200ms', async () => {
        const timers = [];
        const createdNodes = [];
        class FakeElement {
            constructor(tag) {
                this.tagName = tag;
                this.className = '';
                this.style = {};
                this.dataset = {};
                this.children = [];
                this.isConnected = false;
                this.parentNode = null;
                this._classes = new Set();
                this._listeners = new Map();
                this.classList = {
                    add: (c) => this._classes.add(c),
                    remove: (c) => this._classes.delete(c),
                    contains: (c) => this._classes.has(c),
                };
            }
            appendChild(child) {
                child.parentNode = this;
                child.isConnected = true;
                this.children.push(child);
                return child;
            }
            remove() {
                if (this.parentNode) {
                    this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
                    this.parentNode = null;
                }
                this.isConnected = false;
            }
            addEventListener(type, fn) {
                this._listeners.set(type, fn);
            }
            querySelector(sel) {
                if (!this._slots) {
                    this._slots = {
                        '.word-tooltip__link': new FakeElement('a'),
                        '.word-tooltip__ask-ai': new FakeElement('button'),
                        '.word-tooltip__translation': new FakeElement('div'),
                        '.word-tooltip__source': new FakeElement('div'),
                        '.word-tooltip__actions': new FakeElement('div'),
                    };
                }
                return this._slots[sel] || null;
            }
            getBoundingClientRect() {
                return { top: 200, bottom: 220, left: 100, width: 80, height: 20 };
            }
            contains() {
                return false;
            }
            closest() {
                return null;
            }
        }

        const body = new FakeElement('body');
        const context = {
            console: { ...console, error: () => {}, warn: () => {}, info: () => {} },
            Map,
            Element: FakeElement,
            window: { innerWidth: 1280 },
            targetLanguage: 'EN-US',
            detectedSourceLanguage: 'fi',
            globalDatabaseInstance: null,
            getWiktionaryLang: () => 'en',
            getLanguageName: (c) => c,
            normalizeLanguageCode: (c) => String(c).toLowerCase(),
            requestAnimationFrame: (fn) => fn(),
            setTimeout: (fn, ms) => {
                timers.push({ fn, ms });
                return timers.length;
            },
            document: {
                body,
                fullscreenElement: null,
                createElement: (tag) => {
                    const el = new FakeElement(tag);
                    createdNodes.push(el);
                    return el;
                },
                addEventListener: () => {},
            },
            fetch: async (url) => {
                const word = decodeURIComponent(String(url).split('/').pop());
                return jsonResponse({ fi: [{ definitions: [{ definition: `def:${word}` }] }] });
            },
        };
        vm.createContext(context);
        vm.runInContext(readSource('content/word-translation.js'), context, { filename: 'word-translation.js' });

        const wordElA = new FakeElement('span');
        const wordElB = new FakeElement('span');

        const pA = context.showWordTooltip('kissa', wordElA, { current: 'kissa', before: [], after: [] });
        // Click outside (schedules 200ms fade-out timer for tooltip A), then immediately click Word B
        context.hideTooltip();
        const pB = context.showWordTooltip('koira', wordElB, { current: 'koira', before: [], after: [] });

        // Fire all pending 200ms hide timers
        for (const t of timers) {
            t.fn();
        }
        await Promise.all([pA, pB]);

        assert.equal(body.children.length, 1, 'Only tooltip B should remain in DOM');
        const remainingTooltip = body.children[0];
        assert.equal(remainingTooltip.querySelector('.word-tooltip__translation').textContent, 'def:koira');
    });
});

describe('RC-7: MAIN-world TextTrack cue capture buffering, normalization, reset, and track sync', () => {
    function buildYleInjectedHarness() {
        const bus = createEventBus();
        const dispatched = [];
        const origDispatch = bus.dispatchEvent.bind(bus);
        bus.dispatchEvent = (event) => {
            dispatched.push(event);
            return origDispatch(event);
        };

        class FakeTextTrack {
            constructor({ kind = 'subtitles', language = 'fin', mode = 'hidden' } = {}) {
                this.kind = kind;
                this.language = language;
                this.mode = mode;
                this.cues = [];
            }
            addCue(cue) {
                this.cues.push(cue);
            }
        }

        const context = {
            console: { ...console, error: () => {}, warn: () => {}, info: () => {} },
            queueMicrotask,
            document: bus,
            TextTrack: FakeTextTrack,
            CustomEvent: class CustomEvent {
                constructor(type, init = {}) {
                    this.type = type;
                    this.detail = init.detail;
                }
            },
            window: {},
        };
        context.window = context;

        vm.createContext(context);
        vm.runInContext(readSource('platforms/yle/yle-injected.js'), context, { filename: 'yle-injected.js' });

        return {
            context,
            dispatched,
            FakeTextTrack,
        };
    }

    test('buffers early TextTrack cues until dscContentReady, groups multi-line archive cues, ignores disabled/metadata tracks, and drops stale cues on dscResetVttSession', async () => {
        const { context, dispatched, FakeTextTrack } = buildYleInjectedHarness();
        const activeTrack = new FakeTextTrack({ kind: 'subtitles', language: 'fin', mode: 'hidden' });
        const metadataTrack = new FakeTextTrack({ kind: 'metadata', language: '', mode: 'hidden' });
        const disabledTrack = new FakeTextTrack({ kind: 'subtitles', language: 'swe', mode: 'disabled' });

        // Metadata and disabled tracks must be ignored
        metadataTrack.addCue({ startTime: 0, endTime: 10, text: 'id3 payload' });
        disabledTrack.addCue({ startTime: 5, endTime: 8, text: 'Svenska' });

        // Early cues added before dscContentReady (multi-line archive cues split across 6s segment boundary + WebVTT tags)
        activeTrack.addCue({ startTime: 39.482, endTime: 42.08, text: '<i>Hyvää huomenta</i>' });
        activeTrack.addCue({ startTime: 39.482, endTime: 42.08, text: 'ja tervetuloa Ylen aamun seuraan.' });
        activeTrack.addCue({ startTime: 42.08, endTime: 43.701, text: 'Hyvää huomenta' });
        activeTrack.addCue({ startTime: 42.08, endTime: 43.701, text: 'ja tervetuloa Ylen aamun seuraan.' });

        await Promise.resolve();
        await Promise.resolve();
        assert.equal(dispatched.filter((e) => e.type === 'sendBatchTranslationEvent').length, 0);

        // Content script signals ready -> buffered batch flushes with grouped & merged aligned cue timing
        context.document.dispatchEvent(new context.CustomEvent('dscContentReady'));
        const batchesAfterReady = dispatched.filter((e) => e.type === 'sendBatchTranslationEvent');
        assert.equal(batchesAfterReady.length, 1);
        assert.deepEqual(JSON.parse(JSON.stringify(batchesAfterReady[0].detail.subtitles)), [
            {
                startTime: 39.482,
                endTime: 43.701,
                text: 'Hyvää huomenta ja tervetuloa Ylen aamun seuraan.',
            },
        ]);
        assert.equal(
            dispatched.filter((e) => e.type === 'yleSourceLanguageDetected').length,
            0,
            'Cue interceptor must not guess source language from subtitle text'
        );

        // Cues queued in microtask before dscResetVttSession must be dropped
        activeTrack.addCue({ startTime: 50.0, endTime: 52.0, text: 'Vanha jakso' });
        context.document.dispatchEvent(new context.CustomEvent('dscResetVttSession'));
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(dispatched.filter((e) => e.type === 'sendBatchTranslationEvent').length, 1, 'Stale queued cue must be dropped');

        // New episode cue dispatches cleanly under new generation
        activeTrack.addCue({ startTime: 13.921, endTime: 17.881, text: 'Uusi jakso\nalkaa nyt.' });
        await Promise.resolve();
        await Promise.resolve();
        const batchesFinal = dispatched.filter((e) => e.type === 'sendBatchTranslationEvent');
        assert.equal(batchesFinal.length, 2);
        assert.deepEqual(JSON.parse(JSON.stringify(batchesFinal[1].detail.subtitles)), [
            {
                startTime: 13.921,
                endTime: 17.881,
                text: 'Uusi jakso alkaa nyt.',
            },
        ]);
    });

    test('syncs cached TextTrack cues on init and when switching subtitle tracks', async () => {
        const bus = createEventBus();
        const trackBus = createEventBus();
        const videoBus = createEventBus();
        const syncedBatches = [];
        const tracks = [
            {
                kind: 'subtitles',
                language: 'fin',
                mode: 'hidden',
                cues: [
                    { startTime: 39.482, endTime: 42.08, text: 'Hyvää huomenta' },
                    { startTime: 39.482, endTime: 42.08, text: 'ja tervetuloa.' },
                    { startTime: 42.08, endTime: 43.701, text: 'Hyvää huomenta' },
                    { startTime: 42.08, endTime: 43.701, text: 'ja tervetuloa.' },
                ],
                activeCues: [],
            },
            {
                kind: 'subtitles',
                language: 'swe',
                mode: 'disabled',
                cues: [
                    { startTime: 10.0, endTime: 13.5, text: 'God morgon' },
                ],
                activeCues: [],
            },
        ];
        const textTracks = Object.assign(tracks, {
            addEventListener: trackBus.addEventListener.bind(trackBus),
        });
        const video = {
            currentTime: 0,
            playbackRate: 1,
            paused: true,
            textTracks,
            addEventListener: videoBus.addEventListener.bind(videoBus),
        };

        const context = {
            console: { ...console, error: () => {}, warn: () => {}, info: () => {} },
            document: {
                querySelector: (sel) => (sel === 'video' ? video : null),
                getElementById: () => null,
                head: { appendChild: () => {} },
                createElement: () => ({ id: '', textContent: '' }),
                dispatchEvent: bus.dispatchEvent.bind(bus),
            },
            chrome: {
                runtime: { id: 'test-id' },
                storage: {
                    sync: { get: async () => ({ targetLanguage: 'EN-US', dualSubEnabled: true }) },
                    onChanged: { addListener: () => {} },
                },
            },
            ControlIntegration: {
                setTargetLanguage: () => {},
                updateState: () => {},
            },
            handleBatchTranslation: async (subtitles) => {
                syncedBatches.push(subtitles);
            },
            CustomEvent: class CustomEvent {
                constructor(type, init = {}) {
                    this.type = type;
                    this.detail = init.detail;
                }
            },
        };
        vm.createContext(context);
        vm.runInContext(readSource('utils.js'), context, { filename: 'utils.js' });
        vm.runInContext(readSource('content/settings.js'), context, { filename: 'settings.js' });

        context.setupVideoSpeedControl();
        assert.equal(syncedBatches.length, 1);
        assert.deepEqual(JSON.parse(JSON.stringify(syncedBatches[0])), [
            { startTime: 39.482, endTime: 43.701, text: 'Hyvää huomenta ja tervetuloa.' },
        ]);

        // Switch fin -> swe: syncs Swedish cached cues
        tracks[0].mode = 'disabled';
        tracks[1].mode = 'hidden';
        trackBus.dispatchEvent({ type: 'change' });
        assert.equal(syncedBatches.length, 2);
        assert.deepEqual(JSON.parse(JSON.stringify(syncedBatches[1])), [
            { startTime: 10.0, endTime: 13.5, text: 'God morgon' },
        ]);

        // Switch swe -> fin: immediately re-syncs cached Finnish cues
        tracks[1].mode = 'disabled';
        tracks[0].mode = 'hidden';
        trackBus.dispatchEvent({ type: 'change' });
        assert.equal(syncedBatches.length, 3);
        assert.deepEqual(JSON.parse(JSON.stringify(syncedBatches[2])), [
            { startTime: 39.482, endTime: 43.701, text: 'Hyvää huomenta ja tervetuloa.' },
        ]);
    });

    test('authoritative video.textTracks language ignores metadata tracks, skips spurious emit on CC off, resets on loadstart, and updates on track switch', () => {
        const bus = createEventBus();
        const dispatched = [];
        const origDispatch = bus.dispatchEvent.bind(bus);
        bus.dispatchEvent = (e) => {
            dispatched.push(e);
            return origDispatch(e);
        };

        const trackBus = createEventBus();
        const videoBus = createEventBus();
        const tracks = [
            { kind: 'metadata', label: 'id3', language: '', mode: 'hidden', activeCues: [{ startTime: 0, endTime: 999 }] },
            { kind: 'captions', label: 'Ohjelmatekstitys', language: 'fin', mode: 'hidden', activeCues: [{ startTime: 10, endTime: 14 }] },
        ];
        const textTracks = Object.assign(tracks, {
            addEventListener: trackBus.addEventListener.bind(trackBus),
        });
        const video = {
            currentTime: 11,
            playbackRate: 1,
            paused: true,
            textTracks,
            addEventListener: videoBus.addEventListener.bind(videoBus),
        };

        const context = {
            console: { ...console, error: () => {}, warn: () => {}, info: () => {} },
            document: {
                querySelector: (sel) => (sel === 'video' ? video : null),
                getElementById: () => null,
                head: { appendChild: () => {} },
                createElement: () => ({ id: '', textContent: '' }),
                dispatchEvent: bus.dispatchEvent.bind(bus),
            },
            chrome: {
                runtime: { id: 'test-id' },
                storage: {
                    sync: { get: async () => ({ targetLanguage: 'EN-US', dualSubEnabled: true }) },
                    onChanged: { addListener: () => {} },
                },
            },
            ControlIntegration: {
                setTargetLanguage: () => {},
                updateState: () => {},
            },
            CustomEvent: class CustomEvent {
                constructor(type, init = {}) {
                    this.type = type;
                    this.detail = init.detail;
                }
            },
        };
        vm.createContext(context);
        vm.runInContext(readSource('utils.js'), context, { filename: 'utils.js' });
        vm.runInContext(readSource('content/settings.js'), context, { filename: 'settings.js' });

        context.setupVideoSpeedControl();

        assert.equal(context.getActiveCueEndTime(video), 14, 'getActiveCueEndTime must ignore metadata tracks');

        const langEvents = dispatched.filter((e) => e.type === 'yleSourceLanguageDetected');
        const ccEvents = dispatched.filter((e) => e.type === 'yleNativeCaptionsToggled');
        assert.equal(langEvents.length, 1);
        assert.equal(langEvents[0].detail.language, 'fi');
        assert.equal(ccEvents[0].detail.enabled, true);

        // User turns CC OFF while metadata track stays 'hidden' -> must report CC OFF without spurious source-lang emit
        tracks[1].mode = 'disabled';
        trackBus.dispatchEvent({ type: 'change' });
        const langEventsAfterOff = dispatched.filter((e) => e.type === 'yleSourceLanguageDetected');
        const ccEventsAfterOff = dispatched.filter((e) => e.type === 'yleNativeCaptionsToggled');
        assert.equal(langEventsAfterOff.length, 1, 'Turning CC off must not emit spurious source language event');
        assert.equal(ccEventsAfterOff.at(-1).detail.enabled, false);

        // User enables Swedish caption track -> emits 'sv' BEFORE CC ON
        const preSwitchCount = dispatched.length;
        tracks[1].language = 'swe';
        tracks[1].mode = 'hidden';
        trackBus.dispatchEvent({ type: 'change' });
        const switchEvents = dispatched.slice(preSwitchCount);
        assert.deepEqual(
            switchEvents.map((e) => e.type),
            ['yleSourceLanguageDetected', 'yleNativeCaptionsToggled']
        );
        assert.equal(switchEvents[0].detail.language, 'sv');
        assert.equal(switchEvents[1].detail.enabled, true);

        // SPA navigation loadstart resets track language so next episode emits fresh language
        videoBus.dispatchEvent({ type: 'loadstart' });
        tracks[1].language = 'swe';
        trackBus.dispatchEvent({ type: 'addtrack' });
        assert.equal(dispatched.filter((e) => e.type === 'yleSourceLanguageDetected').length, 3);
        assert.equal(dispatched.filter((e) => e.type === 'yleSourceLanguageDetected').at(-1).detail.language, 'sv');
    });
});

describe('RC-8, RC-9, RC-10, RC-11 & BUG-1/BUG-2: Controls, Recorder, Auto-Pause, Options', () => {
    test('RC-8: ControlIntegration.init preserves live CC/source-language events arriving during async preference load', async () => {
        let resolveStorage;
        const dispatched = [];
        const panelStates = [];
        class FakeControlPanel {
            constructor({ initialState }) {
                this.state = { ...initialState };
                this._mounted = false;
                this.element = { isConnected: true };
            }
            isMounted() { return this._mounted; }
            mount() { this._mounted = true; return this.element; }
            updateState(partial) {
                Object.assign(this.state, partial);
                panelStates.push({ ...this.state });
            }
        }

        const context = {
            console: { ...console, error: () => {}, warn: () => {}, info: () => {} },
            window: {},
            ControlPanel: FakeControlPanel,
            isExtensionContextValid: () => true,
            safeStorageGet: () => new Promise((resolve) => { resolveStorage = resolve; }),
            normalizeLanguageCode: (c) => String(c || 'en').toLowerCase().split('-')[0],
            saveExtensionEnabledToStorage: async () => {},
            document: {
                body: {},
                dispatchEvent: (e) => dispatched.push(e),
            },
            CustomEvent: class CustomEvent {
                constructor(type, init = {}) {
                    this.type = type;
                    this.detail = init.detail;
                }
            },
        };
        vm.createContext(context);
        vm.runInContext(readSource('controls/control-integration.js'), context, { filename: 'control-integration.js' });
        const ci = context.window.ControlIntegration;

        // Start init with stale captionsEnabled: false (textTracks not loaded yet)
        const initPromise = ci.init({ captionsEnabled: false });
        // While storage read is in flight, live TextTrack event enables CC and detects Finnish
        ci.setCaptionsEnabled(true);
        ci.setSourceLanguage('fi');

        resolveStorage({ dualSubEnabled: true, extensionEnabled: true, targetLanguage: 'EN-US' });
        const panel = await initPromise;

        assert.equal(panel.state.ccEnabled, true, 'Live CC=true must not be overwritten by stale init snapshot');
        assert.equal(panel.state.extensionEnabled, true);
        assert.equal(panel.state.sourceLanguage, 'fi');
    });

    test('RC-9: ScreenRecorder stops stream immediately when cancelled during getDisplayMedia picker & closes AudioContext on error', async () => {
        let resolveMedia;
        let tracksStopped = 0;
        let recorderConstructed = false;
        let audioContextClosed = false;

        const fakeStream = {
            getTracks: () => [{ stop: () => { tracksStopped += 1; } }],
            getAudioTracks: () => [{}],
            getVideoTracks: () => [{}],
        };

        class FakeMediaRecorder {
            constructor() { recorderConstructed = true; }
            static isTypeSupported() { return true; }
        }

        const context = {
            console: { ...console, error: () => {}, warn: () => {}, info: () => {} },
            setInterval,
            clearInterval,
            navigator: {
                mediaDevices: {
                    getDisplayMedia: () => new Promise((resolve) => { resolveMedia = resolve; }),
                },
            },
            MediaRecorder: FakeMediaRecorder,
            AudioContext: class FakeAudioContext {
                async decodeAudioData() { throw new Error('decode boom'); }
                async close() { audioContextClosed = true; }
            },
            window: {},
        };
        context.window = context;
        vm.createContext(context);
        vm.runInContext(readSource('controls/screen-recorder.js'), context, { filename: 'screen-recorder.js' });
        const sr = context.window.ScreenRecorder;

        const startPromise = sr.startRecording({});
        assert.equal(sr.isRecording(), true);

        // User cancels while picker is open
        sr.stopRecording();
        assert.equal(sr.isRecording(), false);

        // Picker later resolves -> tracks must be stopped and MediaRecorder never constructed
        resolveMedia(fakeStream);
        await startPromise;
        assert.equal(tracksStopped, 1);
        assert.equal(recorderConstructed, false);

        // Verify AudioContext closes even on decode error
        let onErrorCalled = 0;
        const res = await sr.extractSpeechAudio(
            { arrayBuffer: async () => new ArrayBuffer(8) },
            null,
            { onError: () => { onErrorCalled += 1; } }
        );
        assert.equal(res, null);
        assert.equal(onErrorCalled, 1);
        assert.equal(audioContextClosed, true);
    });

    test('RC-10: autoPauseCheck respects extensionEnabled=false and does not spin when buffering', () => {
        const timers = new Map();
        let nextId = 1;
        const video = {
            currentTime: 10.0,
            playbackRate: 1,
            paused: false,
            seeking: false,
            readyState: 2, // HAVE_CURRENT_DATA (buffering)
            textTracks: [],
            pauseCalls: 0,
            pause() { this.pauseCalls += 1; },
        };

        const settingsSource = readSource('content/settings.js');
        const extract = (sig) => {
            const start = settingsSource.indexOf(sig);
            const brace = settingsSource.indexOf('{', start);
            let depth = 0;
            for (let i = brace; i < settingsSource.length; i++) {
                if (settingsSource[i] === '{') depth++;
                else if (settingsSource[i] === '}') {
                    depth--;
                    if (depth === 0) return settingsSource.slice(start, i + 1);
                }
            }
            throw new Error(`Not found: ${sig}`);
        };

        const context = {
            document: { querySelector: (sel) => (sel === 'video' ? video : null) },
            setTimeout: (fn, delay) => {
                const id = nextId++;
                timers.set(id, { fn, delay });
                return id;
            },
            clearTimeout: (id) => timers.delete(id),
        };
        vm.createContext(context);
        vm.runInContext(`
            let _autoPauseTimeout = null;
            let _autoPauseLookupRetryCount = 0;
            const AUTO_PAUSE_LOOKUP_RETRY_LIMIT = 3;
            const AUTO_PAUSE_LOOKUP_RETRY_DELAY_MS = 120;
            let _currentSubtitleEndTime = 12.0;
            let _queuedNavigationSubtitleEndTime = null;
            let autoPauseEnabled = true;
            let extensionEnabled = true;
            ${extract('function setCurrentSubtitleEndTime(endTime)')}
            ${extract('function scheduleAutoPauseLookupRetry()')}
            ${extract('function scheduleAutoPause(fromRetry = false)')}
            ${extract('function clearAutoPause(resetRetry = true)')}
            globalThis.__api = {
                scheduleAutoPause,
                setExtensionEnabled: (v) => { extensionEnabled = v; },
            };
        `, context);

        // Case 1: buffering (readyState < 3) must NOT re-schedule a spin loop
        context.__api.scheduleAutoPause();
        assert.equal(timers.size, 1);
        const [[id1, t1]] = Array.from(timers.entries());
        timers.delete(id1);
        t1.fn();
        assert.equal(video.pauseCalls, 0);
        assert.equal(timers.size, 0, 'Must stop re-scheduling while buffering');

        // Case 2: extensionEnabled turned false before timer fires must NOT pause video
        video.readyState = 4;
        context.__api.scheduleAutoPause();
        context.__api.setExtensionEnabled(false);
        video.currentTime = 12.0;
        const [[id2, t2]] = Array.from(timers.entries());
        timers.delete(id2);
        t2.fn();
        assert.equal(video.pauseCalls, 0);
    });

    test('RC-11: options page rapid provider switch A -> B -> A remains consistent on A', async () => {
        const pendingWrites = [];
        const persisted = [];
        const listeners = new Map();

        class FakeInput {
            constructor(type, name, value) {
                this.type = type;
                this.name = name;
                this.value = value;
                this.checked = false;
                this.placeholder = '';
            }
            addEventListener(type, fn) { listeners.set(`input:${type}`, fn); }
        }
        class FakeElement {
            constructor(id = '') {
                this.id = id;
                this.value = '';
                this.textContent = '';
                this.href = '';
                this.disabled = false;
                this.classList = {
                    add() {},
                    remove() {},
                    toggle() {},
                };
            }
            removeAttribute() {}
            addEventListener(type, fn) { listeners.set(`${this.id}:${type}`, fn); }
            querySelectorAll() { return []; }
        }

        const apiKeyInput = new FakeInput('password', '', 'claude-secret');
        const providerList = new FakeElement('provider-list');
        const context = {
            console: { ...console, error: () => {}, warn: () => {}, info: () => {} },
            HTMLInputElement: FakeInput,
            HTMLSelectElement: FakeElement,
            setTimeout,
            clearTimeout,
            chrome: {
                storage: {
                    sync: {
                        get: async () => ({ translationProvider: 'claude', claudeApiKey: 'claude-secret' }),
                        set: (payload) => new Promise((resolve) => {
                            pendingWrites.push(() => {
                                persisted.push(payload);
                                resolve();
                            });
                        }),
                    },
                },
                runtime: { sendMessage: async () => ({ success: true, wordCount: 0, subtitleCount: 0 }) },
            },
            document: {
                addEventListener: () => {},
            },
        };
        vm.createContext(context);
        vm.runInContext(
            `${readSource('extension-options-page/options.js')}\nglobalThis.__optionsApi = { state, dom, attachEventListeners };`,
            context,
            { filename: 'options.js' }
        );

        const { state, dom, attachEventListeners } = context.__optionsApi;
        state.translationProvider = 'claude';
        state.apiKeys.claude = 'claude-secret';
        state.apiKeys.gemini = 'gemini-secret';
        dom.providerList = providerList;
        dom.apiKeySection = new FakeElement('api-key-section');
        dom.apiKeyInput = apiKeyInput;
        dom.apiKeyLink = new FakeElement('api-key-link');
        dom.geminiModelSection = new FakeElement('gemini-model-section');
        dom.geminiModelSelect = new FakeElement('gemini-model-select');
        dom.geminiModelDescription = new FakeElement('gemini-model-description');
        dom.grokModelSection = new FakeElement('grok-model-section');
        dom.grokModelInput = new FakeElement('grok-model-input');
        dom.languageSelect = new FakeElement('language-select');
        dom.sizeSlider = new FakeElement('size-slider');
        dom.sliderValue = new FakeElement('slider-value');
        dom.clearWordCacheButton = new FakeElement('clear-word-cache');
        dom.clearSubtitleCacheButton = new FakeElement('clear-subtitle-cache');
        dom.wordCacheCount = new FakeElement('word-cache-count');
        dom.subtitleCacheCount = new FakeElement('subtitle-cache-count');

        attachEventListeners();
        const onProviderChange = listeners.get('provider-list:change');

        // Rapidly switch claude -> gemini -> claude while first storage write hasn't resolved
        onProviderChange({ target: new FakeInput('radio', 'provider', 'gemini') });
        assert.equal(state.translationProvider, 'gemini');
        assert.equal(apiKeyInput.value, 'gemini-secret');

        onProviderChange({ target: new FakeInput('radio', 'provider', 'claude') });
        assert.equal(state.translationProvider, 'claude');
        assert.equal(apiKeyInput.value, 'claude-secret');

        // Drain serialized storage writes (first write starts on next microtask via storageWriteQueue)
        for (let spin = 0; spin < 10; spin++) {
            await Promise.resolve();
            while (pendingWrites.length > 0) {
                pendingWrites.shift()();
                await Promise.resolve();
            }
            if (persisted.length >= 2) {
                break;
            }
        }

        assert.equal(persisted.length, 2);
        assert.equal(persisted[0].translationProvider, 'gemini');
        assert.equal(persisted[0].claudeApiKey, 'claude-secret');
        assert.equal(persisted[1].translationProvider, 'claude');
        assert.equal(persisted[1].geminiApiKey, 'gemini-secret');
    });

    test('BUG-1 & BUG-2: ControlPanel detaches keyboard on external disconnect, disables hotkeys when OFF, and toggles #dsc-warning dynamically', () => {
        let detachCalls = 0;
        const keyboardInstance = {
            config: { enabled: true },
            attach() {},
            detach() { detachCalls += 1; },
        };
        const warningEl = { style: { display: 'none' }, title: '' };
        const panelEl = {
            isConnected: true,
            className: '',
            id: '',
            innerHTML: '',
            remove() { this.isConnected = false; },
            addEventListener() {},
            querySelector(sel) {
                if (sel === '#dsc-warning') return warningEl;
                return null;
            },
        };
        const targetEl = {
            appendChild(el) { el.isConnected = true; },
        };

        const context = {
            window: {},
            ControlIcons: { previous: '', repeat: '', next: '', download: '', settings: '' },
            ControlActions: { focusPlayer: () => {} },
            ControlKeyboard: class FakeControlKeyboard {
                constructor({ config }) {
                    keyboardInstance.config = { ...config };
                    return keyboardInstance;
                }
                static getDefaultConfig() {
                    return { useCapture: true, interceptSpace: false, interceptBrackets: true };
                }
            },
            document: {
                createElement: () => panelEl,
                querySelector: () => targetEl,
            },
        };
        vm.createContext(context);
        vm.runInContext(readSource('controls/control-panel.js'), context, { filename: 'control-panel.js' });

        const panel = new context.window.ControlPanel({
            initialState: { extensionEnabled: true, showWarning: false },
        });
        panel.mount();

        // BUG-2: #dsc-warning is rendered even when initial showWarning=false, and can toggle ON dynamically
        assert.match(panelEl.innerHTML, /id="dsc-warning"/);
        panel.updateState({ showWarning: true, warningMessage: 'Missing API key' });
        assert.equal(warningEl.style.display, 'inline-flex');
        assert.equal(warningEl.title, 'Missing API key');

        // BUG-1: disabling extension disables keyboard listener so native YLE keys pass through
        panel.updateState({ extensionEnabled: false });
        assert.equal(keyboardInstance.config.enabled, false);

        // BUG-1: external DOM removal detaches keyboard listener cleanly
        panelEl.isConnected = false;
        assert.equal(panel.isMounted(), false);
        assert.equal(detachCalls, 1);
    });
});
