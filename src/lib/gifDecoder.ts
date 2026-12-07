import type { DecodedFrame } from "../types/screen";

interface GifColorTable {
  length: number;
  data: Uint8Array; // RGB triplets
}

interface RawGifFrame {
  left: number;
  top: number;
  width: number;
  height: number;
  interlaced: boolean;
  delay: number; // ms
  disposalType: number;
  transparentIndex: number; // -1 if none
  colorTable: GifColorTable;
  pixels: Uint8Array;
}

function lzwDecode(minCodeSize: number, data: Uint8Array, pixelCount: number): Uint8Array {
  const MAX_STACK = 4096;
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let codeMask = (1 << codeSize) - 1;
  let available = clearCode + 2;
  let oldCode = -1;

  const prefix = new Int32Array(MAX_STACK);
  const suffix = new Uint8Array(MAX_STACK);
  const pixelStack = new Uint8Array(MAX_STACK + 1);
  const output = new Uint8Array(pixelCount);

  for (let code = 0; code < clearCode; code++) {
    prefix[code] = 0;
    suffix[code] = code;
  }

  let datum = 0;
  let bits = 0;
  let first = 0;
  let top = 0;
  let pi = 0;
  let bi = 0;

  while (pi < pixelCount) {
    if (top === 0) {
      if (bits < codeSize) {
        if (bi >= data.length) break;
        datum += data[bi++] << bits;
        bits += 8;
        continue;
      }

      let code = datum & codeMask;
      datum >>= codeSize;
      bits -= codeSize;

      if (code > available || code === eoiCode) break;

      if (code === clearCode) {
        codeSize = minCodeSize + 1;
        codeMask = (1 << codeSize) - 1;
        available = clearCode + 2;
        oldCode = -1;
        continue;
      }

      if (oldCode === -1) {
        pixelStack[top++] = suffix[code];
        oldCode = code;
        first = code;
        continue;
      }

      const inCode = code;
      if (code === available) {
        pixelStack[top++] = first;
        code = oldCode;
      }

      while (code > clearCode) {
        pixelStack[top++] = suffix[code];
        code = prefix[code];
      }

      first = suffix[code] & 0xff;
      pixelStack[top++] = first;

      if (available < MAX_STACK) {
        prefix[available] = oldCode;
        suffix[available] = first;
        available++;
        if ((available & codeMask) === 0 && available < MAX_STACK) {
          codeSize++;
          codeMask += available;
        }
      }
      oldCode = inCode;
    }

    top--;
    output[pi++] = pixelStack[top];
  }

  return output;
}

function deinterlace(pixels: Uint8Array, width: number): Uint8Array {
  const out = new Uint8Array(pixels.length);
  const rows = Math.floor(pixels.length / width);
  const offsets = [0, 4, 2, 1];
  const steps = [8, 8, 4, 2];
  let srcRow = 0;

  for (let pass = 0; pass < 4; pass++) {
    for (let dstRow = offsets[pass]; dstRow < rows; dstRow += steps[pass]) {
      out.set(pixels.subarray(srcRow * width, (srcRow + 1) * width), dstRow * width);
      srcRow++;
    }
  }
  return out;
}

/**
 * Parses and composites an animated GIF into full-canvas RGBA ImageData frames.
 * Properly handles disposal methods 0, 1, 2 (restore background), and 3 (restore previous).
 */
export async function decodeGifFrames(
  bytes: Uint8Array,
  maxFrames = 255,
  onProgress?: (percent: number) => void,
): Promise<{ frames: DecodedFrame[]; width: number; height: number; totalRawFrames: number }> {
  if (bytes.length < 14 || bytes[0] !== 0x47 || bytes[1] !== 0x49 || bytes[2] !== 0x46) {
    throw new Error("无效的 GIF 文件头");
  }

  let pos = 6; // Skip GIF87a / GIF89a
  const width = bytes[pos] | (bytes[pos + 1] << 8);
  const height = bytes[pos + 2] | (bytes[pos + 3] << 8);
  const packed = bytes[pos + 4];
  pos += 7; // lsd

  const hasGct = (packed & 0x80) !== 0;
  const gctSize = 1 << ((packed & 0x07) + 1);
  let gct: GifColorTable = { length: 0, data: new Uint8Array(0) };

  if (hasGct) {
    const byteLen = gctSize * 3;
    gct = { length: gctSize, data: bytes.subarray(pos, pos + byteLen) };
    pos += byteLen;
  }

  const readSubBlocks = (): Uint8Array => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (pos < bytes.length) {
      const len = bytes[pos++];
      if (len === 0) break;
      const end = Math.min(pos + len, bytes.length);
      chunks.push(bytes.subarray(pos, end));
      total += end - pos;
      pos = end;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.length;
    }
    return merged;
  };

  const skipSubBlocks = () => {
    while (pos < bytes.length) {
      const len = bytes[pos++];
      if (len === 0) break;
      pos = Math.min(pos + len, bytes.length);
    }
  };

  const rawFrames: RawGifFrame[] = [];
  let gceDelay = 100;
  let gceDisposal = 0;
  let gceTransparent = -1;

  while (pos < bytes.length) {
    const introducer = bytes[pos++];
    if (introducer === 0x3b) break; // Trailer

    if (introducer === 0x21) {
      // Extension block
      const label = bytes[pos++];
      if (label === 0xf9) {
        // Graphic Control Extension
        const blockSize = bytes[pos++];
        const gcePacked = bytes[pos];
        gceDisposal = (gcePacked >> 2) & 0x07;
        const hasTrans = (gcePacked & 0x01) !== 0;
        const rawDelay = bytes[pos + 1] | (bytes[pos + 2] << 8);
        gceDelay = Math.max(20, (rawDelay || 10) * 10);
        gceTransparent = hasTrans ? bytes[pos + 3] : -1;
        pos += blockSize;
        if (bytes[pos] === 0) pos++;
      } else {
        skipSubBlocks();
      }
    } else if (introducer === 0x2c) {
      // Image Descriptor
      const left = bytes[pos] | (bytes[pos + 1] << 8);
      const top = bytes[pos + 2] | (bytes[pos + 3] << 8);
      const fw = bytes[pos + 4] | (bytes[pos + 5] << 8);
      const fh = bytes[pos + 6] | (bytes[pos + 7] << 8);
      const imgPacked = bytes[pos + 8];
      pos += 9;

      const hasLct = (imgPacked & 0x80) !== 0;
      const interlaced = (imgPacked & 0x40) !== 0;
      let colorTable = gct;
      if (hasLct) {
        const lctSize = 1 << ((imgPacked & 0x07) + 1);
        const byteLen = lctSize * 3;
        colorTable = { length: lctSize, data: bytes.subarray(pos, pos + byteLen) };
        pos += byteLen;
      }

      const minCodeSize = bytes[pos++];
      const lzwData = readSubBlocks();
      let pixels = lzwDecode(minCodeSize, lzwData, fw * fh);
      if (interlaced) {
        pixels = deinterlace(pixels, fw);
      }

      rawFrames.push({
        left,
        top,
        width: fw,
        height: fh,
        interlaced,
        delay: gceDelay,
        disposalType: gceDisposal,
        transparentIndex: gceTransparent,
        colorTable,
        pixels,
      });

      // Reset GCE defaults for next frame
      gceDelay = 100;
      gceDisposal = 0;
      gceTransparent = -1;
    } else {
      break;
    }
  }

  if (rawFrames.length === 0) {
    throw new Error("GIF 中未检测到有效图像帧");
  }

  const totalRawFrames = rawFrames.length;
  const limit = Math.min(totalRawFrames, maxFrames);
  const compCanvas = document.createElement("canvas");
  compCanvas.width = width;
  compCanvas.height = height;
  const compCtx = compCanvas.getContext("2d", { willReadFrequently: true });
  if (!compCtx) throw new Error("无法创建 Canvas 2D 上下文");

  const patchCanvas = document.createElement("canvas");
  const patchCtx = patchCanvas.getContext("2d", { willReadFrequently: true });
  if (!patchCtx) throw new Error("无法创建临时 Canvas 上下文");

  const frames: DecodedFrame[] = [];
  let savedPrevious: ImageData | null = null;

  try {
    for (let i = 0; i < limit; i++) {
      const f = rawFrames[i];

      // Save canvas state before drawing if this frame asks to restore previous
      if (f.disposalType === 3) {
        savedPrevious = compCtx.getImageData(0, 0, width, height);
      }

      if (f.width > 0 && f.height > 0) {
        const patchRgba = new Uint8ClampedArray(f.width * f.height * 4);
        const ct = f.colorTable.data;
        const transIdx = f.transparentIndex;
        const pix = f.pixels;

        for (let p = 0; p < pix.length; p++) {
          const idx = pix[p];
          const o = p * 4;
          if (idx === transIdx) {
            patchRgba[o + 3] = 0;
          } else {
            const c = idx * 3;
            patchRgba[o] = ct[c] ?? 0;
            patchRgba[o + 1] = ct[c + 1] ?? 0;
            patchRgba[o + 2] = ct[c + 2] ?? 0;
            patchRgba[o + 3] = 255;
          }
        }

        patchCanvas.width = f.width;
        patchCanvas.height = f.height;
        patchCtx.putImageData(new ImageData(patchRgba, f.width, f.height), 0, 0);
        compCtx.drawImage(patchCanvas, f.left, f.top);
      }

      frames.push({
        delay: f.delay,
        imageData: compCtx.getImageData(0, 0, width, height),
      });

      // Apply disposal after capturing composited frame
      if (f.disposalType === 2) {
        compCtx.clearRect(f.left, f.top, f.width, f.height);
      } else if (f.disposalType === 3 && savedPrevious) {
        compCtx.putImageData(savedPrevious, 0, 0);
        savedPrevious = null;
      }

      if (i % 8 === 0) {
        onProgress?.(Math.round(((i + 1) / limit) * 100));
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    onProgress?.(100);
  } finally {
    compCanvas.width = 0;
    compCanvas.height = 0;
    patchCanvas.width = 0;
    patchCanvas.height = 0;
  }

  return { frames, width, height, totalRawFrames };
}
