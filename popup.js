/**
 * Popup script for Language Learning Subtitles extension
 */

document.getElementById("setupLink").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

// Extension toggle functionality
const extensionToggle = document.getElementById("extension-enabled-toggle");
const extensionStatus = document.getElementById("extension-status");

/**
 * Update the status display based on current state
 * Simplified: just show ON/OFF, no detailed reasons
 * @param {boolean} enabled - Whether extension is enabled
 */
function updateStatusDisplay(enabled) {
  extensionStatus.classList.remove('status-disabled');

  if (enabled) {
    extensionStatus.textContent = "Extension enabled";
  } else {
    extensionStatus.textContent = "Extension disabled";
    extensionStatus.classList.add('status-disabled');
  }
}

// Load initial state from storage
async function loadInitialState() {
  try {
    const result = await chrome.storage.sync.get(['extensionEnabled']);
    const enabled = result.extensionEnabled !== false; // Default to true

    extensionToggle.checked = enabled;
    updateStatusDisplay(enabled);
  } catch (error) {
    console.warn('Error loading extension state:', error);
    extensionToggle.checked = true;
    updateStatusDisplay(true);
  }
}

// Handle toggle changes via chrome.storage.sync (single authoritative trigger across all YLE tabs)
extensionToggle.addEventListener("change", (e) => {
  const enabled = e.target.checked;
  updateStatusDisplay(enabled);

  chrome.storage.sync
    .set({ extensionEnabled: enabled })
    .catch((error) => console.error('Error saving extension state:', error));
});

// Listen for storage changes (cross-tab sync)
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'sync') return;

  if (changes.extensionEnabled) {
    const enabled = changes.extensionEnabled.newValue !== false;
    extensionToggle.checked = enabled;
    updateStatusDisplay(enabled);
  }
});

// Initialize on popup open
loadInitialState();
