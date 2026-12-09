const LIVE_HOLD_MS = 90_000;

export const state = {
  users: [],
  records: [],
  suggestion: null,
  trendRange: 7,
  live: null,
  selectedId: null,
  filterUser: null,
  connected: false,
  latency: null,
  // 后端下发的资料包（十六进制），连接体脂秤后周期性写入 FFB1
  profilePacket: null,
  // 最近一次生效的用户资料（用于离线计算体成分）
  profile: null,
  // 其他页面正在采集体脂秤的状态
  collectors: [],
  // 已启用的外部上传目标：intervals / sparkyfitness
  integrations: [],
  // PWA 离线记录与同步状态
  offline: {
    storage: "opening",
    online: null,
    syncing: false,
    records: [],
    pending: 0,
    synced: 0,
    lastSync: null,
    error: null,
  },
  // 本机 Web Bluetooth 状态：idle / connecting / connected / error / unsupported / insecure
  ble: { supported: false, secure: false, status: "idle", device: "", error: null },
};

export function liveIsFresh() {
  return state.live && Date.now() - Number(state.live.ts || 0) < LIVE_HOLD_MS;
}

export function recordById(id) {
  return state.records.find((r) => r.id === id) || null;
}

export function displayRecord() {
  if (state.selectedId) {
    const hit = recordById(state.selectedId);
    if (hit) return hit;
  }
  return state.records[0] || null;
}

export function view() {
  const rec = displayRecord();
  if (liveIsFresh()) return { mode: "live", record: rec };
  if (rec) return { mode: "record", record: rec };
  return { mode: "empty", record: null };
}

export function bodyOf(v) {
  if (v.mode === "live") return (state.live && state.live.body) || null;
  // 数据库会保存测量时的估算，但未归属记录在界面上仍按原逻辑隐藏，
  // 避免用错误成员资料展示体成分；外部应用可通过 /api/records 读取。
  if (!v.record || !v.record.user_id) return null;
  return v.record.body || null;
}
