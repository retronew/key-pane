import type { LibraryItem } from "../types/screen";

const DB_NAME = "MatrixScreenStudioDB";
const STORE_NAME = "animations";
const PREVIEW_STORE = "devicePreviews";
const PENDING_OP_STORE = "pendingOps";
const DB_VERSION = 3;

export type PendingOpKind =
  | "upload"
  | "replace_optimize"
  | "scan_covers"
  | "load_all_anims"
  | "sync_library";

export interface PendingOperationRecord {
  id: "active";
  kind: PendingOpKind;
  label: string;
  fileName?: string;
  totalBytes?: number;
  binary?: Uint8Array;
  startedAt: number;
}

export interface CachedDevicePreview {
  key: string; // `${name}_${size}`
  name: string;
  size: number;
  width: number;
  height: number;
  totalFrames: number;
  isFullAnim: boolean;
  thumbnail: string;
  rawBytes: Uint8Array;
  contentHash?: string;
  updatedAt: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(PREVIEW_STORE)) {
        db.createObjectStore(PREVIEW_STORE, { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains(PENDING_OP_STORE)) {
        db.createObjectStore(PENDING_OP_STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("无法打开本地数据库"));
  });
  return dbPromise;
}

export async function getAllLibraryItems(): Promise<LibraryItem[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => {
      const items = (req.result || []) as LibraryItem[];
      resolve(
        items.map((item) => ({
          ...item,
          originalBuffer:
            item.originalBuffer instanceof Uint8Array
              ? item.originalBuffer
              : new Uint8Array(item.originalBuffer),
        })),
      );
    };
    req.onerror = () => reject(req.error ?? new Error("读取本地库失败"));
  });
}

export async function putLibraryItem(item: LibraryItem): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(item);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("保存本地库失败（空间可能已满）"));
  });
}

export async function deleteLibraryItem(id: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("删除本地资源失败"));
  });
}

export function makeDevicePreviewKey(name: string, size: number): string {
  return `${name.toUpperCase()}_${size}`;
}

export async function getAllDevicePreviews(): Promise<CachedDevicePreview[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PREVIEW_STORE, "readonly");
    const req = tx.objectStore(PREVIEW_STORE).getAll();
    req.onsuccess = () => {
      const list = (req.result || []) as CachedDevicePreview[];
      resolve(
        list.map((entry) => ({
          ...entry,
          rawBytes:
            entry.rawBytes instanceof Uint8Array
              ? entry.rawBytes
              : new Uint8Array(entry.rawBytes),
        })),
      );
    };
    req.onerror = () => reject(req.error ?? new Error("读取设备缓存失败"));
  });
}

export async function putDevicePreview(entry: CachedDevicePreview): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PREVIEW_STORE, "readwrite");
    tx.objectStore(PREVIEW_STORE).put(entry);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("保存设备预览缓存失败"));
  });
}

export async function deleteDevicePreview(key: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PREVIEW_STORE, "readwrite");
    tx.objectStore(PREVIEW_STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("删除设备缓存失败"));
  });
}

export async function savePendingOperation(op: Omit<PendingOperationRecord, "id">): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PENDING_OP_STORE, "readwrite");
    tx.objectStore(PENDING_OP_STORE).put({ ...op, id: "active" });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("保存中断恢复点失败"));
  });
}

export async function getPendingOperation(): Promise<PendingOperationRecord | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PENDING_OP_STORE, "readonly");
    const req = tx.objectStore(PENDING_OP_STORE).get("active");
    req.onsuccess = () => {
      const rec = req.result as PendingOperationRecord | undefined;
      if (!rec) {
        resolve(null);
        return;
      }
      resolve({
        ...rec,
        binary:
          rec.binary instanceof Uint8Array
            ? rec.binary
            : rec.binary
              ? new Uint8Array(rec.binary)
              : undefined,
      });
    };
    req.onerror = () => reject(req.error ?? new Error("读取恢复点失败"));
  });
}

export async function clearPendingOperation(): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PENDING_OP_STORE, "readwrite");
    tx.objectStore(PENDING_OP_STORE).delete("active");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("清理恢复点失败"));
  });
}
