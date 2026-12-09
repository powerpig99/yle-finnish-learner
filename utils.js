const DEFAULT_TARGET_LANGUAGE = 'EN-US';

// Shared authoritative language display names (aligned with extension-options-page/options.js)
const LANGUAGE_DISPLAY_NAMES = {
  'EN-US': 'English',
  'EN-GB': 'English',
  'VI': 'Vietnamese',
  'AR': 'Arabic',
  'BG': 'Bulgarian',
  'CS': 'Czech',
  'DA': 'Danish',
  'DE': 'German',
  'EL': 'Greek',
  'ES': 'Spanish',
  'ES-419': 'Spanish (Latin American)',
  'ET': 'Estonian',
  'FI': 'Finnish',
  'FR': 'French',
  'HU': 'Hungarian',
  'ID': 'Indonesian',
  'IT': 'Italian',
  'JA': 'Japanese',
  'KO': 'Korean',
  'LT': 'Lithuanian',
  'LV': 'Latvian',
  'NB': 'Norwegian (Bokmål)',
  'NL': 'Dutch',
  'NO': 'Norwegian',
  'PL': 'Polish',
  'PT-BR': 'Brazilian Portuguese',
  'PT-PT': 'Portuguese',
  'RO': 'Romanian',
  'RU': 'Russian',
  'SK': 'Slovak',
  'SL': 'Slovenian',
  'SV': 'Swedish',
  'TR': 'Turkish',
  'UK': 'Ukrainian',
  'ZH': 'Chinese',
  'ZH-HANS': 'Chinese (Simplified)',
  'ZH-HANT': 'Chinese (Traditional)',
};

const PROVIDER_API_KEY_FIELDS = {
  googleCloud: 'googleCloudApiKey',
  deepl: 'deeplApiKey',
  claude: 'claudeApiKey',
  gemini: 'geminiApiKey',
  grok: 'grokApiKey',
  kimi: 'kimiApiKey',
};

/**
 * Get human-readable language name from code
 * @param {string} langCode
 * @returns {string}
 */
function getLanguageName(langCode) {
  if (!langCode || typeof langCode !== 'string') {
    return '';
  }
  return LANGUAGE_DISPLAY_NAMES[langCode] || LANGUAGE_DISPLAY_NAMES[langCode.toUpperCase()] || langCode;
}

/**
 * Fetch wrapper with AbortController timeout and guaranteed timer cleanup.
 * @param {string} url
 * @param {RequestInit} [options]
 * @param {number} [timeoutMs=15000]
 * @returns {Promise<Response>}
 */
async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  if (typeof AbortController === 'undefined' || !(timeoutMs > 0)) {
    return fetch(url, options);
  }
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

// ================================
// Extension Context Validation
// ================================

/**
 * Flag to track if extension context has been invalidated
 * Once true, all chrome API calls should be skipped
 */
let extensionContextInvalidated = false;

/**
 * Check if the extension context is still valid
 * @returns {boolean} - True if context is valid, false if invalidated
 */
function isExtensionContextValid() {
  if (extensionContextInvalidated) {
    return false;
  }
  try {
    return !!chrome.runtime.id;
  } catch (e) {
    extensionContextInvalidated = true;
    return false;
  }
}

/**
 * Wrapper for chrome.storage.sync.get that handles context invalidation
 * @param {string|string[]} keys - Keys to retrieve
 * @returns {Promise<Object>} - Storage result or empty object if context invalid
 */
async function safeStorageGet(keys) {
  if (!isExtensionContextValid()) {
    return {};
  }
  try {
    return await chrome.storage.sync.get(keys);
  } catch (e) {
    if (e.message && e.message.includes('Extension context invalidated')) {
      extensionContextInvalidated = true;
      showExtensionInvalidatedToast();
    }
    return {};
  }
}

/**
 * Wrapper for chrome.storage.sync.set that handles context invalidation
 * @param {Object} items - Key/value pairs to persist
 * @returns {Promise<boolean>} - True if saved, false if skipped/failed
 */
async function safeStorageSet(items) {
  if (!isExtensionContextValid()) {
    return false;
  }
  try {
    await chrome.storage.sync.set(items);
    return true;
  } catch (e) {
    if (e && e.message && e.message.includes('Extension context invalidated')) {
      extensionContextInvalidated = true;
      showExtensionInvalidatedToast();
    } else {
      console.error('DualSubExtension: Error writing to storage:', e);
    }
    return false;
  }
}

/**
 * Wrapper for chrome.runtime.sendMessage that handles context invalidation.
 * Transient service-worker restarts ("message channel closed", "Receiving end does not exist")
 * do NOT mark the extension context as permanently invalidated.
 * @param {Object} message - Message to send
 * @returns {Promise<any>} - Response or null if context invalid
 */
async function safeSendMessage(message) {
  if (!isExtensionContextValid()) {
    showExtensionInvalidatedToast();
    return null;
  }
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (e) {
    const errorMessage = e && typeof e.message === 'string' ? e.message : '';
    const isTrulyInvalidated =
      errorMessage.includes('Extension context invalidated') ||
      !isExtensionContextValid();
    if (isTrulyInvalidated) {
      extensionContextInvalidated = true;
      showExtensionInvalidatedToast();
    }
    throw e;
  }
}

/**
 * Show a toast message when extension context is invalidated
 * Only shows once per page session
 */
let toastShown = false;
function showExtensionInvalidatedToast() {
  if (toastShown) return;
  // Guard: Don't run in service worker (no document)
  if (typeof document === 'undefined' || !document.body) return;
  toastShown = true;

  const toast = document.createElement('div');
  toast.className = 'dsc-context-toast';

  const content = document.createElement('div');
  content.className = 'dsc-context-toast__content';

  const icon = document.createElement('span');
  icon.className = 'dsc-context-toast__icon';
  icon.textContent = '⚠️';

  const text = document.createElement('span');
  text.className = 'dsc-context-toast__text';
  text.textContent = 'Extension updated. Refresh the page to re-enable controls and settings.';

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'dsc-context-toast__refresh';
  refreshBtn.textContent = 'Refresh';
  refreshBtn.addEventListener('click', () => {
    location.reload();
  });

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'dsc-context-toast__close';
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', () => {
    toast.remove();
  });

  content.append(icon, text, refreshBtn, closeBtn);
  toast.appendChild(content);
  document.body.appendChild(toast);

  // Auto-remove after 30 seconds
  setTimeout(() => {
    if (toast.parentElement) {
      toast.remove();
    }
  }, 30000);
}

/**
 * Promise-based sleep helper for async retry/backoff flows.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ================================
// Wiktionary Language Utilities
// ================================

/**
 * Map of language codes to Wiktionary subdomains
 * Most languages use their ISO 639-1 code as subdomain
 */
const WIKTIONARY_LANG_MAP = {
  'en': 'en',
  'zh': 'zh',      // Chinese
  'de': 'de',      // German
  'fr': 'fr',      // French
  'es': 'es',      // Spanish
  'ru': 'ru',      // Russian
  'ja': 'ja',      // Japanese
  'pt': 'pt',      // Portuguese
  'it': 'it',      // Italian
  'pl': 'pl',      // Polish
  'nl': 'nl',      // Dutch
  'sv': 'sv',      // Swedish
  'fi': 'fi',      // Finnish
  'vi': 'vi',      // Vietnamese
  'ko': 'ko',      // Korean
  'ar': 'ar',      // Arabic
  'cs': 'cs',      // Czech
  'hu': 'hu',      // Hungarian
  'id': 'id',      // Indonesian
  'tr': 'tr',      // Turkish
  'th': 'th',      // Thai
  'el': 'el',      // Greek
  'uk': 'uk',      // Ukrainian
  'he': 'he',      // Hebrew
  'da': 'da',      // Danish
  'no': 'no',      // Norwegian
  'ro': 'ro',      // Romanian
  'hi': 'hi',      // Hindi
  'ms': 'ms'       // Malay
};

/**
 * Get the Wiktionary subdomain for a target language
 * @param {string} targetLang - Target language code (e.g., 'en', 'zh', 'EN-US')
 * @returns {string} - Wiktionary subdomain (defaults to 'en')
 */
function getWiktionaryLang(targetLang) {
  const normalized = normalizeLanguageCode(targetLang);
  return WIKTIONARY_LANG_MAP[normalized] || 'en';
}

// ================================
// Language Detection Utilities
// ================================

/**
 * Language code mapping for normalization
 * Maps various language codes to ISO 639-1 two-letter codes
 */
const LANGUAGE_CODE_MAP = {
  // Common variations (ISO 639-1, ISO 639-2/B & 639-2/T, BCP-47, English names)
  'en-us': 'en', 'en-gb': 'en', 'en-au': 'en', 'eng': 'en', 'english': 'en',
  'fi': 'fi', 'fin': 'fi', 'finnish': 'fi', 'suomi': 'fi',
  'sv': 'sv', 'sv-se': 'sv', 'sv-fi': 'sv', 'swe': 'sv', 'swedish': 'sv', 'svenska': 'sv',
  'de': 'de', 'de-de': 'de', 'de-at': 'de', 'de-ch': 'de', 'deu': 'de', 'ger': 'de', 'german': 'de',
  'fr': 'fr', 'fr-fr': 'fr', 'fr-ca': 'fr', 'fra': 'fr', 'fre': 'fr', 'french': 'fr',
  'es': 'es', 'es-es': 'es', 'es-mx': 'es', 'es-419': 'es', 'spa': 'es', 'spanish': 'es',
  'pt': 'pt', 'pt-br': 'pt', 'pt-pt': 'pt', 'por': 'pt', 'portuguese': 'pt',
  'it': 'it', 'it-it': 'it', 'ita': 'it', 'italian': 'it',
  'nl': 'nl', 'nl-nl': 'nl', 'nl-be': 'nl', 'nld': 'nl', 'dut': 'nl', 'dutch': 'nl',
  'ru': 'ru', 'ru-ru': 'ru', 'rus': 'ru', 'russian': 'ru',
  'ja': 'ja', 'ja-jp': 'ja', 'jpn': 'ja', 'japanese': 'ja',
  'ko': 'ko', 'ko-kr': 'ko', 'kor': 'ko', 'korean': 'ko',
  'zh': 'zh', 'zh-cn': 'zh', 'zh-tw': 'zh', 'zh-hans': 'zh', 'zh-hant': 'zh', 'zho': 'zh', 'chi': 'zh', 'chinese': 'zh',
  'ar': 'ar', 'ar-sa': 'ar', 'ara': 'ar', 'arabic': 'ar',
  'bg': 'bg', 'bul': 'bg', 'bulgarian': 'bg',
  'et': 'et', 'est': 'et', 'estonian': 'et',
  'hi': 'hi', 'hi-in': 'hi', 'hin': 'hi', 'hindi': 'hi',
  'no': 'no', 'nb': 'no', 'nn': 'no', 'nor': 'no', 'nob': 'no', 'nno': 'no', 'norwegian': 'no',
  'da': 'da', 'da-dk': 'da', 'dan': 'da', 'danish': 'da',
  'pl': 'pl', 'pl-pl': 'pl', 'pol': 'pl', 'polish': 'pl',
  'tr': 'tr', 'tr-tr': 'tr', 'tur': 'tr', 'turkish': 'tr',
  'uk': 'uk', 'uk-ua': 'uk', 'ukr': 'uk', 'ukrainian': 'uk',
  'el': 'el', 'el-gr': 'el', 'ell': 'el', 'gre': 'el', 'greek': 'el',
  'cs': 'cs', 'cs-cz': 'cs', 'ces': 'cs', 'cze': 'cs', 'czech': 'cs',
  'lt': 'lt', 'lit': 'lt', 'lithuanian': 'lt',
  'lv': 'lv', 'lav': 'lv', 'latvian': 'lv',
  'ro': 'ro', 'ro-ro': 'ro', 'ron': 'ro', 'rum': 'ro', 'romanian': 'ro',
  'hu': 'hu', 'hu-hu': 'hu', 'hun': 'hu', 'hungarian': 'hu',
  'sk': 'sk', 'slk': 'sk', 'slo': 'sk', 'slovak': 'sk',
  'sl': 'sl', 'slv': 'sl', 'slovenian': 'sl',
  'se': 'se', 'sme': 'se', 'smi': 'se',
  'th': 'th', 'th-th': 'th', 'tha': 'th', 'thai': 'th',
  'vi': 'vi', 'vi-vn': 'vi', 'vie': 'vi', 'vietnamese': 'vi',
  'id': 'id', 'id-id': 'id', 'ind': 'id', 'indonesian': 'id',
  'ms': 'ms', 'ms-my': 'ms', 'msa': 'ms', 'may': 'ms', 'malay': 'ms',
  'he': 'he', 'he-il': 'he', 'heb': 'he', 'hebrew': 'he', 'iw': 'he'
};

/**
 * Normalize a language code to ISO 639-1 two-letter format
 * @param {string} langCode - The language code to normalize (e.g., 'EN-US', 'en', 'english')
 * @returns {string} - Normalized two-letter code (e.g., 'en')
 */
function normalizeLanguageCode(langCode) {
  if (!langCode || typeof langCode !== 'string') {
    return 'en'; // Default to English
  }

  // Lowercase and trim
  const normalized = langCode.toLowerCase().trim();

  // Check direct mapping
  if (LANGUAGE_CODE_MAP[normalized]) {
    return LANGUAGE_CODE_MAP[normalized];
  }

  // Try without region suffix (e.g., 'en-US' -> 'en')
  const withoutRegion = normalized.split(/[-_]/)[0];
  if (LANGUAGE_CODE_MAP[withoutRegion]) {
    return LANGUAGE_CODE_MAP[withoutRegion];
  }

  // If it's already a 2-letter code, return it as-is
  if (/^[a-z]{2}$/.test(withoutRegion)) {
    return withoutRegion;
  }

  // Default to the input lowercased (best effort)
  return withoutRegion || 'en';
}

/**
 * Save extension enabled state to storage
 * @param {boolean} enabled - Whether the extension should be enabled
 * @returns {Promise<void>}
 */
async function saveExtensionEnabledToStorage(enabled) {
  await safeStorageSet({ extensionEnabled: enabled });
}

// ================================
// End Language Detection Utilities
// ================================
