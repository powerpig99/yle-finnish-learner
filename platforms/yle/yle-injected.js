(function () {
if (window.__yleDualSubVttInterceptorInstalled) {
    return;
}
window.__yleDualSubVttInterceptorInstalled = true;

// ==================================================
// Authoritative TextTrack Cue Capture (MAIN world)
// ==================================================
// YLE Areena's player (HLS.js) resolves X-TIMESTAMP-MAP, initPTS, 33-bit PTS
// wraparound, and discontinuities before adding VTTCues via TextTrack.prototype.addCue.
// Capturing cues here guarantees every subtitle carries exact video.currentTime-aligned
// timestamps across both Elemental VOD and broadcast archive (?archive=1) streams.

const SAME_START_EPSILON_SECONDS = 0.001;
const CONTIGUOUS_CUE_GAP_SECONDS = 0.05;

function normalizeCueText(rawText) {
    return String(rawText || '')
        .replace(/<\/?(?:c|i|b|u|ruby|rt|v|lang)(?:[.\s][^>]*)?>/gi, '')
        .replace(/<[0-9]{2}:[0-9]{2}(?::[0-9]{2})?\.[0-9]{3}>/g, '')
        .replace(/\r\n?|\n/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function normalizeSubtitleBatch(rawCues) {
    if (!Array.isArray(rawCues) || rawCues.length === 0) {
        return [];
    }

    // Stable sort by startTime preserves top-to-bottom line order for simultaneous cues.
    const sorted = rawCues.slice().sort((a, b) => a.startTime - b.startTime);

    // 1. Group simultaneous multi-line cues (same startTime) into one rendered subtitle.
    const grouped = [];
    for (const cue of sorted) {
        const lineKey = cue.text.toLowerCase();
        const prev = grouped[grouped.length - 1];
        if (prev && Math.abs(cue.startTime - prev.startTime) <= SAME_START_EPSILON_SECONDS) {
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

    // 2. Merge contiguous segment-boundary continuations with identical text.
    const merged = [];
    for (const entry of grouped) {
        const prev = merged[merged.length - 1];
        if (prev &&
            entry.startTime <= prev.endTime + CONTIGUOUS_CUE_GAP_SECONDS &&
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

let cueSessionGeneration = 0;
let contentScriptReady = false;
const bufferedCueBatches = [];

let pendingMicrotaskCues = [];
let pendingMicrotaskGeneration = 0;
let microtaskFlushScheduled = false;

function scheduleMicrotask(fn) {
    if (typeof queueMicrotask === 'function') {
        queueMicrotask(fn);
        return;
    }
    Promise.resolve().then(fn);
}

function dispatchBatchTranslation(subtitles, requestGeneration = cueSessionGeneration) {
    if (subtitles.length === 0 || requestGeneration !== cueSessionGeneration) {
        return;
    }

    if (!contentScriptReady) {
        bufferedCueBatches.push({ subtitles, generation: requestGeneration });
        return;
    }

    const batchEvent = new CustomEvent('sendBatchTranslationEvent', {
        bubbles: true,
        cancelable: true,
        detail: {
            subtitles,
        },
    });
    document.dispatchEvent(batchEvent);
}

function flushPendingMicrotaskCues() {
    microtaskFlushScheduled = false;
    if (pendingMicrotaskCues.length === 0) {
        return;
    }
    const generation = pendingMicrotaskGeneration;
    const rawCues = pendingMicrotaskCues;
    pendingMicrotaskCues = [];
    if (generation !== cueSessionGeneration) {
        return;
    }
    const subtitles = normalizeSubtitleBatch(rawCues);
    dispatchBatchTranslation(subtitles, generation);
}

document.addEventListener('dscContentReady', () => {
    contentScriptReady = true;
    if (bufferedCueBatches.length > 0) {
        const pending = bufferedCueBatches.splice(0, bufferedCueBatches.length);
        for (const item of pending) {
            if (item.generation === cueSessionGeneration) {
                dispatchBatchTranslation(item.subtitles, item.generation);
            }
        }
    }
    if (pendingMicrotaskCues.length > 0) {
        flushPendingMicrotaskCues();
    }
});

document.addEventListener('dscResetVttSession', () => {
    cueSessionGeneration += 1;
    bufferedCueBatches.length = 0;
    pendingMicrotaskCues = [];
});

(function installTextTrackCueCapture() {
    if (typeof TextTrack === 'undefined' || !TextTrack.prototype || typeof TextTrack.prototype.addCue !== 'function') {
        return;
    }

    const originalAddCue = TextTrack.prototype.addCue;

    TextTrack.prototype.addCue = function (cue) {
        const result = originalAddCue.apply(this, arguments);

        try {
            if (this.kind === 'metadata' || this.kind === 'chapters' || this.mode === 'disabled') {
                return result;
            }
            if (!cue || typeof cue.text !== 'string') {
                return result;
            }
            const startTime = cue.startTime;
            const endTime = cue.endTime;
            if (typeof startTime !== 'number' || !Number.isFinite(startTime) ||
                typeof endTime !== 'number' || !Number.isFinite(endTime) ||
                endTime <= startTime) {
                return result;
            }
            const text = normalizeCueText(cue.text);
            if (!text) {
                return result;
            }

            if (pendingMicrotaskCues.length === 0) {
                pendingMicrotaskGeneration = cueSessionGeneration;
            }
            else if (pendingMicrotaskGeneration !== cueSessionGeneration) {
                pendingMicrotaskCues = [];
                pendingMicrotaskGeneration = cueSessionGeneration;
            }

            pendingMicrotaskCues.push({ startTime, endTime, text });
            if (!microtaskFlushScheduled) {
                microtaskFlushScheduled = true;
                scheduleMicrotask(flushPendingMicrotaskCues);
            }
        }
        catch (e) {
            console.error('YleDualSubExtension: Failed to capture TextTrack cue:', e);
        }

        return result;
    };
})();
})();
