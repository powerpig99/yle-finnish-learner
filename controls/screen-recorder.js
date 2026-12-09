/**
 * Screen Recorder Module
 *
 * Records screen/tab with audio using getDisplayMedia.
 * Used for platforms with DRM protection (like YLE) where direct audio capture fails.
 * Records the entire playback and extracts speech segments in post-processing.
 */

const ScreenRecorder = {
  /**
   * Recording state machine:
   * phase: 'idle' -> 'requesting' -> 'recording' -> 'processing' -> 'idle'
   */
  _state: {
    phase: 'idle',
    sessionId: 0,
    mediaRecorder: null,
    mediaStream: null,
    progressIntervalId: null,
    chunks: [],
    startTime: 0
  },

  /**
   * Select a supported MediaRecorder MIME type for WebM with Opus audio.
   * @returns {string}
   * @private
   */
  _selectMimeType() {
    const candidates = [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm'
    ];
    if (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function') {
      for (const candidate of candidates) {
        if (MediaRecorder.isTypeSupported(candidate)) {
          return candidate;
        }
      }
      return '';
    }
    return candidates[0];
  },

  /**
   * Start screen recording
   * @param {Object} options
   * @param {function} [options.onStarted] - Called when MediaRecorder actually begins capturing
   * @param {function} [options.onProgress] - Progress callback (currentTime, totalTime, percent, phase)
   * @param {function} [options.onComplete] - Called when recording completes with Blob
   * @param {function} [options.onError] - Called on error
   * @param {number} [options.expectedDuration] - Expected duration in seconds (for progress calculation)
   * @returns {Promise<void>}
   */
  async startRecording(options = {}) {
    const { onStarted, onProgress, onComplete, onError, expectedDuration } = options;

    if (this._state.phase !== 'idle') {
      return;
    }

    const sessionId = ++this._state.sessionId;
    this._state.phase = 'requesting';
    this._state.mediaRecorder = null;
    this._state.mediaStream = null;
    this._state.chunks = [];
    this._state.startTime = 0;

    try {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
        throw new Error('Screen capture not supported');
      }
      if (!window.MediaRecorder) {
        throw new Error('MediaRecorder not supported');
      }

      // Request screen capture with audio
      // preferCurrentTab hints to capture the current tab
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          displaySurface: 'browser',
          cursor: 'never'
        },
        audio: true,
        preferCurrentTab: true
      });

      // If user cancelled via stopRecording() while the picker dialog was open, stop tracks immediately.
      if (this._state.sessionId !== sessionId || this._state.phase !== 'requesting') {
        stream.getTracks().forEach(track => track.stop());
        return;
      }

      this._state.mediaStream = stream;

      // Check if we got audio
      const audioTracks = stream.getAudioTracks();
      if (audioTracks.length === 0) {
        throw new Error(
          'No audio captured. Please make sure to select "Share tab audio" or "Share system audio" when prompted.'
        );
      }

      // Setup recorder with supported MIME type
      const mimeType = this._selectMimeType();
      const recorderOptions = {
        videoBitsPerSecond: 2500000, // 2.5 Mbps for reasonable quality
        audioBitsPerSecond: 128000   // 128 kbps audio
      };
      if (mimeType) {
        recorderOptions.mimeType = mimeType;
      }
      const mediaRecorder = new MediaRecorder(stream, recorderOptions);

      this._state.mediaRecorder = mediaRecorder;
      this._state.chunks = [];

      mediaRecorder.ondataavailable = (e) => {
        if (this._state.sessionId === sessionId && e.data && e.data.size > 0) {
          this._state.chunks.push(e.data);
        }
      };

      mediaRecorder.onstop = async () => {
        if (this._state.sessionId !== sessionId) {
          return;
        }
        const recordedChunks = this._state.chunks.slice();
        const blob = new Blob(recordedChunks, { type: mimeType || mediaRecorder.mimeType || 'video/webm' });
        this._cleanupCaptureResources();
        this._state.phase = 'processing';

        try {
          if (onComplete) {
            await onComplete(blob);
          }
        } catch (error) {
          if (onError) {
            onError(error);
          }
        } finally {
          if (this._state.sessionId === sessionId) {
            this._state.phase = 'idle';
          }
        }
      };

      mediaRecorder.onerror = (e) => {
        if (this._state.sessionId !== sessionId) {
          return;
        }
        console.error('ScreenRecorder: MediaRecorder error:', e);
        this._cleanup();
        if (onError) {
          onError(new Error('Recording failed: ' + (e.error?.message || 'Unknown error')));
        }
      };

      // Handle stream ending (user stopped sharing from browser banner)
      const videoTrack = stream.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.onended = () => {
          if (this._state.sessionId === sessionId &&
              this._state.phase === 'recording' &&
              this._state.mediaRecorder?.state === 'recording') {
            this.stopRecording();
          }
        };
      }

      // Capture exact wall-clock and caller timeline timestamps right as recording starts
      this._state.phase = 'recording';
      this._state.startTime = Date.now();
      if (onStarted) {
        onStarted();
      }

      // Start recording
      mediaRecorder.start(1000); // Collect data every second

      // Monitor progress
      this._startProgressMonitor(sessionId, expectedDuration, onProgress);

    } catch (error) {
      if (this._state.sessionId !== sessionId) {
        return;
      }
      this._cleanup();

      // Handle user cancellation
      if (error && error.name === 'NotAllowedError') {
        if (onError) onError(new Error('Screen capture was cancelled or denied.'));
      } else {
        if (onError) onError(error);
      }
    }
  },

  /**
   * Stop the current recording or cancel a pending screen-share permission prompt.
   */
  stopRecording() {
    if (this._state.phase === 'requesting') {
      // Invalidate pending getDisplayMedia session so its stream is stopped immediately on resolve
      this._state.sessionId += 1;
      this._cleanup();
      return;
    }

    if (this._state.phase !== 'recording') {
      return;
    }

    if (this._state.mediaRecorder && this._state.mediaRecorder.state === 'recording') {
      this._state.mediaRecorder.stop();
    } else {
      this._cleanup();
    }
  },

  /**
   * Check if currently requesting capture or actively recording
   * @returns {boolean}
   */
  isRecording() {
    return this._state.phase === 'requesting' || this._state.phase === 'recording';
  },

  /**
   * Check if currently extracting/encoding recorded audio
   * @returns {boolean}
   */
  isProcessing() {
    return this._state.phase === 'processing';
  },

  /**
   * Start progress monitoring
   * @param {number} sessionId
   * @param {number} expectedDuration
   * @param {function} onProgress
   * @private
   */
  _startProgressMonitor(sessionId, expectedDuration, onProgress) {
    this._clearProgressMonitor();
    if (!onProgress) return;

    this._state.progressIntervalId = setInterval(() => {
      if (this._state.sessionId !== sessionId || this._state.phase !== 'recording') {
        this._clearProgressMonitor();
        return;
      }

      const elapsed = (Date.now() - this._state.startTime) / 1000;
      const percent = expectedDuration > 0 ? (elapsed / expectedDuration) * 100 : 0;

      onProgress(elapsed, expectedDuration || 0, Math.min(percent, 100), 'recording');
    }, 500);
  },

  /**
   * Clear any active progress interval
   * @private
   */
  _clearProgressMonitor() {
    if (this._state.progressIntervalId !== null) {
      clearInterval(this._state.progressIntervalId);
      this._state.progressIntervalId = null;
    }
  },

  /**
   * Release active capture resources (tracks, recorder, timer) without resetting post-processing phase
   * @private
   */
  _cleanupCaptureResources() {
    this._clearProgressMonitor();
    if (this._state.mediaStream) {
      this._state.mediaStream.getTracks().forEach(track => track.stop());
      this._state.mediaStream = null;
    }
    this._state.mediaRecorder = null;
    this._state.chunks = [];
  },

  /**
   * Full cleanup back to idle state
   * @private
   */
  _cleanup() {
    this._cleanupCaptureResources();
    this._state.phase = 'idle';
  },

  /**
   * Extract audio from video blob and process for speech-only MP3
   * @param {Blob} videoBlob - Recorded video blob
   * @param {Array<{startTime: number, endTime: number}>} speechSegments - Speech segments to extract
   * @param {Object} callbacks
   * @param {function} callbacks.onProgress - Progress callback
   * @param {function} callbacks.onComplete - Called with MP3 blob
   * @param {function} callbacks.onError - Called on error
   * @returns {Promise<Blob|null>}
   */
  async extractSpeechAudio(videoBlob, speechSegments, callbacks = {}) {
    const { onProgress, onComplete, onError } = callbacks;
    let audioContext = null;

    try {
      if (onProgress) onProgress(0, 100, 0, 'extracting');

      // Create audio context
      audioContext = new window.AudioContext();

      // Decode video blob to audio
      const arrayBuffer = await videoBlob.arrayBuffer();

      if (onProgress) onProgress(0, 100, 20, 'extracting');

      const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);

      if (onProgress) onProgress(0, 100, 40, 'extracting');

      // Extract speech segments
      let finalBuffer;
      if (speechSegments && speechSegments.length > 0) {
        finalBuffer = this._extractSegments(audioBuffer, speechSegments, audioContext);
      } else {
        finalBuffer = audioBuffer;
      }

      if (onProgress) onProgress(0, 100, 60, 'encoding');

      // Encode to MP3
      if (!window.DSCAudioEncoder || typeof window.DSCAudioEncoder.encodeToMP3 !== 'function') {
        throw new Error('MP3 encoder unavailable');
      }

      const mp3Blob = await window.DSCAudioEncoder.encodeToMP3(finalBuffer, (ratio) => {
        if (onProgress) onProgress(0, 100, 60 + ratio * 40, 'encoding');
      });

      if (onComplete) {
        await onComplete(mp3Blob);
      }
      return mp3Blob;

    } catch (error) {
      console.error('ScreenRecorder: Audio extraction failed:', error);
      if (onError) {
        onError(error);
        return null;
      }
      throw error;
    } finally {
      if (audioContext && typeof audioContext.close === 'function') {
        audioContext.close().catch(() => {});
      }
    }
  },

  /**
   * Extract segments from audio buffer
   * @param {AudioBuffer} buffer
   * @param {Array<{startTime: number, endTime: number}>} segments
   * @param {AudioContext} audioContext
   * @returns {AudioBuffer}
   * @private
   */
  _extractSegments(buffer, segments, audioContext) {
    const sampleRate = buffer.sampleRate;
    const channels = buffer.numberOfChannels;

    // Calculate total samples needed
    let totalSamples = 0;
    const clampedRanges = [];
    for (const seg of segments) {
      const startSample = Math.max(0, Math.floor(seg.startTime * sampleRate));
      const endSample = Math.min(Math.floor(seg.endTime * sampleRate), buffer.length);
      const length = Math.max(0, endSample - startSample);
      if (length > 0) {
        clampedRanges.push({ startSample, endSample, length });
        totalSamples += length;
      }
    }

    if (totalSamples === 0) {
      return buffer;
    }

    // Create output buffer
    const outputBuffer = audioContext.createBuffer(channels, totalSamples, sampleRate);

    // Copy segments via fast TypedArray.set
    for (let channel = 0; channel < channels; channel++) {
      const inputData = buffer.getChannelData(channel);
      const outputData = outputBuffer.getChannelData(channel);
      let outputOffset = 0;
      for (const range of clampedRanges) {
        outputData.set(inputData.subarray(range.startSample, range.endSample), outputOffset);
        outputOffset += range.length;
      }
    }

    return outputBuffer;
  }
};

window.ScreenRecorder = ScreenRecorder;
