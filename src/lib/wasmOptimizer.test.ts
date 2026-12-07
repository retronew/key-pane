import { beforeAll, describe, expect, it } from "vite-plus/test";
import {
  initWasmOptimizer,
  isWasmOptimizerReady,
  wasmEncodeRgb565BE,
  wasmFindGoldenLoop,
  wasmOptimizeFrameSequence,
} from "./wasmOptimizer";

function makeSolidRgba(w: number, h: number, r: number, g: number, b: number): Uint8ClampedArray {
  const arr = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < arr.length; i += 4) {
    arr[i] = r;
    arr[i + 1] = g;
    arr[i + 2] = b;
    arr[i + 3] = 255;
  }
  return arr;
}

describe("Rust WebAssembly optimizer kernel", () => {
  beforeAll(async () => {
    const ok = await initWasmOptimizer();
    expect(ok).toBe(true);
    expect(isWasmOptimizerReady()).toBe(true);
  });

  it("encodes RGBA to exact Big-Endian RGB565 (both crisp and Floyd-Steinberg dither)", () => {
    const rgba = makeSolidRgba(4, 4, 255, 0, 0); // pure red -> 0xF800 in both crisp & dithered
    const crisp = wasmEncodeRgb565BE(rgba, 4, 4, false);
    const dithered = wasmEncodeRgb565BE(rgba, 4, 4, true);

    expect(crisp).not.toBeNull();
    expect(dithered).not.toBeNull();
    expect(crisp!.length).toBe(32);
    expect(crisp![0]).toBe(0xf8);
    expect(crisp![1]).toBe(0x00);
    expect(dithered![0]).toBe(0xf8);
    expect(dithered![1]).toBe(0x00);
  });

  it("detects repeating animation loops and cuts redundant cycles losslessly", () => {
    // 6-frame cycle repeated 3 times = 18 frames -> should trim to 6 frames (67% savings!)
    const cycle = [
      makeSolidRgba(8, 8, 10, 10, 10),
      makeSolidRgba(8, 8, 60, 20, 20),
      makeSolidRgba(8, 8, 120, 40, 40),
      makeSolidRgba(8, 8, 200, 80, 20),
      makeSolidRgba(8, 8, 120, 180, 60),
      makeSolidRgba(8, 8, 40, 90, 200),
    ];
    const frames = [...cycle, ...cycle, ...cycle];
    const delays = frames.map(() => 80);

    const res = wasmOptimizeFrameSequence(frames, delays, true, 1.5, 0, 255, true);
    expect(res).not.toBeNull();
    expect(res!.indices.length).toBe(6);
    expect(res!.loopTrimmedCount).toBe(12);
  });

  it("collapses low-motion holds while keeping high-motion keyframes under strict budget", () => {
    const frames = [
      makeSolidRgba(8, 8, 0, 0, 0),
      makeSolidRgba(8, 8, 2, 2, 2),       // near-static noise -> should merge
      makeSolidRgba(8, 8, 250, 250, 250), // strong keyframe
      makeSolidRgba(8, 8, 240, 240, 240), // slight drift -> drop before major flash
      makeSolidRgba(8, 8, 10, 220, 30),   // strong keyframe
    ];
    const delays = [100, 100, 100, 100, 100];

    const res = wasmOptimizeFrameSequence(frames, delays, true, 1.5, 0, 3, false);
    expect(res).not.toBeNull();
    expect(res!.indices.length).toBe(3);
    expect(res!.delays.reduce((a, b) => a + b, 0)).toBe(500);
  });

  it("locates a clean seamless short loop inside a longer non-periodic animation", () => {
    // Intro (3 frames) + clean 8-frame sine-wave loop + outro (5 frames)
    const frames: Uint8ClampedArray[] = [
      makeSolidRgba(8, 8, 5, 5, 5),
      makeSolidRgba(8, 8, 15, 25, 35),
      makeSolidRgba(8, 8, 40, 10, 80),
    ];
    for (let k = 0; k < 8; k++) {
      const v = Math.round(128 + 100 * Math.sin((k / 8) * Math.PI * 2));
      frames.push(makeSolidRgba(8, 8, v, 60, 255 - v));
    }
    frames.push(
      makeSolidRgba(8, 8, 250, 200, 10),
      makeSolidRgba(8, 8, 220, 180, 30),
      makeSolidRgba(8, 8, 190, 150, 60),
      makeSolidRgba(8, 8, 160, 110, 90),
      makeSolidRgba(8, 8, 130, 80, 120),
    );

    const found = wasmFindGoldenLoop(frames, true, 6, 10);
    expect(found).not.toBeNull();
    expect(found!.end - found!.start + 1).toBeGreaterThanOrEqual(6);
    expect(found!.end - found!.start + 1).toBeLessThanOrEqual(10);
    expect(found!.seamDiff).toBeLessThan(35);
  });
});
