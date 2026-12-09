import { state, recordById } from "./state.js";
import { esc } from "./utils.js";
import { localProfileFromPacketHex, localSaveProfile } from "./local-scale.js";

const PING_EVERY_MS = 20_000;
let ws = null;
let retry = 0;
let pingTimer = null;
let lastNotice = { text: "", at: 0 };
let recordsPrimed = false;
const knownRecordIds = new Set();

export function send(payload, silent = false) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  } else if (!silent) {
    toast("err", "实时通道未连接，正在重连…");
  }
}

export function connect(onMessage, onToast) {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.addEventListener("open", () => {
    state.connected = true;
    retry = 0;
    clearInterval(pingTimer);
    pingTimer = setInterval(() => send({ type: "ping" }, true), PING_EVERY_MS);
    send({ type: "ping" }, true);
  });
  ws.addEventListener("message", (e) => {
    let data;
    try {
      data = JSON.parse(e.data);
    } catch {
      return;
    }
    onMessage(data);
  });
  ws.addEventListener("close", () => {
    state.connected = false;
    state.latency = null;
    clearInterval(pingTimer);
    retry = Math.min(retry + 1, 6);
    setTimeout(() => connect(onMessage, onToast), 800 * retry);
  });
  ws.addEventListener("error", () => {
    try {
      ws.close();
    } catch {
      /* 交给 close 统一重连 */
    }
  });
}

export function handleMessage(data, onToast) {
  if (!data || !data.type) return;
  switch (data.type) {
    case "hello": {
      if (data.weight && !state.live) state.live = data.weight;
      state.collectors = Array.isArray(data.collectors)
        ? data.collectors
        : state.collectors;
      state.integrations = Array.isArray(data.integrations)
        ? data.integrations
        : state.integrations;
      break;
    }
    case "ble_state": {
      state.collectors = Array.isArray(data.collectors) ? data.collectors : [];
      break;
    }
    case "profile_packet": {
      if (data.hex) {
        state.profilePacket = data.hex;
        const profile = localProfileFromPacketHex(data.hex);
        if (profile) {
          state.profile = profile;
          localSaveProfile(profile);
        }
      }
      break;
    }
    case "weight": {
      state.live = data;
      state.selectedId = null;
      break;
    }
    case "weight_state": {
      state.users = Array.isArray(data.users) ? data.users : state.users;
      state.records = Array.isArray(data.records) ? data.records : state.records;
      noteNewRecords(state.records, onToast);
      state.suggestion = data.suggestion || null;
      if (state.selectedId && !recordById(state.selectedId)) state.selectedId = null;
      break;
    }
    case "notice": {
      notify(data.text || "", data.level || "warn", onToast);
      break;
    }
    case "pong": {
      state.latency = Math.max(0, Date.now() - Number(data.ts));
      break;
    }
  }
}

function noteNewRecords(records, onToast) {
  if (!recordsPrimed) {
    records.forEach((item) => knownRecordIds.add(item.id));
    recordsPrimed = true;
    return;
  }
  const fresh = records.filter((item) => !knownRecordIds.has(item.id));
  records.forEach((item) => knownRecordIds.add(item.id));
  if (fresh.length) {
    const top = fresh[0];
    notify("ok", `已保存 ${Number(top.kg).toFixed(2)} kg`, onToast);
  }
}

function notify(text, level, onToast) {
  if (!text) return;
  const now = Date.now();
  if (text === lastNotice.text && now - lastNotice.at < 6000) return;
  lastNotice = { text, at: now };
  onToast(level, text);
}

export function toast(level, text, container) {
  const node = document.createElement("div");
  node.className = `toast ${level || "info"}`;
  node.innerHTML = `<i class="bar"></i><span>${esc(text)}</span>`;
  container.appendChild(node);
  setTimeout(() => {
    node.classList.add("out");
    setTimeout(() => node.remove(), 320);
  }, level === "err" ? 6000 : 3200);
  while (container.children.length > 4) container.firstChild.remove();
}

