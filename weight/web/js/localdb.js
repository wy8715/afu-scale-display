// IndexedDB：PWA 离线测量记录（与 Service Worker 静态缓存完全分开）
// 记录形状：uuid, ts, kg, body, status(pending|synced), createdAt, syncedAt, error

const LOCAL_DB_NAME = "afu-scale-pwa";
const LOCAL_DB_VERSION = 1;
const LOCAL_DB_STORE = "measurements";
const LOCAL_DB_MAX_RECORDS = 500;

let localDbPromise = null;

export function localOpenDb() {
  if (localDbPromise) return localDbPromise;
  localDbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB 不可用"));
      return;
    }
    const request = indexedDB.open(LOCAL_DB_NAME, LOCAL_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(LOCAL_DB_STORE)) {
        const store = db.createObjectStore(LOCAL_DB_STORE, { keyPath: "uuid" });
        store.createIndex("status", "status", { unique: false });
        store.createIndex("ts", "ts", { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB 打开失败"));
    request.onblocked = () => reject(new Error("IndexedDB 被其他页面占用"));
  });
  return localDbPromise;
}

export async function localPutRecord(record) {
  const db = await localOpenDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(LOCAL_DB_STORE, "readwrite");
    const store = tx.objectStore(LOCAL_DB_STORE);
    store.put(record);
    const allRequest = store.getAll();
    allRequest.onsuccess = () => {
      const rows = allRequest.result || [];
      if (rows.length > LOCAL_DB_MAX_RECORDS) {
        rows
          .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0))
          .slice(LOCAL_DB_MAX_RECORDS)
          .forEach((row) => store.delete(row.uuid));
      }
    };
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(tx.error || new Error("IndexedDB 写入失败"));
  });
}

export async function localPatchRecord(uuid, patch) {
  const db = await localOpenDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(LOCAL_DB_STORE, "readwrite");
    const store = tx.objectStore(LOCAL_DB_STORE);
    const getRequest = store.get(uuid);
    let updated = null;
    getRequest.onsuccess = () => {
      if (!getRequest.result) return;
      updated = { ...getRequest.result, ...patch };
      store.put(updated);
    };
    tx.oncomplete = () => resolve(updated);
    tx.onerror = () => reject(tx.error || new Error("IndexedDB 更新失败"));
  });
}

export async function localAllRecords() {
  const db = await localOpenDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(LOCAL_DB_STORE, "readonly");
    const request = tx.objectStore(LOCAL_DB_STORE).getAll();
    request.onsuccess = () => {
      const rows = request.result || [];
      rows.sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
      resolve(rows);
    };
    request.onerror = () => reject(request.error || new Error("IndexedDB 读取失败"));
  });
}

export async function localPendingRecords() {
  const rows = await localAllRecords();
  return rows
    .filter((row) => row.status === "pending")
    .sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
}
