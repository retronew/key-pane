import type { ScreenMagic } from "@/types/screen";
import type {
  WorkerFindLoopRequest,
  WorkerFindLoopResponse,
  WorkerOptimizeRequest,
  WorkerOptimizeResponse,
  WorkerSessionPayload,
} from "./optimizer.worker";

type PendingResolve = (res: WorkerOptimizeResponse | null) => void;
type PendingLoopResolve = (res: { start: number; end: number; seamDiff: number } | null) => void;

class OptimizerWorkerClient {
  private worker: Worker | null = null;
  private nextReqId = 1;
  private latestReqBySession = new Map<string, number>();
  private resolvers = new Map<number, PendingResolve>();
  private loopResolvers = new Map<number, PendingLoopResolve>();

  private ensureWorker(): Worker | null {
    if (typeof Worker === "undefined") return null;
    if (this.worker) return this.worker;

    this.worker = new Worker(new URL("./optimizer.worker.ts", import.meta.url), {
      type: "module",
    });
    this.worker.onmessage = (
      event: MessageEvent<WorkerOptimizeResponse | WorkerFindLoopResponse>,
    ) => {
      const msg = event.data;
      if (msg.type === "loopFound") {
        const resolve = this.loopResolvers.get(msg.reqId);
        this.loopResolvers.delete(msg.reqId);
        resolve?.(
          msg.found
            ? { start: msg.start, end: msg.end, seamDiff: msg.seamDiff }
            : null,
        );
        return;
      }
      if (msg.type !== "optimized") return;
      const resolve = this.resolvers.get(msg.reqId);
      this.resolvers.delete(msg.reqId);
      // Drop superseded stale slider responses cleanly without leaking Promises
      if (this.latestReqBySession.get(msg.sessionId) !== msg.reqId) {
        resolve?.(null);
        return;
      }
      resolve?.(msg);
    };
    return this.worker;
  }

  /**
   * Uploads a session's base frame buffers ONCE to the background Wasm Worker so
   * subsequent slider adjustments send only an ~80-byte options message (0 copy overhead!).
   */
  uploadSession(
    sessionId: string,
    frames: Array<Uint8Array | Uint8ClampedArray>,
    baseDelays: number[],
    width: number,
    height: number,
    magic: ScreenMagic,
    isRgba: boolean,
  ): boolean {
    const worker = this.ensureWorker();
    if (!worker || frames.length === 0) return false;

    const frameBytes = frames[0].byteLength;
    const packed = new Uint8Array(frames.length * frameBytes);
    for (let i = 0; i < frames.length; i++) {
      packed.set(frames[i].subarray(0, frameBytes), i * frameBytes);
    }

    const payload: { type: "setSession" } & WorkerSessionPayload = {
      type: "setSession",
      sessionId,
      width,
      height,
      magic,
      isRgba,
      frameBytes,
      frameCount: frames.length,
      packedFrames: packed.buffer,
      baseDelays: [...baseDelays],
    };

    worker.postMessage(payload, [packed.buffer]);
    return true;
  }

  /**
   * Runs off-main-thread Rust WebAssembly optimization on a previously uploaded session.
   * Returns null if a newer request superseded this one or Worker is unavailable.
   */
  optimize(
    sessionId: string,
    options: Omit<WorkerOptimizeRequest, "type" | "reqId" | "sessionId">,
  ): Promise<WorkerOptimizeResponse | null> {
    const worker = this.ensureWorker();
    if (!worker) return Promise.resolve(null);

    const reqId = this.nextReqId++;
    this.latestReqBySession.set(sessionId, reqId);

    return new Promise<WorkerOptimizeResponse | null>((resolve) => {
      this.resolvers.set(reqId, resolve);
      const req: WorkerOptimizeRequest = {
        type: "optimize",
        reqId,
        sessionId,
        ...options,
      };
      worker.postMessage(req);
    });
  }

  /**
   * Finds the optimal short seamless loop segment `[start..=end]` inside an uploaded session.
   */
  findGoldenLoop(
    sessionId: string,
    minLen = 6,
    maxLen = 22,
  ): Promise<{ start: number; end: number; seamDiff: number } | null> {
    const worker = this.ensureWorker();
    if (!worker) return Promise.resolve(null);

    const reqId = this.nextReqId++;
    return new Promise((resolve) => {
      this.loopResolvers.set(reqId, resolve);
      const req: WorkerFindLoopRequest = {
        type: "findLoop",
        reqId,
        sessionId,
        minLen,
        maxLen,
      };
      worker.postMessage(req);
    });
  }
}

export const optimizerWorker = new OptimizerWorkerClient();
