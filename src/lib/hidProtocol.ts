import { XzReadableStream } from "xz-decompress";
import type {
  DeviceConfigJson,
  DeviceFileEntry,
  ScreenMagic,
  ScreenSpec,
  TransferProgress,
} from "../types/screen";

/**
 * Matrix Lab / AMK / Faukwaa WebHID Protocol Constants
 * Extracted directly from https://www.faukwaa.com/
 */
export const HID_FILTER: HIDDeviceFilter = {
  usagePage: 0xff60, // 65376 (Standard QMK / VIA / Vial Raw HID)
  usage: 0x61, // 97
};

export const REPORT_SIZE = 32;
export const CHUNK_SIZE = 24; // Max payload bytes per FILE_READ / FILE_WRITE packet

export const PREFIX_AMK = 0xfd; // 253
export const PREFIX_VIAL = 0xfe; // 254
export const ACK_OK = 0xaa; // 170

export const OP = {
  GET_FILE_COUNT: 35, // 0x23
  GET_FILE_INFO: 36, // 0x24
  FILE_OPEN: 37, // 0x25
  FILE_WRITE: 38, // 0x26
  FILE_READ: 39, // 0x27
  FILE_CLOSE: 40, // 0x28
  FILE_DELETE: 41, // 0x29
  SYNC_DATETIME: 55, // 0x37
  DISPLAY_CONTROL: 59, // 0x3B (0=pause, 1=aux refresh, 2=anim refresh)
} as const;

interface PendingRequest {
  prefix: number;
  opCode: number;
  resolve: (data: Uint8Array) => void;
  reject: (err: Error) => void;
  deadline: number;
}

export interface SavedHidDeviceHint {
  vendorId: number;
  productId: number;
  productName?: string;
}

export interface ConnectedDeviceInfo {
  productName: string;
  vendorId: number;
  productId: number;
  config: DeviceConfigJson | null;
  screenSpec: ScreenSpec;
  hasAuxDisplay: boolean;
}

function matchesRawHidInterface(device: HIDDevice): boolean {
  if (!device.collections || device.collections.length === 0) return true;
  return device.collections.some(
    (c) => c.usagePage === HID_FILTER.usagePage && c.usage === HID_FILTER.usage,
  );
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * High-performance, hardware-safe WebHID client for Matrix Lab / AMK keyboards.
 *
 * Optimizations over the original faukwaa web tool:
 * 1. Reusable 32-byte TX buffer (zero per-packet heap allocations during transfers).
 * 2. Single persistent inputreport listener + 100ms watchdog interval instead of
 *    creating & clearing 40,000+ setTimeout handles per upload.
 * 3. No artificial 2,000ms stall after FILE_OPEN or 15ms per-packet sleep.
 * 4. Adaptive retry backoff (60ms -> 150ms -> 300ms) instead of fixed 500ms stalls.
 * 5. Safe AbortSignal cancellation that always sends FILE_CLOSE so flash stays healthy.
 */
export class MatrixHidClient {
  private device: HIDDevice | null = null;
  private pending: PendingRequest | null = null;
  private watchdogTimer: number | null = null;
  private txBuffer = new Uint8Array(REPORT_SIZE);
  private busy = false;
  private onDisconnectCb: (() => void) | null = null;
  private onHotPlugCb: ((device: HIDDevice) => void) | null = null;

  private readonly handleHidConnect = (event: HIDConnectionEvent) => {
    if (this.isConnected) return;
    if (matchesRawHidInterface(event.device)) {
      this.onHotPlugCb?.(event.device);
    }
  };

  private readonly handleInputReport = (event: HIDInputReportEvent) => {
    const req = this.pending;
    if (!req) return;

    const data = new Uint8Array(
      event.data.buffer,
      event.data.byteOffset,
      event.data.byteLength,
    );

    if (req.prefix === PREFIX_AMK) {
      if (data[0] === PREFIX_AMK && data[1] === req.opCode) {
        this.pending = null;
        req.resolve(data);
      }
    } else {
      // Vial responses do not echo prefix; ignore unsolicited AMK status frames
      const isUnsolicitedAmk =
        data[0] === PREFIX_AMK &&
        (data[1] === 60 ||
          ([28, 29, 66, 69].includes(data[1]) && data[2] === ACK_OK));
      if (!isUnsolicitedAmk) {
        this.pending = null;
        req.resolve(data);
      }
    }
  };

  private readonly handleHidDisconnect = (event: HIDConnectionEvent) => {
    if (this.device && event.device === this.device) {
      this.cleanup();
      this.onDisconnectCb?.();
    }
  };

  get isConnected(): boolean {
    return Boolean(this.device?.opened);
  }

  get isBusy(): boolean {
    return this.busy;
  }

  get productName(): string {
    return this.device?.productName || "Matrix Keyboard";
  }

  get vendorId(): number | undefined {
    return this.device?.vendorId;
  }

  get productId(): number | undefined {
    return this.device?.productId;
  }

  onDisconnect(cb: () => void) {
    this.onDisconnectCb = cb;
  }

  /**
   * Listens for previously authorized Raw HID keyboards being plugged back in (hot-plug).
   * Returns an unsubscribe cleanup function.
   */
  onHotPlug(cb: (device: HIDDevice) => void): () => void {
    this.onHotPlugCb = cb;
    if ("hid" in navigator) {
      navigator.hid.removeEventListener("connect", this.handleHidConnect);
      navigator.hid.addEventListener("connect", this.handleHidConnect);
    }
    return () => {
      if (this.onHotPlugCb === cb) {
        this.onHotPlugCb = null;
      }
      if ("hid" in navigator) {
        navigator.hid.removeEventListener("connect", this.handleHidConnect);
      }
    };
  }

  private startWatchdog() {
    if (this.watchdogTimer !== null) return;
    this.watchdogTimer = window.setInterval(() => {
      const req = this.pending;
      if (req && performance.now() > req.deadline) {
        this.pending = null;
        req.reject(new Error(`Timeout (Op 0x${req.opCode.toString(16)})`));
      }
    }, 100);
  }

  private stopWatchdog() {
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private async openAndInspectDevice(selected: HIDDevice): Promise<ConnectedDeviceInfo> {
    if (this.device && this.device !== selected) {
      await this.disconnect();
    }

    this.device = selected;
    if (!this.device.opened) {
      await this.device.open();
    }

    this.device.removeEventListener("inputreport", this.handleInputReport);
    this.device.addEventListener("inputreport", this.handleInputReport);
    navigator.hid.removeEventListener("disconnect", this.handleHidDisconnect);
    navigator.hid.addEventListener("disconnect", this.handleHidDisconnect);
    this.startWatchdog();

    // Try reading Vial XZ-compressed keyboard config to auto-detect screen dimensions
    const config = await this.readVialDeviceConfig().catch(() => null);
    const { screenSpec, hasAuxDisplay } = extractScreenSpec(config);

    return {
      productName: config?.name || this.device.productName || "Matrix Keyboard",
      vendorId: this.device.vendorId,
      productId: this.device.productId,
      config,
      screenSpec,
      hasAuxDisplay,
    };
  }

  async connect(): Promise<ConnectedDeviceInfo> {
    if (!("hid" in navigator)) {
      throw new Error("当前浏览器不支持 WebHID，请使用最新版 Chrome 或 Edge 浏览器。");
    }

    const devices = await navigator.hid.requestDevice({
      filters: [HID_FILTER],
    });

    if (!devices.length) {
      throw new Error("CANCELLED");
    }

    return this.openAndInspectDevice(devices[0]);
  }

  /**
   * Silently reconnects to a previously authorized Matrix/AMK keyboard without showing
   * a browser chooser dialog. Prioritizes the last connected device (VID/PID/name).
   */
  async tryAutoReconnect(
    preferred?: SavedHidDeviceHint | null,
    specificDevice?: HIDDevice,
  ): Promise<ConnectedDeviceInfo | null> {
    if (!("hid" in navigator) || this.isConnected) return null;

    let candidate: HIDDevice | undefined;
    if (specificDevice && matchesRawHidInterface(specificDevice)) {
      candidate = specificDevice;
    } else {
      const granted = await navigator.hid.getDevices();
      const eligible = granted.filter(matchesRawHidInterface);
      if (eligible.length === 0) return null;

      if (preferred) {
        candidate =
          eligible.find(
            (d) =>
              d.vendorId === preferred.vendorId &&
              d.productId === preferred.productId &&
              (!preferred.productName || d.productName === preferred.productName),
          ) ??
          eligible.find(
            (d) => d.vendorId === preferred.vendorId && d.productId === preferred.productId,
          ) ??
          eligible[0];
      } else {
        candidate = eligible[0];
      }
    }

    if (!candidate) return null;
    try {
      return await this.openAndInspectDevice(candidate);
    } catch {
      this.cleanup();
      return null;
    }
  }

  async disconnect(): Promise<void> {
    const dev = this.device;
    this.cleanup();
    if (dev?.opened) {
      try {
        await dev.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  private cleanup() {
    this.stopWatchdog();
    if (this.pending) {
      const req = this.pending;
      this.pending = null;
      req.reject(new Error("设备已断开连接"));
    }
    if (this.device) {
      this.device.removeEventListener("inputreport", this.handleInputReport);
    }
    if ("hid" in navigator) {
      navigator.hid.removeEventListener("disconnect", this.handleHidDisconnect);
    }
    this.device = null;
    this.busy = false;
  }

  /**
   * Low-level single packet exchange using reusable TX buffer.
   */
  private sendPacket(
    prefix: number,
    opCode: number,
    payloadLength: number,
    timeoutMs = 2000,
  ): Promise<Uint8Array> {
    if (!this.device?.opened) {
      return Promise.reject(new Error("设备未连接"));
    }

    // Zero trailing bytes in reusable buffer
    if (payloadLength + 2 < REPORT_SIZE) {
      this.txBuffer.fill(0, payloadLength + 2);
    }
    this.txBuffer[0] = prefix;
    this.txBuffer[1] = opCode;

    return new Promise<Uint8Array>((resolve, reject) => {
      this.pending = {
        prefix,
        opCode,
        resolve,
        reject,
        deadline: performance.now() + timeoutMs,
      };

      this.device!.sendReport(0, this.txBuffer).catch((err: unknown) => {
        if (this.pending?.resolve === resolve) {
          this.pending = null;
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  async sendAmkCommand(
    opCode: number,
    payload: ArrayLike<number> = [],
    timeoutMs = 2500,
  ): Promise<Uint8Array> {
    for (let i = 0; i < payload.length && i < REPORT_SIZE - 2; i++) {
      this.txBuffer[2 + i] = payload[i];
    }
    return this.sendPacket(PREFIX_AMK, opCode, payload.length, timeoutMs);
  }

  /**
   * Reads the keyboard's Vial XZ-compressed JSON definition to auto-detect screen size.
   */
  private async readVialDeviceConfig(): Promise<DeviceConfigJson | null> {
    if (!this.device?.opened) return null;

    // 1. Get definition byte size: [0xFE, 0x01]
    const sizeResp = await this.sendPacket(PREFIX_VIAL, 1, 0, 2000);
    const totalSize = new DataView(
      sizeResp.buffer,
      sizeResp.byteOffset,
      sizeResp.byteLength,
    ).getUint32(0, true);

    if (totalSize === 0 || totalSize > 2_000_000) {
      return null;
    }

    // 2. Read 32-byte chunks: [0xFE, 0x02, blockIndex(u32 LE)]
    const compressed = new Uint8Array(totalSize);
    let offset = 0;
    let blockIndex = 0;

    while (offset < totalSize) {
      this.txBuffer[2] = blockIndex & 0xff;
      this.txBuffer[3] = (blockIndex >> 8) & 0xff;
      this.txBuffer[4] = (blockIndex >> 16) & 0xff;
      this.txBuffer[5] = (blockIndex >> 24) & 0xff;
      const chunk = await this.sendPacket(PREFIX_VIAL, 2, 4, 2500);
      const copyLen = Math.min(totalSize - offset, REPORT_SIZE);
      compressed.set(chunk.subarray(0, copyLen), offset);
      offset += REPORT_SIZE;
      blockIndex++;
    }

    // Verify XZ magic bytes (0xFD, 0x37)
    if (compressed[0] !== 0xfd || compressed[1] !== 0x37) {
      return null;
    }

    const inputStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(compressed);
        controller.close();
      },
    });

    const reader = new XzReadableStream(inputStream).getReader();
    const parts: Uint8Array[] = [];
    let outLen = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        parts.push(value);
        outLen += value.length;
      }
    }

    const combined = new Uint8Array(outLen);
    let pos = 0;
    for (const part of parts) {
      combined.set(part, pos);
      pos += part.length;
    }

    return JSON.parse(new TextDecoder("utf-8").decode(combined)) as DeviceConfigJson;
  }

  /**
   * Lists all files stored in the keyboard's internal flash filesystem.
   */
  async listFiles(): Promise<DeviceFileEntry[]> {
    if (!this.device?.opened) throw new Error("设备未连接");
    if (this.busy) throw new Error("设备正在传输中，请稍候");

    const countResp = await this.sendAmkCommand(OP.GET_FILE_COUNT, [], 2500);
    if (!countResp || countResp[2] !== ACK_OK) {
      throw new Error("读取文件系统失败，请确认键盘固件支持屏幕存储协议");
    }

    const count = countResp[3];
    const files: DeviceFileEntry[] = [];

    for (let i = 0; i < count; i++) {
      const info = await this.sendAmkCommand(OP.GET_FILE_INFO, [i], 2000);
      if (info && info[2] === ACK_OK && info.byteLength >= 20) {
        const view = new DataView(info.buffer, info.byteOffset, info.byteLength);
        const nameBytes: number[] = [];
        for (let b = 3; b < 16; b++) {
          const val = view.getUint8(b);
          if (val === 0) break;
          nameBytes.push(val);
        }

        const rawName = new Uint8Array(nameBytes);
        let name = "";
        try {
          name = new TextDecoder("utf-8", { fatal: true }).decode(rawName);
        } catch {
          try {
            name = new TextDecoder("gbk").decode(rawName);
          } catch {
            name = `FILE_${i}`;
          }
        }

        const size = view.getUint32(16, true);
        const dotIdx = name.lastIndexOf(".");
        const ext = dotIdx !== -1 ? name.slice(dotIdx + 1).toUpperCase() : "RAW";
        const isSystem = name.toUpperCase().endsWith(".ABW");

        files.push({ index: i, name, size, ext, isSystem });
      }
    }

    return files;
  }

  /**
   * Deletes a file on keyboard flash by index.
   */
  async deleteFile(index: number): Promise<void> {
    if (!this.device?.opened) throw new Error("设备未连接");
    if (this.busy) throw new Error("设备正在传输中");

    const resp = await this.sendAmkCommand(OP.FILE_DELETE, [index], 5000);
    if (!resp || resp[2] !== ACK_OK) {
      throw new Error("删除文件失败");
    }
  }

  /**
   * Reads a file (or its first `maxBytes` prefix) from keyboard flash with live throughput telemetry & abort support.
   */
  async readFile(
    file: DeviceFileEntry,
    onProgress?: (p: TransferProgress) => void,
    signal?: AbortSignal,
    maxBytes?: number,
  ): Promise<Uint8Array> {
    if (!this.device?.opened) throw new Error("设备未连接");
    if (this.busy) throw new Error("已有传输任务正在进行");

    const targetSize =
      maxBytes !== undefined ? Math.min(file.size, Math.max(0, maxBytes)) : file.size;

    this.busy = true;
    let handle: number | null = null;

    const reportProgress = (
      phase: TransferProgress["phase"],
      transferredBytes: number,
      startTime: number,
      retries: number,
      message: string,
    ) => {
      if (!onProgress) return;
      const elapsedSec = Math.max(0.05, (performance.now() - startTime) / 1000);
      const bytesPerSec = transferredBytes / elapsedSec;
      const remaining = Math.max(0, targetSize - transferredBytes);
      const etaSeconds = bytesPerSec > 100 ? remaining / bytesPerSec : 0;
      const percent = targetSize > 0 ? Math.min(100, (transferredBytes / targetSize) * 100) : 100;
      onProgress({
        phase,
        direction: "download",
        fileName: file.name,
        transferredBytes,
        totalBytes: targetSize,
        percent,
        bytesPerSec,
        etaSeconds,
        retries,
        message,
      });
    };

    const startTime = performance.now();
    try {
      reportProgress("opening", 0, startTime, 0, `正在打开 ${file.name}...`);

      // Pause TFT screen animation so MCU SPI Flash bus isn't contending with HID reads
      await this.sendAmkCommand(OP.DISPLAY_CONTROL, [0], 400).catch(() => {});

      // Reset any leaked handle first (matches official firmware safety practice)
      await this.sendAmkCommand(OP.FILE_CLOSE, [255], 1000).catch(() => {});
      await sleep(25);

      const openResp = await this.sendAmkCommand(
        OP.FILE_OPEN,
        [file.index, 1, 0],
        3000,
      );
      if (!openResp || openResp[2] !== ACK_OK) {
        throw new Error("无法打开设备文件通道");
      }
      handle = openResp[3];

      const result = new Uint8Array(targetSize);
      const transferStart = performance.now();
      let offset = 0;
      let consecutiveRetries = 0;
      let totalRetries = 0;
      let lastReportTime = 0;
      const maxRetries = 15;

      while (offset < targetSize) {
        if (signal?.aborted) {
          throw new Error("ABORTED");
        }

        const chunkLen = Math.min(targetSize - offset, CHUNK_SIZE);
        this.txBuffer[2] = handle;
        this.txBuffer[3] = chunkLen;
        this.txBuffer[4] = offset & 0xff;
        this.txBuffer[5] = (offset >> 8) & 0xff;
        this.txBuffer[6] = (offset >> 16) & 0xff;
        this.txBuffer[7] = (offset >> 24) & 0xff;

        try {
          const resp = await this.sendPacket(PREFIX_AMK, OP.FILE_READ, 6, 3000);
          if (!resp || resp[2] !== ACK_OK) {
            throw new Error("DeviceBusy");
          }

          result.set(resp.subarray(8, 8 + chunkLen), offset);
          offset += chunkLen;
          consecutiveRetries = 0;

          const now = performance.now();
          if (now - lastReportTime >= 65 || offset >= targetSize) {
            lastReportTime = now;
            reportProgress(
              "transferring",
              offset,
              transferStart,
              totalRetries,
              `正在读取 ${file.name}...`,
            );
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("Timeout") && msg !== "DeviceBusy") {
            throw err;
          }
          consecutiveRetries++;
          totalRetries++;
          if (consecutiveRetries >= maxRetries) {
            throw new Error("读取连续超时，请检查 USB 连接");
          }
          await sleep(Math.min(350, 60 * consecutiveRetries));
        }
      }

      reportProgress("closing", targetSize, transferStart, totalRetries, "正在关闭读取通道...");
      return result;
    } finally {
      if (handle !== null) {
        await this.sendAmkCommand(OP.FILE_CLOSE, [handle], 1000).catch(() => {});
      }
      await this.sendAmkCommand(OP.DISPLAY_CONTROL, [2], 400).catch(() => {});
      this.busy = false;
    }
  }

  /**
   * Single-handle ultra-fast cover scanner: opens the file ONCE, reads 24B header,
   * computes exact Frame 0 length, and continues reading seamlessly on the same handle!
   */
  async readFileFirstFrame(
    file: DeviceFileEntry,
    onProgress?: (p: TransferProgress) => void,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; isFullFile: boolean }> {
    if (!this.device?.opened) throw new Error("设备未连接");
    if (this.busy) throw new Error("已有传输任务正在进行");

    this.busy = true;
    let handle: number | null = null;
    const startTime = performance.now();

    try {
      await this.sendAmkCommand(OP.DISPLAY_CONTROL, [0], 400).catch(() => {});
      await this.sendAmkCommand(OP.FILE_CLOSE, [255], 1000).catch(() => {});
      await sleep(20);

      const openResp = await this.sendAmkCommand(OP.FILE_OPEN, [file.index, 1, 0], 3000);
      if (!openResp || openResp[2] !== ACK_OK) {
        throw new Error("无法打开设备文件通道");
      }
      handle = openResp[3];

      // 1. Read first 24 bytes (1 single HID report) to parse AMK header
      const firstChunkLen = Math.min(file.size, CHUNK_SIZE);
      this.txBuffer[2] = handle;
      this.txBuffer[3] = firstChunkLen;
      this.txBuffer[4] = 0;
      this.txBuffer[5] = 0;
      this.txBuffer[6] = 0;
      this.txBuffer[7] = 0;
      const headResp = await this.sendPacket(PREFIX_AMK, OP.FILE_READ, 6, 3000);
      if (!headResp || headResp[2] !== ACK_OK) {
        throw new Error("无法读取动画文件头");
      }
      const headerBytes = headResp.subarray(8, 8 + firstChunkLen).slice();

      let neededBytes = file.size;
      if (headerBytes.length >= 20) {
        const tag = String.fromCharCode(
          headerBytes[0],
          headerBytes[1],
          headerBytes[2],
          headerBytes[3],
        );
        if (tag === "ANIM" || tag === "AUXI" || tag === "ABIT") {
          const view = new DataView(
            headerBytes.buffer,
            headerBytes.byteOffset,
            headerBytes.byteLength,
          );
          const headerSize = view.getUint16(4, true);
          if (headerSize === 20) {
            const dataOffset = view.getUint16(6, true);
            const width = view.getUint16(12, true);
            const height = view.getUint16(14, true);
            const format = view.getUint16(16, true);
            if (width > 0 && height > 0 && width <= 1024 && height <= 1024) {
              const oneFrameBytes =
                format === 1 || tag === "ABIT"
                  ? Math.ceil((width * height) / 8)
                  : width * height * 2;
              neededBytes = Math.min(file.size, dataOffset + oneFrameBytes);
            }
          }
        }
      }

      const result = new Uint8Array(neededBytes);
      result.set(headerBytes.subarray(0, Math.min(neededBytes, headerBytes.length)), 0);

      let offset = headerBytes.length;
      let consecutiveRetries = 0;
      let totalRetries = 0;
      let lastReportTime = 0;
      const transferStart = performance.now();

      while (offset < neededBytes) {
        if (signal?.aborted) throw new Error("ABORTED");
        const chunkLen = Math.min(neededBytes - offset, CHUNK_SIZE);
        this.txBuffer[2] = handle;
        this.txBuffer[3] = chunkLen;
        this.txBuffer[4] = offset & 0xff;
        this.txBuffer[5] = (offset >> 8) & 0xff;
        this.txBuffer[6] = (offset >> 16) & 0xff;
        this.txBuffer[7] = (offset >> 24) & 0xff;

        try {
          const resp = await this.sendPacket(PREFIX_AMK, OP.FILE_READ, 6, 3000);
          if (!resp || resp[2] !== ACK_OK) throw new Error("DeviceBusy");
          result.set(resp.subarray(8, 8 + chunkLen), offset);
          offset += chunkLen;
          consecutiveRetries = 0;

          const now = performance.now();
          if (onProgress && (now - lastReportTime >= 65 || offset >= neededBytes)) {
            lastReportTime = now;
            const elapsed = Math.max(0.05, (now - transferStart) / 1000);
            const bps = offset / elapsed;
            onProgress({
              phase: "transferring",
              direction: "download",
              fileName: file.name,
              transferredBytes: offset,
              totalBytes: neededBytes,
              percent: Math.min(100, (offset / Math.max(1, neededBytes)) * 100),
              bytesPerSec: bps,
              etaSeconds: bps > 100 ? Math.max(0, neededBytes - offset) / bps : 0,
              retries: totalRetries,
              message: `扫描封面 ${file.name}...`,
            });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("Timeout") && msg !== "DeviceBusy") throw err;
          consecutiveRetries++;
          totalRetries++;
          if (consecutiveRetries >= 15) throw new Error("扫描封面超时，请检查 USB 连接");
          await sleep(Math.min(350, 60 * consecutiveRetries));
        }
      }

      if (onProgress && offset <= firstChunkLen) {
        const elapsed = Math.max(0.05, (performance.now() - startTime) / 1000);
        onProgress({
          phase: "done",
          direction: "download",
          fileName: file.name,
          transferredBytes: neededBytes,
          totalBytes: neededBytes,
          percent: 100,
          bytesPerSec: neededBytes / elapsed,
          etaSeconds: 0,
          retries: 0,
          message: `已完成 ${file.name}`,
        });
      }

      return { bytes: result, isFullFile: result.length >= file.size };
    } finally {
      if (handle !== null) {
        await this.sendAmkCommand(OP.FILE_CLOSE, [handle], 1000).catch(() => {});
      }
      await this.sendAmkCommand(OP.DISPLAY_CONTROL, [2], 400).catch(() => {});
      this.busy = false;
    }
  }

  /**
   * High-speed, hardware-safe upload to keyboard flash.
   */
  async uploadFile(
    fileName: string,
    data: Uint8Array,
    options?: {
      refreshDisplay?: boolean;
      onProgress?: (p: TransferProgress) => void;
      signal?: AbortSignal;
    },
  ): Promise<void> {
    if (!this.device?.opened) throw new Error("设备未连接");
    if (this.busy) throw new Error("已有传输任务正在进行");

    const safeName = sanitizeDosFileName(fileName);
    const totalSize = data.length;
    const onProgress = options?.onProgress;
    const signal = options?.signal;

    this.busy = true;
    let handle: number | null = null;
    let succeeded = false;

    const reportProgress = (
      phase: TransferProgress["phase"],
      transferredBytes: number,
      startTime: number,
      retries: number,
      message: string,
    ) => {
      if (!onProgress) return;
      const elapsedSec = Math.max(0.05, (performance.now() - startTime) / 1000);
      const bytesPerSec = transferredBytes / elapsedSec;
      const remaining = Math.max(0, totalSize - transferredBytes);
      const etaSeconds = bytesPerSec > 100 ? remaining / bytesPerSec : 0;
      const percent = totalSize > 0 ? Math.min(100, (transferredBytes / totalSize) * 100) : 100;
      onProgress({
        phase,
        direction: "upload",
        fileName: safeName,
        transferredBytes,
        totalBytes: totalSize,
        percent,
        bytesPerSec,
        etaSeconds,
        retries,
        message,
      });
    };

    const startTime = performance.now();
    try {
      reportProgress(
        "opening",
        0,
        startTime,
        0,
        `正在准备闪存空间 (${safeName})，请勿断开键盘...`,
      );

      // Pause TFT animation during flash writes to eliminate SPI Flash bus contention
      await this.sendAmkCommand(OP.DISPLAY_CONTROL, [0], 400).catch(() => {});

      const nameBytes = new TextEncoder().encode(safeName);
      // Wait up to 20s for flash sector erase on FILE_OPEN
      const openResp = await this.sendAmkCommand(
        OP.FILE_OPEN,
        [255, 0, ...nameBytes],
        20_000,
      );
      if (!openResp || openResp[2] !== ACK_OK) {
        throw new Error("打开设备写入通道失败（闪存可能已满或设备忙碌）");
      }
      handle = openResp[3];

      // Brief settle delay (60ms); retry loop handles flash page busy seamlessly
      await sleep(60);

      const transferStart = performance.now();
      let offset = 0;
      let consecutiveRetries = 0;
      let totalRetries = 0;
      let lastReportTime = 0;
      const maxRetries = 20;

      while (offset < totalSize) {
        if (signal?.aborted) {
          throw new Error("ABORTED");
        }

        const chunkLen = Math.min(totalSize - offset, CHUNK_SIZE);
        this.txBuffer[2] = handle;
        this.txBuffer[3] = chunkLen;
        this.txBuffer[4] = offset & 0xff;
        this.txBuffer[5] = (offset >> 8) & 0xff;
        this.txBuffer[6] = (offset >> 16) & 0xff;
        this.txBuffer[7] = (offset >> 24) & 0xff;
        this.txBuffer.set(data.subarray(offset, offset + chunkLen), 8);

        try {
          const resp = await this.sendPacket(
            PREFIX_AMK,
            OP.FILE_WRITE,
            6 + chunkLen,
            3000,
          );
          if (!resp || resp[2] !== ACK_OK) {
            throw new Error("DeviceBusy");
          }

          offset += chunkLen;
          consecutiveRetries = 0;

          const now = performance.now();
          if (now - lastReportTime >= 65 || offset >= totalSize) {
            lastReportTime = now;
            reportProgress(
              "transferring",
              offset,
              transferStart,
              totalRetries,
              `正在高速写入 ${safeName}...`,
            );
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("Timeout") && msg !== "DeviceBusy") {
            throw err;
          }
          consecutiveRetries++;
          totalRetries++;
          if (consecutiveRetries >= maxRetries) {
            throw new Error(
              msg.includes("Timeout") ? "写入连续超时丢包" : "设备闪存持续忙碌拒绝写入",
            );
          }
          // Adaptive short backoff instead of hardcoded 500ms
          await sleep(Math.min(400, 60 * consecutiveRetries));
        }
      }

      reportProgress("closing", totalSize, transferStart, totalRetries, "写入完成，正在提交闪存...");
      succeeded = true;
    } finally {
      if (handle !== null) {
        await this.sendAmkCommand(OP.FILE_CLOSE, [handle], 1500).catch(() => {});
        await sleep(80);
        if (succeeded && options?.refreshDisplay !== false) {
          await this.sendAmkCommand(OP.DISPLAY_CONTROL, [2], 1000).catch(() => {});
        }
      }
      this.busy = false;
    }
  }

  /**
   * Syncs local PC DateTime to keyboard auxiliary display.
   */
  async syncDateTime(): Promise<void> {
    if (!this.device?.opened) throw new Error("设备未连接");
    if (this.busy) throw new Error("设备正在传输中");

    const now = new Date();
    const payload = [
      (now.getFullYear() >> 8) & 0xff,
      now.getFullYear() & 0xff,
      now.getMonth() + 1,
      now.getDate(),
      now.getDay() === 0 ? 7 : now.getDay(),
      now.getHours(),
      now.getMinutes(),
      now.getSeconds(),
    ];
    const resp = await this.sendAmkCommand(OP.SYNC_DATETIME, payload, 2000);
    if (!resp || resp[2] !== ACK_OK) {
      throw new Error("设备未响应时间同步指令");
    }
    await this.sendAmkCommand(OP.DISPLAY_CONTROL, [1], 1000).catch(() => {});
  }
}

export function extractScreenSpec(config: DeviceConfigJson | null): {
  screenSpec: ScreenSpec;
  hasAuxDisplay: boolean;
} {
  let hasAuxDisplay = false;
  if (config?.amk_aux_display) {
    hasAuxDisplay = true;
  } else if (Array.isArray(config?.amkFeature)) {
    hasAuxDisplay = config.amkFeature.some(
      (f) => typeof f === "object" && f !== null && "aux_display_params" in f,
    );
  }

  if (config?.matrix_screen) {
    const w = parseInt(String(config.matrix_screen.width ?? 128), 10) || 128;
    const h = parseInt(String(config.matrix_screen.height ?? 128), 10) || 128;
    const rawMagic = (config.matrix_screen.type || "ANIM").toUpperCase();
    const magic: ScreenMagic =
      rawMagic === "AUXI" || rawMagic === "ABIT" ? rawMagic : "ANIM";
    return {
      screenSpec: {
        id: `device-${w}x${h}-${magic.toLowerCase()}`,
        label: `${w} × ${h} (设备自动识别 ${magic})`,
        width: w,
        height: h,
        magic,
        source: "device",
      },
      hasAuxDisplay,
    };
  }

  if (hasAuxDisplay) {
    const auxParams = Array.isArray(config?.amkFeature)
      ? config.amkFeature.find(
          (f): f is { aux_display_params: { width?: number; height?: number } } =>
            typeof f === "object" && f !== null && "aux_display_params" in f,
        )?.aux_display_params
      : config?.amk_aux_display;
    const w = parseInt(String(auxParams?.width ?? 70), 10) || 70;
    const h = parseInt(String(auxParams?.height ?? 40), 10) || 40;
    return {
      screenSpec: {
        id: `device-${w}x${h}-auxi`,
        label: `${w} × ${h} (辅助屏 AUXI)`,
        width: w,
        height: h,
        magic: "AUXI",
        source: "device",
      },
      hasAuxDisplay: true,
    };
  }

  return {
    screenSpec: {
      id: "128x128-anim",
      label: "128 × 128 (主屏 ANIM)",
      width: 128,
      height: 128,
      magic: "ANIM",
      source: "preset",
    },
    hasAuxDisplay: false,
  };
}

/**
 * Generates an 8.3 uppercase ASCII filename compatible with AMK FAT/LittleFS flash storage.
 */
export function generateAutoFileName(prefix = "M"): string {
  const hex = (Date.now() % 0x0fffffff).toString(16).toUpperCase().padStart(7, "0");
  return `${prefix.slice(0, 1).toUpperCase()}${hex}.CRS`;
}

export function sanitizeDosFileName(input: string): string {
  const cleaned = input
    .trim()
    .toUpperCase()
    .replace(/\.CRS$/i, "")
    .replace(/[^A-Z0-9_]/g, "");
  const base = (cleaned || generateAutoFileName().slice(0, 8)).slice(0, 8);
  return `${base}.CRS`;
}

export const hidClient = new MatrixHidClient();
