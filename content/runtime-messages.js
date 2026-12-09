// ==================================
// RUNTIME MESSAGE HANDLERS
// ==================================
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    switch (message.action) {
        case 'clearSubtitleMemoryCache': {
            clearSubtitleTranslationState();
            sendResponse({ success: true });
            return false;
        }
        case 'clearWordMemoryCache': {
            wordTranslationCache.clear();
            sendResponse({ success: true });
            return false;
        }
        case 'clearSubtitleCache': {
            // Clear in-memory subtitle cache immediately (advances session generation).
            clearSubtitleTranslationState();
            // Clear persistent subtitle cache from IndexedDB.
            (async () => {
                try {
                    const db = await getDatabase();
                    const count = await clearAllSubtitles(db);
                    sendResponse({ success: true, count });
                }
                catch (e) {
                    console.error('DualSubExtension: Error clearing subtitle cache:', e);
                    sendResponse({ success: false, count: 0 });
                }
            })();
            return true;
        }
        case 'getSubtitleCacheCount': {
            (async () => {
                try {
                    const db = await getDatabase();
                    const count = await countObjectStoreEntries(db, SUBTITLE_CACHE_OBJECT_STORE);
                    sendResponse({ success: true, count });
                }
                catch (e) {
                    console.error('DualSubExtension: Error counting subtitle cache:', e);
                    sendResponse({ success: false, count: 0 });
                }
            })();
            return true;
        }
        case 'getWordCacheCount': {
            (async () => {
                try {
                    const db = await getDatabase();
                    const count = await countObjectStoreEntries(db, WORD_TRANSLATION_OBJECT_STORE);
                    sendResponse({ success: true, count });
                }
                catch (e) {
                    console.error('DualSubExtension: Error counting word cache:', e);
                    sendResponse({ success: false, count: 0 });
                }
            })();
            return true;
        }
        case 'clearWordCache': {
            wordTranslationCache.clear();
            (async () => {
                try {
                    const db = await getDatabase();
                    const count = await clearAllWordTranslations(db);
                    sendResponse({ success: true, count });
                }
                catch (e) {
                    console.error('DualSubExtension: Error clearing word cache:', e);
                    sendResponse({ success: false, count: 0 });
                }
            })();
            return true;
        }
        default:
            return false;
    }
});
