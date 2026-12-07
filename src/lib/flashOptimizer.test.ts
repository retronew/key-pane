import { beforeAll, describe, expect, it } from "vite-plus/test";
import type { DecodedFrame } from "@/types/screen";
import { optimizeAmkFrames } from "./flashOptimizer";

beforeAll(() => {
  if (typeof globalThis.ImageData === "undefined") {
    class MockImageData {
      data: Uint8ClampedArray;
      width: number;
      height: number;
      colorSpace: PredefinedColorSpace = "srgb";
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        this.data = new Uint8ClampedArray(width * height * 4);
      }
    }
    (globalThis as unknown as { ImageData: typeof MockImageData }).ImageData = MockImageData;
  }
});

function makeSolidFrame(width: number, height: number, r: number, g: number, b: number, delay = 100): DecodedFrame {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = 255;
  }
  return {
    delay,
    imageData: { data, width, height, colorSpace: "srgb" } as ImageData,
  };
}

describe("flashOptimizer", () => {
  it("merges near-identical frames and preserves total animation duration", () => {
    const frames: DecodedFrame[] = [
      makeSolidFrame(8, 8, 100, 100, 100, 80),
      makeSolidFrame(8, 8, 102, 101, 100, 80), // ~0.5% diff -> should merge
      makeSolidFrame(8, 8, 220, 40, 40, 100),  // large diff -> should keep
      makeSolidFrame(8, 8, 221, 41, 40, 100),  // ~0.4% diff -> should merge
    ];

    const res = optimizeAmkFrames(
      frames,
      8,
      8,
      "ANIM",
      20 + 4 * 2 + 4 * 8 * 8 * 2,
      {
        similarityThreshold: 2.0,
        targetFps: 0,
        maxFrames: 10,
        trimStart: 0,
        trimEnd: 3,
        speed: 1,
        dither: false,
      },
    );

    expect(res.outputFrameCount).toBe(2);
    expect(res.mergedSimilarCount).toBe(2);
    expect(res.frames[0].delay).toBe(160);
    expect(res.frames[1].delay).toBe(200);
    expect(res.durationSec).toBeCloseTo(0.36, 4);
    expect(res.savedBytes).toBeGreaterThan(0);
  });

  it("prunes lowest-motion frames when maxFrames budget is tighter while preserving duration", () => {
    const frames: DecodedFrame[] = [
      makeSolidFrame(8, 8, 0, 0, 0, 100),
      makeSolidFrame(8, 8, 10, 10, 10, 100),    // small change from prev
      makeSolidFrame(8, 8, 250, 250, 250, 100), // big keyframe
      makeSolidFrame(8, 8, 240, 240, 240, 100), // small change from prev
      makeSolidFrame(8, 8, 20, 200, 20, 100),   // big keyframe
    ];

    const res = optimizeAmkFrames(
      frames,
      8,
      8,
      "ANIM",
      20 + 5 * 2 + 5 * 8 * 8 * 2,
      {
        similarityThreshold: 0,
        targetFps: 0,
        maxFrames: 3,
        trimStart: 0,
        trimEnd: 4,
        speed: 1,
        dither: false,
      },
    );

    expect(res.outputFrameCount).toBe(3);
    expect(res.motionPrunedCount).toBe(2);
    expect(res.durationSec).toBeCloseTo(0.5, 4);
    expect(res.optimizedBytes).toBeLessThan(res.originalBytes);
  });
});
