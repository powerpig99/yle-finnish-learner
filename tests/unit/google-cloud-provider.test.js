/**
 * Targeted tests for Google Cloud provider integration points.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, test } = require('node:test');

function createStorageSync(initialData = {}) {
    const data = { ...initialData };
    const writes = [];

    function buildResult(keys) {
        if (typeof keys === 'undefined' || keys === null) {
            return { ...data };
        }
        if (typeof keys === 'string') {
            return { [keys]: data[keys] };
        }
        if (Array.isArray(keys)) {
            const result = {};
            for (const key of keys) {
                result[key] = data[key];
            }
            return result;
        }
        if (typeof keys === 'object') {
            const result = { ...keys };
            for (const key of Object.keys(keys)) {
                if (Object.prototype.hasOwnProperty.call(data, key)) {
                    result[key] = data[key];
                }
            }
            return result;
        }
        return {};
    }

    return {
        data,
        writes,
        async get(keys, callback) {
            const result = buildResult(keys);
            if (typeof callback === 'function') {
                callback(result);
            }
            return result;
        },
        async set(payload) {
            writes.push(payload);
            Object.assign(data, payload);
        },
    };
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

function buildBackgroundHarness(storageData) {
    const storageSync = createStorageSync(storageData);
    const context = {
        console: {
            ...console,
            error: () => {},
            warn: () => {},
            info: () => {},
        },
        importScripts: () => {},
        fetch: async () => {
            throw new Error('fetch not mocked');
        },
        sleep: async () => {},
        setTimeout,
        clearTimeout,
        AbortController,
        chrome: {
            storage: {
                sync: storageSync,
                onChanged: { addListener: () => {} },
            },
            runtime: {
                onMessage: { addListener: () => {} },
                openOptionsPage: () => {},
                lastError: null,
            },
            tabs: {
                query: async () => [],
                sendMessage: async () => ({}),
            },
            downloads: {
                download: (_options, callback) => {
                    if (typeof callback === 'function') {
                        callback(1);
                    }
                },
            },
        },
    };

    const backgroundPath = path.resolve(__dirname, '../../background.js');
    const backgroundSource = fs.readFileSync(backgroundPath, 'utf8');
    const utilsPath = path.resolve(__dirname, '../../utils.js');
    const utilsSource = fs.readFileSync(utilsPath, 'utf8');
    context.importScripts = (scriptName) => {
        if (scriptName === 'utils.js') {
            vm.runInContext(utilsSource, context, { filename: 'utils.js' });
        }
    };
    vm.createContext(context);
    vm.runInContext(backgroundSource, context, { filename: 'background.js' });

    return { context, storageSync };
}

function buildOptionsHarness(storageData = {}) {
    const storageSync = createStorageSync(storageData);
    const context = {
        console: {
            ...console,
            error: () => {},
            warn: () => {},
            info: () => {},
        },
        chrome: {
            storage: {
                sync: storageSync,
            },
        },
        document: {
            addEventListener: () => {},
        },
    };

    const optionsPath = path.resolve(__dirname, '../../extension-options-page/options.js');
    const optionsSource = fs.readFileSync(optionsPath, 'utf8');
    vm.createContext(context);
    vm.runInContext(optionsSource, context, { filename: 'options.js' });

    return { context, storageSync };
}

function extractFunctionSource(fileSource, signature) {
    const start = fileSource.indexOf(signature);
    if (start === -1) {
        throw new Error(`Could not find function signature: ${signature}`);
    }

    const braceStart = fileSource.indexOf('{', start);
    if (braceStart === -1) {
        throw new Error(`Could not find opening brace for: ${signature}`);
    }

    let depth = 0;
    for (let index = braceStart; index < fileSource.length; index++) {
        const char = fileSource[index];
        if (char === '{') {
            depth += 1;
            continue;
        }
        if (char === '}') {
            depth -= 1;
            if (depth === 0) {
                return fileSource.slice(start, index + 1);
            }
        }
    }

    throw new Error(`Could not find closing brace for: ${signature}`);
}

describe('Google Cloud provider integration', () => {
    test('normalizeTranslatedLines pads missing rows with null instead of source text', () => {
        const { context } = buildBackgroundHarness();

        const translations = context.normalizeTranslatedLines('line one', ['source one', 'source two']);

        assert.equal(translations.length, 2);
        assert.equal(translations[0], 'line one');
        assert.equal(translations[1], null);
    });

    test('contextual subtitle prompt keeps target language authoritative for mixed-language lines', async () => {
        const { context } = buildBackgroundHarness({
            translationProvider: 'gemini',
            geminiApiKey: 'gemini-key',
        });

        let capturedPrompt = '';
        context.fetch = async (_url, options = {}) => {
            const body = JSON.parse(String(options.body || '{}'));
            capturedPrompt = body.contents?.[0]?.parts?.[0]?.text || '';
            return jsonResponse({
                candidates: [
                    {
                        content: {
                            parts: [{ text: 'Hello\nAlready English' }],
                        },
                    },
                ],
            });
        };

        await context.loadProviderConfig();
        const result = await context.translateBatchWithContext(['Moi', 'Already English'], 'EN-US', true);

        assert.equal(result[0], true);
        assert.match(capturedPrompt, /target language is ALWAYS English/i);
        assert.match(capturedPrompt, /Auto-detect the source language internally for each line before translating/i);
        assert.match(capturedPrompt, /If a line is already natural English, keep it in English/i);
        assert.match(capturedPrompt, /NEVER output source-language names or language codes/i);
        assert.match(capturedPrompt, /Every output line must be the translated subtitle text itself/i);
        assert.doesNotMatch(capturedPrompt, /Source is likely Finnish spoken language/i);
    });

    test('routes translateTexts to Google Cloud implementation when provider is googleCloud', async () => {
        const { context } = buildBackgroundHarness({
            translationProvider: 'googleCloud',
            googleCloudApiKey: 'route-test-key',
        });

        const requestedUrls = [];
        context.fetch = async (url) => {
            requestedUrls.push(String(url));
            if (String(url).includes('translation.googleapis.com')) {
                return jsonResponse({
                    data: {
                        translations: [{ translatedText: 'cloud-route' }],
                    },
                });
            }
            if (String(url).includes('translate.googleapis.com')) {
                return jsonResponse([[['free-route']]]);
            }
            throw new Error(`Unexpected URL: ${url}`);
        };

        await context.loadProviderConfig();
        const result = await context.translateTexts(['hei'], 'EN-US');

        assert.equal(result[0], true);
        assert.equal(result[1][0], 'cloud-route');
        assert.match(requestedUrls[0], /translation\.googleapis\.com/);
    });

    test('loads googleCloudApiKey into provider config used by translateWithGoogleCloud', async () => {
        const { context } = buildBackgroundHarness({
            translationProvider: 'googleCloud',
            googleCloudApiKey: 'loaded-key-123',
        });

        const requestedUrls = [];
        context.fetch = async (url) => {
            requestedUrls.push(String(url));
            return jsonResponse({
                data: {
                    translations: [{ translatedText: 'ok' }],
                },
            });
        };

        await context.loadProviderConfig();
        const result = await context.translateWithGoogleCloud(['hei maailma'], 'EN-US');

        assert.equal(result[0], true);
        assert.ok(requestedUrls[0].includes('key=loaded-key-123'));
    });

    test('persists googleCloud provider key using googleCloudApiKey storage field', async () => {
        const { context, storageSync } = buildOptionsHarness();

        await context.saveApiKey('googleCloud', 'persist-me');

        assert.equal(storageSync.writes.length, 1);
        assert.equal(storageSync.writes[0].googleCloudApiKey, 'persist-me');
    });

    test('checkHasValidProvider returns false when googleCloud is selected without API key', async () => {
        const settingsPath = path.resolve(__dirname, '../../content/settings.js');
        const settingsSource = fs.readFileSync(settingsPath, 'utf8');
        const functionSource = extractFunctionSource(settingsSource, 'async function checkHasValidProvider()');

        const storageSync = createStorageSync({
            translationProvider: 'googleCloud',
            googleCloudApiKey: '',
            deeplApiKey: '',
            claudeApiKey: '',
            geminiApiKey: '',
            grokApiKey: '',
            kimiApiKey: '',
        });

        const context = {
            console: {
                ...console,
                error: () => {},
                warn: () => {},
                info: () => {},
            },
            chrome: {
                storage: {
                    sync: storageSync,
                },
            },
        };

        vm.createContext(context);
        vm.runInContext(`${functionSource}\n;globalThis.__checkHasValidProvider = checkHasValidProvider;`, context, {
            filename: 'settings-checkHasValidProvider.js',
        });

        const isValid = await context.__checkHasValidProvider();
        assert.equal(isValid, false);
    });

    test('Gemini defaults to 2.5 flash-lite when no geminiModel is stored', async () => {
        const { context } = buildBackgroundHarness({
            translationProvider: 'gemini',
            geminiApiKey: 'gemini-key',
        });

        const requestedUrls = [];
        context.fetch = async (url) => {
            requestedUrls.push(String(url));
            return jsonResponse({
                candidates: [
                    {
                        content: {
                            parts: [{ text: 'hello world' }],
                        },
                    },
                ],
            });
        };

        await context.loadProviderConfig();
        const result = await context.translateWithGemini(['hei maailma'], 'EN-US');

        assert.equal(result[0], true);
        assert.match(requestedUrls[0], /models\/gemini-2\.5-flash-lite:generateContent/);
    });

    test('Gemini uses configured 3.1 flash-lite preview model when selected', async () => {
        const { context } = buildBackgroundHarness({
            translationProvider: 'gemini',
            geminiApiKey: 'gemini-key',
            geminiModel: 'gemini-3.1-flash-lite-preview',
        });

        const requestedUrls = [];
        context.fetch = async (url) => {
            requestedUrls.push(String(url));
            return jsonResponse({
                candidates: [
                    {
                        content: {
                            parts: [{ text: 'hello world' }],
                        },
                    },
                ],
            });
        };

        await context.loadProviderConfig();
        const result = await context.translateWithGemini(['hei maailma'], 'EN-US');

        assert.equal(result[0], true);
        assert.match(requestedUrls[0], /models\/gemini-3\.1-flash-lite-preview:generateContent/);
    });

    test('Gemini falls back to 2.5 flash-lite when stored geminiModel is invalid', async () => {
        const { context } = buildBackgroundHarness({
            translationProvider: 'gemini',
            geminiApiKey: 'gemini-key',
            geminiModel: 'gemini-999',
        });

        const requestedUrls = [];
        context.fetch = async (url) => {
            requestedUrls.push(String(url));
            return jsonResponse({
                candidates: [
                    {
                        content: {
                            parts: [{ text: 'hello world' }],
                        },
                    },
                ],
            });
        };

        await context.loadProviderConfig();
        const result = await context.translateWithGemini(['hei maailma'], 'EN-US');

        assert.equal(result[0], true);
        assert.match(requestedUrls[0], /models\/gemini-2\.5-flash-lite:generateContent/);
    });

    test('Grok defaults to built-in model when no grokModel is stored', async () => {
        const { context } = buildBackgroundHarness({
            translationProvider: 'grok',
            grokApiKey: 'grok-key',
        });

        const requestedModels = [];
        context.fetch = async (_url, options = {}) => {
            const requestBody = JSON.parse(String(options.body || '{}'));
            requestedModels.push(requestBody.model);
            return jsonResponse({
                choices: [
                    {
                        message: {
                            content: 'hello world',
                        },
                    },
                ],
            });
        };

        await context.loadProviderConfig();
        const result = await context.translateWithGrok(['hei maailma'], 'EN-US');

        assert.equal(result[0], true);
        assert.equal(requestedModels[0], 'grok-4-1-fast-non-reasoning-latest');
    });

    test('Grok uses configured grokModel when provided', async () => {
        const { context } = buildBackgroundHarness({
            translationProvider: 'grok',
            grokApiKey: 'grok-key',
            grokModel: 'grok-3-mini-fast-beta',
        });

        const requestedModels = [];
        context.fetch = async (_url, options = {}) => {
            const requestBody = JSON.parse(String(options.body || '{}'));
            requestedModels.push(requestBody.model);
            return jsonResponse({
                choices: [
                    {
                        message: {
                            content: 'hello world',
                        },
                    },
                ],
            });
        };

        await context.loadProviderConfig();
        const result = await context.translateWithGrok(['hei maailma'], 'EN-US');

        assert.equal(result[0], true);
        assert.equal(requestedModels[0], 'grok-3-mini-fast-beta');
    });

    test('Grok falls back to built-in model when stored grokModel is blank', async () => {
        const { context } = buildBackgroundHarness({
            translationProvider: 'grok',
            grokApiKey: 'grok-key',
            grokModel: '   ',
        });

        const requestedModels = [];
        context.fetch = async (_url, options = {}) => {
            const requestBody = JSON.parse(String(options.body || '{}'));
            requestedModels.push(requestBody.model);
            return jsonResponse({
                choices: [
                    {
                        message: {
                            content: 'hello world',
                        },
                    },
                ],
            });
        };

        await context.loadProviderConfig();
        const result = await context.translateWithGrok(['hei maailma'], 'EN-US');

        assert.equal(result[0], true);
        assert.equal(requestedModels[0], 'grok-4-1-fast-non-reasoning-latest');
    });

    test('Grok surfaces 403 as access denied with provider detail', async () => {
        const { context } = buildBackgroundHarness({
            translationProvider: 'grok',
            grokApiKey: 'grok-key',
        });

        context.fetch = async () => jsonResponse({
            error: {
                message: 'model not available for this account',
            },
        }, 403);

        await context.loadProviderConfig();
        const result = await context.translateWithGrok(['hei maailma'], 'EN-US');

        assert.equal(result[0], false);
        assert.match(result[1], /Grok access denied/i);
        assert.match(result[1], /model not available for this account/i);
        assert.doesNotMatch(result[1], /Grok error: 403/i);
    });
});
