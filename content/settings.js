// ==================================
// SETTINGS + STATE MANAGEMENT
// ==================================
// State of target_language (cached from chrome storage sync)
let targetLanguage = DEFAULT_TARGET_LANGUAGE;
// State of Dual Sub Switch, to manage whether to add display subtitles wrapper
let dualSubEnabled = false;
// State of Auto-Pause feature
let autoPauseEnabled = false;
// State of Playback Speed (1x to 2x in 0.25 steps)
let playbackSpeed = 1.0;
// State of Extension Enabled (global on/off toggle)
let extensionEnabled = true;
let detectedSourceLanguage = null;
let translationProvider = 'google';
function getCurrentTranslationProvider() {
    return translationProvider;
}
/**
 * Check if translation should be performed
 * Returns false if source and target languages are the same
 * @returns {boolean}
 */
function shouldTranslate() {
    if (!extensionEnabled || !dualSubEnabled) {
        return false;
    }
    // If no detected source language, assume we should translate
    if (!detectedSourceLanguage) {
        return true;
    }
    if (normalizeLanguageCode(detectedSourceLanguage) === normalizeLanguageCode(targetLanguage)) {
        return false;
    }
    return true;
}
/**
 * Apply the current playback speed to the video element
 */
function applyPlaybackSpeed() {
    const video = document.querySelector('video');
    if (video && video.playbackRate !== playbackSpeed) {
        video.playbackRate = playbackSpeed;
    }
}
// Track video element to reapply speed on new videos
let lastVideoElement = null;
// Subtitle font size setting (small, medium, large, xlarge, xxlarge, huge)
let subtitleFontSize = "medium";
// Font size scale factors based on rendered video width.
const FONT_SIZE_SCALE_MAP = {
    small: { mainScale: 0.018, translatedScale: 0.014, minMain: 12, maxMain: 50, minTrans: 10, maxTrans: 38 },
    medium: { mainScale: 0.022, translatedScale: 0.017, minMain: 14, maxMain: 60, minTrans: 11, maxTrans: 46 },
    large: { mainScale: 0.026, translatedScale: 0.020, minMain: 16, maxMain: 72, minTrans: 12, maxTrans: 55 },
    xlarge: { mainScale: 0.030, translatedScale: 0.023, minMain: 18, maxMain: 84, minTrans: 14, maxTrans: 64 },
    xxlarge: { mainScale: 0.034, translatedScale: 0.026, minMain: 20, maxMain: 96, minTrans: 16, maxTrans: 72 },
    huge: { mainScale: 0.040, translatedScale: 0.030, minMain: 24, maxMain: 120, minTrans: 18, maxTrans: 90 }
};
/**
 * Apply the current subtitle font size via CSS injection
 * Uses CSS clamp() against the measured rendered video width.
 */
function applySubtitleFontSize() {
    const styleId = 'yle-dual-sub-fontsize-style';
    let styleEl = document.getElementById(styleId);
    if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = styleId;
        document.head.appendChild(styleEl);
    }
    const sizes = FONT_SIZE_SCALE_MAP[subtitleFontSize] || FONT_SIZE_SCALE_MAP.medium;
    styleEl.textContent = `
    #displayed-subtitles-wrapper span {
      font-size: clamp(${sizes.minMain}px, calc(var(--dsc-rendered-video-width, 0px) * ${sizes.mainScale}), ${sizes.maxMain}px) !important;
    }
    #displayed-subtitles-wrapper .translated-text-span,
    #displayed-subtitles-wrapper .dual-sub-translated {
      font-size: clamp(${sizes.minTrans}px, calc(var(--dsc-rendered-video-width, 0px) * ${sizes.translatedScale}), ${sizes.maxTrans}px) !important;
    }
  `;
}
/**
 * Setup speed control and auto-pause event listeners for video element
 */
function setupVideoSpeedControl() {
    const video = document.querySelector('video');
    if (video && video !== lastVideoElement) {
        lastVideoElement = video;
        applyPlaybackSpeed();
        // Reapply when video metadata loads (new video)
        video.addEventListener('loadedmetadata', () => {
            applyPlaybackSpeed();
            if (typeof getVideoTitle === 'function' && typeof loadMovieCacheAndUpdateMetadata === 'function') {
                const settledTitle = getVideoTitle();
                if (settledTitle && settledTitle !== currentMovieName) {
                    loadMovieCacheAndUpdateMetadata(settledTitle).catch((error) => {
                        console.error("YleDualSubExtension: Error loading movie cache on metadata load:", error);
                    });
                }
            }
        });
        video.addEventListener('play', applyPlaybackSpeed, { once: true });
        // Auto-pause event listeners
        video.addEventListener('seeked', handleVideoSeekedForAutoPause);
        // On play or playing (resume after pause or buffering), schedule auto-pause for remaining time
        video.addEventListener('play', () => {
            if (autoPauseEnabled && extensionEnabled) {
                scheduleAutoPause();
            }
        });
        video.addEventListener('playing', () => {
            if (autoPauseEnabled && extensionEnabled) {
                scheduleAutoPause();
            }
        });
        // On pause or buffering stall (waiting), clear pending timer to avoid spinning while stalled
        video.addEventListener('pause', () => {
            clearAutoPause();
        });
        video.addEventListener('waiting', () => {
            clearAutoPause(false);
        });
        // On rate change, recalculate delay
        video.addEventListener('ratechange', () => {
            if (autoPauseEnabled && extensionEnabled) {
                scheduleAutoPause();
            }
        });
        // "New video" on source swap: same element, new src during SPA navigation.
        let lastKnownMovieTitle = typeof currentMovieName === 'string' ? currentMovieName : null;
        // CC ON/OFF and authoritative subtitle source-language detection via TextTrack API.
        // YLE sets caption/subtitle track.mode to 'hidden' when CC is on, 'disabled' when off,
        // and exposes the manifest language on track.language (e.g. 'fin', 'swe', 'eng').
        // Exclude non-subtitle tracks (e.g. HLS 'metadata' id3 tracks).
        const getActiveCaptionTrack = () => Array.from(video.textTracks).find(
            t => t.mode !== 'disabled' && t.kind !== 'metadata' && t.kind !== 'chapters'
        ) || null;
        const readActiveTrackLanguage = (track) => {
            if (!track || typeof track.language !== 'string') {
                return null;
            }
            const rawLang = track.language.trim();
            return rawLang ? normalizeLanguageCode(rawLang) : null;
        };
        const emitCcState = (enabled, reason) => {
            document.dispatchEvent(new CustomEvent('yleNativeCaptionsToggled', {
                bubbles: true,
                detail: { enabled, reason }
            }));
        };
        const emitSourceLanguage = (language) => {
            document.dispatchEvent(new CustomEvent('yleSourceLanguageDetected', {
                bubbles: true,
                detail: { language }
            }));
        };
        const initialTrack = getActiveCaptionTrack();
        let _ccWasActive = Boolean(initialTrack);
        let _lastTrackLanguage = readActiveTrackLanguage(initialTrack);
        let _lastSyncedTrack = null;
        const syncActiveTrackCues = (track) => {
            if (!track || track === _lastSyncedTrack) {
                return;
            }
            _lastSyncedTrack = track;
            if (typeof handleBatchTranslation !== 'function') {
                return;
            }
            const existingSubtitles = collectSubtitlesFromTextTrack(track);
            if (existingSubtitles.length > 0) {
                handleBatchTranslation(existingSubtitles).catch((error) => {
                    console.error("YleDualSubExtension: Error syncing active TextTrack cues:", error);
                });
            }
        };
        video.addEventListener('loadstart', () => {
            const previousTitle = typeof currentMovieName === 'string' ? currentMovieName : lastKnownMovieTitle;
            _lastTrackLanguage = null;
            _lastSyncedTrack = null;
            detectedSourceLanguage = null;
            primeAutoPauseNavigationTarget(null);
            setCurrentSubtitleEndTime(null);
            clearAutoPause();
            if (typeof resetNavigationSubtitleTimeline === 'function') {
                resetNavigationSubtitleTimeline();
            }
            if (typeof loadMovieCacheAndUpdateMetadata !== 'function') {
                return;
            }
            const immediateTitle = typeof getVideoTitle === 'function' ? getVideoTitle() : null;
            // If React hasn't updated the title DOM yet during SPA navigation, wait for loadedmetadata
            // instead of hydrating the previous episode's cache into the new episode session.
            if (immediateTitle && immediateTitle !== previousTitle) {
                lastKnownMovieTitle = immediateTitle;
                loadMovieCacheAndUpdateMetadata(immediateTitle).catch((error) => {
                    console.error("YleDualSubExtension: Error loading movie cache on source change:", error);
                });
            }
        });
        const syncCcState = (reason) => {
            const activeTrack = getActiveCaptionTrack();
            const ccActive = Boolean(activeTrack);
            // Only update source language when a caption/subtitle track is active.
            // Emit it before enabling CC so dscExtensionToggle sees the authoritative language immediately,
            // and never emit null when turning CC off (which would spuriously re-render before disabling).
            if (ccActive) {
                const nextTrackLanguage = readActiveTrackLanguage(activeTrack);
                if (nextTrackLanguage !== _lastTrackLanguage) {
                    _lastTrackLanguage = nextTrackLanguage;
                    emitSourceLanguage(nextTrackLanguage);
                }
                syncActiveTrackCues(activeTrack);
            }
            else {
                _lastSyncedTrack = null;
            }
            if (ccActive === _ccWasActive)
                return;
            _ccWasActive = ccActive;
            emitCcState(ccActive, reason);
        };
        // Emit initial authoritative track language and CC state so nothing stays stale.
        if (_lastTrackLanguage) {
            emitSourceLanguage(_lastTrackLanguage);
        }
        emitCcState(_ccWasActive, 'init');
        if (initialTrack) {
            syncActiveTrackCues(initialTrack);
        }
        video.textTracks.addEventListener('change', () => syncCcState('change'));
        video.textTracks.addEventListener('addtrack', () => syncCcState('addtrack'));
        video.textTracks.addEventListener('removetrack', () => syncCcState('removetrack'));
    }
}
/**
 * Check if a valid translation provider is configured
 * Google Translate works without an API key, so it's always valid
 * @returns {Promise<boolean>}
 */
async function checkHasValidProvider() {
    try {
        const result = await chrome.storage.sync.get([
            'translationProvider',
            'googleCloudApiKey',
            'deeplApiKey',
            'claudeApiKey',
            'geminiApiKey',
            'grokApiKey',
            'kimiApiKey'
        ]);
        const provider = result.translationProvider || 'google';
        // Google Translate doesn't need a key
        if (provider === 'google') {
            return true;
        }
        /**
         * Provider-specific key lookup.
         * Keep provider->key mapping in sync with:
         * - background.js (loadProviderConfig apiKeyMap)
         * - extension-options-page/options.js (state.apiKeys)
         */
        const keyMap = {
            googleCloud: result.googleCloudApiKey,
            deepl: result.deeplApiKey,
            claude: result.claudeApiKey,
            gemini: result.geminiApiKey,
            grok: result.grokApiKey,
            kimi: result.kimiApiKey
        };
        const apiKey = keyMap[provider] || '';
        return apiKey.trim().length > 0;
    }
    catch (error) {
        console.error('YleDualSubExtension: Error checking provider:', error);
        // Default to true (Google Translate) on error
        return true;
    }
}
// Auto-pause timeout ID for the setTimeout-based approach
let _autoPauseTimeout = null;
let _autoPauseLookupRetryCount = 0;
const AUTO_PAUSE_LOOKUP_RETRY_LIMIT = 3;
const AUTO_PAUSE_LOOKUP_RETRY_DELAY_MS = 120;
// Current rendered subtitle endTime, set by subtitle-dom.js when a subtitle is displayed.
let _currentSubtitleEndTime = null;
// Explicit subtitle navigation primes the exact target endTime before seeking so
// auto-pause does not depend on buffered cue availability after the seek.
let _queuedNavigationSubtitleEndTime = null;
/**
 * Set the current subtitle's endTime for auto-pause scheduling.
 * Called from subtitle-dom.js when a subtitle is displayed and matched against fullSubtitles.
 * @param {number | null} endTime - The endTime of the current subtitle, or null to clear
 */
function setCurrentSubtitleEndTime(endTime) {
    _currentSubtitleEndTime = endTime;
    if (endTime !== null) {
        _autoPauseLookupRetryCount = 0;
    }
}
function primeAutoPauseNavigationTarget(endTime) {
    _queuedNavigationSubtitleEndTime = typeof endTime === 'number' && Number.isFinite(endTime)
        ? endTime
        : null;
    if (_queuedNavigationSubtitleEndTime !== null) {
        _autoPauseLookupRetryCount = 0;
    }
}
function handleVideoSeekedForAutoPause() {
    _currentSubtitleEndTime = _queuedNavigationSubtitleEndTime;
    _queuedNavigationSubtitleEndTime = null;
    if (autoPauseEnabled && extensionEnabled) {
        scheduleAutoPause();
    }
}
function normalizeCueTextForTimeline(rawText) {
    return String(rawText || '')
        .replace(/<\/?(?:c|i|b|u|ruby|rt|v|lang)(?:[.\s][^>]*)?>/gi, '')
        .replace(/<[0-9]{2}:[0-9]{2}(?::[0-9]{2})?\.[0-9]{3}>/g, '')
        .replace(/\r\n?|\n/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}
function collectSubtitlesFromTextTrack(track) {
    const cues = track?.cues;
    if (!cues || cues.length === 0) {
        return [];
    }
    const rawCues = [];
    for (let i = 0; i < cues.length; i++) {
        const cue = cues[i];
        if (!cue || typeof cue.text !== 'string')
            continue;
        if (typeof cue.startTime !== 'number' || !Number.isFinite(cue.startTime))
            continue;
        if (typeof cue.endTime !== 'number' || !Number.isFinite(cue.endTime))
            continue;
        if (cue.endTime <= cue.startTime)
            continue;
        const text = normalizeCueTextForTimeline(cue.text);
        if (!text)
            continue;
        rawCues.push({ startTime: cue.startTime, endTime: cue.endTime, text });
    }
    if (rawCues.length === 0) {
        return [];
    }
    rawCues.sort((a, b) => a.startTime - b.startTime);
    const grouped = [];
    for (const cue of rawCues) {
        const lineKey = cue.text.toLowerCase();
        const prev = grouped[grouped.length - 1];
        if (prev && Math.abs(cue.startTime - prev.startTime) <= 0.001) {
            if (cue.endTime > prev.endTime) {
                prev.endTime = cue.endTime;
            }
            if (!prev.seenLineKeys.has(lineKey)) {
                prev.seenLineKeys.add(lineKey);
                prev.lines.push(cue.text);
                prev.text = prev.lines.join(' ');
            }
            continue;
        }
        grouped.push({
            startTime: cue.startTime,
            endTime: cue.endTime,
            text: cue.text,
            lines: [cue.text],
            seenLineKeys: new Set([lineKey]),
        });
    }
    const merged = [];
    for (const entry of grouped) {
        const prev = merged[merged.length - 1];
        if (prev &&
            entry.startTime <= prev.endTime + 0.05 &&
            entry.text.toLowerCase() === prev.text.toLowerCase()) {
            prev.endTime = Math.max(prev.endTime, entry.endTime);
            continue;
        }
        merged.push({
            startTime: entry.startTime,
            endTime: entry.endTime,
            text: entry.text,
        });
    }
    return merged;
}
function extendContiguousCueEndTime(track, startTime, endTime, normalizedText) {
    if (!track?.cues || track.cues.length === 0 || !normalizedText) {
        return endTime;
    }
    const targetKey = normalizedText.toLowerCase();
    const groups = collectSubtitlesFromTextTrack(track);
    let extendedEndTime = endTime;
    for (const group of groups) {
        if (group.endTime <= extendedEndTime) {
            continue;
        }
        if (group.startTime > extendedEndTime + 0.05) {
            break;
        }
        if (group.text.toLowerCase() === targetKey) {
            extendedEndTime = group.endTime;
        }
    }
    return extendedEndTime;
}
function getActiveCueEndTime(video) {
    let bestMatch = null;
    for (const track of Array.from(video.textTracks)) {
        if (track.mode === 'disabled' || track.kind === 'metadata' || track.kind === 'chapters')
            continue;
        const activeCues = track.activeCues;
        if (!activeCues || activeCues.length === 0)
            continue;
        const activeGroups = [];
        for (let i = 0; i < activeCues.length; i++) {
            const cue = activeCues[i];
            if (typeof cue.startTime !== 'number' || typeof cue.endTime !== 'number')
                continue;
            if (!Number.isFinite(cue.startTime) || !Number.isFinite(cue.endTime))
                continue;
            if (video.currentTime < cue.startTime || video.currentTime >= cue.endTime)
                continue;
            const cueText = typeof cue.text === 'string' && typeof normalizeCueTextForTimeline === 'function'
                ? normalizeCueTextForTimeline(cue.text)
                : '';
            const existingGroup = activeGroups.find(g => Math.abs(g.startTime - cue.startTime) <= 0.001);
            if (existingGroup) {
                if (cue.endTime > existingGroup.endTime) {
                    existingGroup.endTime = cue.endTime;
                }
                if (cueText && !existingGroup.seenLineKeys.has(cueText.toLowerCase())) {
                    existingGroup.seenLineKeys.add(cueText.toLowerCase());
                    existingGroup.lines.push(cueText);
                    existingGroup.text = existingGroup.lines.join(' ');
                }
            }
            else {
                activeGroups.push({
                    startTime: cue.startTime,
                    endTime: cue.endTime,
                    text: cueText,
                    lines: cueText ? [cueText] : [],
                    seenLineKeys: new Set(cueText ? [cueText.toLowerCase()] : []),
                    track,
                });
            }
        }
        for (const group of activeGroups) {
            if (!bestMatch ||
                group.startTime > bestMatch.startTime ||
                (group.startTime === bestMatch.startTime && group.endTime > bestMatch.endTime)) {
                bestMatch = group;
            }
        }
    }
    if (!bestMatch) {
        return null;
    }
    if (bestMatch.text && typeof extendContiguousCueEndTime === 'function') {
        return extendContiguousCueEndTime(bestMatch.track, bestMatch.startTime, bestMatch.endTime, bestMatch.text);
    }
    return bestMatch.endTime;
}
function scheduleAutoPauseLookupRetry() {
    if (_autoPauseLookupRetryCount >= AUTO_PAUSE_LOOKUP_RETRY_LIMIT) {
        return;
    }
    _autoPauseLookupRetryCount++;
    _autoPauseTimeout = setTimeout(() => {
        _autoPauseTimeout = null;
        scheduleAutoPause(true);
    }, AUTO_PAUSE_LOOKUP_RETRY_DELAY_MS);
}
/**
 * Schedule auto-pause at the end of the current subtitle.
 * Prefers explicit navigation timing when present, otherwise uses the current
 * displayed subtitle timing and finally falls back to active native cues.
 *
 * Called from: subtitle DOM mutation, video seeked/play/ratechange events.
 */
function scheduleAutoPause(fromRetry = false) {
    // Clear any existing timer first
    clearAutoPause(false);
    if (!fromRetry) {
        _autoPauseLookupRetryCount = 0;
    }
    if (!autoPauseEnabled || !extensionEnabled) {
        return;
    }
    const video = document.querySelector('video');
    if (!video || video.paused) {
        return;
    }
    let endTime = _queuedNavigationSubtitleEndTime;
    if (endTime === null) {
        endTime = _currentSubtitleEndTime;
    }
    // Check if stored endTime is stale (already passed) — if so, fall through to lookup
    if (endTime !== null) {
        const pauseAt = endTime - 0.05;
        if (pauseAt <= video.currentTime) {
            endTime = null; // Stale, fall through to lookup
        }
    }
    if (endTime === null) {
        // Fallback: read active native text track cues (single source of truth with subtitle rendering).
        endTime = getActiveCueEndTime(video);
        if (endTime === null) {
            scheduleAutoPauseLookupRetry();
            return;
        }
        setCurrentSubtitleEndTime(endTime);
    }
    _autoPauseLookupRetryCount = 0;
    const currentTime = video.currentTime;
    // Calculate delay: time until 0.05s before endTime, adjusted for playback rate
    const pauseAt = endTime - 0.05;
    const remaining = pauseAt - currentTime;
    if (remaining <= 0) {
        return;
    }
    const rate = video.playbackRate > 0 ? video.playbackRate : 1;
    const delay = (remaining / rate) * 1000;
    const pauseTarget = pauseAt;
    _autoPauseTimeout = setTimeout(function autoPauseCheck() {
        _autoPauseTimeout = null;
        if (!autoPauseEnabled || !extensionEnabled)
            return;
        const v = document.querySelector('video');
        if (!v || v.paused || v.seeking)
            return;
        if (typeof v.readyState === 'number' && v.readyState < 3)
            return;
        if (v.currentTime >= pauseTarget) {
            v.pause();
        }
        else {
            // Timer fired early (seek-to-play startup delay causes video position
            // to lag behind wall-clock timer). Re-schedule for remaining time with floor.
            const rem = pauseTarget - v.currentTime;
            const currentRate = v.playbackRate > 0 ? v.playbackRate : 1;
            const reDelay = Math.max(20, (rem / currentRate) * 1000);
            _autoPauseTimeout = setTimeout(autoPauseCheck, reDelay);
        }
    }, delay);
}
/**
 * Clear any pending auto-pause timeout.
 * Called from: video pause event, auto-pause toggle OFF, start of scheduleAutoPause.
 */
function clearAutoPause(resetRetry = true) {
    if (_autoPauseTimeout !== null) {
        clearTimeout(_autoPauseTimeout);
        _autoPauseTimeout = null;
    }
    if (resetRetry) {
        _autoPauseLookupRetryCount = 0;
    }
}
const SETTINGS_BOOTSTRAP_KEYS = [
    'targetLanguage',
    'dualSubEnabled',
    'autoPauseEnabled',
    'extensionEnabled',
    'playbackSpeed',
    'translationProvider',
    'subtitleFontSize',
];
const _storageModifiedKeys = new Set();
let _settingsBootstrapPromise = null;
let _providerValidationSeq = 0;

function startSettingsBootstrap() {
    if (!_settingsBootstrapPromise) {
        _settingsBootstrapPromise = (async () => {
            try {
                const result = await safeStorageGet(SETTINGS_BOOTSTRAP_KEYS);
                if (!_storageModifiedKeys.has('targetLanguage') &&
                    typeof result.targetLanguage === 'string' &&
                    result.targetLanguage.length > 0) {
                    targetLanguage = result.targetLanguage;
                }
                if (!_storageModifiedKeys.has('dualSubEnabled') && typeof result.dualSubEnabled === 'boolean') {
                    dualSubEnabled = result.dualSubEnabled;
                }
                if (!_storageModifiedKeys.has('autoPauseEnabled') && typeof result.autoPauseEnabled === 'boolean') {
                    autoPauseEnabled = result.autoPauseEnabled;
                }
                if (!_storageModifiedKeys.has('extensionEnabled') && typeof result.extensionEnabled === 'boolean') {
                    extensionEnabled = result.extensionEnabled;
                }
                if (!_storageModifiedKeys.has('playbackSpeed') && typeof result.playbackSpeed === 'number') {
                    playbackSpeed = result.playbackSpeed;
                }
                if (!_storageModifiedKeys.has('translationProvider') &&
                    typeof result.translationProvider === 'string' &&
                    result.translationProvider.length > 0) {
                    translationProvider = result.translationProvider;
                }
                if (!_storageModifiedKeys.has('subtitleFontSize') &&
                    typeof result.subtitleFontSize === 'string' &&
                    result.subtitleFontSize.length > 0) {
                    subtitleFontSize = result.subtitleFontSize;
                }
                applySubtitleFontSize();
                applyPlaybackSpeed();
                if (typeof ControlIntegration !== 'undefined') {
                    ControlIntegration.setTargetLanguage(targetLanguage);
                    ControlIntegration.updateState({ autoPauseEnabled });
                }
                // If a subtitle already rendered before dualSubEnabled finished loading from storage,
                // re-render it immediately so the translation line appears without waiting for the next cue.
                if (dualSubEnabled &&
                    shouldTranslate() &&
                    typeof getNativeSubtitlesWrapper === 'function' &&
                    typeof renderCurrentSubtitleImmediately === 'function') {
                    const nativeWrapper = getNativeSubtitlesWrapper();
                    const displayedWrapper = document.getElementById('displayed-subtitles-wrapper');
                    if (nativeWrapper && (!displayedWrapper || !displayedWrapper.querySelector('.translated-text-span'))) {
                        nativeWrapper.classList.add('dsc-original-hidden');
                        renderCurrentSubtitleImmediately(nativeWrapper);
                    }
                }
                const validationSeq = ++_providerValidationSeq;
                const hasValidProvider = await checkHasValidProvider();
                if (validationSeq === _providerValidationSeq && typeof ControlIntegration !== 'undefined') {
                    ControlIntegration.updateState({
                        showWarning: !hasValidProvider,
                        warningMessage: hasValidProvider ? '' : 'Translation provider not configured'
                    });
                }
            }
            catch (error) {
                console.warn('DualSubExtension: Settings bootstrap failed:', error);
                applySubtitleFontSize();
            }
        })();
    }
    return _settingsBootstrapPromise;
}
// Load all settings atomically on startup
startSettingsBootstrap();
chrome.storage.onChanged.addListener(async (changes, namespace) => {
    if (namespace !== 'sync') {
        return;
    }
    for (const key of Object.keys(changes)) {
        _storageModifiedKeys.add(key);
    }
    if (changes.subtitleFontSize) {
        const newSize = changes.subtitleFontSize.newValue;
        if (newSize && typeof newSize === 'string') {
            subtitleFontSize = newSize;
            applySubtitleFontSize();
        }
    }
    if (changes.extensionEnabled) {
        const newUserEnabled = changes.extensionEnabled.newValue !== false;
        if (typeof ControlIntegration !== 'undefined' &&
            typeof ControlIntegration.setUserExtensionEnabled === 'function') {
            ControlIntegration.setUserExtensionEnabled(newUserEnabled, { persist: false });
            extensionEnabled = ControlIntegration.getState().extensionEnabled;
        }
        else {
            extensionEnabled = newUserEnabled;
        }
    }
    if (changes.dualSubEnabled && typeof changes.dualSubEnabled.newValue === 'boolean') {
        const nextDualSub = changes.dualSubEnabled.newValue;
        if (nextDualSub !== dualSubEnabled) {
            dualSubEnabled = nextDualSub;
            ControlIntegration.updateState({ dualSubEnabled: nextDualSub });
            document.dispatchEvent(new CustomEvent('dscDualSubToggle', {
                detail: { enabled: nextDualSub }
            }));
        }
    }
    if (changes.autoPauseEnabled && typeof changes.autoPauseEnabled.newValue === 'boolean') {
        const nextAutoPause = changes.autoPauseEnabled.newValue;
        if (nextAutoPause !== autoPauseEnabled) {
            autoPauseEnabled = nextAutoPause;
            ControlIntegration.updateState({ autoPauseEnabled: nextAutoPause });
            document.dispatchEvent(new CustomEvent('dscAutoPauseToggle', {
                detail: { enabled: nextAutoPause }
            }));
        }
    }
    if (changes.playbackSpeed && typeof changes.playbackSpeed.newValue === 'number') {
        const nextSpeed = changes.playbackSpeed.newValue;
        if (nextSpeed !== playbackSpeed) {
            playbackSpeed = nextSpeed;
            applyPlaybackSpeed();
            ControlIntegration.updateState({ playbackSpeed: nextSpeed });
        }
    }
    if (changes.targetLanguage) {
        const newTargetLanguage = changes.targetLanguage.newValue || DEFAULT_TARGET_LANGUAGE;
        const previousTargetLanguage = targetLanguage;
        targetLanguage = newTargetLanguage;
        ControlIntegration.setTargetLanguage(newTargetLanguage);
        if (previousTargetLanguage !== newTargetLanguage) {
            document.dispatchEvent(new CustomEvent('dscTargetLanguageChanged', {
                detail: { targetLanguage: newTargetLanguage }
            }));
        }
    }
    if (changes.translationProvider ||
        changes.googleCloudApiKey ||
        changes.deeplApiKey ||
        changes.claudeApiKey ||
        changes.geminiApiKey ||
        changes.grokApiKey ||
        changes.kimiApiKey) {
        if (changes.translationProvider) {
            const nextProvider = changes.translationProvider.newValue;
            translationProvider = typeof nextProvider === 'string' && nextProvider ? nextProvider : 'google';
        }
        const validationSeq = ++_providerValidationSeq;
        const hasValidProvider = await checkHasValidProvider();
        if (validationSeq === _providerValidationSeq) {
            ControlIntegration.updateState({
                showWarning: !hasValidProvider,
                warningMessage: hasValidProvider ? '' : 'Translation provider not configured'
            });
        }
    }
});
