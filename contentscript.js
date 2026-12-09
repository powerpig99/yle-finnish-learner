// ==================================
// YLE AREENA EXTENSION
// ==================================
// ==================================
// SECTION 1: STATE & INITIALIZATION
// ==================================
/** @typedef {{status: 'pending'|'success'|'failed', text?: string, error?: string, nextRetryAt?: number, updatedAt: number}} SubtitleStateEntry */
/** @type {Map<string, SubtitleStateEntry>}
 * Shared subtitle translation state map keyed by normalized subtitle text.
 */
const subtitleState = new Map();
/**
 *
 * @param {string} rawSubtitleFinnishText
 * @returns {string}
 */
function toTranslationKey(rawSubtitleFinnishText) {
    return rawSubtitleFinnishText.replace(/\n/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}
// ==================================
// UNIFIED CONTROL PANEL
// ==================================
/**
 * Initialize the unified control panel for the current platform
 * @returns {Promise<void>}
 */
// Flag to prevent concurrent initialization
let _unifiedPanelInitializing = false;
async function initializeUnifiedControlPanel() {
    // Check if already initialized OR currently initializing (prevent race condition)
    const isActuallyInitialized = ControlIntegration.isInitialized();
    if (isActuallyInitialized) {
        return;
    }
    if (_unifiedPanelInitializing) {
        return;
    }
    // Mark as initializing to prevent concurrent calls
    _unifiedPanelInitializing = true;
    try {
        await startSettingsBootstrap();
        // Check initial captions state (YLE requires manual captions enable)
        const video = document.querySelector('video');
        const captionsEnabled = video
            ? Array.from(video.textTracks).some(t => t.mode !== 'disabled' && t.kind !== 'metadata' && t.kind !== 'chapters')
            : (fullSubtitles.length > 0 || !!detectedSourceLanguage);
        // Use detected source language if available, otherwise don't override
        const initOptions = {
            dualSubEnabled: dualSubEnabled,
            autoPauseEnabled: autoPauseEnabled,
            playbackSpeed: playbackSpeed,
            captionsEnabled: captionsEnabled
        };
        if (detectedSourceLanguage) {
            initOptions.sourceLanguage = detectedSourceLanguage;
        }
        const panel = await ControlIntegration.init(initOptions);
        if (panel) {
            // Sync any already-loaded subtitles (YLE loads subtitles before panel init)
            if (fullSubtitles.length > 0) {
                ControlIntegration.setSubtitles(fullSubtitles);
            }
            // After init, show overlay if conditions are met (CC on + extension on)
            const state = ControlIntegration.getState();
            // Update global variable from loaded state
            extensionEnabled = state.extensionEnabled;
            dualSubEnabled = state.dualSubEnabled;
            autoPauseEnabled = state.autoPauseEnabled;
            playbackSpeed = state.playbackSpeed;
            if (state.extensionEnabled) {
                const displayedSubtitlesWrapper = document.getElementById('displayed-subtitles-wrapper');
                if (displayedSubtitlesWrapper) {
                    displayedSubtitlesWrapper.style.display = 'flex';
                }
            }
        }
        else {
            console.warn('DualSubExtension: Unified control panel init returned null');
        }
    }
    catch (error) {
        console.error('DualSubExtension: Error initializing unified control panel:', error);
    }
    finally {
        // Always release the init lock so future remount attempts can proceed.
        _unifiedPanelInitializing = false;
    }
}
// ==================================
// END UNIFIED CONTROL PANEL FLAG
// ==================================
/** @type {Array<{startTime: number, endTime: number, text: string}>}
 * Array of full subtitle data with start/end times
 * Used for skip/repeat subtitle features
 */
const fullSubtitles = [];
/**
 * @type {string | null}
 * Memory cached current movie name
 */
let currentMovieName = null;
/**
 * @type {IDBDatabase | null}
 * Memory cached current database connection to write data to Index DB
 */
let globalDatabaseInstance = null;
/** @type {Promise<IDBDatabase> | null} */
let _databaseReadyPromise = null;
const SUBTITLE_CACHE_HYGIENE_MIGRATION_KEY = 'subtitleCacheHygieneMigrationV1';

async function runOneTimeSubtitleCacheHygiene(db) {
    try {
        const storageArea = chrome?.storage?.local;
        if (!storageArea) {
            return;
        }
        const migrationState = await storageArea.get([SUBTITLE_CACHE_HYGIENE_MIGRATION_KEY]);
        if (migrationState?.[SUBTITLE_CACHE_HYGIENE_MIGRATION_KEY]) {
            return;
        }
        const clearedCount = await clearAllSubtitles(db);
        clearSubtitleTranslationState();
        await storageArea.set({ [SUBTITLE_CACHE_HYGIENE_MIGRATION_KEY]: true });
        console.info(`YleDualSubExtension: One-time subtitle cache hygiene completed. Cleared ${clearedCount} entries.`);
    }
    catch (error) {
        console.warn("YleDualSubExtension: One-time subtitle cache hygiene failed:", error);
    }
}

/**
 * Single authoritative IndexedDB opener for the content script.
 * Ensures one shared connection and guarantees one-time cache hygiene completes
 * before any read/write uses the database.
 * @returns {Promise<IDBDatabase>}
 */
function getDatabase() {
    if (globalDatabaseInstance) {
        return Promise.resolve(globalDatabaseInstance);
    }
    if (!_databaseReadyPromise) {
        _databaseReadyPromise = openDatabase().then(async (db) => {
            db.onclose = () => {
                if (globalDatabaseInstance === db) {
                    globalDatabaseInstance = null;
                    _databaseReadyPromise = null;
                }
            };
            const prevVersionChange = db.onversionchange;
            db.onversionchange = (event) => {
                if (globalDatabaseInstance === db) {
                    globalDatabaseInstance = null;
                    _databaseReadyPromise = null;
                }
                if (typeof prevVersionChange === 'function') {
                    prevVersionChange(event);
                }
                else {
                    db.close();
                }
            };
            await runOneTimeSubtitleCacheHygiene(db);
            globalDatabaseInstance = db;
            cleanupOldMovieData(db).catch(error => {
                console.error("YleDualSubExtension: Error when cleaning old movie data: ", error);
            });
            return db;
        }).catch((error) => {
            _databaseReadyPromise = null;
            console.error("YleDualSubExtension: Failed to establish connection to IndexedDB: ", error);
            throw error;
        });
    }
    return _databaseReadyPromise;
}

getDatabase().catch(() => {});
// ==================================
// END SECTION
// ==================================
// ==================================
// SECTION 2: TRANSLATION QUEUE
// ==================================
/**
 * Show batch translation loading indicator
 */
function showBatchTranslationIndicator() {
    let indicator = document.getElementById('batch-translation-indicator');
    if (!indicator) {
        indicator = document.createElement('div');
        indicator.id = 'batch-translation-indicator';
        indicator.style.cssText = `
      position: fixed;
      top: 20px;
      right: 20px;
      background: rgba(0, 0, 0, 0.85);
      color: white;
      padding: 16px 24px;
      border-radius: 8px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 14px;
      z-index: 999999;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
      display: flex;
      align-items: center;
      gap: 12px;
    `;
        indicator.innerHTML = `
      <div style="width: 20px; height: 20px; border: 2px solid #fff; border-top-color: transparent; border-radius: 50%; animation: spin 1s linear infinite;"></div>
      <div>
        <div style="font-weight: 600;">Pre-translating subtitles...</div>
        <div id="batch-progress-text" style="font-size: 12px; opacity: 0.8; margin-top: 4px;">0 / 0</div>
      </div>
    `;
        // Add spinner animation
        const style = document.createElement('style');
        style.textContent = `@keyframes spin { to { transform: rotate(360deg); } }`;
        document.head.appendChild(style);
        document.body.appendChild(indicator);
    }
    indicator.style.display = 'flex';
    updateBatchTranslationIndicator();
}
/**
 * Update batch translation progress indicator
 */
function updateBatchTranslationIndicator() {
    const progressText = document.getElementById('batch-progress-text');
    if (progressText) {
        progressText.textContent = `${batchTranslationProgress.current} / ${batchTranslationProgress.total} subtitles`;
    }
}
/**
 * Hide batch translation loading indicator
 */
function hideBatchTranslationIndicator() {
    const indicator = document.getElementById('batch-translation-indicator');
    if (indicator) {
        indicator.style.display = 'none';
    }
}
// ==================================
// END SECTION
// ==================================
// ==================================
// SECTION 3: UI MANIPULATION UTILS
// ==================================
// ==================================
// SECTION 3.5: POPUP DICTIONARY
// ==================================
// ==================================
// SECTION 3.55: MOUSE ACTIVITY TRACKING
// ==================================
/**
 * Add Dual Sub extension section to the video player's bottom control bar
 * next to the volume control.
 * @returns {Promise<void>}
 */
async function addDualSubExtensionSection() {
    await initializeUnifiedControlPanel();
}
/**
 * Get video title once the video player is loaded
 * @returns {string | null}
 */
function getVideoTitle() {
    const titleElement = document.querySelector('[class*="VideoTitle__Titles"]');
    if (titleElement) {
        const texts = Array.from(titleElement.querySelectorAll('span'))
            .map(span => (span.textContent || '').trim())
            .filter(text => text.length > 0);
        if (texts.length > 0) {
            return texts.join(" | ");
        }
    }
    const fallbackTitle = (document.title || '').trim();
    return fallbackTitle || null;
}
// ==================================
// END SECTION
// ==================================
// =========================================
// MAIN SECTION: OBSERVERS & EVENT LISTENERS
// =========================================
let _activeMovieCacheLoad = { generation: -1, promise: Promise.resolve() };

async function waitForActiveMovieCacheLoad(expectedGeneration) {
    if (_activeMovieCacheLoad.generation === expectedGeneration) {
        try {
            await _activeMovieCacheLoad.promise;
        }
        catch {
            // Cache read failure should never block live translation.
        }
    }
}

/**
 * This function acts as a handler when new movie is played.
 * It will load that movie's subtitle from database and update metadata.
 * @param {string} [movieName] - Optional movie name. If not provided, will try to get from YLE page.
 * @returns {Promise<void>}
 */
async function loadMovieCacheAndUpdateMetadata(movieName) {
    // Use provided movie name or try to get from YLE page.
    const nextMovieName = movieName || getVideoTitle();
    if (!nextMovieName) {
        return;
    }
    const expectedGeneration = typeof getCurrentTranslationSessionGeneration === 'function'
        ? getCurrentTranslationSessionGeneration()
        : null;
    const loadPromise = (async () => {
        if (typeof startSettingsBootstrap === 'function') {
            await startSettingsBootstrap();
        }
        if (typeof expectedGeneration === 'number' &&
            typeof isCurrentTranslationSessionGeneration === 'function' &&
            !isCurrentTranslationSessionGeneration(expectedGeneration)) {
            return;
        }
        const expectedTargetLanguage = targetLanguage;
        currentMovieName = nextMovieName;
        const db = typeof getDatabase === 'function'
            ? await getDatabase()
            : await openDatabase();
        const subtitleRecords = await loadSubtitlesByMovieName(db, nextMovieName, expectedTargetLanguage);
        if (typeof expectedGeneration === 'number' &&
            typeof isCurrentTranslationSessionGeneration === 'function' &&
            !isCurrentTranslationSessionGeneration(expectedGeneration)) {
            return;
        }
        if (targetLanguage !== expectedTargetLanguage) {
            return;
        }
        for (const subtitleRecord of subtitleRecords) {
            const originalText = String(subtitleRecord.originalText || '').trim().replace(/\n/g, ' ');
            if (!originalText) {
                continue;
            }
            const key = toTranslationKey(originalText);
            const translatedText = String(subtitleRecord.translatedText || '').trim().replace(/\n/g, ' ');
            const hasTranslatableContent = hasTranslatableSubtitleContent(originalText);
            if (hasTranslatableContent && toTranslationKey(translatedText) === toTranslationKey(originalText)) {
                continue;
            }
            const resolvedText = hasTranslatableContent
                ? translatedText
                : originalText;
            if (!resolvedText) {
                continue;
            }
            subtitleState.set(key, {
                status: 'success',
                text: resolvedText,
                generation: expectedGeneration,
                updatedAt: Date.now(),
            });
            if (typeof dispatchTranslationStateChanged === 'function') {
                dispatchTranslationStateChanged(key);
            }
        }
        const lastAccessedDays = Math.floor(Date.now() / (1000 * 60 * 60 * 24));
        await upsertMovieMetadata(db, nextMovieName, lastAccessedDays);
    })();
    if (typeof expectedGeneration === 'number' && typeof _activeMovieCacheLoad !== 'undefined') {
        _activeMovieCacheLoad = { generation: expectedGeneration, promise: loadPromise };
    }
    return loadPromise;
}
// Listen for batch translation events from yle-injected.js
document.addEventListener("sendBatchTranslationEvent", (e) => {
    /**
     * Handle batch translation of all subtitles with context
     * This is triggered when a VTT file is loaded on YLE Areena
     */
    const { subtitles } = e.detail;
    if (!subtitles || subtitles.length === 0) {
        return;
    }
    // Start batch translation in the background
    handleBatchTranslation(subtitles).catch((error) => {
        console.error("DualSubExtension: Error in batch translation:", error);
    });
});
// Single authoritative startup bootstrap (runs after all content modules and listeners are loaded).
function bootstrapContentScript() {
    startSettingsBootstrap();
    if (typeof bootstrapSubtitleDomIfReady === 'function') {
        bootstrapSubtitleDomIfReady();
    }
    if (document.querySelector('[class^="BottomControlBar__LeftControls"]')) {
        addDualSubExtensionSection().catch((error) => {
            console.error("YleDualSubExtension: Error adding dual sub extension section:", error);
        });
    }
    // Signal MAIN-world VTT interceptor to flush any batches captured before document_end.
    document.dispatchEvent(new CustomEvent('dscContentReady'));
}
bootstrapContentScript();
// ==================================
// END UNIFIED CONTROL PANEL SECTION
// ==================================
