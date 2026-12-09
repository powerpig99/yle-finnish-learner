importScripts('utils.js');
const DEFAULT_PROVIDER_CONFIG = Object.freeze({
    provider: 'google',
    apiKey: '',
    geminiModel: 'gemini-2.5-flash-lite',
    grokModel: 'grok-4-1-fast-non-reasoning-latest',
});
let currentProvider = DEFAULT_PROVIDER_CONFIG;
let providerConfigVersion = 0;
let providerConfigPromise = null;
const KIMI_API_URL = 'https://api.kimi.com/coding/v1/messages';
const KIMI_MODEL = 'kimi-coding/k2p5';
const GEMINI_MODEL_25_FLASH_LITE = 'gemini-2.5-flash-lite';
const GEMINI_MODEL_31_FLASH_LITE_PREVIEW = 'gemini-3.1-flash-lite-preview';
const DEFAULT_GEMINI_MODEL = GEMINI_MODEL_25_FLASH_LITE;
const DEFAULT_GROK_MODEL = 'grok-4-1-fast-non-reasoning-latest';
const PROVIDER_FETCH_TIMEOUT_MS = 30000;
const SUPPORTED_GEMINI_MODELS = new Set([
    GEMINI_MODEL_25_FLASH_LITE,
    GEMINI_MODEL_31_FLASH_LITE_PREVIEW
]);
const PROVIDER_STORAGE_KEYS = [
    'translationProvider',
    'googleCloudApiKey',
    'deeplApiKey',
    'claudeApiKey',
    'geminiApiKey',
    'geminiModel',
    'grokModel',
    'grokApiKey',
    'kimiApiKey'
];
function normalizeGeminiModel(model) {
    return SUPPORTED_GEMINI_MODELS.has(model) ? model : DEFAULT_GEMINI_MODEL;
}
function normalizeGrokModel(model) {
    if (typeof model !== 'string') {
        return DEFAULT_GROK_MODEL;
    }
    const normalizedModel = model.trim();
    return normalizedModel || DEFAULT_GROK_MODEL;
}
async function loadProviderConfig() {
    const loadVersion = ++providerConfigVersion;
    const loadPromise = (async () => {
        try {
            const result = await chrome.storage.sync.get(PROVIDER_STORAGE_KEYS);
            const provider = (typeof result.translationProvider === 'string' && result.translationProvider.trim())
                ? result.translationProvider.trim()
                : 'google';
            /**
             * Provider-specific API key lookup.
             * Keep provider->key mapping in sync with:
             * - utils.js (PROVIDER_API_KEY_FIELDS)
             * - content/settings.js (checkHasValidProvider keyMap)
             * - extension-options-page/options.js (state.apiKeys)
             */
            const apiKeyMap = {
                googleCloud: result.googleCloudApiKey,
                deepl: result.deeplApiKey,
                claude: result.claudeApiKey,
                gemini: result.geminiApiKey,
                grok: result.grokApiKey,
                kimi: result.kimiApiKey,
            };
            const snapshot = Object.freeze({
                provider,
                apiKey: typeof apiKeyMap[provider] === 'string' ? apiKeyMap[provider] : '',
                geminiModel: normalizeGeminiModel(result.geminiModel),
                grokModel: normalizeGrokModel(result.grokModel),
            });
            if (loadVersion === providerConfigVersion) {
                currentProvider = snapshot;
            }
            return currentProvider;
        }
        catch (error) {
            console.error('YleDualSubExtension: Error loading provider config:', error);
            return currentProvider;
        }
    })();
    providerConfigPromise = loadPromise;
    return loadPromise;
}
async function ensureProviderConfigLoaded(configOverride = null) {
    if (configOverride) {
        return configOverride;
    }
    if (!providerConfigPromise) {
        return loadProviderConfig();
    }
    await providerConfigPromise;
    return currentProvider;
}
// Eagerly warm provider config on service worker startup
loadProviderConfig();
// Listen for storage changes
chrome.storage.onChanged.addListener((changes, namespace) => {
    if (namespace === 'sync') {
        if (PROVIDER_STORAGE_KEYS.some(key => changes[key])) {
            providerConfigPromise = null;
            loadProviderConfig();
        }
    }
});
// ==================================
// MESSAGE HANDLING
// ==================================
chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
    if (request.action === 'fetchBatchTranslation') {
        const { texts, targetLanguage, isContextual } = request.data;
        translateBatchWithContext(texts, targetLanguage, isContextual)
            .then(sendResponse)
            .catch((error) => sendResponse([false, error.message || String(error)]));
        return true;
    }
    if (request.action === 'translateWordWithContext') {
        const { word, context, targetLanguage, langName, sourceLanguage } = request.data;
        translateWordWithContext(word, context, targetLanguage, langName, sourceLanguage)
            .then(sendResponse)
            .catch((error) => sendResponse([false, error.message || String(error)]));
        return true;
    }
    if (request.action === 'openOptionsPage') {
        chrome.runtime.openOptionsPage();
        sendResponse({ success: true });
        return false;
    }
    if (request.action === 'clearWordCache') {
        clearWordTranslationCache()
            .then(result => sendResponse({ success: true, ...result }))
            .catch(error => sendResponse({ success: false, error: error.message }));
        return true;
    }
    if (request.action === 'clearSubtitleCaches') {
        clearSubtitleCachesInTabs()
            .then(result => sendResponse({ success: true, ...result }))
            .catch(error => sendResponse({ success: false, error: error.message }));
        return true;
    }
    if (request.action === 'getCacheCounts') {
        getCacheCounts()
            .then(result => sendResponse({ success: true, ...result }))
            .catch(error => sendResponse({ success: false, error: error.message }));
        return true;
    }
    if (request.action === 'downloadBlob') {
        // Handle download via chrome.downloads API to avoid page focus issues
        const { dataUrl, filename } = request.data;
        downloadBlobViaAPI(dataUrl, filename)
            .then(() => sendResponse({ success: true }))
            .catch(error => sendResponse({ success: false, error: error.message }));
        return true;
    }
    return false;
});
/**
 * Download a blob via chrome.downloads API
 * This runs in the background context, avoiding any page focus events
 * @param {string} dataUrl - Data URL or Blob URL of the file
 * @param {string} filename - Suggested filename for the download
 * @returns {Promise<void>}
 */
async function downloadBlobViaAPI(dataUrl, filename) {
    return new Promise((resolve, reject) => {
        chrome.downloads.download({
            url: dataUrl,
            filename: filename,
            saveAs: false // Save directly without prompt to avoid focus issues
        }, (downloadId) => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
            }
            else {
                resolve();
            }
        });
    });
}

const YLE_TAB_URL_PATTERN = 'https://areena.yle.fi/*';

async function queryYleTabs() {
    const tabs = await chrome.tabs.query({ url: [YLE_TAB_URL_PATTERN] });
    return tabs.filter((tab) => typeof tab.id === 'number');
}

async function queryFirstResponsiveYleTab(tabs, action) {
    for (const tab of tabs) {
        try {
            const response = await chrome.tabs.sendMessage(tab.id, { action });
            if (response && response.success) {
                return { tabId: tab.id, response };
            }
        }
        catch {
            // Try next YLE tab if this one has no live content script
        }
    }
    return null;
}

async function clearOriginCacheViaSingleYleTab(clearDbAction, clearMemoryAction, onError = null) {
    try {
        const tabs = await queryYleTabs();
        if (tabs.length === 0) {
            return { count: 0, noYleTabOpen: true };
        }
        // Clear shared origin IndexedDB in exactly one responsive tab to avoid concurrent IDB clear races.
        const primaryResult = await queryFirstResponsiveYleTab(tabs, clearDbAction);
        if (!primaryResult) {
            return { count: 0, noYleTabOpen: true };
        }
        // Invalidate in-memory caches in all other open YLE tabs without touching IndexedDB again.
        const siblingTabs = tabs.filter((tab) => tab.id !== primaryResult.tabId);
        await Promise.all(
            siblingTabs.map((tab) => chrome.tabs.sendMessage(tab.id, { action: clearMemoryAction }).catch(() => {}))
        );
        return { count: primaryResult.response.count || 0, noYleTabOpen: false };
    }
    catch (error) {
        if (onError) {
            onError(error);
        }
        return { count: 0, noYleTabOpen: false };
    }
}

/**
 * Clear all word translations from IndexedDB cache via a single content script,
 * then clear in-memory word caches in all sibling YLE tabs.
 * @returns {Promise<{count: number, noYleTabOpen: boolean}>}
 */
async function clearWordTranslationCache() {
    return clearOriginCacheViaSingleYleTab(
        'clearWordCache',
        'clearWordMemoryCache',
        (error) => console.error('YleDualSubExtension: Failed to clear word cache:', error)
    );
}
/**
 * Get all cache counts from one responsive YLE tab (origin-shared IndexedDB).
 * @returns {Promise<{wordCount: number, subtitleCount: number, noYleTabOpen: boolean}>}
 */
async function getCacheCounts() {
    try {
        const tabs = await queryYleTabs();
        if (tabs.length === 0) {
            return { wordCount: 0, subtitleCount: 0, noYleTabOpen: true };
        }
        const [wordResult, subtitleResult] = await Promise.all([
            queryFirstResponsiveYleTab(tabs, 'getWordCacheCount'),
            queryFirstResponsiveYleTab(tabs, 'getSubtitleCacheCount')
        ]);
        if (!wordResult && !subtitleResult) {
            return { wordCount: 0, subtitleCount: 0, noYleTabOpen: true };
        }
        return {
            wordCount: wordResult?.response?.count || 0,
            subtitleCount: subtitleResult?.response?.count || 0,
            noYleTabOpen: false
        };
    }
    catch (error) {
        console.warn('YleDualSubExtension: Error getting cache counts:', error);
        return { wordCount: 0, subtitleCount: 0, noYleTabOpen: false };
    }
}
/**
 * Clear subtitle cache in IndexedDB via one YLE tab, then clear in-memory state in all sibling tabs.
 * @returns {Promise<{count: number, noYleTabOpen: boolean}>}
 */
async function clearSubtitleCachesInTabs() {
    return clearOriginCacheViaSingleYleTab(
        'clearSubtitleCache',
        'clearSubtitleMemoryCache',
        (error) => console.warn('YleDualSubExtension: Error clearing subtitle caches:', error)
    );
}
// ==================================
// TRANSLATION ROUTER
// ==================================
function calculateBackoffDelay(attempt) {
    // Start with 1 second and double each time: 1s, 2s, 4s
    const exponentialDelay = 1000 * Math.pow(2, attempt);
    const jitter = Math.random() * 500;
    return exponentialDelay + jitter;
}
function isRetryableTranslationError(errorMsg) {
    if (typeof errorMsg !== 'string') {
        return false;
    }
    const normalizedError = errorMsg.toLowerCase();
    return normalizedError.includes('rate limit') ||
        normalizedError.includes('429') ||
        normalizedError.includes('500') ||
        normalizedError.includes('502') ||
        normalizedError.includes('503') ||
        normalizedError.includes('504') ||
        normalizedError.includes('529') ||
        normalizedError.includes('server error') ||
        normalizedError.includes('overloaded') ||
        normalizedError.includes('failed to fetch') ||
        normalizedError.includes('timed out') ||
        normalizedError.includes('aborted');
}
async function fetchProviderWithTimeout(url, options = {}, timeoutMs = PROVIDER_FETCH_TIMEOUT_MS) {
    if (typeof fetchWithTimeout === 'function') {
        return fetchWithTimeout(url, options, timeoutMs);
    }
    if (typeof AbortController === 'undefined' || !(timeoutMs > 0)) {
        return fetch(url, options);
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    }
    finally {
        clearTimeout(timeoutId);
    }
}
/**
 * Main translation function with error handling and retries
 * @param {string[]} texts - Texts to translate
 * @param {string} targetLanguage - Target language code
 * @param {Readonly<{provider: string, apiKey: string, geminiModel: string, grokModel: string}>|null} [config]
 * @returns {Promise<[true, string[]]|[false, string]>}
 */
async function translateTextsWithErrorHandling(texts, targetLanguage, config = null) {
    const providerConfig = await ensureProviderConfigLoaded(config);
    const MAX_RETRIES = 3;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        try {
            const result = await translateTexts(texts, targetLanguage, providerConfig);
            if (result[0]) {
                return result;
            }
            // Check if error is retryable
            const errorMsg = result[1];
            if (isRetryableTranslationError(errorMsg)) {
                if (attempt < MAX_RETRIES - 1) {
                    await sleep(calculateBackoffDelay(attempt));
                    continue;
                }
            }
            return result;
        }
        catch (error) {
            if (attempt < MAX_RETRIES - 1) {
                await sleep(calculateBackoffDelay(attempt));
                continue;
            }
            return [false, error.message || 'Translation failed'];
        }
    }
    return [false, 'Translation failed after retries'];
}
/**
 * Route translation to the appropriate provider
 * @param {string[]} texts - Texts to translate
 * @param {string} targetLanguage - Target language code
 * @param {Readonly<{provider: string, apiKey: string, geminiModel: string, grokModel: string}>|null} [config]
 * @returns {Promise<[true, string[]]|[false, string]>}
 */
async function translateTexts(texts, targetLanguage, config = null) {
    const providerConfig = await ensureProviderConfigLoaded(config);
    const provider = providerConfig.provider;
    switch (provider) {
        case 'google':
            return translateWithGoogle(texts, targetLanguage);
        case 'googleCloud':
            return translateWithGoogleCloud(texts, targetLanguage, providerConfig);
        case 'deepl':
            return translateWithDeepL(texts, targetLanguage, providerConfig);
        case 'claude':
            return translateWithClaude(texts, targetLanguage, providerConfig);
        case 'gemini':
            return translateWithGemini(texts, targetLanguage, providerConfig);
        case 'grok':
            return translateWithGrok(texts, targetLanguage, providerConfig);
        case 'kimi':
            return translateWithKimi(texts, targetLanguage, providerConfig);
        default:
            return translateWithGoogle(texts, targetLanguage);
    }
}
/**
 * Translate batch of subtitles with context awareness
 * Uses special prompts for AI providers to maintain narrative consistency
 * @param {string[]} texts - Texts to translate
 * @param {string} targetLanguage - Target language code
 * @param {boolean} isContextual - Whether to use contextual translation
 * @returns {Promise<[true, string[]]|[false, string]>}
 */
async function translateBatchWithContext(texts, targetLanguage, isContextual) {
    const providerConfig = await ensureProviderConfigLoaded();
    const provider = providerConfig.provider;
    // For standard translation APIs, use regular translation (they don't benefit from context prompts)
    if (provider === 'google' || provider === 'googleCloud' || provider === 'deepl') {
        return translateTextsWithErrorHandling(texts, targetLanguage, providerConfig);
    }
    // For AI providers, use contextual translation
    if (isContextual && (provider === 'claude' || provider === 'gemini' || provider === 'grok' || provider === 'kimi')) {
        return translateWithContextualAI(texts, targetLanguage, providerConfig);
    }
    // Fallback to regular translation
    return translateTextsWithErrorHandling(texts, targetLanguage, providerConfig);
}
function normalizeTranslatedLines(content, originals) {
    const translations = String(content || '')
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .slice(0, originals.length);
    while (translations.length < originals.length) {
        translations.push(null);
    }
    return translations;
}

function getWordSourceGuidance(sourceLanguage) {
    const normalizedSourceLanguage = typeof sourceLanguage === 'string'
        ? normalizeLanguageCode(sourceLanguage)
        : null;
    if (normalizedSourceLanguage === 'fi') {
        return 'Context may contain Finnish spoken language (puhekieli). Colloquial forms are intentional; translate the intended meaning.';
    }
    return 'Auto-detect source language from the word and context before translating.';
}

function appendProviderErrorDetail(baseMessage, detail) {
    if (typeof detail !== 'string' || !detail.trim()) {
        return baseMessage;
    }
    return `${baseMessage} - ${detail.trim()}`;
}

function mapAiProviderStatusError(provider, status, detail = '') {
    const withDetail = (message) => appendProviderErrorDetail(message, detail);

    if (provider === 'claude') {
        if (status === 401)
            return withDetail('Invalid Claude API key');
        if (status === 403)
            return withDetail('Claude access denied (key lacks permission or account restrictions)');
        if (status === 429)
            return withDetail('Claude rate limit exceeded');
        if (status >= 500)
            return withDetail(`Claude server error: ${status}`);
        return withDetail(`Claude error: ${status}`);
    }
    if (provider === 'gemini') {
        if (status === 400)
            return withDetail('Invalid Gemini API key');
        if (status === 403)
            return withDetail('Gemini access denied (key lacks permission or project restrictions)');
        if (status === 429)
            return withDetail('Gemini rate limit exceeded');
        if (status >= 500)
            return withDetail(`Gemini server error: ${status}`);
        return withDetail(`Gemini error: ${status}`);
    }
    if (provider === 'grok') {
        if (status === 401)
            return withDetail('Invalid Grok API key');
        if (status === 403)
            return withDetail('Grok access denied (check API key permissions and model access)');
        if (status === 429)
            return withDetail('Grok rate limit exceeded');
        if (status >= 500)
            return withDetail(`Grok server error: ${status}`);
        return withDetail(`Grok error: ${status}`);
    }
    return withDetail(`${provider} error: ${status}`);
}

async function requestAiProviderText(provider, prompt, maxTokens, config = null) {
    const providerConfig = await ensureProviderConfigLoaded(config);
    if (provider === 'kimi') {
        return requestKimiCompletion(prompt, maxTokens, providerConfig);
    }
    const apiKey = providerConfig.apiKey;
    if (!apiKey) {
        return [false, `${provider} API key not configured`];
    }
    try {
        let response;
        if (provider === 'claude') {
            response = await fetchProviderWithTimeout('https://api.anthropic.com/v1/messages', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-api-key': apiKey,
                    'anthropic-version': '2023-06-01',
                    'anthropic-dangerous-direct-browser-access': 'true'
                },
                body: JSON.stringify({
                    model: 'claude-haiku-4-5-20251001',
                    max_tokens: maxTokens,
                    messages: [{ role: 'user', content: prompt }]
                })
            });
            if (!response.ok) {
                const detail = await getResponseErrorDetail(response, 'Claude');
                return [false, mapAiProviderStatusError(provider, response.status, detail)];
            }
            const data = await response.json();
            return [true, data?.content?.[0]?.text || ''];
        }
        if (provider === 'gemini') {
            const geminiModel = normalizeGeminiModel(providerConfig.geminiModel);
            response = await fetchProviderWithTimeout(`https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': apiKey
                },
                body: JSON.stringify({
                    contents: [{ parts: [{ text: prompt }] }],
                    generationConfig: { temperature: 0.1, maxOutputTokens: maxTokens }
                })
            });
            if (!response.ok) {
                const detail = await getResponseErrorDetail(response, 'Gemini');
                return [false, mapAiProviderStatusError(provider, response.status, detail)];
            }
            const data = await response.json();
            return [true, data?.candidates?.[0]?.content?.parts?.[0]?.text || ''];
        }
        if (provider === 'grok') {
            const grokModel = normalizeGrokModel(providerConfig.grokModel);
            response = await fetchProviderWithTimeout('https://api.x.ai/v1/chat/completions', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey}`
                },
                body: JSON.stringify({
                    model: grokModel,
                    messages: [{ role: 'user', content: prompt }],
                    temperature: 0.1,
                    max_tokens: maxTokens
                })
            });
            if (!response.ok) {
                const detail = await getResponseErrorDetail(response, 'Grok');
                return [false, mapAiProviderStatusError(provider, response.status, detail)];
            }
            const data = await response.json();
            return [true, data?.choices?.[0]?.message?.content || ''];
        }
        return [false, 'Unsupported provider for contextual translation'];
    }
    catch (error) {
        if (error?.name === 'AbortError') {
            return [false, `${provider} translation timed out`];
        }
        return [false, `${provider} translation failed: ${error.message || String(error)}`];
    }
}

/**
 * Translate with contextual AI prompt for better subtitle translation
 * @param {string[]} texts - Texts to translate
 * @param {string} targetLanguage - Target language code
 * @param {string|Readonly<{provider: string, apiKey: string, geminiModel: string, grokModel: string}>} providerOrConfig
 * @returns {Promise<[true, string[]]|[false, string]>}
 */
async function translateWithContextualAI(texts, targetLanguage, providerOrConfig) {
    const providerConfig = typeof providerOrConfig === 'string'
        ? { ...(await ensureProviderConfigLoaded()), provider: providerOrConfig }
        : await ensureProviderConfigLoaded(providerOrConfig);
    const provider = providerConfig.provider;
    const langName = getLanguageName(targetLanguage);
    const contextualPrompt = `You are a subtitle translator. Translate each TV subtitle line into ${langName}.

RULES:
- The target language is ALWAYS ${langName}
- Auto-detect the source language internally for each line before translating
- If a line is already natural ${langName}, keep it in ${langName}
- NEVER translate a line away from ${langName}
- Colloquial/spoken forms are intentional - translate meaning naturally
- ALWAYS translate every line - NEVER refuse, comment, or explain
- NEVER output source-language names or language codes
- Every output line must be the translated subtitle text itself
- Return EXACTLY ${texts.length} lines, one per line
- NO numbering, NO commentary, just translations
- NO XML/HTML tags (for example: <query>...</query>)

${texts.join('\n')}`;
    const MAX_RETRIES = 3;
    let lastError = 'Translation failed after retries';
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        const [ok, content] = await requestAiProviderText(provider, contextualPrompt, 4096, providerConfig);
        if (ok) {
            return [true, normalizeTranslatedLines(content, texts)];
        }
        if (typeof content === 'string' && content) {
            lastError = content;
        }
        if (attempt < MAX_RETRIES - 1 && isRetryableTranslationError(content)) {
            await sleep(calculateBackoffDelay(attempt));
            continue;
        }
        break;
    }
    return [false, lastError];
}
// ==================================
// SINGLE WORD TRANSLATION WITH CONTEXT
// ==================================
/**
 * Translate a single word using LLM with subtitle context for better accuracy
 * @param {string} word - The word to translate
 * @param {string} context - The subtitle context (formatted string)
 * @param {string} targetLanguage - Target language code
 * @param {string} langName - Human-readable language name
 * @param {string|null} [sourceLanguage] - Optional detected source language code
 * @returns {Promise<[true, string]|[false, string]>}
 */
async function translateWordWithContext(word, context, targetLanguage, langName, sourceLanguage = null) {
    const providerConfig = await ensureProviderConfigLoaded();
    const provider = providerConfig.provider;
    // Standard translation APIs: use simple word translation (no context prompt support)
    if (provider === 'google' || provider === 'googleCloud' || provider === 'deepl') {
        const result = await translateTexts([word], targetLanguage, providerConfig);
        if (result[0] && Array.isArray(result[1])) {
            return [true, result[1][0]]; // Extract first translation from array
        }
        return result;
    }
    const resolvedLangName = langName || getLanguageName(targetLanguage);
    const sourceGuidance = getWordSourceGuidance(sourceLanguage);
    const contextualPrompt = `Translate the word "${word}" to ${resolvedLangName}. Context: "${context}"
${sourceGuidance}

RULES:
- ALWAYS translate - never refuse or comment on spelling/grammar
- Return ONLY the translation (1-5 words), nothing else
- Consider context for the best meaning`;
    const [ok, content] = await requestAiProviderText(provider, contextualPrompt, 100, providerConfig);
    if (!ok) {
        return [false, content];
    }
    return [true, String(content).trim()];
}
// ==================================
// GOOGLE TRANSLATE (FREE)
// ==================================
/**
 * Translate using Google Translate (free, no API key needed)
 * @param {string[]} texts - Texts to translate
 * @param {string} targetLanguage - Target language code
 * @returns {Promise<[true, string[]]|[false, string]>}
 */
async function translateWithGoogle(texts, targetLanguage) {
    try {
        // Convert language code to Google format
        const googleLang = convertToGoogleLangCode(targetLanguage);
        const translations = [];
        const FETCH_TIMEOUT = 8000; // 8 second timeout per request
        // Process sequentially with delays to avoid rate limiting
        for (let index = 0; index < texts.length; index++) {
            const text = texts[index];
            // Add delay between requests to avoid rate limiting (except for first request)
            if (index > 0) {
                await sleep(200); // 200ms delay between requests (increased from 150ms)
            }
            // Use sl=auto for auto-detection of source language (not hardcoded to Finnish)
            const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${googleLang}&dt=t&q=${encodeURIComponent(text)}`;
            try {
                const response = await fetchProviderWithTimeout(url, {}, FETCH_TIMEOUT);
                if (!response.ok) {
                    console.error(`YleDualSubExtension: Google Translate HTTP error for text ${index}:`, response.status);
                    // On error, push null to indicate failure (will be retried next time)
                    translations.push(null);
                    continue;
                }
                const data = await response.json();
                // Google returns nested arrays, extract translated text
                let translated = '';
                if (data && data[0]) {
                    for (const part of data[0]) {
                        if (part[0]) {
                            translated += part[0];
                        }
                    }
                }
                if (!translated) {
                    console.warn(`YleDualSubExtension: Google Translate returned empty for text ${index}:`, text.substring(0, 30));
                    // Empty response - push null to indicate failure (will be retried next time)
                    translations.push(null);
                    continue;
                }
                translations.push(translated);
            }
            catch (fetchError) {
                if (fetchError.name === 'AbortError') {
                    console.warn(`YleDualSubExtension: Google Translate timeout for text ${index}:`, text.substring(0, 30));
                }
                else {
                    console.error(`YleDualSubExtension: Google Translate fetch error for text ${index}:`, fetchError);
                }
                // On error, push null to indicate failure (will be retried next time)
                translations.push(null);
            }
        }
        return [true, translations];
    }
    catch (error) {
        console.error('YleDualSubExtension: Google Translate error:', error);
        return [false, 'Google Translate failed: ' + error.message];
    }
}
function convertToGoogleLangCode(langCode) {
    // Convert DeepL-style codes to Google codes
    const mapping = {
        'EN-US': 'en',
        'EN-GB': 'en',
        'ES-419': 'es',
        'NB': 'no',
        'PT-PT': 'pt',
        'PT-BR': 'pt',
        'ZH': 'zh-CN',
        'ZH-HANS': 'zh-CN', // Simplified Chinese
        'ZH-HANT': 'zh-TW', // Traditional Chinese
    };
    return mapping[langCode] || langCode.toLowerCase().split('-')[0];
}
/**
 * Shared response error-body extractor used by Google Cloud and Kimi providers.
 */
async function getResponseErrorDetail(response, providerLabel) {
    try {
        const text = await response.text();
        if (!text) {
            return '';
        }
        try {
            const data = JSON.parse(text);
            if (data?.error?.message) {
                return String(data.error.message);
            }
        }
        catch {
            // fall through to raw text
        }
        return text.trim();
    }
    catch (error) {
        console.warn(`YleDualSubExtension: Failed to read ${providerLabel} error detail:`, error);
        return '';
    }
}
// ==================================
// GOOGLE CLOUD TRANSLATION (PAID API)
// ==================================
/**
 * Translate using Google Cloud Translation Basic (v2) API
 * @param {string[]} texts - Texts to translate
 * @param {string} targetLanguage - Target language code
 * @returns {Promise<[true, string[]]|[false, string]>}
 */
async function translateWithGoogleCloud(texts, targetLanguage, config = null) {
    const providerConfig = await ensureProviderConfigLoaded(config);
    const apiKey = providerConfig.apiKey;
    if (!apiKey) {
        return [false, 'Google Cloud API key not configured. Please add your API key in settings.'];
    }
    const url = `https://translation.googleapis.com/language/translate/v2?key=${encodeURIComponent(apiKey)}`;
    try {
        const response = await fetchProviderWithTimeout(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                q: texts,
                target: convertToGoogleLangCode(targetLanguage),
                // Use plain text mode to avoid HTML entity escaping in subtitle output.
                format: 'text'
            })
        });
        if (!response.ok) {
            const status = response.status;
            const detail = await getResponseErrorDetail(response, 'Google Cloud');
            if (status === 403) {
                return [false, `Google Cloud access denied (invalid key, API disabled, billing disabled, or key restrictions)${detail ? `: ${detail}` : ''}`];
            }
            if (status === 429) {
                return [false, `Google Cloud rate limit exceeded${detail ? `: ${detail}` : ''}`];
            }
            if (status === 503) {
                return [false, `Google Cloud service unavailable (503)${detail ? ` - ${detail}` : ''}`];
            }
            if (status >= 500) {
                return [false, `Google Cloud server error: ${status}${detail ? ` - ${detail}` : ''}`];
            }
            return [false, `Google Cloud error: ${status}${detail ? ` - ${detail}` : ''}`];
        }
        const data = await response.json();
        const translations = data?.data?.translations;
        if (!Array.isArray(translations)) {
            return [false, 'Google Cloud error: malformed response'];
        }
        return [true, translations.map(item => item?.translatedText ?? null)];
    }
    catch (error) {
        console.error('YleDualSubExtension: Google Cloud error:', error);
        if (error?.name === 'AbortError') {
            return [false, 'Google Cloud translation timed out'];
        }
        return [false, 'Google Cloud translation failed: ' + (error.message || String(error))];
    }
}
// ==================================
// DEEPL TRANSLATION
// ==================================
/**
 * Translate using DeepL API
 * @param {string[]} texts - Texts to translate
 * @param {string} targetLanguage - Target language code
 * @param {Readonly<{provider: string, apiKey: string, geminiModel: string, grokModel: string}>|null} [config]
 * @returns {Promise<[true, string[]]|[false, string]>}
 */
async function translateWithDeepL(texts, targetLanguage, config = null) {
    const providerConfig = await ensureProviderConfigLoaded(config);
    const apiKey = providerConfig.apiKey;
    if (!apiKey) {
        return [false, 'DeepL API key not configured. Please add your API key in settings.'];
    }
    const url = 'https://api-free.deepl.com/v2/translate';
    try {
        const response = await fetchProviderWithTimeout(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `DeepL-Auth-Key ${apiKey}`
            },
            // Omit source_lang to let DeepL auto-detect (not hardcoded to Finnish)
            body: JSON.stringify({
                text: texts,
                target_lang: targetLanguage,
            })
        });
        if (!response.ok) {
            const status = response.status;
            if (status === 403)
                return [false, 'Invalid DeepL API key'];
            if (status === 456)
                return [false, 'DeepL quota exceeded'];
            if (status === 429)
                return [false, 'DeepL rate limit exceeded'];
            return [false, `DeepL error: ${status}`];
        }
        const data = await response.json();
        const translations = data.translations.map(t => t.text);
        return [true, translations];
    }
    catch (error) {
        console.error('YleDualSubExtension: DeepL error:', error);
        if (error?.name === 'AbortError') {
            return [false, 'DeepL translation timed out'];
        }
        return [false, 'DeepL translation failed: ' + error.message];
    }
}
// ==================================
// CLAUDE (ANTHROPIC) TRANSLATION
// ==================================
/**
 * Translate using Claude API
 * @param {string[]} texts - Texts to translate
 * @param {string} targetLanguage - Target language code
 * @param {Readonly<{provider: string, apiKey: string, geminiModel: string, grokModel: string}>|null} [config]
 * @returns {Promise<[true, string[]]|[false, string]>}
 */
async function translateWithClaude(texts, targetLanguage, config = null) {
    const langName = getLanguageName(targetLanguage);
    const prompt = `Translate the following texts to ${langName}. Auto-detect the source language. Return ONLY the translations, one per line, in the same order. No explanations or numbering.

${texts.join('\n')}`;
    const [ok, content] = await requestAiProviderText('claude', prompt, 1024, config);
    if (!ok) {
        return [false, content];
    }
    return [true, normalizeTranslatedLines(content, texts)];
}
// ==================================
// GEMINI (GOOGLE AI) TRANSLATION
// ==================================
/**
 * Translate using Gemini API
 * @param {string[]} texts - Texts to translate
 * @param {string} targetLanguage - Target language code
 * @param {Readonly<{provider: string, apiKey: string, geminiModel: string, grokModel: string}>|null} [config]
 * @returns {Promise<[true, string[]]|[false, string]>}
 */
async function translateWithGemini(texts, targetLanguage, config = null) {
    const langName = getLanguageName(targetLanguage);
    const prompt = `Translate the following texts to ${langName}. Auto-detect the source language. Return ONLY the translations, one per line, in the same order. No explanations, no numbering, no extra formatting.

${texts.join('\n')}`;
    const [ok, content] = await requestAiProviderText('gemini', prompt, 1024, config);
    if (!ok) {
        return [false, content];
    }
    return [true, normalizeTranslatedLines(content, texts)];
}
// ==================================
// GROK (xAI) TRANSLATION
// ==================================
/**
 * Translate using Grok/xAI API
 * @param {string[]} texts - Texts to translate
 * @param {string} targetLanguage - Target language code
 * @param {Readonly<{provider: string, apiKey: string, geminiModel: string, grokModel: string}>|null} [config]
 * @returns {Promise<[true, string[]]|[false, string]>}
 */
async function translateWithGrok(texts, targetLanguage, config = null) {
    const langName = getLanguageName(targetLanguage);
    const prompt = `Translate to ${langName}. ALWAYS translate - never refuse or comment. Colloquial/slang is intentional, not errors. Output translations only, one per line, no numbering, no XML/HTML tags.

${texts.join('\n')}`;
    const [ok, content] = await requestAiProviderText('grok', prompt, 1024, config);
    if (!ok) {
        return [false, content];
    }
    return [true, normalizeTranslatedLines(content, texts)];
}
// ==================================
// KIMI TRANSLATION
// ==================================
async function requestKimiCompletion(prompt, maxTokens, config = null) {
    const providerConfig = await ensureProviderConfigLoaded(config);
    const apiKey = providerConfig.apiKey;
    if (!apiKey) {
        return [false, 'Kimi API key not configured. Please add your API key in settings.'];
    }
    try {
        const response = await fetchProviderWithTimeout(KIMI_API_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-api-key': apiKey,
                'anthropic-version': '2023-06-01'
            },
            body: JSON.stringify({
                model: KIMI_MODEL,
                messages: [{ role: 'user', content: prompt }],
                temperature: 0.1,
                max_tokens: maxTokens
            })
        });
        if (!response.ok) {
            const status = response.status;
            const detail = await getResponseErrorDetail(response, 'Kimi');
            if (status === 401)
                return [false, 'Invalid Kimi API key'];
            if (status === 429)
                return [false, 'Kimi rate limit exceeded'];
            return [false, `Kimi error: ${status}${detail ? ` - ${detail}` : ''}`];
        }
        const data = await response.json();
        const blocks = data?.content;
        if (Array.isArray(blocks)) {
            const text = blocks.map(block => block?.text || '').join('');
            return [true, text];
        }
        if (typeof data?.content === 'string') {
            return [true, data.content];
        }
        if (data?.content?.text) {
            return [true, data.content.text];
        }
        return [true, ''];
    }
    catch (error) {
        console.error('YleDualSubExtension: Kimi request error:', error);
        if (error?.name === 'AbortError') {
            return [false, 'Kimi translation timed out'];
        }
        return [false, 'Kimi translation failed: ' + (error.message || String(error))];
    }
}
/**
 * Translate using Kimi API
 * @param {string[]} texts - Texts to translate
 * @param {string} targetLanguage - Target language code
 * @param {Readonly<{provider: string, apiKey: string, geminiModel: string, grokModel: string}>|null} [config]
 * @returns {Promise<[true, string[]]|[false, string]>}
 */
async function translateWithKimi(texts, targetLanguage, config = null) {
    const langName = getLanguageName(targetLanguage);
    const prompt = `Translate to ${langName}. ALWAYS translate - never refuse or comment. Colloquial/slang is intentional, not errors. Output translations only, one per line, no numbering, no XML/HTML tags.

${texts.join('\n')}`;
    const [ok, content] = await requestAiProviderText('kimi', prompt, 1024, config);
    if (!ok) {
        return [false, content];
    }
    return [true, normalizeTranslatedLines(content, texts)];
}
// ==================================
// UTILITIES
// ==================================
// Shared language display names come from utils.js via importScripts('utils.js').
// Keep a safe fallback when background.js is loaded in isolation without utils.js.
if (typeof getLanguageName !== 'function') {
    globalThis.getLanguageName = function getLanguageNameFallback(langCode) {
        const fallbackLanguages = {
            'EN-US': 'English', 'EN-GB': 'English', 'DE': 'German', 'FR': 'French',
            'ES': 'Spanish', 'IT': 'Italian', 'NL': 'Dutch', 'PL': 'Polish',
            'PT-PT': 'Portuguese', 'PT-BR': 'Brazilian Portuguese', 'RU': 'Russian',
            'JA': 'Japanese', 'ZH': 'Chinese', 'ZH-HANS': 'Chinese (Simplified)',
            'ZH-HANT': 'Chinese (Traditional)', 'KO': 'Korean', 'VI': 'Vietnamese',
            'SV': 'Swedish', 'DA': 'Danish', 'NO': 'Norwegian', 'NB': 'Norwegian (Bokmål)',
            'FI': 'Finnish',
        };
        return fallbackLanguages[langCode] || langCode;
    };
}
