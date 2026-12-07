/// <reference lib="webworker" />

import { encodeRgb565BE, packAmkBinary } from "./amkCodec";
import {
  initWasmOptimizer,
  isWasmOptimizerReady,
  wasmFindGoldenLoop,
  wasmOptimizeFrameSequence,
} from "./wasmOptimizer";
import type { ScreenMagic } from "@/types/screen";

export interface WorkerSessionPayload {
  sessionId: string;
  width: number;
  height: number;
  magic: ScreenMagic;
  isRgba: boolean;
  frameBytes: number;
  frameCount: number;
  /** Contiguous buffer holding `frameCount * frameBytes` bytes */
  packedFrames: ArrayBuffer;
  baseDelays: number[];
}

export interface WorkerOptimizeRequest {
  type: "optimize";
  reqId: number;
  sessionId: string;
  trimStart: number;
  trimEnd: number;
  speed: number;
  targetFps: number;
  deduplicateFrames: boolean;
  similarityThreshold: number;
  maxFrames: number;
  autoLoopTrim: boolean;
  dither: boolean;
}

export interface WorkerFindLoopRequest {
  type: "findLoop";
  reqId: number;
  sessionId: string;
  minLen: number;
  maxLen: number;
}

export type WorkerInMessage =
  | ({ type: "setSession" } & WorkerSessionPayload)
  | WorkerOptimizeRequest
  | WorkerFindLoopRequest;

export interface WorkerFindLoopResponse {
  type: "loopFound";
  reqId: number;
  sessionId: string;
  found: boolean;
  start: number;
  end: number;
  seamDiff: number;
}

export interface WorkerOptimizeResponse {
  type: "optimized";
  reqId: number;
  sessionId: string;
  binary: ArrayBuffer;
  keptIndices: number[]; // Original indices into session frames (0..frameCount-1)
  delays: number[];
  rawFrameCount: number;
  mergedSimilarCount: number;
  motionPrunedCount: number;
  loopTrimmedCount: number;
  usedWasm: boolean;
  computeMs: number;
}

interface StoredSession {
  width: number;
  height: number;
  magic: ScreenMagic;
  isRgba: boolean;
  frameBytes: number;
  frameCount: number;
  packedFrames: Uint8Array;
  baseDelays: number[];
}

const sessions = new Map<string, StoredSession>();

// Ensure Wasm kernel is instantiated inside the Worker thread immediately
const wasmReadyPromise = initWasmOptimizer();

self.onmessage = async (event: MessageEvent<WorkerInMessage>) => {
  const msg = event.data;

  if (msg.type === "setSession") {
    sessions.set(msg.sessionId, {
      width: msg.width,
      height: msg.height,
      magic: msg.magic,
      isRgba: msg.isRgba,
      frameBytes: msg.frameBytes,
      frameCount: msg.frameCount,
      packedFrames: new Uint8Array(msg.packedFrames),
      baseDelays: msg.baseDelays,
    });
    return;
  }

  if (msg.type === "optimize") {
    await wasmReadyPromise;
    const session = sessions.get(msg.sessionId);
    if (!session || session.frameCount === 0) return;

    const t0 = performance.now();
    const start = Math.max(0, Math.min(session.frameCount - 1, msg.trimStart));
    const end = Math.max(
      start,
      Math.min(
        session.frameCount - 1,
        msg.trimEnd >= 0 && (msg.trimEnd > 0 || (msg.trimStart === 0 && session.frameCount === 1))
          ? msg.trimEnd
          : msg.trimStart === 0 && msg.trimEnd === 0 && session.frameCount > 1
            ? session.frameCount - 1
            : msg.trimEnd,
      ),
    );

    const rawCount = end - start + 1;
    const frameSlices: Uint8Array[] = [];
    const scaledDelays: number[] = [];
    const safeSpeed = Math.max(0.1, msg.speed || 1);

    for (let i = start; i <= end; i++) {
      const byteStart = i * session.frameBytes;
      frameSlices.push(session.packedFrames.subarray(byteStart, byteStart + session.frameBytes));
      scaledDelays.push(Math.max(20, Math.round((session.baseDelays[i] || 100) / safeSpeed)));
    }

    const cap = Math.max(1, Math.min(255, Math.round(msg.maxFrames || 255)));
    const simThreshold = msg.deduplicateFrames ? Math.max(0, msg.similarityThreshold || 0) : -1;

    let keptLocalIndices: number[];
    let outDelays: number[];
    let mergedSimilarCount = 0;
    let motionPrunedCount = 0;
    let loopTrimmedCount = 0;
    let usedWasm = false;

    const wasmRes =
      isWasmOptimizerReady() &&
      (msg.deduplicateFrames || msg.autoLoopTrim || msg.targetFps > 0 || frameSlices.length > cap)
        ? wasmOptimizeFrameSequence(
            frameSlices,
            scaledDelays,
            session.isRgba,
            simThreshold,
            msg.targetFps,
            cap,
            msg.autoLoopTrim,
          )
        : null;

    if (wasmRes) {
      usedWasm = true;
      keptLocalIndices = wasmRes.indices;
      outDelays = wasmRes.delays;
      mergedSimilarCount = wasmRes.mergedSimilarCount;
      motionPrunedCount = wasmRes.motionPrunedCount;
      loopTrimmedCount = wasmRes.loopTrimmedCount;
    } else {
      keptLocalIndices = frameSlices.map((_, idx) => idx);
      outDelays = scaledDelays;
    }

    // Encode surviving frames to RGB565 (if RGBA session) or slice pre-rendered RGB565
    const rawAmkFrames = keptLocalIndices.map((localIdx, k) => {
      const buf = frameSlices[localIdx];
      const data = session.isRgba
        ? encodeRgb565BE(
            new Uint8ClampedArray(buf.buffer, buf.byteOffset, buf.byteLength),
            session.width,
            session.height,
            msg.dither,
          )
        : buf;
      return { delay: outDelays[k], data };
    });

    const binary = packAmkBinary(rawAmkFrames, session.width, session.height, session.magic);
    const transferable = binary.buffer.slice(
      binary.byteOffset,
      binary.byteOffset + binary.byteLength,
    ) as ArrayBuffer;

    const keptGlobalIndices = keptLocalIndices.map((localIdx) => start + localIdx);

    const response: WorkerOptimizeResponse = {
      type: "optimized",
      reqId: msg.reqId,
      sessionId: msg.sessionId,
      binary: transferable,
      keptIndices: keptGlobalIndices,
      delays: outDelays,
      rawFrameCount: rawCount,
      mergedSimilarCount,
      motionPrunedCount,
      loopTrimmedCount,
      usedWasm: usedWasm || isWasmOptimizerReady(),
      computeMs: performance.now() - t0,
    };

    self.postMessage(response, [transferable]);
    return;
  }

  if (msg.type === "findLoop") {
    await wasmReadyPromise;
    const session = sessions.get(msg.sessionId);
    if (!session || session.frameCount < 4) {
      const emptyResp: WorkerFindLoopResponse = {
        type: "loopFound",
        reqId: msg.reqId,
        sessionId: msg.sessionId,
        found: false,
        start: 0,
        end: Math.max(0, (session?.frameCount ?? 1) - 1),
        seamDiff: 0,
      };
      self.postMessage(emptyResp);
      return;
    }

    const slices: Uint8Array[] = [];
    for (let i = 0; i < session.frameCount; i++) {
      const byteStart = i * session.frameBytes;
      slices.push(session.packedFrames.subarray(byteStart, byteStart + session.frameBytes));
    }

    const found = wasmFindGoldenLoop(slices, session.isRgba, msg.minLen, msg.maxLen);
    const resp: WorkerFindLoopResponse = found
      ? {
          type: "loopFound",
          reqId: msg.reqId,
          sessionId: msg.sessionId,
          found: true,
          start: found.start,
          end: found.end,
          seamDiff: found.seamDiff,
        }
      : {
          type: "loopFound",
          reqId: msg.reqId,
          sessionId: msg.sessionId,
          found: false,
          start: 0,
          end: session.frameCount - 1,
          seamDiff: 0,
        };
    self.postMessage(resp);
  }
};
