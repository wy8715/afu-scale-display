// Web Bluetooth 采集：手动连接阿福体脂秤，在浏览器本地解析帧并计算体成分。
// 测量结果先写入 IndexedDB，联网时再同步到后端；后端离线也能正常称重。
//
// 浏览器安全模型要求 Web Bluetooth 必须由用户手势发起，因此本模块只做手动连接：
// 点击「连接体脂秤」→ 选择 AFU* 设备 → 订阅 FFB2 通知。
// 断线后顶部会提示，点击即可重新连接；不保存设备、不自动重试，避免复杂状态出错。
//
// 兼容性：Chrome / Edge（Windows、Android）；Safari 不支持，
// iOS 需使用 Bluefy 等浏览器。Web Bluetooth 要求 HTTPS 或 localhost。

import { state } from "./state.js";
import { send } from "./ws.js";
import {
  LocalScaleSession,
  localReadProfile,
  localBuildProfilePacket,
} from "./local-scale.js";

const SERVICE_UUID = 0xffb0;
const WRITE_UUID = 0xffb1;
const NOTIFY_UUID = 0xffb2;
const PROFILE_INTERVAL_MS = 15_000;

let device = null;
let notifyChar = null;
let writeChar = null;
let profileTimer = null;
let connecting = false;
let bleToast = () => {};
let bleRefresh = () => {};
let bleMeasurement = () => {};
let localSession = null;

function createLocalSession() {
  return new LocalScaleSession({
    onLive: (event) => {
      state.live = event;
      bleRefresh();
    },
    onComplete: (record) => {
      try {
        bleMeasurement(record);
      } catch (error) {
        console.error("处理本地测量记录失败", error);
      }
    },
    getProfile: () => state.profile || localReadProfile(),
  });
}

export function initBle(options = {}) {
  bleToast = options.onToast || (() => {});
  bleRefresh = options.onUpdate || (() => {});
  bleMeasurement = options.onMeasurement || (() => {});
  localSession = createLocalSession();
  state.ble.supported =
    typeof navigator !== "undefined" && !!navigator.bluetooth;
  state.ble.secure =
    typeof window !== "undefined" && !!window.isSecureContext;
  if (!state.ble.secure) state.ble.status = "insecure";
  else if (!state.ble.supported) state.ble.status = "unsupported";
  else state.ble.status = "idle";
}

function describeError(error) {
  const name = error && error.name;
  if (name === "SecurityError") {
    return "Web Bluetooth 需要 HTTPS 安全上下文，请改用 HTTPS 地址打开。";
  }
  if (name === "NotSupportedError") {
    return "当前浏览器不支持 Web Bluetooth，请使用 Chrome 或 Edge。";
  }
  if (name === "NetworkError") {
    return "暂时连不上体脂秤，请踩一下秤唤醒，或确认未被其他设备占用。";
  }
  if (name === "NotFoundError") {
    return "未找到体脂秤，请确认秤已唤醒并在附近。";
  }
  return `蓝牙连接失败：${(error && (error.message || name)) || error}`;
}

function handleFrame(event) {
  const value = event.target.value;
  if (!value || !localSession) return;
  const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  localSession.handleFrame(bytes, state.ble.device || "AFU");
}

async function writeProfile() {
  if (!writeChar || state.ble.status !== "connected") return;
  const bytes = localBuildProfilePacket(
    state.profile || localReadProfile(),
    localSession ? localSession.deviceType : 0x29
  );
  if (!bytes.length) return;
  try {
    if (writeChar.properties && writeChar.properties.writeWithoutResponse) {
      await writeChar.writeValueWithoutResponse(bytes);
    } else {
      await writeChar.writeValue(bytes);
    }
  } catch {
    // 资料包会周期性重发，单次失败可忽略
  }
}

function stopProfileLoop() {
  clearInterval(profileTimer);
  profileTimer = null;
  writeChar = null;
  if (notifyChar) {
    try {
      notifyChar.removeEventListener("characteristicvaluechanged", handleFrame);
    } catch {
      // 忽略
    }
  }
  notifyChar = null;
}

function forgetDevice() {
  const old = device;
  device = null;
  if (old) {
    try {
      old.removeEventListener("gattserverdisconnected", handleDisconnect);
    } catch {
      // 忽略
    }
    try {
      if (old.gatt && old.gatt.connected) old.gatt.disconnect();
    } catch {
      // 忽略
    }
  }
}

function handleDisconnect() {
  stopProfileLoop();
  if (localSession) localSession.flush();
  localSession = createLocalSession();
  device = null;
  state.ble.status = "idle";
  state.ble.device = "";
  send({ type: "ble_state", connected: false }, true);
  bleToast("warn", "体脂秤已断开，点击顶部状态可重新连接");
  bleRefresh();
}

export async function connectScale() {
  if (connecting || state.ble.status === "connected") return;
  if (!state.ble.secure) {
    state.ble.status = "insecure";
    bleToast(
      "err",
      "Web Bluetooth 需要安全上下文：请通过 HTTPS 地址或 localhost 打开页面。"
    );
    bleRefresh();
    return;
  }
  if (!state.ble.supported) {
    state.ble.status = "unsupported";
    bleToast(
      "err",
      "当前浏览器不支持 Web Bluetooth。请使用 Android / Windows 上的 Chrome 或 Edge；iOS Safari 不支持，可改用 Bluefy。"
    );
    bleRefresh();
    return;
  }

  connecting = true;
  state.ble.status = "connecting";
  state.ble.error = null;
  bleRefresh();
  try {
    device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: "AFU" }],
      optionalServices: [SERVICE_UUID],
    });
    device.addEventListener("gattserverdisconnected", handleDisconnect);

    const server = await device.gatt.connect();
    const service = await server.getPrimaryService(SERVICE_UUID);
    const nextNotify = await service.getCharacteristic(NOTIFY_UUID);
    const nextWrite = await service.getCharacteristic(WRITE_UUID);
    notifyChar = nextNotify;
    writeChar = nextWrite;
    notifyChar.addEventListener("characteristicvaluechanged", handleFrame);
    await notifyChar.startNotifications();

    state.ble.status = "connected";
    state.ble.device = device.name || "AFU 体脂秤";
    state.ble.error = null;
    localSession = createLocalSession();
    send(
      {
        type: "ble_state",
        connected: true,
        device: state.ble.device,
      },
      true
    );
    send({ type: "get_profile_packet" }, true);
    await writeProfile();
    clearInterval(profileTimer);
    profileTimer = setInterval(writeProfile, PROFILE_INTERVAL_MS);
    bleToast("ok", `已连接 ${state.ble.device}，请光脚上秤`);
  } catch (error) {
    if (error && error.name === "NotFoundError") {
      state.ble.status = "idle";
    } else {
      state.ble.status = "error";
      state.ble.error = describeError(error);
      bleToast("err", state.ble.error);
    }
    stopProfileLoop();
    forgetDevice();
  } finally {
    connecting = false;
    bleRefresh();
  }
}

export function disconnectScale() {
  stopProfileLoop();
  if (localSession) localSession.flush();
  localSession = createLocalSession();
  forgetDevice();
  state.ble.status = "idle";
  state.ble.device = "";
  state.ble.error = null;
  send({ type: "ble_state", connected: false }, true);
  bleRefresh();
  bleToast("info", "已断开体脂秤");
}

export function toggleScale() {
  if (state.ble.status === "connected") disconnectScale();
  else connectScale();
}
