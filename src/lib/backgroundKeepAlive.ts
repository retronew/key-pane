/**
 * Background-tab anti-throttling & keep-alive runtime for long-running WebHID transfers.
 *
 * Why Chrome/Edge stalls background HID transfers:
 * 1. Main-thread `setTimeout` / `setInterval` are clamped to 1,000ms (and 60,000ms after 5min).
 * 2. Hidden tabs without an active Web Lock / media stream get aggressively suspended.
 *
 * This module solves both cleanly while an active HID transfer runs (and releases everything immediately on finish):
 * - Dedicated inline Web Worker timer (`workerSleep`, `createWorkerInterval`) immune to main-thread timer clamping.
 * - Web Locks API active hold (`navigator.locks`) to discourage Chromium background freeze/discard.
 * - Sub-noise-floor Web Audio keep-alive (-120 dB, completely inaudible) to keep Chromium's active-tab scheduler awake.
 * - Optional Screen Wake Lock (`navigator.wakeLock`) to prevent OS USB suspend during multi-minute uploads.
 */

const TIMER_WORKER_SRC = `
const timers = new Map();
self.onmessage = (e) => {
  const { cmd, id, ms } = e.data;
  if (cmd === 'timeout') {
    const t = setTimeout(() => { timers.delete(id); self.postMessage({ id }); }, ms);
    timers.set(id, { type: 'timeout', handle: t });
  } else if (cmd === 'interval') {
    const t = setInterval(() => { self.postMessage({ id }); }, ms);
    timers.set(id, { type: 'interval', handle: t });
  } else if (cmd === 'clear') {
    const entry = timers.get(id);
    if (entry) {
      if (entry.type === 'timeout') clearTimeout(entry.handle);
      else clearInterval(entry.handle);
      timers.delete(id);
    }
  }
};
`;

let timerWorker: Worker | null = null;
let nextTimerId = 1;
const timerCallbacks = new Map<number, () => void>();

function getTimerWorker(): Worker | null {
  if (typeof Worker === "undefined" || typeof Blob === "undefined" || typeof URL === "undefined") {
    return null;
  }
  if (timerWorker) return timerWorker;
  try {
    const blob = new Blob([TIMER_WORKER_SRC], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);
    timerWorker = new Worker(url);
    URL.revokeObjectURL(url);
    timerWorker.onmessage = (e: MessageEvent<{ id: number }>) => {
      const cb = timerCallbacks.get(e.data.id);
      if (cb) cb();
    };
    return timerWorker;
  } catch {
    return null;
  }
}

/**
 * Background-safe sleep backed by a Web Worker timer (never clamped to 1s/60s in hidden tabs).
 */
export function workerSleep(ms: number): Promise<void> {
  const worker = getTimerWorker();
  if (!worker) {
    return new Promise<void>((r) => setTimeout(r, ms));
  }
  return new Promise<void>((resolve) => {
    const id = nextTimerId++;
    timerCallbacks.set(id, () => {
      timerCallbacks.delete(id);
      resolve();
    });
    worker.postMessage({ cmd: "timeout", id, ms });
  });
}

/**
 * Background-safe repeating interval backed by a Web Worker timer.
 * Returns a cleanup function.
 */
export function createWorkerInterval(cb: () => void, ms: number): () => void {
  const worker = getTimerWorker();
  if (!worker) {
    const handle = window.setInterval(cb, ms);
    return () => clearInterval(handle);
  }
  const id = nextTimerId++;
  timerCallbacks.set(id, cb);
  worker.postMessage({ cmd: "interval", id, ms });
  return () => {
    timerCallbacks.delete(id);
    worker.postMessage({ cmd: "clear", id });
  };
}

let activeTransferCount = 0;
let audioCtx: AudioContext | null = null;
let audioSource: OscillatorNode | null = null;
let releaseWebLock: (() => void) | null = null;
let wakeLockSentinel: { release: () => Promise<void> } | null = null;

function startKeepAliveResources() {
  // 1. Web Locks API — signals Chromium that this tab holds an active critical resource
  if (typeof navigator !== "undefined" && "locks" in navigator && !releaseWebLock) {
    const locks = navigator.locks as {
      request: (name: string, cb: () => Promise<void>) => Promise<void>;
    };
    void locks
      .request("keypane-active-hid-transfer", () => {
        return new Promise<void>((resolve) => {
          releaseWebLock = resolve;
        });
      })
      .catch(() => {});
  }

  // 2. Inaudible Web Audio graph (-120 dB, below 16-bit DAC noise floor) — prevents Chromium background tab throttling
  if (typeof window !== "undefined" && !audioCtx) {
    try {
      const AudioCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtor) {
        const ctx = new AudioCtor();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = 1; // 1 Hz sub-sonic
        gain.gain.value = 1e-6; // -120 dB (completely inaudible, prevents silent-audio suspension)
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        if (ctx.state === "suspended") {
          void ctx.resume().catch(() => {});
        }
        audioCtx = ctx;
        audioSource = osc;
      }
    } catch {
      // Ignore if AudioContext is blocked by browser policy
    }
  }

  // 3. Screen Wake Lock (prevents OS sleep / USB port selective suspend during long uploads)
  if (typeof navigator !== "undefined" && "wakeLock" in navigator && !wakeLockSentinel) {
    const wl = (
      navigator as unknown as {
        wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> };
      }
    ).wakeLock;
    if (wl) {
      void wl
        .request("screen")
        .then((sentinel) => {
          if (activeTransferCount > 0) {
            wakeLockSentinel = sentinel;
          } else {
            void sentinel.release().catch(() => {});
          }
        })
        .catch(() => {});
    }
  }
}

function stopKeepAliveResources() {
  if (releaseWebLock) {
    const fn = releaseWebLock;
    releaseWebLock = null;
    fn();
  }
  if (audioSource) {
    try {
      audioSource.stop();
      audioSource.disconnect();
    } catch {
      // Ignore stop errors
    }
    audioSource = null;
  }
  if (audioCtx) {
    const ctx = audioCtx;
    audioCtx = null;
    void ctx.close().catch(() => {});
  }
  if (wakeLockSentinel) {
    const sentinel = wakeLockSentinel;
    wakeLockSentinel = null;
    void sentinel.release().catch(() => {});
  }
}

/**
 * Reference-counted guard: keeps the tab unthrottled while any HID transfer is active,
 * and tears down all resources immediately when the transfer ends.
 */
export function acquireTransferKeepAlive(): () => void {
  activeTransferCount++;
  if (activeTransferCount === 1) {
    startKeepAliveResources();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeTransferCount = Math.max(0, activeTransferCount - 1);
    if (activeTransferCount === 0) {
      stopKeepAliveResources();
    }
  };
}
