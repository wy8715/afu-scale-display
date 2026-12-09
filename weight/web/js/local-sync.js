// PWA 离线记录同步：IndexedDB 待同步队列 → POST /api/weight
// Service Worker 只缓存静态资源；业务数据完全不进入 Cache Storage。

import { state } from "./state.js";
import {
  localOpenDb,
  localAllRecords,
  localPendingRecords,
  localPatchRecord,
  localPutRecord,
} from "./localdb.js";

const LOCAL_SYNC_INTERVAL_MS = 30000;
const LOCAL_UPLOAD_TIMEOUT_MS = 8000;

let localSyncHooks = { onUpdate: () => {}, onToast: () => {} };
let localSyncTimer = null;
let localCheckTimer = null;
let localSyncInFlight = new Set();

export function localSetSyncHooks(hooks = {}) {
  localSyncHooks = {
    onUpdate: hooks.onUpdate || (() => {}),
    onToast: hooks.onToast || (() => {}),
  };
}

function localToast(level, text) {
  try {
    localSyncHooks.onToast(level, text);
  } catch (error) {
    console.warn(error);
  }
}

export async function localRefreshRecords() {
  try {
    const rows = await localAllRecords();
    state.offline.records = rows;
    state.offline.pending = rows.filter((row) => row.status === "pending").length;
    state.offline.synced = rows.filter((row) => row.status === "synced").length;
    state.offline.storage = "ok";
    state.offline.error = null;
  } catch (error) {
    state.offline.storage = "unavailable";
    state.offline.error = error.message || "本地数据库不可用";
  }
  localSyncHooks.onUpdate();
}

async function localUploadRecord(record, { silent = false } = {}) {
  if (!record || !record.uuid || localSyncInFlight.has(record.uuid)) {
    return { ok: false, skipped: true };
  }
  localSyncInFlight.add(record.uuid);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOCAL_UPLOAD_TIMEOUT_MS);
  try {
    const payload = {
      uuid: record.uuid,
      ts: record.ts,
      kg: record.kg,
      grams: record.grams,
      stable: true,
      impedance: record.impedance,
      impedances: record.impedances || [],
      device: record.device || "AFU",
      profile: record.profile || null,
      body: record.body || null,
      user_id: record.user_id || null,
      user_name: record.user_name || null,
    };
    const response = await fetch("/api/weight", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${response.status}`);
    }
    try {
      await localPatchRecord(record.uuid, {
        status: "synced",
        syncedAt: Date.now(),
        serverId: (data.record && data.record.id) || record.uuid,
        error: null,
      });
    } catch (patchError) {
      // IndexedDB 不可用时服务端已经保存成功，不把这次上传判为失败
    }
    return { ok: true, duplicate: Boolean(data.duplicate) };
  } catch (error) {
    const message = error.name === "AbortError" ? "上传超时" : error.message || "上传失败";
    try {
      await localPatchRecord(record.uuid, { error: message });
    } catch (patchError) {
      // IndexedDB 不可用时忽略
    }
    if (!silent) console.warn("离线记录上传失败", message);
    return { ok: false, error: message };
  } finally {
    clearTimeout(timer);
    localSyncInFlight.delete(record.uuid);
  }
}

export async function localQueueMeasurement(record) {
  if (!record) return;
  let stored = true;
  try {
    await localPutRecord({ ...record, status: "pending", error: null });
  } catch (error) {
    stored = false;
    state.offline.storage = "unavailable";
    state.offline.error = error.message || "IndexedDB 不可用";
    localToast("warn", "本地存储不可用，正在尝试直接上传");
  }
  await localRefreshRecords();
  const result = await localUploadRecord(record);
  await localRefreshRecords();
  if (!result.ok && !result.skipped) {
    localToast("warn", stored ? "已保存到本机，等待联网同步" : "记录未能保存，请检查浏览器存储权限");
  }
}

export async function localSyncPending({ manual = false } = {}) {
  if (state.offline.syncing) return;
  if (state.offline.storage !== "ok") {
    if (manual) localToast("warn", "本地数据库不可用，无法同步离线记录");
    return;
  }
  let pending = [];
  try {
    pending = await localPendingRecords();
  } catch (error) {
    if (manual) localToast("err", "读取离线记录失败");
    return;
  }
  if (!pending.length) {
    if (manual) localToast("info", "没有待同步记录");
    return;
  }
  state.offline.syncing = true;
  localSyncHooks.onUpdate();
  let success = 0;
  let failed = 0;
  for (const record of pending) {
    const result = await localUploadRecord(record, { silent: !manual });
    if (result.ok) success += 1;
    else if (!result.skipped) failed += 1;
  }
  state.offline.syncing = false;
  state.offline.lastSync = Date.now();
  await localRefreshRecords();
  if (success > 0) {
    localToast(failed ? "warn" : "ok", failed ? `已同步 ${success} 条，${failed} 条待重试` : `已同步 ${success} 条离线记录`);
  } else if (failed > 0 && manual) {
    localToast("err", `${failed} 条记录仍待同步`);
  }
}

export async function localCheckBackend() {
  const previous = state.offline.online;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  let online = false;
  try {
    const response = await fetch("/api/status", {
      cache: "no-store",
      signal: controller.signal,
    });
    online = response.ok;
  } catch (error) {
    online = false;
  } finally {
    clearTimeout(timer);
  }
  state.offline.online = online;
  if (previous === true && !online) {
    localToast("warn", "后端不可达，新测量会先保存在本机");
  } else if (previous === false && online) {
    localToast("ok", "后端连接已恢复");
  }
  localSyncHooks.onUpdate();
  if (online && state.offline.pending > 0 && !state.offline.syncing) {
    await localSyncPending({ manual: false });
  }
}

export function localInitSync(hooks = {}) {
  localSetSyncHooks(hooks);
  localOpenDb()
    .then(() => {
      state.offline.storage = "ok";
      state.offline.error = null;
    })
    .catch((error) => {
      state.offline.storage = "unavailable";
      state.offline.error = error.message || "IndexedDB 不可用";
      localToast("warn", "浏览器本地数据库不可用，离线记录可能无法保存");
    })
    .finally(async () => {
      if (navigator.storage && typeof navigator.storage.persist === "function") {
        navigator.storage.persist().catch(() => {});
      }
      await localRefreshRecords();
      await localCheckBackend();
    });

  if (localCheckTimer) clearInterval(localCheckTimer);
  localCheckTimer = setInterval(() => {
    localCheckBackend().catch(() => {});
  }, LOCAL_SYNC_INTERVAL_MS);

  if (localSyncTimer) clearInterval(localSyncTimer);
  localSyncTimer = setInterval(() => {
    if (state.offline.pending > 0 && state.offline.online && !state.offline.syncing) {
      localSyncPending({ manual: false }).catch(() => {});
    }
  }, LOCAL_SYNC_INTERVAL_MS);

  window.addEventListener("online", () => {
    state.offline.online = true;
    localCheckBackend().catch(() => {});
  });
  window.addEventListener("offline", () => {
    state.offline.online = false;
    localSyncHooks.onUpdate();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      localCheckBackend().catch(() => {});
    }
  });
}
