// ==================================
// TRANSLATION API
// ==================================
const TRANSLATION_MAX_RETRIES = 3;
const TRANSLATION_RETRY_DELAY_MS = 1000;

function isServiceWorkerRecoverableError(errorMsg) {
    return errorMsg.includes('message channel closed') ||
        errorMsg.includes('Receiving end does not exist');
}

async function sendTranslationMessageWithRetry(action, data, errorContext) {
    for (let attempt = 0; attempt < TRANSLATION_MAX_RETRIES; attempt++) {
        try {
            const response = await safeSendMessage({ action, data });
            if (response === null) {
                if (!isExtensionContextValid()) {
                    return [false, 'Extension context invalidated'];
                }
                if (attempt < TRANSLATION_MAX_RETRIES - 1) {
                    console.warn(`YleDualSubExtension: Service worker not responding, retrying in ${TRANSLATION_RETRY_DELAY_MS}ms (attempt ${attempt + 1}/${TRANSLATION_MAX_RETRIES})`);
                    await sleep(TRANSLATION_RETRY_DELAY_MS);
                    continue;
                }
                return [false, 'Service worker did not respond'];
            }
            return response;
        }
        catch (error) {
            const errorMsg = error.message || String(error);
            if (isServiceWorkerRecoverableError(errorMsg) && attempt < TRANSLATION_MAX_RETRIES - 1) {
                console.warn(`YleDualSubExtension: Service worker error, retrying in ${TRANSLATION_RETRY_DELAY_MS}ms (attempt ${attempt + 1}/${TRANSLATION_MAX_RETRIES}):`, errorMsg);
                await sleep(TRANSLATION_RETRY_DELAY_MS);
                continue;
            }
            console.error(`YleDualSubExtension: Error sending ${errorContext}:`, error);
            return [false, errorMsg];
        }
    }
    return [false, 'Translation failed after retries'];
}

/**
 * Fetch batch translation with context from background script
 * @param {Array<string>} texts - Texts to translate
 * @param {string} [overrideTargetLanguage] - Explicit target language snapshot
 * @returns {Promise<[true, Array<string>]|[false, string]>}
 */
async function fetchBatchTranslation(texts, overrideTargetLanguage = targetLanguage) {
    return sendTranslationMessageWithRetry(
        'fetchBatchTranslation',
        { texts, targetLanguage: overrideTargetLanguage, isContextual: true },
        'batch translation request'
    );
}

/**
 * Fetch single word translation with subtitle context from background script
 * @param {Object} data
 * @returns {Promise<[true, string]|[false, string]>}
 */
async function fetchWordTranslationWithContext(data) {
    return sendTranslationMessageWithRetry(
        'translateWordWithContext',
        data,
        'word translation request'
    );
}
