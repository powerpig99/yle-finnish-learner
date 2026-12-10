// ==================================
// UI EVENTS + FOCUS/MOUSE HANDLING
// ==================================
// ==================================
// MOUSE ACTIVITY TRACKING
// Show YLE controls on mouse movement, hide after inactivity
// Extension controls stay visible always (handled by CSS)
// ==================================
let mouseActivityTimer = null;
let cursorActivityTimer = null;
const MOUSE_HIDE_DELAY = 2500; // Hide after 2.5 seconds of inactivity
function getPlayerUI() {
    return document.querySelector('[class*="PlayerUI__UI"]');
}
function notifyYleControlsVisibilityChanged(visible) {
    document.dispatchEvent(new CustomEvent('dscYleControlsVisibilityChanged', {
        detail: { visible },
    }));
}
function showYleControls() {
    const playerUI = getPlayerUI();
    const wasVisible = playerUI?.classList.contains('yle-mouse-active')
        || document.body?.classList.contains('yle-mouse-active');
    if (playerUI) {
        playerUI.classList.add('yle-mouse-active');
    }
    document.body.classList.add('yle-mouse-active');
    if (!wasVisible) {
        notifyYleControlsVisibilityChanged(true);
    }
}
function hideYleControls() {
    const playerUI = getPlayerUI();
    const wasVisible = playerUI?.classList.contains('yle-mouse-active')
        || document.body?.classList.contains('yle-mouse-active');
    if (playerUI) {
        playerUI.classList.remove('yle-mouse-active');
    }
    document.body.classList.remove('yle-mouse-active');
    if (wasVisible) {
        notifyYleControlsVisibilityChanged(false);
    }
}
function showCursor() {
    const playerUI = getPlayerUI();
    if (playerUI) {
        playerUI.classList.add('yle-cursor-active');
    }
}
function hideCursor() {
    const playerUI = getPlayerUI();
    if (playerUI) {
        playerUI.classList.remove('yle-cursor-active');
    }
}
function onMouseActivity(e) {
    // Always show cursor on any mouse movement
    showCursor();
    if (cursorActivityTimer)
        clearTimeout(cursorActivityTimer);
    cursorActivityTimer = setTimeout(hideCursor, MOUSE_HIDE_DELAY);
    // Only show controls when mouse is in edge zones of the player
    const playerUI = getPlayerUI();
    if (!playerUI)
        return;
    const rect = playerUI.getBoundingClientRect();
    const inBottomZone = e.clientY >= rect.bottom - 80;
    const inTopZone = e.clientY <= rect.top + 60;
    if (inBottomZone || inTopZone) {
        showYleControls();
        if (mouseActivityTimer)
            clearTimeout(mouseActivityTimer);
        mouseActivityTimer = setTimeout(hideYleControls, MOUSE_HIDE_DELAY);
    }
}
// Track mouse movement
document.addEventListener('mousemove', onMouseActivity, { passive: true });
document.addEventListener('touchstart', () => {
    showYleControls();
    showCursor();
    if (mouseActivityTimer)
        clearTimeout(mouseActivityTimer);
    mouseActivityTimer = setTimeout(hideYleControls, MOUSE_HIDE_DELAY);
    if (cursorActivityTimer)
        clearTimeout(cursorActivityTimer);
    cursorActivityTimer = setTimeout(hideCursor, MOUSE_HIDE_DELAY);
}, { passive: true });
// Start with controls and cursor hidden unless user activity cancels these timers first
mouseActivityTimer = setTimeout(hideYleControls, 1000);
cursorActivityTimer = setTimeout(hideCursor, 1000);
/**
 * Focus the video/player to enable keyboard controls
 */
function focusVideo() {
    // Don't focus if a word tooltip is active (user is looking up a word)
    if (activeTooltip) {
        return;
    }
    // Find the player UI element that likely handles keyboard events
    const playerUI = document.querySelector('[class*="PlayerUI__UI"]');
    if (playerUI) {
        // Make it focusable and focus it
        playerUI.setAttribute('tabindex', '0');
        playerUI.focus();
        // If focus successful, we're done
        if (document.activeElement === playerUI) {
            return;
        }
    }
    // Try clicking on the player area to trigger native focus
    // We'll click on an area that doesn't toggle play/pause (like the bottom area)
    const video = document.querySelector('video');
    if (video) {
        const rect = video.getBoundingClientRect();
        // Create a click at the bottom edge of the video (near controls, won't toggle play)
        const clickEvent = new MouseEvent('click', {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: rect.left + rect.width / 2,
            clientY: rect.bottom - 5
        });
        // Dispatch on the player UI, not the video (to avoid play/pause toggle)
        if (playerUI) {
            playerUI.dispatchEvent(clickEvent);
        }
    }
}
// Focus video after clicking on any control bar element (extension or YLE)
document.addEventListener('click', (e) => {
    const target = e.target;
    if (!(target instanceof Element))
        return;
    // Don't focus video when interacting with dropdowns/selects - wait for change event
    if (target.tagName === 'SELECT' || target.tagName === 'OPTION' || target.closest('select')) {
        return;
    }
    // Don't focus video when clicking on words in subtitles (for tooltip)
    if (target.closest('.word-item') || target.closest('#displayed-subtitles-wrapper')) {
        return;
    }
    // Don't focus video when clicking on the tooltip itself
    if (target.closest('.word-tooltip')) {
        return;
    }
    // Don't focus video when clicking on YLE settings buttons or menus
    // These need to maintain focus for the menu/submenu to stay open
    if (target.closest('[class*="SettingsButton"]') ||
        target.closest('[class*="Settings__"]') ||
        target.closest('[class*="TopLevelSettings"]') ||
        target.closest('[aria-label*="Tekstitykset"]') ||
        target.closest('[aria-label*="Asetukset"]') ||
        target.closest('[aria-label*="Ääni"]')) {
        return;
    }
    // Don't focus video when clicking on our extension's UI elements
    // The synthetic click in focusVideo can trigger YLE to close the video player
    // Check for the entire control panel and all dsc-prefixed elements
    if (target.closest('.dsc-panel') ||
        target.closest('.dsc-btn') ||
        target.closest('.dsc-group') ||
        target.closest('#dsc-download-audio-btn') ||
        target.closest('#dsc-yle-recording-ui') ||
        target.closest('.dsc-audio-progress') ||
        target.closest('[id^="dsc-yle-"]') ||
        target.closest('[id^="dsc-audio-"]') ||
        target.closest('[class*="dsc-"]')) {
        return;
    }
    // Also check if target itself has dsc- prefix (for buttons inside modals or SVG icons)
    if (target.id && target.id.startsWith('dsc-')) {
        return;
    }
    // Check if target or any parent has a class starting with dsc-
    let el = target;
    while (el && el !== document.body) {
        if (el.className && typeof el.className === 'string' && el.className.split(' ').some(c => c.startsWith('dsc-'))) {
            return;
        }
        el = el.parentElement;
    }
    // Check if click was on control bar area
    const isControlBarClick = target.closest('[class*="BottomControlBar"]') ||
        target.closest('[class*="TopControlBar"]') ||
        target.closest('[class*="Timeline"]');
    if (isControlBarClick) {
        // Small delay to let the control action complete first
        setTimeout(focusVideo, 100);
    }
}, true);
// ==================================
// UI EVENT LISTENERS
// ==================================
function renderCurrentSubtitleImmediately(originalSubtitlesWrapper) {
    const displayedSubtitlesWrapper = createAndPositionDisplayedSubtitlesWrapper(originalSubtitlesWrapper);
    clearActiveTranslationSpans();
    displayedSubtitlesWrapper.innerHTML = '';
    displayedSubtitlesWrapper.style.display = 'flex';
    const originalSubtitleElements = getSubtitleTextElements(originalSubtitlesWrapper);
    if (originalSubtitleElements.length > 0) {
        lastDisplayedSubtitleText = Array.from(originalSubtitleElements)
            .map((el) => (el.textContent || ''))
            .join(' ')
            .replace(/\n/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        addContentToDisplayedSubtitlesWrapper(displayedSubtitlesWrapper, originalSubtitleElements);
    }
    else {
        lastDisplayedSubtitleText = '';
    }
}
// SECTION: UNIFIED CONTROL PANEL EVENT LISTENERS
// ==================================
// Listen for unified control panel events
document.addEventListener('dscDualSubToggle', (e) => {
    const { enabled } = e.detail;
    dualSubEnabled = enabled;
    // Handle dual sub toggle logic for YLE
    if (enabled) {
        const originalSubtitlesWrapper = getNativeSubtitlesWrapper();
        if (originalSubtitlesWrapper) {
            originalSubtitlesWrapper.classList.add('dsc-original-hidden');
            renderCurrentSubtitleImmediately(originalSubtitlesWrapper);
        }
        if (fullSubtitles.length > 0 && shouldTranslate() && typeof handleBatchTranslation === 'function') {
            handleBatchTranslation(fullSubtitles).catch((error) => {
                console.error('YleDualSubExtension: Error starting batch translation after dual sub enable:', error);
            });
        }
    }
    else {
        // When dual sub is disabled, keep showing clickable original text
        // Just remove the translation spans, don't hide the wrapper
        const displayedSubtitlesWrapper = document.getElementById('displayed-subtitles-wrapper');
        if (displayedSubtitlesWrapper) {
            // Remove only translation spans, keep original clickable text
            const translationSpans = displayedSubtitlesWrapper.querySelectorAll('.translated-text-span');
            translationSpans.forEach(span => span.remove());
        }
        clearActiveTranslationSpans();
        // Keep original YLE subtitles hidden - we show our clickable version instead
    }
});
document.addEventListener('dscAutoPauseToggle', (e) => {
    const { enabled } = e.detail;
    autoPauseEnabled = enabled;
    if (enabled) {
        scheduleAutoPause();
    }
    else {
        clearAutoPause();
    }
});
document.addEventListener('dscSpeedChange', (e) => {
    const { speed } = e.detail;
    playbackSpeed = speed;
});
document.addEventListener('dscRetrySubtitleTranslation', (e) => {
    const subtitleText = e?.detail?.subtitleText;
    if (typeof requestManualSubtitleRetranslation !== 'function') {
        return;
    }
    requestManualSubtitleRetranslation(subtitleText).catch((error) => {
        console.error('YleDualSubExtension: Error forcing subtitle re-translation:', error);
    });
});
// Handle target language changes without reloading the YLE page.
document.addEventListener('dscTargetLanguageChanged', () => {
    // Drop in-memory translations from previous target language.
    clearSubtitleTranslationState();
    const generationAfterClear = getCurrentTranslationSessionGeneration();
    const movieToHydrate = currentMovieName || (typeof getVideoTitle === 'function' ? getVideoTitle() : null);
    const hydratePromise = (movieToHydrate && typeof loadMovieCacheAndUpdateMetadata === 'function')
        ? loadMovieCacheAndUpdateMetadata(movieToHydrate).catch((error) => {
            console.error('YleDualSubExtension: Error loading cache for new target language:', error);
        })
        : Promise.resolve();

    hydratePromise.then(() => {
        if (!isCurrentTranslationSessionGeneration(generationAfterClear)) {
            return;
        }
        const originalSubtitlesWrapper = getNativeSubtitlesWrapper();
        if (originalSubtitlesWrapper && extensionEnabled) {
            renderCurrentSubtitleImmediately(originalSubtitlesWrapper);
        }
        if (fullSubtitles.length > 0 && shouldTranslate() && typeof handleBatchTranslation === 'function') {
            handleBatchTranslation(fullSubtitles).catch((error) => {
                console.error('YleDualSubExtension: Error translating subtitles for new target language:', error);
            });
        }
    });
});
// Handle extension toggle from control panel
// Simplified: no auto-sync, user controls everything
document.addEventListener('dscExtensionToggle', (e) => {
    const { enabled } = e.detail;
    extensionEnabled = enabled;
    // When extension is disabled, restore native YLE behavior
    if (!enabled) {
        // Clear any pending auto-pause timer
        clearAutoPause();
        clearActiveTranslationSpans();
        lastDisplayedSubtitleText = '';
        const displayedSubtitlesWrapper = document.getElementById('displayed-subtitles-wrapper');
        if (displayedSubtitlesWrapper) {
            displayedSubtitlesWrapper.style.display = 'none';
        }
        // Show the original YLE subtitle wrapper
        const originalWrapper = getNativeSubtitlesWrapper();
        if (originalWrapper) {
            originalWrapper.classList.remove('dsc-original-hidden');
        }
    }
    else {
        const displayedSubtitlesWrapper = document.getElementById('displayed-subtitles-wrapper');
        if (displayedSubtitlesWrapper) {
            displayedSubtitlesWrapper.style.display = 'flex';
        }
        // Hide native YLE captions when extension is enabled
        const originalWrapper = getNativeSubtitlesWrapper();
        if (originalWrapper) {
            originalWrapper.classList.add('dsc-original-hidden');
            renderCurrentSubtitleImmediately(originalWrapper);
        }
        // Re-schedule auto-pause if it's enabled
        if (autoPauseEnabled) {
            scheduleAutoPause();
        }
        if (fullSubtitles.length > 0 && shouldTranslate() && typeof handleBatchTranslation === 'function') {
            handleBatchTranslation(fullSubtitles).catch((error) => {
                console.error('YleDualSubExtension: Error starting batch translation on extension enable:', error);
            });
        }
    }
});
// Handle source language change from control integration
document.addEventListener('dscSourceLanguageChanged', (e) => {
    const { sourceLanguage } = e.detail;
    detectedSourceLanguage = sourceLanguage ?? null;
});
// Listen for authoritative source language from active video.textTracks
document.addEventListener('yleSourceLanguageDetected', (e) => {
    const { language } = e.detail;
    const previousLanguage = detectedSourceLanguage;
    detectedSourceLanguage = language ?? null;
    ControlIntegration.setSourceLanguage(detectedSourceLanguage);
    if (previousLanguage &&
        detectedSourceLanguage &&
        previousLanguage !== detectedSourceLanguage &&
        typeof clearNavigationSubtitleCache === 'function') {
        clearNavigationSubtitleCache();
    }
    if (previousLanguage !== detectedSourceLanguage && extensionEnabled) {
        const originalSubtitlesWrapper = getNativeSubtitlesWrapper();
        if (originalSubtitlesWrapper && dualSubEnabled) {
            renderCurrentSubtitleImmediately(originalSubtitlesWrapper);
        }
        if (fullSubtitles.length > 0 && shouldTranslate() && typeof handleBatchTranslation === 'function') {
            handleBatchTranslation(fullSubtitles).catch((error) => {
                console.error('YleDualSubExtension: Error starting batch translation after source language update:', error);
            });
        }
    }
});
// Handle YLE native captions toggle (when user disables subtitles via YLE menu)
document.addEventListener('yleNativeCaptionsToggled', (e) => {
    const { enabled } = e.detail;
    // CC toggle flow:
    // 1) Native CC emits `yleNativeCaptionsToggled`
    // 2) setCaptionsEnabled may emit `dscExtensionToggle` when effective state changes
    // 3) `dscExtensionToggle` listener above owns overlay/native visibility switching
    ControlIntegration.setCaptionsEnabled(enabled);
    const nextExtensionEnabled = ControlIntegration.getState().extensionEnabled;
    extensionEnabled = nextExtensionEnabled;
    if (!enabled || !nextExtensionEnabled) {
        clearAutoPause();
    }
});
