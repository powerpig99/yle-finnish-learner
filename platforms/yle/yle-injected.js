(function () {
if (window.__yleDualSubVttInterceptorInstalled) {
    return;
}
window.__yleDualSubVttInterceptorInstalled = true;

// ================================
// SECTION: WebVTT Parser (YLE-focused)
// ================================

function parseVttTimestamp(value) {
    const normalized = value.trim().replace(',', '.');
    if (!normalized) {
        return null;
    }
    const parts = normalized.split(':');
    if (parts.length !== 2 && parts.length !== 3) {
        return null;
    }
    let hours = 0;
    let minutesPart;
    let secondsPart;
    if (parts.length === 3) {
        [hours, minutesPart, secondsPart] = parts;
    } else {
        [minutesPart, secondsPart] = parts;
    }
    const [secondsOnly, millisOnly = '0'] = String(secondsPart).split('.');
    const h = Number(hours);
    const m = Number(minutesPart);
    const s = Number(secondsOnly);
    const ms = Number(String(millisOnly).padEnd(3, '0').slice(0, 3));
    if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s) || !Number.isFinite(ms)) {
        return null;
    }
    if (m < 0 || m > 59 || s < 0 || s > 59 || ms < 0 || ms > 999) {
        return null;
    }
    return h * 3600 + m * 60 + s + ms / 1000;
}

function parseCueTimingLine(line) {
    const match = line.match(/^\s*([0-9:.,]+)\s+-->\s+([0-9:.,]+)/);
    if (!match) {
        return null;
    }
    const startTime = parseVttTimestamp(match[1]);
    const endTime = parseVttTimestamp(match[2]);
    if (startTime === null || endTime === null || endTime <= startTime) {
        return null;
    }
    return { startTime, endTime };
}

function parseVttCues(vttText) {
    const normalized = vttText
        .replace(/\u0000/g, '\uFFFD')
        .replace(/\r\n?/g, '\n')
        .replace(/^\uFEFF/, '');
    const blocks = normalized.split(/\n{2,}/);
    const cues = [];
    for (const block of blocks) {
        if (!block.includes('-->')) {
            continue;
        }
        const lines = block.split('\n').map(line => line.trimEnd());
        const timingIndex = lines.findIndex(line => line.includes('-->'));
        if (timingIndex < 0) {
            continue;
        }
        const timing = parseCueTimingLine(lines[timingIndex]);
        if (!timing) {
            continue;
        }
        const text = lines
            .slice(timingIndex + 1)
            .join('\n')
            .trim();
        if (!text) {
            continue;
        }
        cues.push({ startTime: timing.startTime, endTime: timing.endTime, text });
    }
    cues.sort((a, b) => (a.startTime - b.startTime) || (a.endTime - b.endTime));
    return cues;
}

// ================================
// End section
// ================================

const decoder = new TextDecoder("utf-8");

let vttSessionGeneration = 0;
let contentScriptReady = false;
const bufferedVttBatches = [];

function isVttUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') {
        return false;
    }
    try {
        const parsed = new URL(rawUrl, location.href);
        return parsed.pathname.toLowerCase().endsWith('.vtt');
    }
    catch {
        const withoutQuery = rawUrl.split(/[?#]/)[0].toLowerCase();
        return withoutQuery.endsWith('.vtt');
    }
}

function extractRequestUrl(input) {
    if (typeof input === 'string') {
        return input;
    }
    if (typeof URL !== 'undefined' && input instanceof URL) {
        return input.href;
    }
    if (input && typeof input.url === 'string') {
        return input.url;
    }
    return '';
}

function decodeXhrResponseText(xhr) {
    if (typeof xhr.response === 'string') {
        return xhr.response;
    }
    if (xhr.response instanceof ArrayBuffer || ArrayBuffer.isView(xhr.response)) {
        return decoder.decode(xhr.response);
    }
    if (typeof xhr.responseText === 'string') {
        return xhr.responseText;
    }
    return '';
}

function collectSubtitlesFromVttText(vttText) {
    const subtitles = [];

    for (const cue of parseVttCues(vttText)) {
        const subtitle = cue.text.replace(/\n/g, " ").replace(/\s+/g, " ").trim();
        if (subtitle.length > 0) {
            subtitles.push({
                text: subtitle,
                startTime: cue.startTime,
                endTime: cue.endTime
            });
        }
    }

    return subtitles;
}

function dispatchBatchTranslation(subtitles, requestGeneration = vttSessionGeneration) {
    if (subtitles.length === 0 || requestGeneration !== vttSessionGeneration) {
        return;
    }

    if (!contentScriptReady) {
        bufferedVttBatches.push({ subtitles, generation: requestGeneration });
        return;
    }

    const batchEvent = new CustomEvent("sendBatchTranslationEvent", {
        bubbles: true,
        cancelable: true,
        detail: {
            subtitles
        }
    });
    document.dispatchEvent(batchEvent);
}

document.addEventListener('dscContentReady', () => {
    contentScriptReady = true;
    if (bufferedVttBatches.length > 0) {
        const pending = bufferedVttBatches.splice(0, bufferedVttBatches.length);
        for (const item of pending) {
            if (item.generation === vttSessionGeneration) {
                dispatchBatchTranslation(item.subtitles, item.generation);
            }
        }
    }
});

document.addEventListener('dscResetVttSession', () => {
    vttSessionGeneration += 1;
    bufferedVttBatches.length = 0;
});

(function () {
    const XHR = XMLHttpRequest.prototype;

    const open = XHR.open;
    const send = XHR.send;

    XHR.open = function (method, url) {
        this._method = method;
        this._url = typeof url === 'string' ? url : (url && typeof url.href === 'string' ? url.href : '');
        return open.apply(this, arguments);
    };

    XHR.send = function (_postData) {
        const requestGeneration = vttSessionGeneration;
        const requestedUrl = this._url;

        if (isVttUrl(requestedUrl)) {
            const onLoad = () => {
                this.removeEventListener("load", onLoad);
                if (requestGeneration !== vttSessionGeneration) {
                    return;
                }
                try {
                    const fullVttFileResponseText = decodeXhrResponseText(this);
                    if (!fullVttFileResponseText) {
                        return;
                    }
                    const allSubtitles = collectSubtitlesFromVttText(fullVttFileResponseText);
                    dispatchBatchTranslation(allSubtitles, requestGeneration);
                } catch (e) {
                    console.error("YleDualSubExtension: Failed to parse VTT file:", e);
                }
            };
            this.addEventListener("load", onLoad);
        }

        return send.apply(this, arguments);
    };
})();

// Also intercept fetch API for VTT files (modern video players often use fetch)
(function () {
    const originalFetch = window.fetch;

    window.fetch = async function (input) {
        const requestGeneration = vttSessionGeneration;
        const url = extractRequestUrl(input);
        const response = await originalFetch.apply(this, arguments);

        if (isVttUrl(url) && requestGeneration === vttSessionGeneration) {
            try {
                // Clone before returning so we never delay or consume the page's response stream.
                const clonedResponse = response.clone();
                clonedResponse.text()
                    .then((text) => {
                        if (requestGeneration !== vttSessionGeneration) {
                            return;
                        }
                        const allSubtitles = collectSubtitlesFromVttText(text);
                        dispatchBatchTranslation(allSubtitles, requestGeneration);
                    })
                    .catch((e) => {
                        console.error("YleDualSubExtension: [fetch] Failed to parse VTT file:", e);
                    });
            } catch (e) {
                console.error("YleDualSubExtension: [fetch] Failed to clone VTT response:", e);
            }
        }

        return response;
    };
})();
})();
