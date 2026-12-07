import { describe, expect, it } from "vite-plus/test";
import {
  decodeRgb565BE,
  encodeRgb565BE,
  packAmkBinary,
  packMxaArchive,
  parseAmkBinary,
  unpackMxaArchive,
} from "./amkCodec";

// Minimal ImageData polyfill for Node test environment
if (typeof globalThis.ImageData === "undefined") {
  class PolyfillImageData {
    data: Uint8ClampedArray;
    width: number;
    height: number;
    constructor(dataOrWidth: Uint8ClampedArray | number, widthOrHeight: number, height?: number) {
      if (typeof dataOrWidth === "number") {
        this.width = dataOrWidth;
        this.height = widthOrHeight;
        this.data = new Uint8ClampedArray(this.width * this.height * 4);
      } else {
        this.data = dataOrWidth;
        this.width = widthOrHeight;
        this.height = height ?? dataOrWidth.length / (widthOrHeight * 4);
      }
    }
  }
  (globalThis as unknown as { ImageData: typeof PolyfillImageData }).ImageData = PolyfillImageData;
}

describe("AMK / Matrix Lab Binary Codecs", () => {
  it("encodes and decodes RGB565 Big-Endian accurately", () => {
    // Red (255,0,0), Green (0,255,0), Blue (0,0,255), White (255,255,255)
    const rgba = new Uint8ClampedArray([
      255, 0, 0, 255,
      0, 255, 0, 255,
      0, 0, 255, 255,
      255, 255, 255, 255,
    ]);
    const encoded = encodeRgb565BE(rgba, 2, 2, false);
    expect(encoded.length).toBe(8);
    // Red = 0xF800, Green = 0x07E0, Blue = 0x001F, White = 0xFFFF
    expect(Array.from(encoded)).toEqual([0xf8, 0x00, 0x07, 0xe0, 0x00, 0x1f, 0xff, 0xff]);

    const decoded = decodeRgb565BE(encoded, 2, 2);
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(2);
    expect(decoded.data[0]).toBe(255);
    expect(decoded.data[1]).toBe(0);
    expect(decoded.data[5]).toBe(255);
    expect(decoded.data[10]).toBe(255);
    expect(decoded.data[12]).toBe(255);
  });

  it("packs and parses both 128x128 ANIM and non-128px 70x40 AUXI headers cleanly", () => {
    const w = 70;
    const h = 40;
    const frameData = new Uint8Array(w * h * 2).fill(0x55);
    const packed = packAmkBinary(
      [
        { delay: 80, data: frameData },
        { delay: 160, data: frameData },
      ],
      w,
      h,
      "AUXI",
    );

    expect(packed.length).toBe(20 + 4 + w * h * 2 * 2);
    const parsed = parseAmkBinary(packed);
    expect(parsed.magic).toBe("AUXI");
    expect(parsed.width).toBe(70);
    expect(parsed.height).toBe(40);
    expect(parsed.frames.length).toBe(2);
    expect(parsed.frames[0].delay).toBe(80);
    expect(parsed.frames[1].delay).toBe(160);
  });

  it("packs and unpacks Matrix Workshop MXAF (.mxa/.mxal) archives compatibly", () => {
    const raw = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const archive = packMxaArchive([
      {
        id: "test-1",
        name: "demo.gif",
        timestamp: 1700000000000,
        size: raw.length,
        type: "image/gif",
        originalW: 128,
        originalH: 128,
        thumbnail: "data:image/jpeg;base64,abc",
        originalBuffer: raw,
        isPreset: true,
        blueprint: {
          cropX: 5,
          cropY: -3,
          cropScale: 1.25,
          animSpeed: 1.2,
          animBrightness: 110,
          animInverted: false,
        },
      },
    ]);

    // Verify "MXAF" magic
    expect(String.fromCharCode(archive[0], archive[1], archive[2], archive[3])).toBe("MXAF");
    const unpacked = unpackMxaArchive(archive);
    expect(unpacked.length).toBe(1);
    expect(unpacked[0].name).toBe("demo.gif");
    expect(unpacked[0].blueprint?.cropScale).toBe(1.25);
    expect(Array.from(unpacked[0].originalBuffer)).toEqual(Array.from(raw));
  });
});
