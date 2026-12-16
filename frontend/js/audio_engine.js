/**
 * Dual-Mode Studio Audio Engine for LocalReader
 * - Mode 1 (Online Default): FastAPI / edge-tts streaming with single persistent <audio>
 *   element, HTTP 206 Partial Content streaming + data/blob automatic fallback,
 *   race-free iOS/Android audio unlock, silent-stall recovery, and WordBoundary sync.
 * - Mode 2 (Offline Fallback): Built-in window.speechSynthesis with mobile-safe short
 *   sub-utterances (fixes iOS/Samsung >250 char silent cutoff), Android cancel-delay fix,
 *   explicit utter.lang binding, and onboundary sync.
 */
(function (global) {
  "use strict";

  // Canonical 50ms 8kHz 8-bit PCM silent WAV (444 bytes, fmt=16) accepted universally by iOS & Android
  const SILENT_WAV_URI =
    "data:audio/wav;base64,UklGRrQBAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YZABAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICA";

  const PREFETCH_AHEAD = 2;
  const MAX_CACHE_ENTRIES = 60;
  const CHUNK_FETCH_TIMEOUT_MS = 26000;
  const PIPER_FETCH_TIMEOUT_MS = 45000;
  const MAX_FETCH_RETRIES = 1;

  function buildChimeWavDataUri() {
    const sr = 8000;
    const dur = 0.28;
    const count = Math.floor(sr * dur);
    const buf = new ArrayBuffer(44 + count);
    const view = new DataView(buf);
    const writeStr = (off, s) => {
      for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
    };
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + count, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sr, true);
    view.setUint32(28, sr, true);
    view.setUint16(32, 1, true);
    view.setUint16(34, 8, true);
    writeStr(36, "data");
    view.setUint32(40, count, true);
    for (let i = 0; i < count; i++) {
      const t = i / sr;
      const freq = t < 0.13 ? 523.25 : 659.25;
      const env = Math.pow(Math.sin(Math.PI * (t / dur)), 0.7);
      view.setUint8(44 + i, Math.max(0, Math.min(255, Math.round(128 + 48 * env * Math.sin(2 * Math.PI * freq * t)))));
    }
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return "data:audio/wav;base64," + btoa(bin);
  }

  const UA = (typeof navigator !== "undefined" && navigator.userAgent) || "";
  const IS_ANDROID = /Android/i.test(UA);
  const IS_IOS =
    /iPad|iPhone|iPod/i.test(UA) ||
    (typeof navigator !== "undefined" &&
      navigator.platform === "MacIntel" &&
      navigator.maxTouchPoints > 1);
  const IS_MOBILE = IS_ANDROID || IS_IOS || /Mobile/i.test(UA);

  function sleepWithSignal(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        reject(err);
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        const err = new Error("Aborted");
        err.name = "AbortError";
        reject(err);
      };
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  function base64ToUint8Array(b64) {
    const bin = atob(b64);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }

  /**
   * Break a chunk's words into short mobile-safe sub-utterances so iOS Safari and
   * Samsung/Android speechSynthesis never hit silent >250-char truncation limits.
   */
  function buildOfflineSubSegments(words, maxChars) {
    if (!words || !words.length) return [];
    const segments = [];
    let buf = [];
    let len = 0;

    const flush = () => {
      if (!buf.length) return;
      let cursor = 0;
      const mapped = buf.map((w) => {
        const copy = {
          wordIndex: w.wordIndex,
          text: w.text,
          charStart: cursor,
          charEnd: cursor + w.text.length,
        };
        cursor += w.text.length + 1;
        return copy;
      });
      segments.push({
        text: mapped.map((w) => w.text).join(" "),
        words: mapped,
      });
      buf = [];
      len = 0;
    };

    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const addLen = w.text.length + 1;
      if (len + addLen > maxChars && buf.length > 0) {
        flush();
      }
      buf.push(w);
      len += addLen;
      // Prefer ending sub-utterance cleanly on sentence boundaries once reasonably filled
      if (len >= Math.floor(maxChars * 0.55) && /[.!?…]["')\]”’]*$/.test(w.text)) {
        flush();
      }
    }
    flush();
    return segments;
  }

  class LocalReaderAudioEngine {
    constructor(audioElement, callbacks) {
      this.audio = audioElement;
      this.cb = callbacks || {};

      // State
      this.doc = null;
      this.mode = "online"; // "online" | "offline"
      this.onlineVoice = "en-US-AndrewMultilingualNeural";
      this.offlineVoiceURI = "";
      this.speed = 1.0;
      this.volume = 1.0;

      this.state = "idle"; // "idle" | "loading" | "playing" | "paused"
      this.activeChunkIndex = 0;
      this.activeWordIndex = 0;
      this.activeSlice = null;
      this.activeEntry = null;
      this.activeAligned = [];
      this.activeEnvelope = null;

      this.audioUnlocked = false;
      this.isPriming = false;
      this.primeToken = 0;
      this.hasLoadedRealSrc = false;
      this.sessionId = 0;

      // Online caching, prefetching & stall recovery
      this.chunkCache = new Map();
      this.inFlight = new Map();
      this.activeAbort = null;
      this.prefetchAborts = new Set();
      this.prefetchTimers = new Set();
      this.stallWatchdogTimer = null;
      this.activeSourceCandidates = [];
      this.activeSourceIdx = 0;

      // Offline synthesis state
      this.offlineUtterance = null;
      this.offlineFallbackTimer = null;
      this.offlineStartWatchdog = null;
      this.offlineSpeakDelayTimer = null;
      this.offlinePulseUntil = 0;

      // 60fps word highlight & waveform RAF loop
      this.rafId = null;

      this._bindAudioEvents();
      this._initMediaSession();
    }

    _isRealAudioActive() {
      return (
        this.mode === "online" &&
        this.hasLoadedRealSrc &&
        !this.isPriming &&
        this.audio.src !== SILENT_WAV_URI &&
        this.audio.currentSrc !== SILENT_WAV_URI
      );
    }

    _clearStallWatchdog() {
      if (this.stallWatchdogTimer) {
        clearTimeout(this.stallWatchdogTimer);
        this.stallWatchdogTimer = null;
      }
    }

    _bindAudioEvents() {
      this.audio.addEventListener("playing", () => {
        if (!this._isRealAudioActive()) return;
        this.audio.muted = false;
        this.audio.volume = this.volume;
        this.audio.defaultPlaybackRate = this.speed;
        this.audio.playbackRate = this.speed;
        this._setState("playing");
        this._startRafLoop();
      });

      this.audio.addEventListener("pause", () => {
        if (!this._isRealAudioActive()) return;
        if (this.audio.ended) return;
        if (this.state === "playing") {
          this._clearStallWatchdog();
          this._setState("paused");
        }
      });

      this.audio.addEventListener("loadedmetadata", () => {
        if (!this._isRealAudioActive()) return;
        this.audio.defaultPlaybackRate = this.speed;
        this.audio.playbackRate = this.speed;
        if (
          this.activeSlice &&
          (!this.activeAligned.length || this._needsDurationAlignment) &&
          Number.isFinite(this.audio.duration) &&
          this.audio.duration > 0
        ) {
          this._needsDurationAlignment = false;
          this.activeAligned = global.LocalReaderChunker.alignBoundariesToWords(
            [],
            this.activeSlice.words,
            "SentenceBoundary",
            this.audio.duration * 1000
          );
        }
      });

      this.audio.addEventListener("ended", () => {
        if (!this._isRealAudioActive()) return;
        if (this.state !== "playing" && this.state !== "loading") return;
        this._clearStallWatchdog();
        this._handleChunkEnded(this.sessionId);
      });

      this.audio.addEventListener("error", () => {
        if (!this._isRealAudioActive()) return;
        if (this.state === "idle") return;
        this._clearStallWatchdog();

        // Automatically try next source candidate (e.g. HTTP 206 -> data URI -> blob URL)
        const mySession = this.sessionId;
        if (this.activeSourceIdx + 1 < this.activeSourceCandidates.length) {
          this.activeSourceIdx++;
          this._attemptPlayCurrentCandidate(mySession).catch(() => {});
          return;
        }

        this._emitStatus("Audio playback error — tap Play to retry", "error");
        this._setState("paused");
      });
    }

    _initMediaSession() {
      if (!("mediaSession" in navigator)) return;
      try {
        navigator.mediaSession.setActionHandler("play", () => this.playOrResume());
        navigator.mediaSession.setActionHandler("pause", () => this.pause());
        navigator.mediaSession.setActionHandler("stop", () => this.stop());
        navigator.mediaSession.setActionHandler("previoustrack", () => this.prevParagraph());
        navigator.mediaSession.setActionHandler("nexttrack", () => this.nextParagraph());
      } catch (_err) {}
    }

    _updateMediaSessionMetadata() {
      if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title:
            this.doc && this.doc.wordCount
              ? `LocalReader (${this.doc.wordCount.toLocaleString()} words)`
              : "LocalReader Studio",
          artist: this.mode === "online" ? this.onlineVoice : "Offline System Voice",
          album: "LocalReader",
          artwork: [
            { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
            { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
          ],
        });
        navigator.mediaSession.playbackState =
          this.state === "playing" ? "playing" : this.state === "paused" ? "paused" : "none";
      } catch (_err) {}
    }

    /**
     * MUST be called synchronously inside user click/tap handlers to unlock
     * the persistent HTML5 <audio> element on iOS Safari & Android Chrome.
     * Guarded strictly against double-invocation races.
     */
    unlockAudio() {
      if (this.mode !== "online") return;
      if (this.audioUnlocked || this.isPriming || this.hasLoadedRealSrc) return;

      const myPrime = ++this.primeToken;
      this.isPriming = true;
      try {
        this.audio.muted = false;
        this.audio.volume = this.volume;
        this.audio.src = SILENT_WAV_URI;
        const p = this.audio.play();
        if (p && typeof p.then === "function") {
          p.then(() => {
            if (myPrime !== this.primeToken) return;
            if (this.isPriming && !this.hasLoadedRealSrc) {
              try {
                this.audio.pause();
                this.audio.currentTime = 0;
              } catch (_e) {}
              this.isPriming = false;
            }
            this.audioUnlocked = true;
          }).catch(() => {
            if (myPrime !== this.primeToken) return;
            this.isPriming = false;
          });
        } else {
          this.isPriming = false;
          this.audioUnlocked = true;
        }
      } catch (_err) {
        if (myPrime === this.primeToken) {
          this.isPriming = false;
        }
      }
    }

    setDocument(docModel) {
      this.stop(true);
      this.clearCache();
      this.doc = docModel;
      this.activeChunkIndex = 0;
      this.activeWordIndex = 0;
      this._emitProgress();
    }

    setMode(newMode) {
      if (this.mode === newMode) return;
      const wasPlaying = this.state === "playing" || this.state === "loading";
      const resumeWord = this.activeWordIndex;
      this.stop(true);
      this.mode = newMode;
      this.activeWordIndex = resumeWord;
      this._emitStatus(
        newMode === "online" ? "Microsoft Neural AI Ready" : "Offline System Voice Ready",
        "info"
      );
      if (wasPlaying && this.doc && this.doc.wordCount > 0) {
        this.jumpToWord(resumeWord, true);
      }
    }

    setOnlineVoice(voiceShortName) {
      if (!voiceShortName || this.onlineVoice === voiceShortName) return;
      const wasActive =
        this.mode === "online" && (this.state === "playing" || this.state === "loading");
      const resumeWord = this.activeWordIndex;

      this.sessionId++;
      this._clearStallWatchdog();
      this._resetPrefetchQueue();
      this._stopRafLoop();
      if (this.mode === "online") {
        try {
          this.primeToken++;
          this.isPriming = false;
          this.audio.pause();
        } catch (_err) {}
      }

      this.onlineVoice = voiceShortName;
      this.clearCache();

      if (wasActive && this.doc && this.doc.wordCount > 0) {
        this.jumpToWord(resumeWord, true);
      } else if (this.mode === "online") {
        this.hasLoadedRealSrc = false;
        if (this.state === "loading") {
          this._setState("paused");
          this._emitStatus("Ready · Neural AI", "info");
        }
      }
    }

    setOfflineVoice(voiceURI) {
      this.offlineVoiceURI = voiceURI || "";
      if (this.mode === "offline" && (this.state === "playing" || this.state === "loading")) {
        this.jumpToWord(this.activeWordIndex, true);
      }
    }

    setSpeed(newSpeed) {
      const clamped = Math.max(0.75, Math.min(2.0, Number(newSpeed) || 1.0));
      this.speed = Math.round(clamped * 100) / 100;
      if (this.mode === "online") {
        this.audio.defaultPlaybackRate = this.speed;
        this.audio.playbackRate = this.speed;
      } else if (this.mode === "offline" && this.state === "playing") {
        this.jumpToWord(this.activeWordIndex, true);
      }
      this._emitProgress();
    }

    setVolume(newVolume) {
      const clamped = Math.max(0, Math.min(1, Number(newVolume)));
      this.volume = clamped;
      this.audio.muted = clamped <= 0.001;
      this.audio.volume = clamped;
    }

    clearCache() {
      this._resetPrefetchQueue();
      for (const entry of this.chunkCache.values()) {
        if (entry.blobUrl) {
          URL.revokeObjectURL(entry.blobUrl);
        }
      }
      this.chunkCache.clear();
      this.inFlight.clear();
      this.hasLoadedRealSrc = false;
      this.activeEntry = null;
    }

    playOrResume() {
      if (!this.doc || !this.doc.chunks.length) return;

      if (this.state === "playing") {
        this.pause();
        return;
      }

      if (this.mode === "online") {
        // Fast synchronous resume inside user tap when real chunk audio is already loaded
        if (
          this.state === "paused" &&
          this.hasLoadedRealSrc &&
          this.audio.src &&
          this.audio.src !== SILENT_WAV_URI &&
          !this.audio.ended
        ) {
          const mySession = ++this.sessionId;
          this.audio.muted = this.volume <= 0.001;
          this.audio.volume = this.volume;
          this.audio.defaultPlaybackRate = this.speed;
          this.audio.playbackRate = this.speed;
          const playPromise = this.audio.play();
          if (playPromise && typeof playPromise.then === "function") {
            playPromise
              .then(() => {
                if (mySession !== this.sessionId) return;
                this.audioUnlocked = true;
                this._setState("playing");
                this._emitStatus("Playing · Neural AI", "playing");
                this._startRafLoop();
                this._armStallWatchdog(mySession);
                if (this.activeSlice) {
                  this._prefetchUpcoming(this.activeSlice.chunkId, mySession);
                }
              })
              .catch(() => {
                if (mySession !== this.sessionId) return;
                this.jumpToWord(this.activeWordIndex, true);
              });
          } else {
            this._setState("playing");
            this._startRafLoop();
          }
          return;
        }
        this.unlockAudio();
        this.jumpToWord(this.activeWordIndex, true);
      } else {
        // Offline system voice mode: start directly inside tap gesture
        this.jumpToWord(this.activeWordIndex, true);
      }
    }

    pause() {
      if (this.state !== "playing" && this.state !== "loading") return;
      this.sessionId++;
      this._clearStallWatchdog();
      if (this.mode === "online") {
        this._resetPrefetchQueue();
        this.audio.pause();
        this._stopRafLoop();
        this._setState("paused");
        this._emitStatus("Paused · Neural AI", "info");
      } else {
        this._cancelOfflineSpeech();
        this._stopRafLoop();
        this._setState("paused");
        this._emitStatus("Paused · Offline System", "info");
      }
    }

    testSpeakerSound() {
      // Plays a crisp 0.28s chime directly on the persistent <audio> element inside user tap
      // to verify phone speaker output AND unlock iOS/Android audio simultaneously.
      const chimeUri = buildChimeWavDataUri();
      const wasPlaying = this.state === "playing" || this.state === "loading";
      if (wasPlaying) {
        this.pause();
      }
      const myPrime = ++this.primeToken;
      this.isPriming = true;
      this.hasLoadedRealSrc = false;
      this.audio.muted = false;
      this.audio.volume = Math.max(0.5, this.volume);
      this.audio.src = chimeUri;
      const p = this.audio.play();
      if (p && typeof p.then === "function") {
        return p
          .then(() => {
            this.audioUnlocked = true;
            setTimeout(() => {
              if (myPrime === this.primeToken) {
                this.isPriming = false;
              }
            }, 350);
            return true;
          })
          .catch((err) => {
            if (myPrime === this.primeToken) {
              this.isPriming = false;
            }
            if (this.cb.onNeedsNativeAudio) this.cb.onNeedsNativeAudio(true);
            throw err;
          });
      }
      this.isPriming = false;
      this.audioUnlocked = true;
      return Promise.resolve(true);
    }

    stop(silent = false) {
      this.sessionId++;
      this._clearStallWatchdog();
      this._resetPrefetchQueue();
      this._cancelOfflineSpeech();
      this._stopRafLoop();

      // Do not cancel an in-flight user-gesture unlockAudio() primer during silent document reload
      if (!(silent && this.isPriming)) {
        try {
          this.primeToken++;
          this.isPriming = false;
          this.audio.pause();
          if (this.hasLoadedRealSrc) {
            this.audio.currentTime = 0;
          }
        } catch (_err) {}
      }

      this.hasLoadedRealSrc = false;
      this.activeChunkIndex = 0;
      this.activeWordIndex = 0;
      this.activeSlice = null;
      this.activeEntry = null;
      this.activeAligned = [];
      this.activeEnvelope = null;
      this.activeSourceCandidates = [];
      this.activeSourceIdx = 0;

      this._setState("idle");
      if (!silent) {
        this._emitWord(-1);
        this._emitProgress();
        this._emitStatus(
          this.mode === "online" ? "Ready · Neural AI" : "Ready · Offline System",
          "info"
        );
      }
    }

    /**
     * Immediately jump playback to any exact word in the document.
     */
    jumpToWord(wordIndex, autoPlay = true) {
      if (!this.doc || !this.doc.words.length) return;
      const safeIdx = Math.max(0, Math.min(this.doc.words.length - 1, wordIndex));
      const wordObj = this.doc.words[safeIdx];
      const chunk = this.doc.chunks[wordObj.chunkIndex];
      if (!chunk) return;

      // Fast-path: already loaded on this exact chunk in online mode -> seek in 0ms
      if (
        this.mode === "online" &&
        this.hasLoadedRealSrc &&
        this.activeChunkIndex === chunk.id &&
        this.activeAligned.length > 0 &&
        (!this.activeSlice || !this.activeSlice.isTail || safeIdx >= this.activeSlice.startWordIndex)
      ) {
        const hit = this.activeAligned.find((b) => b.wordIndex === safeIdx);
        if (hit) {
          this.activeWordIndex = safeIdx;
          this.audio.currentTime = Math.max(0, hit.offset_ms / 1000);
          this.audio.muted = this.volume <= 0.001;
          this.audio.volume = this.volume;
          this.audio.defaultPlaybackRate = this.speed;
          this.audio.playbackRate = this.speed;
          this._emitWord(safeIdx);
          this._emitProgress();
          if (autoPlay) {
            const p = this.audio.play();
            if (p && typeof p.then === "function") {
              p.then(() => {
                this._setState("playing");
                this._emitStatus("Playing · Neural AI", "playing");
                this._startRafLoop();
              }).catch(() => {
                this._setState("paused");
                this._emitStatus("Tap Play to hear audio", "info");
              });
            }
          }
          return;
        }
      }

      if (autoPlay && this.mode === "online") {
        this.unlockAudio();
      }

      this.sessionId++;
      const mySession = this.sessionId;
      this._clearStallWatchdog();
      this._resetPrefetchQueue();
      this._cancelOfflineSpeech();

      this.activeChunkIndex = chunk.id;
      this.activeWordIndex = safeIdx;
      this._emitWord(safeIdx);
      this._emitProgress();

      if (!autoPlay) {
        this._setState("paused");
        return;
      }

      const slice = global.LocalReaderChunker.createTailSlice(chunk, safeIdx);
      if (this.mode === "online") {
        this._playOnlineSlice(slice, mySession);
      } else {
        this._playOfflineSlice(slice, mySession);
      }
    }

    prevParagraph() {
      if (!this.doc || !this.doc.paragraphs.length) return;
      const curWord = this.doc.words[this.activeWordIndex];
      const curParaIdx = curWord ? curWord.paragraphIndex : 0;
      const curPara = this.doc.paragraphs[curParaIdx];

      let targetParaIdx = curParaIdx;
      if (!curPara || this.activeWordIndex <= curPara.startWordIndex + 2) {
        targetParaIdx = Math.max(0, curParaIdx - 1);
      }
      const targetWord = this.doc.paragraphs[targetParaIdx].startWordIndex;
      this.jumpToWord(targetWord, true);
    }

    nextParagraph() {
      if (!this.doc || !this.doc.paragraphs.length) return;
      const curWord = this.doc.words[this.activeWordIndex];
      const curParaIdx = curWord ? curWord.paragraphIndex : 0;
      const targetParaIdx = Math.min(this.doc.paragraphs.length - 1, curParaIdx + 1);
      const targetWord = this.doc.paragraphs[targetParaIdx].startWordIndex;
      this.jumpToWord(targetWord, true);
    }

    // ==================== ONLINE MODE (edge-tts) ====================

    _makeCacheKey(text, voice) {
      return `${voice}::${text}`;
    }

    _abortPendingFetch() {
      if (this.activeAbort) {
        try {
          this.activeAbort.abort();
        } catch (_err) {}
        this.activeAbort = null;
      }
    }

    _resetPrefetchQueue() {
      this._abortPendingFetch();
      for (const timerId of this.prefetchTimers) {
        clearTimeout(timerId);
      }
      this.prefetchTimers.clear();
      for (const ctrl of this.prefetchAborts) {
        try {
          ctrl.abort();
        } catch (_err) {}
      }
      this.prefetchAborts.clear();
      this.inFlight.clear();
    }

    async _fetchChunkOnce(text, voice, chunkId, cancelSignal) {
      const attemptCtrl = new AbortController();
      let timedOut = false;
      const isPiper = Boolean(voice && voice.startsWith("piper:"));
      const timeoutMs = isPiper ? PIPER_FETCH_TIMEOUT_MS : CHUNK_FETCH_TIMEOUT_MS;

      const onCancel = () => attemptCtrl.abort();
      if (cancelSignal) {
        if (cancelSignal.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }
        cancelSignal.addEventListener("abort", onCancel, { once: true });
      }

      const timeoutId = setTimeout(() => {
        timedOut = true;
        attemptCtrl.abort();
      }, timeoutMs);

      try {
        const authHeaders =
          global.LocalReaderAuth && typeof global.LocalReaderAuth.getAuthHeaders === "function"
            ? await global.LocalReaderAuth.getAuthHeaders()
            : {};

        let res = await fetch("/api/tts/chunk", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...authHeaders },
          body: JSON.stringify({
            text,
            voice,
            rate: "+0%",
            chunk_index: chunkId,
          }),
          signal: attemptCtrl.signal,
        });

        // If JWT expired mid-listening, silently refresh once and retry immediately
        if (
          res.status === 401 &&
          global.LocalReaderAuth &&
          typeof global.LocalReaderAuth.refreshAccessToken === "function"
        ) {
          const freshToken = await global.LocalReaderAuth.refreshAccessToken();
          if (freshToken) {
            res = await fetch("/api/tts/chunk", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${freshToken}`,
              },
              body: JSON.stringify({
                text,
                voice,
                rate: "+0%",
                chunk_index: chunkId,
              }),
              signal: attemptCtrl.signal,
            });
          }
        }

        if (!res.ok) {
          let detail = `HTTP ${res.status}`;
          try {
            const errJson = await res.json();
            if (errJson && errJson.detail) detail = errJson.detail;
          } catch (_e) {}
          const httpErr = new Error(detail);
          httpErr.status = res.status;
          httpErr.name = res.status === 504 ? "TimeoutError" : "HttpError";
          throw httpErr;
        }

        const payload = await res.json();
        const hdrEngine = res.headers.get("x-tts-engine");
        const hdrMs = res.headers.get("x-tts-ms");
        if (hdrEngine) payload._ttsEngine = hdrEngine;
        if (hdrMs) payload._ttsMs = Number(hdrMs);
        return payload;
      } catch (err) {
        if (timedOut) {
          const secs = Math.round(timeoutMs / 1000);
          const tErr = new Error(`Chunk synthesis timed out (${secs}s)`);
          tErr.name = "TimeoutError";
          throw tErr;
        }
        throw err;
      } finally {
        clearTimeout(timeoutId);
        if (cancelSignal) {
          cancelSignal.removeEventListener("abort", onCancel);
        }
      }
    }

    async _fetchOnlineAudio(text, voice, chunkId, isPrefetch = false, expectedSession = null) {
      const key = this._makeCacheKey(text, voice);
      if (this.chunkCache.has(key)) {
        return this.chunkCache.get(key);
      }
      if (this.inFlight.has(key)) {
        return this.inFlight.get(key);
      }

      const cancelCtrl = new AbortController();
      if (isPrefetch) {
        this.prefetchAborts.add(cancelCtrl);
      } else {
        this._abortPendingFetch();
        this.activeAbort = cancelCtrl;
      }

      const promise = (async () => {
        let lastErr = null;
        let data = null;

        for (let attempt = 0; attempt <= MAX_FETCH_RETRIES; attempt++) {
          if (
            cancelCtrl.signal.aborted ||
            (expectedSession !== null && expectedSession !== this.sessionId)
          ) {
            const abortErr = new Error("Aborted");
            abortErr.name = "AbortError";
            throw abortErr;
          }

          if (
            attempt > 0 &&
            !isPrefetch &&
            (expectedSession === null || expectedSession === this.sessionId)
          ) {
            this._emitStatus(
              `Server busy synthesizing — retrying (${attempt + 1}/${MAX_FETCH_RETRIES + 1})...`,
              "loading"
            );
          }

          try {
            data = await this._fetchChunkOnce(text, voice, chunkId, cancelCtrl.signal);
            lastErr = null;
            break;
          } catch (err) {
            if (cancelCtrl.signal.aborted || (err && err.name === "AbortError")) {
              throw err;
            }
            // Don't burn retries on HTTP 401/403 auth or 429 rate limit
            if (err && (err.status === 401 || err.status === 403 || err.status === 429)) {
              throw err;
            }
            lastErr = err;
            if (attempt < MAX_FETCH_RETRIES) {
              await sleepWithSignal(450 * (attempt + 1), cancelCtrl.signal);
            }
          }
        }

        if (lastErr || !data) {
          throw lastErr || new Error("Failed to synthesize audio chunk");
        }

        if (
          cancelCtrl.signal.aborted ||
          (expectedSession !== null && expectedSession !== this.sessionId)
        ) {
          const abortErr = new Error("Aborted");
          abortErr.name = "AbortError";
          throw abortErr;
        }

        if (data.empty || (!data.audio_base64 && !data.audio_url)) {
          const emptyEntry = {
            empty: true,
            audioUrl: "",
            dataUrl: "",
            blobUrl: null,
            boundaries: [],
            boundaryType: "WordBoundary",
            envelope: null,
          };
          this._storeCache(key, emptyEntry);
          return emptyEntry;
        }

        const mime = data.mime_type || "audio/mpeg";
        let blobUrl = null;
        let dataUrl = "";
        let bytes = null;
        if (data.audio_base64) {
          bytes = base64ToUint8Array(data.audio_base64);
          const blob = new Blob([bytes], { type: mime });
          blobUrl = URL.createObjectURL(blob);
          dataUrl = `data:${mime};base64,${data.audio_base64}`;
        }

        const entry = {
          empty: false,
          audioUrl: data.audio_url || "",
          dataUrl,
          blobUrl,
          provider: data.provider || "edge-tts",
          boundaries: Array.isArray(data.boundaries) ? data.boundaries : [],
          boundaryType: data.boundary_type || "WordBoundary",
          envelope: null,
        };
        this._storeCache(key, entry);

        // Only decode PCM waveform envelope on Desktop using OfflineAudioContext
        // (NEVER instantiate live AudioContext on iOS/Android so hardware audio routing stays clean!)
        if (!IS_MOBILE && bytes) {
          this._decodeEnvelopeDesktopAsync(bytes.buffer.slice(0), entry);
        }

        return entry;
      })();

      this.inFlight.set(key, promise);
      try {
        return await promise;
      } finally {
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key);
        }
        if (isPrefetch) {
          this.prefetchAborts.delete(cancelCtrl);
        } else if (this.activeAbort === cancelCtrl) {
          this.activeAbort = null;
        }
      }
    }

    _storeCache(key, entry) {
      this.chunkCache.set(key, entry);
      if (this.chunkCache.size > MAX_CACHE_ENTRIES) {
        const oldestKey = this.chunkCache.keys().next().value;
        const oldest = this.chunkCache.get(oldestKey);
        if (oldest && oldest.blobUrl && oldest.blobUrl !== this.audio.src) {
          URL.revokeObjectURL(oldest.blobUrl);
        }
        this.chunkCache.delete(oldestKey);
      }
    }

    _decodeEnvelopeDesktopAsync(arrayBuffer, entry) {
      const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (!OfflineCtx) return;
      try {
        const ctx = new OfflineCtx(1, 1, 24000);
        ctx
          .decodeAudioData(arrayBuffer)
          .then((audioBuf) => {
            const ch = audioBuf.getChannelData(0);
            const fps = 30;
            const totalBins = Math.max(8, Math.ceil(audioBuf.duration * fps));
            const samplesPerBin = Math.max(1, Math.floor(ch.length / totalBins));
            const env = new Float32Array(totalBins);
            let peak = 0.001;
            for (let b = 0; b < totalBins; b++) {
              const start = b * samplesPerBin;
              const end = Math.min(ch.length, start + samplesPerBin);
              let sumSq = 0;
              let count = 0;
              for (let i = start; i < end; i += 4) {
                const v = ch[i];
                sumSq += v * v;
                count++;
              }
              const rms = Math.sqrt(sumSq / Math.max(1, count));
              env[b] = rms;
              if (rms > peak) peak = rms;
            }
            for (let b = 0; b < totalBins; b++) {
              env[b] = Math.min(1, env[b] / (peak * 0.92));
            }
            entry.envelope = { fps, values: env };
            if (this.activeEntry === entry) {
              this.activeEnvelope = entry.envelope;
            }
          })
          .catch(() => {});
      } catch (_err) {}
    }

    _buildSourceCandidates(entry) {
      const list = [];
      // Prefer HTTP 206 byte-range endpoint first on mobile (iOS AVPlayer & Android MediaPlayer native)
      if (entry.audioUrl) list.push(entry.audioUrl);
      if (entry.blobUrl) list.push(entry.blobUrl);
      if (entry.dataUrl) list.push(entry.dataUrl);
      return list;
    }

    _armStallWatchdog(mySession) {
      this._clearStallWatchdog();
      const startTime = this.audio.currentTime || 0;
      this.stallWatchdogTimer = setTimeout(() => {
        if (mySession !== this.sessionId || this.mode !== "online" || this.state !== "playing") {
          return;
        }
        // If playback claims to be playing yet currentTime did not advance at all,
        // automatically switch to the next fallback source (blob / data URI), or reveal native controls.
        const progressed = (this.audio.currentTime || 0) > startTime + 0.02 || this.audio.ended;
        if (!progressed) {
          if (this.activeSourceIdx + 1 < this.activeSourceCandidates.length) {
            console.warn("[LocalReader] Audio source stalled at 0s — switching to fallback source");
            this.activeSourceIdx++;
            this._attemptPlayCurrentCandidate(mySession).catch(() => {});
          } else if (IS_MOBILE && this.cb.onNeedsNativeAudio) {
            this.cb.onNeedsNativeAudio(true);
            this._emitStatus("Tap Play on the audio bar below if muted", "info");
          }
        }
      }, 2200);
    }

    async _attemptPlayCurrentCandidate(mySession) {
      const src = this.activeSourceCandidates[this.activeSourceIdx];
      if (!src) throw new Error("No playable audio source available");

      this._clearStallWatchdog();
      this.primeToken++;
      this.isPriming = false;
      this.hasLoadedRealSrc = true;

      try {
        this.audio.pause();
      } catch (_e) {}

      this.audio.muted = this.volume <= 0.001;
      this.audio.volume = this.volume;
      this.audio.defaultPlaybackRate = this.speed;
      // Assign src directly WITHOUT calling audio.load(), which resets mobile user-gesture unlock
      this.audio.src = src;
      this.audio.playbackRate = this.speed;

      const playPromise = this.audio.play();
      if (playPromise && typeof playPromise.then === "function") {
        await playPromise;
      }

      if (mySession !== this.sessionId) return;
      this.audioUnlocked = true;
      this.audio.playbackRate = this.speed;
      this._setState("playing");
      const prov = this.activeEntry && this.activeEntry.provider;
      const playLabel =
        prov === "piper"
          ? "Playing · Self-Hosted Neural"
          : prov === "piper-backup"
          ? "Playing · Backup Neural Voice"
          : "Playing · Neural AI";
      this._emitStatus(playLabel, "playing");
      this._startRafLoop();
      this._armStallWatchdog(mySession);
    }

    async _playOnlineSlice(slice, mySession) {
      if (!slice.speakable) {
        this._advanceChunk(mySession);
        return;
      }

      this.activeSlice = slice;
      this.activeChunkIndex = slice.chunkId;
      this._setState("loading");
      const isPiper = Boolean(this.onlineVoice && this.onlineVoice.startsWith("piper:"));
      this._emitStatus(
        isPiper ? "Synthesizing on server CPU (slower)..." : "Synthesizing neural audio...",
        "loading"
      );

      try {
        const entry = await this._fetchOnlineAudio(
          slice.text,
          this.onlineVoice,
          slice.chunkId,
          false,
          mySession
        );

        if (mySession !== this.sessionId) return;

        if (entry.empty || (!entry.audioUrl && !entry.blobUrl && !entry.dataUrl)) {
          this._advanceChunk(mySession);
          return;
        }

        this.activeEntry = entry;
        this.activeEnvelope = entry.envelope;
        const needsFallbackDuration =
          !entry.boundaries ||
          entry.boundaries.length === 0 ||
          entry.boundaryType === "SentenceBoundary";
        this._needsDurationAlignment = needsFallbackDuration;

        this.activeAligned = global.LocalReaderChunker.alignBoundariesToWords(
          entry.boundaries,
          slice.words,
          entry.boundaryType,
          null
        );

        this.activeSourceCandidates = this._buildSourceCandidates(entry);
        this.activeSourceIdx = 0;

        // Try candidates in order if a non-autoplay load/decode error occurs
        let playErr = null;
        while (this.activeSourceIdx < this.activeSourceCandidates.length) {
          try {
            await this._attemptPlayCurrentCandidate(mySession);
            playErr = null;
            break;
          } catch (err) {
            if (mySession !== this.sessionId) return;
            if (err && (err.name === "NotAllowedError" || err.name === "AbortError")) {
              playErr = err;
              break;
            }
            playErr = err;
            this.activeSourceIdx++;
          }
        }

        if (playErr) {
          throw playErr;
        }

        if (mySession !== this.sessionId) return;
        this._prefetchUpcoming(slice.chunkId, mySession);
      } catch (err) {
        if (mySession !== this.sessionId) return;
        if (err && err.name === "AbortError") {
          if (this.state === "loading") {
            this._setState("paused");
          }
          return;
        }

        console.error("[LocalReader] Online TTS error:", err);
        this._setState("paused");
        if (err && err.name === "NotAllowedError") {
          if (IS_MOBILE && this.cb.onNeedsNativeAudio) {
            this.cb.onNeedsNativeAudio(true);
          }
          this._emitStatus("Audio ready — tap Play to hear on speaker", "info");
        } else if (err && err.status === 401) {
          this._emitStatus("Session expired — please sign in with Google", "error");
          if (global.LocalReaderAuth && typeof global.LocalReaderAuth.handleUnauthorized === "function") {
            global.LocalReaderAuth.handleUnauthorized(err.message);
          }
        } else if (err && err.status === 403) {
          this._emitStatus(err.message || "Beta access required", "error");
        } else if (err && err.status === 429) {
          this._emitStatus(err.message || "Rate limit reached — please wait a moment", "error");
        } else if (err && (err.name === "TimeoutError" || err.status === 504)) {
          this._emitStatus(
            "Server busy synthesizing — tap Play to retry (or switch to Andrew for faster speed)",
            "error"
          );
        } else if (err && err.status && err.status >= 500) {
          this._emitStatus(
            "Server busy synthesizing — tap Play to retry in a moment",
            "error"
          );
        } else {
          this._emitStatus(
            "Connection issue — check Wi-Fi or switch to Offline System",
            "error"
          );
        }
      }
    }

    _prefetchUpcoming(currentChunkId, mySession) {
      if (!this.doc || this.mode !== "online") return;
      const targetVoice = this.onlineVoice;

      // Start lookahead prefetching immediately (0ms delay) for chunk i+1 and i+2
      // sequentially so 2 upcoming chunks stay warm in RAM without saturating 0.1 vCPU.
      const fetchNextSequential = (offset) => {
        if (
          offset > PREFETCH_AHEAD ||
          mySession !== this.sessionId ||
          this.mode !== "online" ||
          this.onlineVoice !== targetVoice
        ) {
          return;
        }
        const nextId = currentChunkId + offset;
        if (nextId >= this.doc.chunks.length) return;
        const nextChunk = this.doc.chunks[nextId];
        if (!nextChunk.speakable) {
          fetchNextSequential(offset + 1);
          return;
        }
        const key = this._makeCacheKey(nextChunk.text, targetVoice);
        if (this.chunkCache.has(key)) {
          fetchNextSequential(offset + 1);
          return;
        }
        if (this.inFlight.has(key)) {
          this.inFlight
            .get(key)
            .then(() => fetchNextSequential(offset + 1))
            .catch(() => {});
          return;
        }
        this._fetchOnlineAudio(
          nextChunk.text,
          targetVoice,
          nextChunk.id,
          true,
          mySession
        )
          .then(() => fetchNextSequential(offset + 1))
          .catch(() => {});
      };

      fetchNextSequential(1);
    }

    _handleChunkEnded(mySession) {
      this._advanceChunk(mySession);
    }

    _advanceChunk(mySession) {
      if (mySession !== this.sessionId || !this.doc) return;
      const nextId = this.activeChunkIndex + 1;
      if (nextId >= this.doc.chunks.length) {
        this._stopRafLoop();
        this._clearStallWatchdog();
        this.hasLoadedRealSrc = false;
        this.activeWordIndex = this.doc.words.length - 1;
        this._emitProgress(true);
        this._setState("idle");
        this._emitStatus("Finished reading document", "done");
        if (this.cb.onFinish) this.cb.onFinish();
        return;
      }

      const nextChunk = this.doc.chunks[nextId];
      const slice = {
        chunkId: nextChunk.id,
        isTail: false,
        text: nextChunk.text,
        speakable: nextChunk.speakable,
        words: nextChunk.words,
        startWordIndex: nextChunk.startWordIndex,
      };
      this.activeWordIndex = nextChunk.startWordIndex;
      this._emitWord(this.activeWordIndex);
      this._emitProgress();

      if (this.mode === "online") {
        this._playOnlineSlice(slice, mySession);
      } else {
        this._playOfflineSlice(slice, mySession);
      }
    }

    // ==================== OFFLINE MODE (speechSynthesis) ====================

    _cancelOfflineSpeech() {
      if (this.offlineFallbackTimer) {
        clearInterval(this.offlineFallbackTimer);
        this.offlineFallbackTimer = null;
      }
      if (this.offlineStartWatchdog) {
        clearTimeout(this.offlineStartWatchdog);
        this.offlineStartWatchdog = null;
      }
      if (this.offlineSpeakDelayTimer) {
        clearTimeout(this.offlineSpeakDelayTimer);
        this.offlineSpeakDelayTimer = null;
      }
      this.offlineUtterance = null;
      if ("speechSynthesis" in window) {
        try {
          if (window.speechSynthesis.speaking || window.speechSynthesis.pending) {
            window.speechSynthesis.cancel();
          }
        } catch (_err) {}
      }
    }

    _resolveOfflineVoice() {
      if (!("speechSynthesis" in window)) return null;
      const voices = window.speechSynthesis.getVoices() || [];
      if (!voices.length) return null;
      if (this.offlineVoiceURI) {
        const exact = voices.find((v) => v.voiceURI === this.offlineVoiceURI);
        if (exact) return exact;
      }
      // Fallback: prefer local English voice on mobile so offline TTS never picks a dead network voice
      const localEn = voices.find(
        (v) => v.localService && (v.lang || "").toLowerCase().startsWith("en")
      );
      if (localEn) return localEn;
      const anyEn = voices.find((v) => (v.lang || "").toLowerCase().startsWith("en"));
      return anyEn || voices[0];
    }

    _playOfflineSlice(slice, mySession) {
      if (!("speechSynthesis" in window)) {
        this._emitStatus("Offline SpeechSynthesis is not supported in this browser", "error");
        this._setState("idle");
        return;
      }
      if (!slice.speakable) {
        this._advanceChunk(mySession);
        return;
      }

      const wasBusy =
        window.speechSynthesis.speaking || window.speechSynthesis.pending;
      this._cancelOfflineSpeech();

      this.activeSlice = slice;
      this.activeChunkIndex = slice.chunkId;
      this.activeEnvelope = null;

      // Mobile browsers silently truncate SpeechSynthesis utterances > ~220 chars
      const maxSegChars = IS_MOBILE ? 175 : 280;
      const segments = buildOfflineSubSegments(slice.words, maxSegChars);
      if (!segments.length) {
        this._advanceChunk(mySession);
        return;
      }

      const speakSegment = (segIdx) => {
        if (mySession !== this.sessionId) return;
        if (segIdx >= segments.length) {
          this._advanceChunk(mySession);
          return;
        }

        const seg = segments[segIdx];
        const utter = new SpeechSynthesisUtterance(seg.text);
        utter.rate = this.speed;
        utter.volume = this.volume;

        const chosenVoice = this._resolveOfflineVoice();
        if (chosenVoice) {
          utter.voice = chosenVoice;
          utter.lang = chosenVoice.lang || "en-US";
        } else {
          utter.lang = "en-US";
        }

        let started = false;
        let startedAt = 0;
        let gotNativeBoundary = false;

        if (this.offlineStartWatchdog) clearTimeout(this.offlineStartWatchdog);
        this.offlineStartWatchdog = setTimeout(() => {
          if (mySession !== this.sessionId || started) return;
          this._cancelOfflineSpeech();
          this._stopRafLoop();
          this._setState("paused");
          this._emitStatus(
            "Phone offline voice did not start — check phone volume or switch to Online AI",
            "error"
          );
        }, 4000);

        utter.onstart = () => {
          if (mySession !== this.sessionId) return;
          started = true;
          startedAt = performance.now();
          if (this.offlineStartWatchdog) {
            clearTimeout(this.offlineStartWatchdog);
            this.offlineStartWatchdog = null;
          }
          this._setState("playing");
          this._emitStatus("Playing · Offline System Voice", "playing");
          this._startRafLoop();

          // Highlight first word of segment immediately
          if (seg.words.length) {
            this.activeWordIndex = seg.words[0].wordIndex;
            this.offlinePulseUntil = performance.now() + 260;
            this._emitWord(this.activeWordIndex);
            this._emitProgress();
          }

          if (this.offlineFallbackTimer) {
            clearInterval(this.offlineFallbackTimer);
            this.offlineFallbackTimer = null;
          }
          let fallbackCursor = 1;
          const msPerWord = Math.max(120, Math.round(350 / this.speed));
          this.offlineFallbackTimer = setInterval(() => {
            if (mySession !== this.sessionId || gotNativeBoundary) {
              clearInterval(this.offlineFallbackTimer);
              this.offlineFallbackTimer = null;
              return;
            }
            if (fallbackCursor < seg.words.length) {
              const w = seg.words[fallbackCursor++];
              this.activeWordIndex = w.wordIndex;
              this.offlinePulseUntil = performance.now() + 220;
              this._emitWord(w.wordIndex);
              this._emitProgress();
            }
          }, msPerWord);
        };

        utter.onboundary = (ev) => {
          if (mySession !== this.sessionId) return;
          if (ev.name && ev.name !== "word") return;
          gotNativeBoundary = true;
          const charIdx = typeof ev.charIndex === "number" ? ev.charIndex : 0;

          let matchedWord = seg.words[0];
          for (let i = 0; i < seg.words.length; i++) {
            const w = seg.words[i];
            if (charIdx >= w.charStart && charIdx <= w.charEnd + 1) {
              matchedWord = w;
              break;
            }
            if (w.charStart <= charIdx) {
              matchedWord = w;
            } else {
              break;
            }
          }
          if (matchedWord) {
            this.activeWordIndex = matchedWord.wordIndex;
            this.offlinePulseUntil = performance.now() + 260;
            this._emitWord(matchedWord.wordIndex);
            this._emitProgress();
          }
        };

        utter.onend = () => {
          if (mySession !== this.sessionId) return;
          if (this.offlineStartWatchdog) {
            clearTimeout(this.offlineStartWatchdog);
            this.offlineStartWatchdog = null;
          }
          if (this.offlineFallbackTimer) {
            clearInterval(this.offlineFallbackTimer);
            this.offlineFallbackTimer = null;
          }
          const elapsed = startedAt ? performance.now() - startedAt : 0;
          // Detect silent instant-end bug where browser TTS drops a multi-word segment in <120ms
          if (seg.words.length >= 3 && (!started || elapsed < 120)) {
            this._stopRafLoop();
            this._setState("paused");
            this._emitStatus(
              "Offline voice produced no speech on this device — switch to Online AI",
              "error"
            );
            return;
          }
          speakSegment(segIdx + 1);
        };

        utter.onerror = (ev) => {
          if (mySession !== this.sessionId) return;
          if (this.offlineStartWatchdog) {
            clearTimeout(this.offlineStartWatchdog);
            this.offlineStartWatchdog = null;
          }
          if (this.offlineFallbackTimer) {
            clearInterval(this.offlineFallbackTimer);
            this.offlineFallbackTimer = null;
          }
          if (ev && (ev.error === "canceled" || ev.error === "interrupted")) return;
          this._emitStatus(`Offline voice error: ${ev ? ev.error : "unknown"}`, "error");
          this._setState("paused");
        };

        this.offlineUtterance = utter;
        try {
          if (window.speechSynthesis.paused) {
            window.speechSynthesis.resume();
          }
        } catch (_e) {}
        window.speechSynthesis.speak(utter);
      };

      this._setState("loading");
      // On Android, wait briefly ONLY if cancel() just interrupted active speech;
      // on fresh tap or iOS, speak synchronously inside the user tap gesture!
      if (IS_ANDROID && wasBusy) {
        this.offlineSpeakDelayTimer = setTimeout(() => {
          this.offlineSpeakDelayTimer = null;
          speakSegment(0);
        }, 70);
      } else {
        speakSegment(0);
      }
    }

    // ==================== 60FPS SYNC & WAVEFORM LOOP ====================

    _startRafLoop() {
      if (this.rafId !== null) return;
      const tick = () => {
        if (this.state !== "playing") {
          this.rafId = null;
          return;
        }

        if (this.mode === "online" && this.activeAligned.length > 0 && !this.audio.paused) {
          const timeMs = this.audio.currentTime * 1000;
          const wordIdx = global.LocalReaderChunker.findWordAtTime(this.activeAligned, timeMs);
          if (wordIdx !== -1 && wordIdx !== this.activeWordIndex) {
            this.activeWordIndex = wordIdx;
            this.offlinePulseUntil = performance.now() + 240;
            this._emitWord(wordIdx);
            this._emitProgress();
          }
        }

        if (this.cb.onVisualizerFrame) {
          this.cb.onVisualizerFrame(this._sampleEnergy());
        }

        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
    }

    _stopRafLoop() {
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      if (this.cb.onVisualizerFrame) {
        this.cb.onVisualizerFrame(0);
      }
    }

    _sampleEnergy() {
      if (this.state !== "playing") return 0;
      if (this.mode === "online" && this.activeEnvelope) {
        const idx = Math.floor(this.audio.currentTime * this.activeEnvelope.fps);
        if (idx >= 0 && idx < this.activeEnvelope.values.length) {
          return this.activeEnvelope.values[idx];
        }
      }
      // Organic speech-cadence energy driven by live WordBoundary pulses (zero AudioContext overhead!)
      const now = performance.now();
      const pulse = now < this.offlinePulseUntil ? 0.82 : 0.44;
      return Math.min(
        1,
        Math.max(0.12, pulse + 0.28 * Math.sin(now * 0.014) * Math.cos(now * 0.007))
      );
    }

    // ==================== CALLBACK EMITTERS ====================

    _setState(next) {
      this.state = next;
      this._updateMediaSessionMetadata();
      if (this.cb.onStateChange) this.cb.onStateChange(next);
    }

    _emitWord(wordIndex) {
      if (this.cb.onActiveWord) this.cb.onActiveWord(wordIndex);
    }

    _emitProgress(completed = false) {
      if (!this.cb.onProgress) return;
      const total = this.doc ? this.doc.wordCount : 0;
      const current = completed ? total : Math.min(total, this.activeWordIndex + (total ? 1 : 0));
      this.cb.onProgress({
        currentWord: current,
        totalWords: total,
        wordIndex: this.activeWordIndex,
        speed: this.speed,
        percent: total > 0 ? Math.min(100, (current / total) * 100) : 0,
      });
    }

    _emitStatus(message, kind) {
      if (this.cb.onStatus) this.cb.onStatus(message, kind || "info");
    }
  }

  global.LocalReaderAudioEngine = LocalReaderAudioEngine;
})(window);
