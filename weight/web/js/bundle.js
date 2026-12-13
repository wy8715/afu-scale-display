const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );

const num = (value, d = 1) =>
  Number.isFinite(Number(value)) ? Number(value).toFixed(d) : "--";

const fmtWeight = (v) =>
  Number.isFinite(Number(v)) ? Number(v).toFixed(2) : "--";

const pad = (value) => String(value).padStart(2, "0");

const fmtClock = (ts) => {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

const fmtStamp = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${fmtClock(ts)}`;
};

const fmtMoment = (ts) => {
  const d = new Date(ts);
  const now = new Date();
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return `今天 ${fmtClock(ts)}`;
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${fmtClock(ts)}`;
  }
  return fmtStamp(ts);
};

const fmtDay = (ts) => {
  const d = new Date(ts);
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
};

const ago = (ts) => {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
};

const sexLabel = (sex) => (sex === "female" ? "女" : "男");

function colorVars(hex) {
  const m = /^#?([\da-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return "";
  const n = parseInt(m[1], 16);
  const rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => Math.round(c * 0.82));
  return `--mc:rgb(${rgb.join(" ")});--mc-soft:rgba(${rgb.join(",")},0.10);`;
}

function bmiTone(value) {
  if (!Number.isFinite(value)) return "none";
  if (value < 18.5) return "low";
  if (value < 24) return "ok";
  if (value < 28) return "warn";
  return "bad";
}

const GRADE_TONE = {
  标准: "ok",
  优秀: "ok",
  偏低: "low",
  不足: "low",
  偏高: "warn",
  过高: "bad",
  高: "bad",
};

function toneOf(metric, body) {
  if (metric.band === "bmi") return bmiTone(body.bmi);
  const grade = metric.band ? (body.grades || {})[metric.band] : null;
  return grade ? GRADE_TONE[grade] || "none" : "none";
}

function gaugePos(value, range) {
  const [min, max] = range;
  if (!Number.isFinite(value)) return 0;
  return Math.min(98, Math.max(2, ((value - min) / (max - min)) * 100));
}

const TONE_COLOR = { low: "#0066cc", ok: "#1d1d1f", warn: "#ff9500", bad: "#ff3b30", none: "#7a7a7a" };

const LIVE_HOLD_MS = 90_000;

const state = {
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

function liveIsFresh() {
  return state.live && Date.now() - Number(state.live.ts || 0) < LIVE_HOLD_MS;
}

function recordById(id) {
  return state.records.find((r) => r.id === id) || null;
}

function displayRecord() {
  if (state.selectedId) {
    const hit = recordById(state.selectedId);
    if (hit) return hit;
  }
  return state.records[0] || null;
}

function view() {
  const rec = displayRecord();
  if (liveIsFresh()) return { mode: "live", record: rec };
  if (rec) return { mode: "record", record: rec };
  return { mode: "empty", record: null };
}

function bodyOf(v) {
  if (v.mode === "live") return (state.live && state.live.body) || null;
  // 数据库会保存测量时的估算，但未归属记录在界面上仍按原逻辑隐藏，
  // 避免用错误成员资料展示体成分；外部应用可通过 /api/records 读取。
  if (!v.record || !v.record.user_id) return null;
  return v.record.body || null;
}

// 本地体脂秤协议解析与体成分估算（PWA 离线使用，不依赖后端）
// 公式与 weight/scale_protocol.py、weight/body_composition.py 保持一致。

const LOCAL_PROFILE_KEY = "afu.localProfile.v1";
const LOCAL_DEFAULT_PROFILE = { height_cm: 173, age: 25, sex: "male" };
const LOCAL_MIN_GRAMS = -800;
const LOCAL_MAX_GRAMS = 250000;
const LOCAL_SESSION_TIMEOUT_MS = 6000;
const LOCAL_FALLBACK_IMPEDANCE = 500.0;

const LOCAL_FAT_RANGES = {
  male: [
    [18, 39, 11.0, 17.0, 22.0],
    [40, 59, 12.0, 18.0, 23.0],
    [60, 200, 14.0, 20.0, 25.0],
  ],
  female: [
    [18, 39, 21.0, 28.0, 35.0],
    [40, 59, 22.0, 29.0, 36.0],
    [60, 200, 23.0, 30.0, 37.0],
  ],
};

function localRound(value, digits) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function localNormalizeProfile(raw) {
  if (!raw || typeof raw !== "object") return { ...LOCAL_DEFAULT_PROFILE };
  const height = Number(raw.height_cm);
  const age = Number(raw.age);
  const sex = String(raw.sex).toLowerCase() === "female" ? "female" : "male";
  if (!Number.isFinite(height) || height < 100 || height > 230) {
    return { ...LOCAL_DEFAULT_PROFILE };
  }
  if (!Number.isFinite(age) || age < 5 || age > 120) {
    return { ...LOCAL_DEFAULT_PROFILE };
  }
  return { height_cm: Math.round(height), age: Math.round(age), sex };
}

function localReadProfile() {
  try {
    const raw = localStorage.getItem(LOCAL_PROFILE_KEY);
    if (raw) return localNormalizeProfile(JSON.parse(raw));
  } catch (error) {
    // 无痕模式或存储被禁用时使用默认档案
  }
  return { ...LOCAL_DEFAULT_PROFILE };
}

function localHasCachedProfile() {
  try {
    return Boolean(localStorage.getItem(LOCAL_PROFILE_KEY));
  } catch (error) {
    return false;
  }
}

function localSaveProfile(profile) {
  try {
    localStorage.setItem(
      LOCAL_PROFILE_KEY,
      JSON.stringify({ ...localNormalizeProfile(profile), updatedAt: Date.now() })
    );
  } catch (error) {
    // 无法写入时静默；页面会提示无痕模式风险
  }
}

function localGetIntRound(value) {
  return Math.trunc(value * 10) % 10 >= 9 ? Math.trunc(value + 1) : Math.trunc(value);
}

function localGunit(valueKg, division) {
  if (division === 0) {
    return Math.floor((localGetIntRound(valueKg * 1000) + 5) / 10) / 100;
  }
  if (division === 1) {
    let raw = localGetIntRound(valueKg * 1000);
    if (raw % 10 === 9) raw += 10;
    let scaled = Math.floor(raw / 10);
    if (scaled % 2) scaled += 1;
    return scaled / 100;
  }
  if (division === 2) {
    const raw = Math.floor((localGetIntRound(valueKg * 1000) + 20) / 10);
    const scaled = raw % 10 >= 5 ? Math.floor(raw / 10) * 10 + 5 : Math.floor(raw / 10) * 10;
    return scaled / 100;
  }
  if (division === 3) {
    return Math.floor((localGetIntRound(valueKg * 100) + 5) / 10) / 10;
  }
  if (division === 4) {
    let raw = localGetIntRound(valueKg * 100);
    if (raw % 10 === 9) raw += 10;
    let scaled = Math.floor(raw / 10);
    if (scaled % 2) scaled += 1;
    return scaled / 10;
  }
  return Math.round(valueKg * 100) / 100;
}

function localDecodeWeight(encoded) {
  const grams = encoded & 0x3ffff;
  const division = (encoded & 0x1c0000) >> 18;
  return { kg: localGunit(grams / 1000, division), stable: Boolean(encoded & 0x80000000), grams };
}

function localBe16(data, offset) {
  return (data[offset] << 8) | data[offset + 1];
}

function localBe32(data, offset) {
  return (
    ((data[offset] << 24) |
      (data[offset + 1] << 16) |
      (data[offset + 2] << 8) |
      data[offset + 3]) >>>
    0
  );
}

function localParseFrame(bytes) {
  if (!bytes || bytes.length < 20 || bytes[0] !== 0xac) return null;
  const packetType = bytes[18];
  if (packetType === 0xd5) {
    const decoded = localDecodeWeight(localBe32(bytes, 2));
    return { type: "weight", ...decoded };
  }
  if (packetType === 0xd6) {
    const count = bytes[2];
    if (count <= 0 || 5 + count * 2 + 4 > bytes.length) return null;
    const channels = [];
    for (let index = 0; index < count; index += 1) {
      channels.push(localBe16(bytes, 4 + index * 2));
    }
    const decoded = localDecodeWeight(localBe32(bytes, 5 + count * 2));
    return { type: "impedance", mode: bytes[4 + count * 2], impedances: channels, ...decoded };
  }
  if (packetType === 0xd8) return { type: "ack" };
  return null;
}

function localBuildProfilePacket(profile, deviceType = 0x29) {
  const active = localNormalizeProfile(profile);
  const now = Math.floor(Date.now() / 1000);
  const packet = [0xac, deviceType & 0xff];
  packet.push((now >>> 24) & 0xff, (now >>> 16) & 0xff, (now >>> 8) & 0xff, now & 0xff);
  packet.push(Math.round(-new Date().getTimezoneOffset() / 15) & 0xff);
  packet.push(0, 1, active.height_cm & 0xff, 0, 0, active.age & 0xff, active.sex === "male" ? 1 : 2, 0, 0, 0x03, 0, 0xd0);
  packet.push(packet.slice(2, 19).reduce((sum, value) => sum + value, 0) & 0xff);
  return Uint8Array.from(packet);
}

function localProfileFromPacketHex(hex) {
  const clean = String(hex || "").replace(/[^0-9a-f]/gi, "");
  if (clean.length < 40) return null;
  const bytes = [];
  for (let index = 0; index < 20; index += 1) {
    bytes.push(parseInt(clean.slice(index * 2, index * 2 + 2), 16));
  }
  if (bytes[0] !== 0xac || bytes[18] !== 0xd0) return null;
  const profile = localNormalizeProfile({
    height_cm: bytes[9],
    age: bytes[12],
    sex: bytes[13] === 2 ? "female" : "male",
  });
  if (!profile.height_cm || !profile.age) return null;
  return profile;
}

function localFatRange(isMale, age) {
  const bands = LOCAL_FAT_RANGES[isMale ? "male" : "female"];
  for (const band of bands) {
    if (age >= band[0] && age <= band[1]) return [band[2], band[3], band[4]];
  }
  return [bands[0][2], bands[0][3], bands[0][4]];
}

function localGradeFat(value, isMale, age) {
  const [low, mid, high] = localFatRange(isMale, age);
  if (value < low) return "偏低";
  if (value < mid) return "标准";
  if (value < high) return "偏高";
  return "过高";
}

function localBoneRange(isMale, weightKg) {
  if (isMale) {
    if (weightKg >= 75) return [2.0, 4.2];
    if (weightKg >= 60) return [1.9, 4.1];
    return [1.6, 3.9];
  }
  if (weightKg >= 60) return [1.8, 3.9];
  if (weightKg >= 45) return [1.5, 3.8];
  return [1.3, 3.6];
}

function localMuscleRange(isMale, heightCm) {
  if (isMale) {
    if (heightCm >= 170) return [49.4, 59.5];
    if (heightCm >= 160) return [44.0, 52.5];
    return [38.5, 46.6];
  }
  if (heightCm >= 160) return [36.5, 42.6];
  if (heightCm >= 150) return [32.9, 37.6];
  return [29.1, 34.8];
}

function localBand(value, low, high) {
  if (value < low) return "偏低";
  if (value <= high) return "标准";
  return "偏高";
}

function localWaterGrade(value, isMale) {
  const [low, high] = isMale ? [50.0, 65.0] : [45.0, 60.0];
  return localBand(value, low, high);
}

function calculateLocalBody(weightKg, impedanceOhm, heightCm, age, isMale) {
  if (!(weightKg > 0) || !(heightCm > 0) || !(age > 0)) return {};
  const height = Number(heightCm);
  const years = Number(age);
  const impedance = impedanceOhm > 0 ? Number(impedanceOhm) : LOCAL_FALLBACK_IMPEDANCE;

  const bmi = weightKg / (height / 100) ** 2;
  const lbm =
    ((height * 9.058) / 100) * (height / 100) +
    weightKg * 0.32 +
    12.226 -
    impedance * 0.0068 -
    years * 0.0542;

  let fatConst;
  let fatCoeff = 1.0;
  if (isMale) {
    fatConst = 0.8;
    if (weightKg < 61) fatCoeff = 0.98;
    if (height > 160) fatCoeff *= 1.03;
  } else {
    fatConst = age <= 49 ? 9.25 : 7.25;
    if (weightKg > 60) fatCoeff = 0.96;
    else if (weightKg < 50) fatCoeff = 1.02;
    if (height > 160) fatCoeff *= 1.03;
  }

  let fatPct = (1.0 - ((lbm - fatConst) * fatCoeff) / weightKg) * 100.0;
  fatPct = Math.min(60.0, Math.max(3.0, fatPct));

  let waterPct = (100.0 - fatPct) * 0.7;
  const waterCoeff = waterPct <= 50 ? 1.02 : 0.98;
  waterPct = Math.min(75.0, Math.max(35.0, waterPct * waterCoeff));

  let bone = isMale
    ? (0.18016894 - lbm * 0.05158) * -1
    : (0.245691014 - lbm * 0.07158) * -1;
  bone += bone > 2.2 ? 0.1 : -0.1;
  bone = Math.max(0.5, bone);

  const fatMass = fatPct * 0.01 * weightKg;
  const muscleMass = weightKg - fatMass - bone * 0.85;
  const muscleRate = (muscleMass / weightKg) * 100.0;
  const leanMass = weightKg - fatMass;

  const visceral = Math.trunc(Math.min(50.0, Math.max(1.0, Math.round(bmi * 0.3 - years * 0.05 + 0.4))));
  const subPct = fatPct * 0.71;
  const proteinMass = leanMass * 0.238;
  const proteinRate = (proteinMass / weightKg) * 100.0;
  const skeletal = muscleMass * 0.558;
  const skeletalRate = (skeletal / weightKg) * 100.0;
  const skeletalRef = isMale ? 33.0 : 21.0;
  const bmr = isMale
    ? 10 * weightKg + 6.25 * height - 5 * years + 5
    : 10 * weightKg + 6.25 * height - 5 * years - 161;

  const fatGrade = localGradeFat(fatPct, isMale, age);
  const muscleBand = localBand(muscleMass, ...localMuscleRange(isMale, height));
  const muscleGrade = muscleBand === "偏高" ? "优秀" : muscleBand;
  const [fatLow, fatMid] = localFatRange(isMale, age);
  const grades = {
    visceral_fat: visceral <= 9 ? "标准" : "高",
    body_fat: fatGrade,
    fat_mass: fatGrade,
    sub_fat: localBand(subPct, fatLow * 0.71, fatMid * 0.71),
    bone: localBand(bone, ...localBoneRange(isMale, weightKg)),
    water: localWaterGrade(waterPct, isMale),
    water_mass: localWaterGrade(waterPct, isMale),
    protein: proteinRate < 16 ? "不足" : proteinRate > 20 ? "优秀" : "标准",
    muscle: muscleGrade,
    muscle_rate: muscleGrade,
    skeletal_muscle: localBand(skeletal, skeletalRef * 0.9, skeletalRef * 1.1),
    skeletal_muscle_rate: localBand(skeletal, skeletalRef * 0.9, skeletalRef * 1.1),
  };

  return {
    bmi: localRound(bmi, 2),
    body_fat: localRound(fatPct, 2),
    fat_mass: localRound(fatMass, 2),
    visceral_fat: visceral,
    sub_fat_pct: localRound(subPct, 2),
    sub_fat_mass: localRound(weightKg * subPct * 0.01, 2),
    water: localRound(waterPct, 2),
    water_mass: localRound(weightKg * waterPct * 0.01, 2),
    protein_mass: localRound(proteinMass, 2),
    protein_rate: localRound(proteinRate, 2),
    bone: localRound(bone, 2),
    bone_rate: localRound((bone / weightKg) * 100.0, 2),
    muscle: localRound(muscleMass, 2),
    muscle_rate: localRound(muscleRate, 2),
    skeletal_muscle: localRound(skeletal, 2),
    skeletal_muscle_rate: localRound(skeletalRate, 2),
    bmr: Math.round(bmr),
    lean_mass: localRound(leanMass, 2),
    grades,
  };
}

function localUuid() {
  try {
    if (crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    if (crypto && typeof crypto.getRandomValues === "function") {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  } catch (error) {
    // 回退到时间戳随机串
  }
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

class LocalScaleSession {
  constructor(options = {}) {
    this.onLive = options.onLive || (() => {});
    this.onComplete = options.onComplete || (() => {});
    this.getProfile = options.getProfile || localReadProfile;
    this.deviceType = 0x29;
    this.session = null;
    this.lastStable = null;
    this.timer = null;
    this.committedAt = 0;
  }

  handleFrame(bytes, deviceName = "") {
    const parsed = localParseFrame(bytes);
    if (!parsed || parsed.type === "ack") return null;
    this.deviceType = bytes[1] & 0xff;
    if (parsed.grams < LOCAL_MIN_GRAMS || parsed.grams > LOCAL_MAX_GRAMS) return null;

    const stable = Boolean(parsed.stable);
    const now = Date.now();
    if (!stable && this.lastStable !== false) {
      this._commit();
      this.session = null;
      this._clearTimer();
    }
    this.lastStable = stable;

    if (stable && this.session && this.session.committed) {
      const closeInTime = now - this.committedAt < 30000;
      const closeInWeight = Math.abs(parsed.grams - this.session.grams) <= 1000;
      if (closeInTime && closeInWeight) {
        this._emitLive(parsed, this.session, deviceName);
        return this.session;
      }
      this.session = null;
    }

    if (!this.session) {
      if (!stable) {
        this.onLive({
          type: "weight",
          kg: parsed.kg,
          stable: false,
          grams: parsed.grams,
          session: null,
          device: deviceName || "AFU",
          profile: { ...this.getProfile() },
          impedance: null,
          impedances: [],
          body: null,
          ts: Date.now(),
          local: true,
        });
        return null;
      }
      this.session = {
        uuid: localUuid(),
        ts: Date.now(),
        kg: parsed.kg,
        grams: parsed.grams,
        stable: true,
        impedance: null,
        impedances: [],
        device: deviceName || "AFU",
        profile: { ...this.getProfile() },
        body: null,
        committed: false,
      };
    }

    this.session.kg = parsed.kg;
    this.session.grams = parsed.grams;
    this.session.device = deviceName || this.session.device;

    if (parsed.type === "impedance") {
      const channels = parsed.impedances || [];
      if (channels.length && channels[0] > 0) {
        this.session.impedances = channels;
        this.session.impedance = localRound(channels[0], 1);
        this.session.body = calculateLocalBody(
          this.session.kg,
          this.session.impedance,
          this.session.profile.height_cm,
          this.session.profile.age,
          this.session.profile.sex === "male"
        );
      }
      this._commit();
      this._emitLive(parsed, this.session, deviceName);
      return this.session;
    }

    this._emitLive(parsed, this.session, deviceName);
    if (stable) {
      this._clearTimer();
      this.timer = setTimeout(() => {
        this._commit();
        if (this.session) this._emitLive(parsed, this.session, deviceName);
      }, LOCAL_SESSION_TIMEOUT_MS);
    }
    return null;
  }

  flush() {
    this._commit();
  }

  _commit() {
    if (!this.session || this.session.committed) return;
    const session = this.session;
    session.committed = true;
    this.committedAt = Date.now();
    this._clearTimer();
    const record = {
      uuid: session.uuid,
      ts: session.ts,
      kg: session.kg,
      grams: session.grams,
      stable: true,
      impedance: session.impedance,
      impedances: session.impedances.slice(),
      device: session.device,
      profile: { ...session.profile },
      body: session.body,
      status: "pending",
      createdAt: Date.now(),
      syncedAt: null,
      serverId: null,
      error: null,
    };
    try {
      this.onComplete(record);
    } catch (error) {
      console.error("保存本地测量记录失败", error);
    }
  }

  _emitLive(parsed, session, deviceName) {
    if (!session) return;
    this.onLive({
      type: "weight",
      kg: parsed.kg,
      stable: Boolean(parsed.stable),
      grams: parsed.grams,
      session: session.uuid,
      device: deviceName || session.device,
      profile: { ...session.profile },
      impedance: session.impedance,
      impedances: session.impedances.slice(),
      body: session.body,
      ts: session.ts,
      uuid: session.uuid,
      local: true,
    });
  }

  _clearTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

// IndexedDB：PWA 离线测量记录（与 Service Worker 静态缓存完全分开）
// 记录形状：uuid, ts, kg, body, status(pending|synced), createdAt, syncedAt, error

const LOCAL_DB_NAME = "afu-scale-pwa";
const LOCAL_DB_VERSION = 1;
const LOCAL_DB_STORE = "measurements";
const LOCAL_DB_MAX_RECORDS = 500;

let localDbPromise = null;

function localOpenDb() {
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

async function localPutRecord(record) {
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

async function localPatchRecord(uuid, patch) {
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

async function localAllRecords() {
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

async function localPendingRecords() {
  const rows = await localAllRecords();
  return rows
    .filter((row) => row.status === "pending")
    .sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
}

// PWA 离线记录同步：IndexedDB 待同步队列 → POST /api/weight
// Service Worker 只缓存静态资源；业务数据完全不进入 Cache Storage。




const LOCAL_SYNC_INTERVAL_MS = 30000;
const LOCAL_UPLOAD_TIMEOUT_MS = 8000;

let localSyncHooks = { onUpdate: () => {}, onToast: () => {} };
let localSyncTimer = null;
let localCheckTimer = null;
let localSyncInFlight = new Set();

function localSetSyncHooks(hooks = {}) {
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

async function localRefreshRecords() {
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

async function localQueueMeasurement(record) {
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

async function localSyncPending({ manual = false } = {}) {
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

async function localCheckBackend() {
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

function localInitSync(hooks = {}) {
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





const UPLOAD_TARGETS = [
  { key: "intervals", label: "ICU", name: "Intervals.icu", title: "上传到 Intervals.icu" },
  { key: "sparkyfitness", label: "Sparky", name: "SparkyFitness", title: "上传到 SparkyFitness" },
];

const METRICS = [
  { key: "bmi", label: "BMI", unit: "", d: 2, band: "bmi" },
  { key: "body_fat", label: "体脂率", unit: "%", d: 2, band: "body_fat" },
  { key: "visceral_fat", label: "内脏脂肪", unit: "级", d: 0, band: "visceral_fat" },
  { key: "muscle", label: "肌肉量", unit: "kg", d: 2, band: "muscle" },
  { key: "fat_mass", label: "体脂量", unit: "kg", d: 2, band: "fat_mass" },
  { key: "sub_fat_pct", label: "皮下脂肪率", unit: "%", d: 2, band: "sub_fat" },
  { key: "sub_fat_mass", label: "皮下脂肪量", unit: "kg", d: 2, band: "sub_fat" },
  { key: "water", label: "水分率", unit: "%", d: 2, band: "water" },
  { key: "water_mass", label: "水分量", unit: "kg", d: 2, band: "water_mass" },
  { key: "protein_rate", label: "蛋白质率", unit: "%", d: 2, band: "protein" },
  { key: "protein_mass", label: "蛋白质量", unit: "kg", d: 2, band: "protein" },
  { key: "bone", label: "骨量", unit: "kg", d: 2, band: "bone" },
  { key: "bone_rate", label: "骨量率", unit: "%", d: 2, band: "bone" },
  { key: "muscle_rate", label: "肌肉率", unit: "%", d: 2, band: "muscle_rate" },
  { key: "skeletal_muscle", label: "骨骼肌量", unit: "kg", d: 2, band: "skeletal_muscle" },
  { key: "skeletal_muscle_rate", label: "骨骼肌率", unit: "%", d: 2, band: "skeletal_muscle_rate" },
  { key: "lean_mass", label: "去脂体重", unit: "kg", d: 2, band: "" },
  { key: "bmr", label: "基础代谢", unit: "kcal", d: 0, band: "" },
];

function gradeText(metric, body) {
  if (metric.band === "bmi") {
    const bmi = body.bmi;
    if (bmi < 18.5) return "偏低";
    if (bmi < 24) return "标准";
    if (bmi < 28) return "偏高";
    return "过高";
  }
  const grade = metric.band ? (body.grades || {})[metric.band] : null;
  return grade || "参考";
}

function gradeTone(metric, body) {
  if (metric.band === "bmi") {
    const bmi = body.bmi;
    if (bmi < 18.5) return "warn";
    if (bmi < 24) return "ok";
    if (bmi < 28) return "warn";
    return "bad";
  }
  const grade = metric.band ? (body.grades || {})[metric.band] : null;
  if (!grade || grade === "参考") return "ok";
  if (grade === "标准" || grade === "正常") return "ok";
  if (grade === "偏低" || grade === "偏高") return "warn";
  return "bad";
}

function drawHero(el) {
  const v = view();
  const live = state.live;

  // Update center weight display
  if (v.mode === "live") {
    el.weightValue.textContent = fmtWeight(live.kg);
    el.weightTime.textContent = `实时测量`;
  } else if (v.mode === "record") {
    const rec = v.record;
    el.weightValue.textContent = fmtWeight(rec.kg);
    el.weightTime.textContent = `上次测量 · ${fmtMoment(rec.ts)}`;
  } else {
    el.weightValue.textContent = "--";
    el.weightTime.textContent = "等待称重";
  }
}

function drawBodyComposition() {
  const v = view();
  const body = bodyOf(v);

  if (!body) {
    document.getElementById("cardBMI").hidden = true;
    document.getElementById("cardFat").hidden = true;
    document.getElementById("cardMuscle").hidden = true;
    document.getElementById("cardWater").hidden = true;
    const message =
      v.mode === "empty"
        ? "暂无测量数据，先站上秤完成一次称重。"
        : "这条记录没有阻抗数据，暂无可估算的身体成分。";
    document.getElementById("metricsGrid").innerHTML = `<p class="drawer-empty">${message}</p>`;
    return;
  }

  // Show orbit cards
  document.getElementById("cardBMI").hidden = false;
  document.getElementById("cardFat").hidden = false;
  document.getElementById("cardMuscle").hidden = false;
  document.getElementById("cardWater").hidden = false;

  // BMI
  document.getElementById("bmiValue").textContent = num(body.bmi, 2);
  const bmiGradeEl = document.getElementById("bmiGrade");
  bmiGradeEl.textContent = gradeText(METRICS[0], body);
  bmiGradeEl.dataset.tone = gradeTone(METRICS[0], body);

  // Body fat
  document.getElementById("fatValue").innerHTML = `${num(body.body_fat, 2)}<small class="orbit-unit">%</small>`;
  const fatGradeEl = document.getElementById("fatGrade");
  fatGradeEl.textContent = gradeText(METRICS[1], body);
  fatGradeEl.dataset.tone = gradeTone(METRICS[1], body);

  // Muscle
  document.getElementById("muscleValue").innerHTML = `${num(body.muscle, 2)}<small class="orbit-unit">kg</small>`;
  const muscleGradeEl = document.getElementById("muscleGrade");
  muscleGradeEl.textContent = gradeText(METRICS[3], body);
  muscleGradeEl.dataset.tone = gradeTone(METRICS[3], body);

  // Water
  document.getElementById("waterValue").innerHTML = `${num(body.water, 2)}<small class="orbit-unit">%</small>`;
  const waterGradeEl = document.getElementById("waterGrade");
  waterGradeEl.textContent = gradeText(METRICS[7], body);
  waterGradeEl.dataset.tone = gradeTone(METRICS[7], body);

  // Draw detailed metrics grid
  drawMetricsGrid(body);
}

function drawMetricsGrid(body) {
  const grid = document.getElementById("metricsGrid");
  if (!grid) return;

  grid.innerHTML = "";

  METRICS.forEach((metric) => {
    const val = body[metric.key];
    if (!Number.isFinite(val)) return;

    const item = document.createElement("div");
    item.className = "metric-item";

    const name = document.createElement("div");
    name.className = "metric-name";
    name.textContent = metric.label;

    const valueWrap = document.createElement("div");
    valueWrap.className = "metric-val";
    valueWrap.innerHTML = `${num(val, metric.d)}${metric.unit ? `<small>${metric.unit}</small>` : ""}`;

    const grade = document.createElement("div");
    grade.className = "orbit-grade";
    grade.textContent = gradeText(metric, body);
    grade.dataset.tone = gradeTone(metric, body);

    item.appendChild(name);
    item.appendChild(valueWrap);
    item.appendChild(grade);
    grid.appendChild(item);
  });
}

function currentSuggestion() {
  const hint = state.suggestion;
  if (!hint) return null;
  const record = state.records.find((item) => item.id === hint.record_id);
  const user = state.users.find((item) => item.id === hint.user_id);
  if (!record || !user || record.user_id) return null;
  return { ...hint, record, user };
}

function drawMembers(el, actions) {
  el.innerHTML = "";

  const pending = state.records[0] && !state.records[0].user_id ? state.records[0] : null;

  const suggest = currentSuggestion();
  if (suggest) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "member-chip member-suggest";
    chip.title = `按历史体重推荐：${suggest.user.name}（参考 ${fmtWeight(suggest.ref_kg)} kg）`;
    chip.innerHTML = `<span class="suggest-check"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></span>
      <span class="member-info"><b>归属给 ${esc(suggest.user.name)}</b><span>参考 ${fmtWeight(suggest.ref_kg)} kg · 差 ${num(suggest.diff, 2)} kg</span></span>`;
    chip.addEventListener("click", () =>
      actions.assignSuggested(suggest.record.id, suggest.user.id, suggest.user.name)
    );
    el.appendChild(chip);
  }

  if (pending) {
    const discard = document.createElement("button");
    discard.type = "button";
    discard.className = "member-chip member-discard";
    discard.title = `放弃这条测量：${fmtWeight(pending.kg)} kg · ${fmtMoment(pending.ts)}`;
    discard.setAttribute("aria-label", discard.title);
    discard.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/></svg><span class="discard-label">放弃本次</span>`;
    discard.addEventListener("click", () => actions.discardRecord(pending));
    el.appendChild(discard);
  }

  if (!state.users.length) {
    const empty = document.createElement("div");
    empty.className = "list-empty";
    empty.textContent = "暂无成员，点击右侧按钮添加";
    el.appendChild(empty);
    return;
  }

  state.users.forEach((user) => {
    const chip = document.createElement("div");
    chip.className = `member-chip ${state.filterUser === user.id ? "active" : ""}`;
    chip.style.setProperty("--mc", user.color || "#0066cc");

    const avatar = document.createElement("div");
    avatar.className = "member-avatar";
    avatar.textContent = user.name.charAt(0).toUpperCase();

    const info = document.createElement("div");
    info.className = "member-info";
    const latest = state.records.find((record) => record.user_id === user.id);
    info.innerHTML = `<b>${esc(user.name)}</b><span>${
      latest
        ? `${fmtWeight(latest.kg)} kg<span class="member-time"> · ${fmtMoment(latest.ts)}</span>`
        : "暂无记录"
    }</span>`;

    const edit = document.createElement("button");
    edit.className = "member-edit";
    edit.type = "button";
    edit.title = `编辑 ${user.name} 的资料`;
    edit.setAttribute("aria-label", edit.title);
    edit.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
    edit.addEventListener("click", (event) => {
      event.stopPropagation();
      actions.editUser(user);
    });

    const remove = document.createElement("button");
    remove.className = "member-remove";
    remove.type = "button";
    const owned = Number(user.record_count) || 0;
    remove.title = owned
      ? `${user.name} 名下还有 ${owned} 条记录，请先转移归属`
      : `删除成员 ${user.name}`;
    remove.setAttribute("aria-label", remove.title);
    if (owned) {
      remove.classList.add("is-blocked");
      remove.setAttribute("aria-disabled", "true");
    }
    remove.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M9 7V4h6v3m-8 0 1 13h8l1-13M10 11v5m4-5v5"/></svg>';

    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      if (owned) {
        remove.classList.remove("is-shaking");
        void remove.offsetWidth;
        remove.classList.add("is-shaking");
        setTimeout(() => remove.classList.remove("is-shaking"), 480);
        actions.notify("warn", `${user.name} 名下还有 ${owned} 条记录，请先把记录归属给其他成员`);
        return;
      }
      actions.deleteUser(user);
    });

    chip.appendChild(avatar);
    chip.appendChild(info);
    chip.appendChild(edit);
    chip.appendChild(remove);

    chip.addEventListener("click", () => {
      state.filterUser = state.filterUser === user.id ? null : user.id;
      state.selectedId = state.filterUser && latest ? latest.id : null;
      actions.refresh();
    });

    el.appendChild(chip);
  });
}

function drawRecords(el, actions) {
  el.innerHTML = "";

  let records = [...state.records];
  if (state.filterUser) {
    records = records.filter((record) => record.user_id === state.filterUser);
  }

  if (!records.length) {
    el.innerHTML = '<div class="list-empty">暂无测量记录</div>';
    return;
  }

  records.slice(0, 50).forEach((rec) => {
    const row = document.createElement("div");
    row.className = `record ${state.selectedId === rec.id ? "is-active" : ""}`;

    const main = document.createElement("button");
    main.className = "record-main";
    main.type = "button";

    const time = document.createElement("span");
    time.className = "time";
    time.textContent = fmtStamp(rec.ts);
    time.title = fmtStamp(rec.ts);

    const kg = document.createElement("span");
    kg.className = "kg";
    kg.innerHTML = `${fmtWeight(rec.kg)}<small>kg</small>`;

    const owner = document.createElement("span");
    owner.className = "owner";
    if (rec.user_name) {
      const user = state.users.find((item) => item.id === rec.user_id);
      owner.innerHTML = `<i class="bead" style="--mc: ${user?.color || "#999"}"></i>${esc(rec.user_name)}`;
    } else {
      owner.innerHTML = '<em class="none">未归属</em>';
    }

    const flags = document.createElement("span");
    flags.className = "flags";
    if (rec.impedance) {
      flags.innerHTML = `<span class="mini on">${num(rec.impedance, 0)}Ω</span>`;
    }

    main.appendChild(time);
    main.appendChild(kg);
    main.appendChild(owner);
    main.appendChild(flags);

    main.addEventListener("click", () => {
      state.selectedId = rec.id;
      actions.refresh();
    });

    const ops = document.createElement("div");
    ops.className = "record-ops";

    const assign = document.createElement("button");
    assign.className = "record-action";
    assign.type = "button";
    assign.textContent = "归属";
    assign.title = "修改这条记录的成员归属";
    assign.addEventListener("click", () => actions.assignRecord(rec));

    const remove = document.createElement("button");
    remove.className = "record-action is-danger";
    remove.type = "button";
    remove.title = "删除这条测量记录";
    remove.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M9 7V4h6v3m-8 0 1 13h8l1-13M10 11v5m4-5v5"/></svg><span>删除</span>';
    remove.addEventListener("click", () => actions.deleteRecord(rec));

    ops.appendChild(assign);
    ops.appendChild(remove);

    const enabledTargets = new Set(Array.isArray(state.integrations) ? state.integrations : []);
    for (const target of UPLOAD_TARGETS) {
      if (!enabledTargets.has(target.key)) continue;
      const button = document.createElement("button");
      button.className = "record-action is-upload";
      button.type = "button";
      button.textContent = target.label;
      button.title = target.title;
      button.addEventListener("click", () =>
        actions.uploadRecordTo(rec, target.key, target.name, button)
      );
      ops.appendChild(button);
    }
    row.appendChild(main);
    row.appendChild(ops);
    el.appendChild(row);
  });
}

function drawTrends() {
  const charts = document.getElementById("trendCharts");
  const who = document.getElementById("trendWho");
  if (!charts || !who) return;

  document.querySelectorAll("[data-range]").forEach((button) => {
    button.setAttribute("aria-pressed", String(Number(button.dataset.range) === state.trendRange));
  });

  const selected = state.selectedId
    ? state.records.find((record) => record.id === state.selectedId)
    : null;
  if (selected && !selected.user_id) {
    who.textContent = "趋势";
    charts.innerHTML = '<p class="trend-empty">这条记录尚未归属，无法生成趋势。</p>';
    return;
  }

  const userId = selected?.user_id || state.filterUser || state.records.find((r) => r.user_id)?.user_id;
  const user = state.users.find((item) => item.id === userId);
  if (!user) {
    who.textContent = "趋势";
    charts.innerHTML = '<p class="trend-empty">归属成员后显示体重与体脂率趋势。</p>';
    return;
  }

  who.textContent = `趋势 · ${user.name}`;
  const days = state.trendRange;
  const now = Date.now();
  const cutoff = now - days * DAY_MS;
  const recs = state.records
    .filter((record) => record.user_id === user.id)
    .sort((a, b) => a.ts - b.ts);

  const weightSeries = dailySeries(recs, cutoff, (record) => record.kg);
  const fatSeries = dailySeries(recs, cutoff, (record) => record.body?.body_fat);
  const weightDelta = diffOf(recs.map((record) => record.kg));
  const fatDelta = diffOf(recs.map((record) => record.body?.body_fat));

  const rows = [
    sparkRow({
      label: "体重",
      unit: "kg",
      decimals: 2,
      tone: "weight",
      series: weightSeries,
      delta: weightDelta,
      cutoff,
      now,
      days,
    }),
    sparkRow({
      label: "体脂率",
      unit: "%",
      decimals: 2,
      tone: "fat",
      series: fatSeries,
      delta: fatDelta,
      cutoff,
      now,
      days,
    }),
  ].filter(Boolean);

  charts.innerHTML = rows.length
    ? rows.join("")
    : `<p class="trend-empty">近 ${days} 天暂无测量记录</p>`;
}

const DAY_MS = 86_400_000;
const TREND_W = 360;
const TREND_H = 88;

function dailySeries(records, cutoff, pickValue) {
  const byDay = new Map();
  for (const record of records) {
    if (record.ts < cutoff) continue;
    const value = Number(pickValue(record));
    if (!Number.isFinite(value)) continue;
    const day = new Date(record.ts);
    byDay.set(`${day.getFullYear()}-${day.getMonth()}-${day.getDate()}`, {
      ts: record.ts,
      value,
    });
  }
  return [...byDay.values()].sort((a, b) => a.ts - b.ts);
}

function diffOf(values) {
  const nums = values.filter((value) => Number.isFinite(value));
  if (nums.length < 2) return { diff: null };
  return { diff: nums[nums.length - 1] - nums[nums.length - 2] };
}

function signed(value, decimals) {
  if (Math.abs(value) < 0.005) return "持平";
  return `${value > 0 ? "+" : "−"}${Math.abs(value).toFixed(decimals)}`;
}

function sparkRow({ label, unit, decimals, tone, series, delta, cutoff, now, days }) {
  const top =
    `<div class="spark-top">
       <span class="spark-name">${label}</span>`;
  if (!series.length) {
    return `<div class="spark spark-${tone} spark-empty">
      ${top}<span class="spark-note">近 ${days} 天暂无记录</span></div>
    </div>`;
  }
  const current = series[series.length - 1].value;
  const deltaHtml =
    delta.diff === null
      ? '<span class="spark-delta is-flat">首次记录</span>'
      : `<span class="spark-delta ${delta.diff > 0 ? "is-up" : delta.diff < 0 ? "is-down" : "is-flat"}">较上次 ${signed(delta.diff, decimals)} ${unit}</span>`;

  return `<div class="spark spark-${tone}">
    ${top}
      <span class="spark-value">${current.toFixed(decimals)}<small>${unit}</small></span>
      ${deltaHtml}
    </div>
    ${sparkSvg(series, cutoff, now)}
    <div class="spark-axis"><span>${fmtDay(cutoff)}</span><span>${fmtDay(now)}</span></div>
  </div>`;
}

// Catmull-Rom 转三次贝塞尔，让抽屉里的迷你趋势线更柔和
function smoothPath(coords) {
  if (!coords.length) return "";
  let path = `M${coords[0][0].toFixed(1)},${coords[0][1].toFixed(1)}`;
  for (let index = 0; index < coords.length - 1; index += 1) {
    const p0 = coords[index - 1] || coords[index];
    const p1 = coords[index];
    const p2 = coords[index + 1];
    const p3 = coords[index + 2] || p2;
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = p2[1] - (p3[1] - p1[1]) / 6;
    path += ` C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return path;
}

function sparkSvg(series, cutoff, now) {
  const values = series.map((point) => point.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || Math.max(1, Math.abs(max) * 0.02);
  const padX = 10;
  const padY = 12;
  const xOf = (ts) => padX + ((ts - cutoff) / Math.max(1, now - cutoff)) * (TREND_W - padX * 2);
  const yOf = (value) => padY + (1 - (value - min) / span) * (TREND_H - padY * 2);
  const coords = series.map((point) => [xOf(point.ts), yOf(point.value)]);
  const line = smoothPath(coords);
  const first = coords[0];
  const last = coords[coords.length - 1];
  const area = `${line} L${last[0].toFixed(1)},${TREND_H - 1} L${first[0].toFixed(1)},${TREND_H - 1} Z`;

  return `<svg class="spark-svg" viewBox="0 0 ${TREND_W} ${TREND_H}" preserveAspectRatio="none" aria-hidden="true">
    <path class="spark-area" d="${area}" />
    <path class="spark-line" d="${line}" vector-effect="non-scaling-stroke" />
    <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="3.5" />
  </svg>`;
}

function drawStatus(el) {
  if (state.connected) {
    el.wsPill.className = "pill pill-live";
    el.wsText.textContent = Number.isFinite(state.latency) ? `实时通道 · ${state.latency}ms` : "实时通道";
  } else {
    el.wsPill.className = "pill pill-idle";
    el.wsText.textContent = "连接中";
  }

  const ble = state.ble;
  const collecting = state.collectors.length > 0;
  let cls = "pill pill-idle";
  let text = "连接体脂秤";
  let title = "连接阿福体脂秤";
  if (ble.status === "connected") {
    cls = "pill pill-ok";
    text = "秤已连接";
    title = `${ble.device || "体脂秤"} · 点击断开`;
  } else if (ble.status === "connecting") {
    cls = "pill pill-live";
    text = "连接中…";
    title = "正在连接体脂秤";
  } else if (ble.status === "error") {
    cls = "pill pill-err";
    text = "连接失败";
    title = ble.error || "蓝牙连接失败，点击重试";
  } else if (ble.status === "insecure" || !ble.secure) {
    text = "需 HTTPS";
    title = "请通过 HTTPS 地址打开页面后再连接体脂秤";
  } else if (ble.status === "unsupported" || !ble.supported) {
    text = "蓝牙不可用";
    title = "当前浏览器不支持 Web Bluetooth，请使用 Chrome / Edge";
  } else if (collecting) {
    cls = "pill pill-live";
    text = "秤采集中";
    title = "其他页面正在采集，点击可在本机连接";
  }
  el.scalePill.className = cls;
  el.scaleText.textContent = text;
  el.scalePill.title = title;
}

function renderAll(el, actions) {
  drawHero(el);
  drawBodyComposition();
  drawMembers(document.getElementById("memberList"), actions);
  drawTrends();
  drawRecords(document.getElementById("recordList"), actions);
  drawOffline(el);
  drawStatus(el);
}

function drawOffline(el) {
  if (!el || !el.offlineStatus || !el.offlineList || !el.offlineSync) return;
  const info = state.offline;
  if (info.storage === "unavailable") {
    el.offlineStatus.textContent = "本地数据库不可用，离线记录无法持久保存";
    el.offlineSync.disabled = true;
    el.offlineList.innerHTML =
      '<p class="offline-empty">无痕 / 隐私模式或浏览器存储权限受限。请使用普通窗口，并允许本站存储数据。</p>';
    return;
  }
  const onlineText =
    info.online === null ? "检测中" : info.online ? "后端在线" : "后端离线";
  const profileText =
    state.profile || localHasCachedProfile() ? "" : " · 离线档案为默认值";
  el.offlineStatus.textContent = `待同步 ${info.pending} · 已同步 ${info.synced} · ${onlineText}${profileText}`;
  el.offlineSync.disabled = info.syncing || info.pending === 0;
  el.offlineSync.textContent = info.syncing ? "同步中…" : "立即同步";

  const rows = [...info.records].sort((a, b) => {
    if (a.status !== b.status) return a.status === "pending" ? -1 : 1;
    return Number(b.ts || 0) - Number(a.ts || 0);
  });
  el.offlineList.innerHTML =
    rows
      .slice(0, 50)
      .map((row) => {
        const synced = row.status === "synced";
        const body = row.body || {};
        const fat = Number.isFinite(Number(body.body_fat))
          ? ` · 体脂 ${Number(body.body_fat).toFixed(1)}%`
          : "";
        const error =
          !synced && row.error
            ? `<small class="offline-error">${esc(row.error)}</small>`
            : "";
        return `<div class="offline-row">
          <div class="offline-main"><b>${Number(row.kg || 0).toFixed(2)} kg</b>
            <span>${esc(fmtStamp(row.ts))}${fat}</span>${error}</div>
          <i class="offline-badge ${synced ? "is-synced" : "is-pending"}">${synced ? "已同步" : "待同步"}</i>
        </div>`;
      })
      .join("") || '<p class="offline-empty">暂无离线记录</p>';
}





const PING_EVERY_MS = 20_000;
let ws = null;
let retry = 0;
let pingTimer = null;
let lastNotice = { text: "", at: 0 };
let recordsPrimed = false;
const knownRecordIds = new Set();

function send(payload, silent = false) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  } else if (!silent) {
    toast("err", "实时通道未连接，正在重连…");
  }
}

function connect(onMessage, onToast) {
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

function handleMessage(data, onToast) {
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

function toast(level, text, container) {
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


// Web Bluetooth 采集：手动连接阿福体脂秤，在浏览器本地解析帧并计算体成分。
// 测量结果先写入 IndexedDB，联网时再同步到后端；后端离线也能正常称重。
//
// 浏览器安全模型要求 Web Bluetooth 必须由用户手势发起，因此本模块只做手动连接：
// 点击「连接体脂秤」→ 选择 AFU* 设备 → 订阅 FFB2 通知。
// 断线后顶部会提示，点击即可重新连接；不保存设备、不自动重试，避免复杂状态出错。
//
// 兼容性：Chrome / Edge（Windows、Android）；Safari 不支持，
// iOS 需使用 Bluefy 等浏览器。Web Bluetooth 要求 HTTPS 或 localhost。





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

function initBle(options = {}) {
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

async function connectScale() {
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

function disconnectScale() {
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

function toggleScale() {
  if (state.ble.status === "connected") disconnectScale();
  else connectScale();
}





function openModal(title, bodyHtml, footHtml, layerEl, titleEl, bodyEl, footEl) {
  titleEl.textContent = title;
  bodyEl.innerHTML = bodyHtml;
  footEl.innerHTML = footHtml || "";
  layerEl.hidden = false;
}

function closeModal(layerEl, bodyEl, footEl) {
  layerEl.hidden = true;
  bodyEl.innerHTML = "";
  footEl.innerHTML = "";
}

function openUserModal(user, openModalFn, closeModalFn, modalLayer, modalTitle, modalBody, modalFoot, toastFn) {
  const isEdit = !!user;
  const v = user || { name: "", height_cm: 173, age: 25, sex: "male" };
  openModalFn(
    isEdit ? `编辑 ${v.name}` : "新增成员",
    `<div class="field"><label for="fName">姓名</label>
       <input id="fName" type="text" maxlength="12" autocomplete="off" placeholder="如：我 / 小明" value="${esc(v.name)}"></div>
     <div class="field"><label>身高</label>
       <div class="stepper"><button type="button" data-step="h:-1">−</button>
         <input id="fHeight" type="text" inputmode="numeric" value="${v.height_cm}"><span class="suffix">cm</span>
         <button type="button" data-step="h:1">＋</button></div></div>
     <div class="field"><label>年龄</label>
       <div class="stepper"><button type="button" data-step="a:-1">−</button>
         <input id="fAge" type="text" inputmode="numeric" value="${v.age}"><span class="suffix">岁</span>
         <button type="button" data-step="a:1">＋</button></div></div>
     <div class="field"><label>性别</label>
       <div class="segmented">
         <button type="button" data-sex="male" aria-pressed="${v.sex !== "female"}">男</button>
         <button type="button" data-sex="female" aria-pressed="${v.sex === "female"}">女</button>
       </div></div>
     <p class="modal-note">身高 100–230 cm、年龄 10–100 岁。资料改变后，该成员名下记录的体成分会全部重算。</p>`,
    `<button class="btn btn-ghost" type="button" data-act="cancel">取消</button>
      <button class="btn btn-primary" type="button" data-act="save">${isEdit ? "保存修改" : "创建成员"}</button>`,
    modalLayer,
    modalTitle,
    modalBody,
    modalFoot
  );

  let sex = v.sex === "female" ? "female" : "male";
  modalBody.querySelectorAll("[data-sex]").forEach((node) =>
    node.addEventListener("click", () => {
      sex = node.dataset.sex;
      modalBody.querySelectorAll("[data-sex]").forEach((n) =>
        n.setAttribute("aria-pressed", String(n.dataset.sex === sex))
      );
    })
  );
  modalBody.querySelectorAll("[data-step]").forEach((node) =>
    node.addEventListener("click", () => {
      const [kind, dir] = node.dataset.step.split(":");
      const input = document.getElementById(kind === "h" ? "fHeight" : "fAge");
      const step = kind === "h" ? 1 : 1;
      input.value = clampNum(input.value, kind === "h" ? [100, 230] : [10, 100], step * Number(dir));
    })
  );
  modalFoot.querySelector('[data-act="cancel"]').addEventListener("click", () => closeModalFn(modalLayer, modalBody, modalFoot));
  modalFoot.querySelector('[data-act="save"]').addEventListener("click", () => {
    const name = document.getElementById("fName").value.trim();
    const height_cm = clampNum(document.getElementById("fHeight").value, [100, 230], 0);
    const age = clampNum(document.getElementById("fAge").value, [10, 100], 0);
    if (!name) {
      toastFn("warn", "请填写成员姓名");
      document.getElementById("fName").focus();
      return;
    }
    send({ type: isEdit ? "update_user" : "add_user", id: isEdit ? user.id : undefined, name, height_cm, age, sex });
    closeModalFn(modalLayer, modalBody, modalFoot);
  });
}

function openAssignModal(record, openModalFn, closeModalFn, modalLayer, modalTitle, modalBody, modalFoot, toastFn, onDiscard) {
  if (!record) return;
  if (!state.users.length) {
    toastFn("warn", "还没有成员档案，请先新增成员");
    return;
  }
  const discardBtn =
    !record.user_id && onDiscard
      ? '<button class="btn btn-ghost is-danger" type="button" data-act="discard">放弃这条记录</button>'
      : "";
  openModalFn(
    `归属这条记录 · ${fmtWeight(record.kg)} kg`,
    `<p class="modal-note">秤无法识别「这次是谁」，请手动归档；归属后体成分按该成员资料重算。</p>
     <div class="picker">${state.users
       .map(
         (u) => `<button type="button" data-pick="${esc(u.id)}" aria-pressed="${u.id === record.user_id}"
             style="${colorVars(u.color)}">
           <span class="face">${esc((u.name || "?").slice(0, 1))}</span>
           <span>${esc(u.name)}<span style="color:#7a7a7a;font-weight:400;font-size:14px"> · ${u.height_cm}cm ${u.age}岁</span></span>
         </button>`
       )
       .join("")}
       <button type="button" data-pick="" style="--mc:#7a7a7a"><span class="face">×</span><span>取消归属</span></button>
     </div>`,
    `${discardBtn}<button class="btn btn-ghost" type="button" data-act="cancel">关闭</button>`,
    modalLayer,
    modalTitle,
    modalBody,
    modalFoot
  );
  modalBody.querySelectorAll("[data-pick]").forEach((node) =>
    node.addEventListener("click", () => {
      send({ type: "assign_record", record_id: record.id, user_id: node.dataset.pick || null });
      closeModalFn(modalLayer, modalBody, modalFoot);
    })
  );
  const discard = modalFoot.querySelector('[data-act="discard"]');
  if (discard)
    discard.addEventListener("click", () => {
      closeModalFn(modalLayer, modalBody, modalFoot);
      onDiscard(record);
    });
  modalFoot.querySelector('[data-act="cancel"]').addEventListener("click", () => closeModalFn(modalLayer, modalBody, modalFoot));
}

function openDiscardRecord(record, openModalFn, closeModalFn, modalLayer, modalTitle, modalBody, modalFoot) {
  if (!record) return;
  openModalFn(
    "放弃这次测量？",
    `<p class="modal-note"><b>${esc(fmtStamp(record.ts))}</b> · <b>${fmtWeight(record.kg)} kg</b>${
      record.user_name ? ` · ${esc(record.user_name)}` : ""
    }<br>放弃后这条记录会被删除，不计入趋势与成员统计，且不可恢复。</p>`,
    `<button class="btn btn-ghost" type="button" data-act="cancel">取消</button>
      <button class="btn btn-danger" type="button" data-act="ok">放弃</button>`,
    modalLayer,
    modalTitle,
    modalBody,
    modalFoot
  );
  modalFoot.querySelector('[data-act="cancel"]').addEventListener("click", () => closeModalFn(modalLayer, modalBody, modalFoot));
  modalFoot.querySelector('[data-act="ok"]').addEventListener("click", () => {
    send({ type: "delete_record", record_id: record.id });
    if (state.selectedId === record.id) state.selectedId = null;
    closeModalFn(modalLayer, modalBody, modalFoot);
  });
}

function openDeleteRecord(record, openModalFn, closeModalFn, modalLayer, modalTitle, modalBody, modalFoot) {
  if (!record) return;
  openModalFn(
    "删除这条记录？",
    `<p class="modal-note"><b>${esc(fmtStamp(record.ts))}</b> · <b>${fmtWeight(record.kg)} kg</b>${
      record.user_name ? ` · ${esc(record.user_name)}` : ""
    }<br>删除后不可恢复，趋势图与统计会同步更新。</p>`,
    `<button class="btn btn-ghost" type="button" data-act="cancel">取消</button>
      <button class="btn btn-danger" type="button" data-act="ok">删除记录</button>`,
    modalLayer,
    modalTitle,
    modalBody,
    modalFoot
  );
  modalFoot.querySelector('[data-act="cancel"]').addEventListener("click", () => closeModalFn(modalLayer, modalBody, modalFoot));
  modalFoot.querySelector('[data-act="ok"]').addEventListener("click", () => {
    send({ type: "delete_record", record_id: record.id });
    if (state.selectedId === record.id) state.selectedId = null;
    closeModalFn(modalLayer, modalBody, modalFoot);
  });
}

function openDeleteUser(user, openModalFn, closeModalFn, modalLayer, modalTitle, modalBody, modalFoot) {
  const count = state.records.filter((r) => r.user_id === user.id).length;
  openModalFn(
    `删除成员 ${user.name}？`,
    `<p class="modal-note">${
      count
        ? `该成员名下还有 <b>${count}</b> 条记录。请先把记录改归属到其他成员，否则服务端会拒绝删除。`
        : "该成员还没有记录，删除不影响历史数据。"
    }</p>`,
    `<button class="btn btn-ghost" type="button" data-act="cancel">取消</button>
      <button class="btn btn-danger" type="button" data-act="ok" ${count ? "disabled" : ""}>删除成员</button>`,
    modalLayer,
    modalTitle,
    modalBody,
    modalFoot
  );
  modalFoot.querySelector('[data-act="cancel"]').addEventListener("click", () => closeModalFn(modalLayer, modalBody, modalFoot));
  const ok = modalFoot.querySelector('[data-act="ok"]');
  if (ok && !count)
    ok.addEventListener("click", () => {
      send({ type: "delete_user", id: user.id });
      if (state.filterUser === user.id) state.filterUser = null;
      closeModalFn(modalLayer, modalBody, modalFoot);
    });
}

function clampNum(raw, [min, max], delta) {
  const base = Number(String(raw).replace(/[^\d.-]/g, ""));
  const value = Number.isFinite(base) ? (delta ? base + delta : base) : (min + max) / 2;
  return Math.min(max, Math.max(min, Math.round(value)));
}

// Three.js 动态效果 - 粒子光环系统
let scene, camera, renderer;
let particles, rings = [];
let animationId;

function initThreeEffects() {
  const canvas = document.getElementById('threeCanvas');
  if (!canvas) {
    console.error('Canvas element not found');
    return;
  }

  // 创建场景
  scene = new THREE.Scene();
  scene.background = null; // 透明背景

  // 创建相机
  camera = new THREE.PerspectiveCamera(
    75,
    window.innerWidth / window.innerHeight,
    0.1,
    1000
  );
  camera.position.z = 5;

  // 创建渲染器
  renderer = new THREE.WebGLRenderer({
    canvas: canvas,
    alpha: true,
    antialias: true
  });
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

  // 创建粒子系统
  createParticles();

  // 创建光环
  createRings();

  // 窗口大小调整
  window.addEventListener('resize', onWindowResize);

  // 开始动画
  animate();
}

function createParticles() {
  const particleCount = 150;
  const geometry = new THREE.BufferGeometry();
  const positions = new Float32Array(particleCount * 3);
  const colors = new Float32Array(particleCount * 3);
  const sizes = new Float32Array(particleCount);

  for (let i = 0; i < particleCount; i++) {
    const i3 = i * 3;
    
    // 在中心圆周围随机分布粒子
    const radius = 2 + Math.random() * 2;
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.random() * Math.PI;
    
    positions[i3] = radius * Math.sin(phi) * Math.cos(theta);
    positions[i3 + 1] = radius * Math.sin(phi) * Math.sin(theta);
    positions[i3 + 2] = radius * Math.cos(phi);

    // 蓝色系粒子
    const color = new THREE.Color();
    color.setHSL(0.55 + Math.random() * 0.1, 0.8, 0.5 + Math.random() * 0.3);
    colors[i3] = color.r;
    colors[i3 + 1] = color.g;
    colors[i3 + 2] = color.b;

    sizes[i] = Math.random() * 0.05 + 0.02;
  }

  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute('size', new THREE.BufferAttribute(sizes, 1));

  // 创建粒子材质
  const material = new THREE.PointsMaterial({
    size: 0.05,
    vertexColors: true,
    transparent: true,
    opacity: 0.6,
    blending: THREE.AdditiveBlending,
    depthWrite: false
  });

  particles = new THREE.Points(geometry, material);
  scene.add(particles);
}

function createRings() {
  // 创建多个旋转光环
  for (let i = 0; i < 3; i++) {
    const geometry = new THREE.TorusGeometry(2.5 + i * 0.3, 0.02, 16, 100);
    const material = new THREE.MeshBasicMaterial({
      color: 0x0066cc,
      transparent: true,
      opacity: 0.15 - i * 0.03,
      side: THREE.DoubleSide
    });
    
    const ring = new THREE.Mesh(geometry, material);
    ring.rotation.x = Math.PI / 2 + (Math.random() - 0.5) * 0.5;
    ring.rotation.y = Math.random() * Math.PI;
    ring.userData = {
      rotationSpeed: 0.001 + Math.random() * 0.002,
      initialRotation: ring.rotation.clone()
    };
    
    scene.add(ring);
    rings.push(ring);
  }
}

function animate() {
  animationId = requestAnimationFrame(animate);

  // 粒子旋转
  if (particles) {
    particles.rotation.y += 0.002;
    particles.rotation.x += 0.001;
    
    // 粒子波动效果
    const positions = particles.geometry.attributes.position.array;
    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i];
      const y = positions[i + 1];
      const z = positions[i + 2];
      
      const distance = Math.sqrt(x * x + y * y + z * z);
      const wave = Math.sin(Date.now() * 0.001 + distance) * 0.1;
      
      positions[i] += wave * 0.01;
      positions[i + 1] += wave * 0.01;
      positions[i + 2] += wave * 0.01;
    }
    particles.geometry.attributes.position.needsUpdate = true;
  }

  // 光环旋转
  rings.forEach((ring, index) => {
    ring.rotation.z += ring.userData.rotationSpeed;
    ring.rotation.x += ring.userData.rotationSpeed * 0.5;
    
    // 光环呼吸效果
    const scale = 1 + Math.sin(Date.now() * 0.001 + index) * 0.05;
    ring.scale.set(scale, scale, scale);
  });

  renderer.render(scene, camera);
}

function onWindowResize() {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
}

function stopThreeEffects() {
  if (animationId) {
    cancelAnimationFrame(animationId);
  }
  
  if (renderer) {
    renderer.dispose();
  }
  
  window.removeEventListener('resize', onWindowResize);
}

// 导出以便在 main.js 中使用










const $ = (id) => document.getElementById(id);

let el;
let installPrompt = null;

function initElements() {
  el = {
    clockTime: $("clockTime"), clockDate: $("clockDate"),
    wsPill: $("wsPill"), wsText: $("wsText"), scalePill: $("scalePill"), scaleText: $("scaleText"),
    installBtn: $("installBtn"),
    weightValue: $("weightValue"), weightTime: $("weightTime"),
    memberList: $("memberList"), recordList: $("recordList"), addUserBtn: $("addUserBtn"),
    metricsDrawer: $("metricsDrawer"), drawerToggle: $("drawerToggle"), themeToggle: $("themeToggle"),
    offlineStatus: $("offlineStatus"), offlineList: $("offlineList"), offlineSync: $("offlineSync"),
    modalLayer: $("modalLayer"), modalTitle: $("modalTitle"), modalBody: $("modalBody"),
    modalFoot: $("modalFoot"), modalClose: $("modalClose"), toasts: $("toasts"),
  };
}

function toastFn(level, text) {
  toast(level, text, el.toasts);
}

const actions = {
  refresh() {
    renderAll(el, actions);
  },
  assignRecord(record) {
    openAssignModal(record, openModal, closeModal, el.modalLayer, el.modalTitle, el.modalBody, el.modalFoot, toastFn, actions.discardRecord);
  },
  discardRecord(record) {
    openDiscardRecord(record, openModal, closeModal, el.modalLayer, el.modalTitle, el.modalBody, el.modalFoot);
  },
  deleteRecord(record) {
    openDeleteRecord(record, openModal, closeModal, el.modalLayer, el.modalTitle, el.modalBody, el.modalFoot);
  },
  async uploadRecordTo(record, target, label, button) {
    if (button) {
      button.disabled = true;
      button.dataset.label = button.textContent;
      button.textContent = "…";
    }
    try {
      const response = await fetch(`/api/records/${encodeURIComponent(record.id)}/push`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targets: [target] }),
      });
      const data = await response.json().catch(() => ({}));
      const result = (data.results || {})[target];
      if (result && result.ok) {
        toastFn("ok", `已上传到 ${label}`);
      } else {
        toastFn("err", `${label} 上传失败：${(result && result.message) || data.error || `HTTP ${response.status}`}`);
      }
    } catch (error) {
      toastFn("err", `${label} 上传请求失败`);
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = button.dataset.label || label;
      }
    }
  },
  deleteUser(user) {
    openDeleteUser(user, openModal, closeModal, el.modalLayer, el.modalTitle, el.modalBody, el.modalFoot);
  },
  editUser(user) {
    openUserModal(user, openModal, closeModal, el.modalLayer, el.modalTitle, el.modalBody, el.modalFoot, toastFn);
  },
  notify(level, text) {
    toastFn(level, text);
  },
  assignSuggested(recordId, userId, userName) {
    send({ type: "assign_record", record_id: recordId, user_id: userId });
    toastFn("ok", `已归属给 ${userName}`);
  },
};

function tickClock() {
  const now = new Date();
  el.clockTime.textContent = fmtClock(now);
  el.clockDate.textContent = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")} 周${"日一二三四五六"[now.getDay()]}`;
}

function applyTheme(theme, persist = false) {
  const isDark = theme === "dark";
  document.documentElement.dataset.theme = isDark ? "dark" : "light";
  $("themeColor").content = isDark ? "#000000" : "#f5f5f7";
  el.themeToggle.setAttribute("aria-pressed", String(isDark));
  el.themeToggle.setAttribute("aria-label", isDark ? "切换浅色模式" : "切换深色模式");
  el.themeToggle.title = isDark ? "切换浅色模式" : "切换深色模式";
  if (persist) localStorage.setItem("antaf-theme", isDark ? "dark" : "light");
}

function setDrawerOpen(open) {
  el.metricsDrawer.classList.toggle("open", open);
  el.drawerToggle.classList.toggle("is-open", open);
  el.metricsDrawer.setAttribute("aria-hidden", String(!open));
  el.drawerToggle.setAttribute("aria-expanded", String(open));
  el.drawerToggle.setAttribute("aria-label", open ? "收起详细指标" : "查看详细指标");
  el.drawerToggle.title = open ? "收起详细指标" : "查看详细指标";
}

function onMessage(data) {
  handleMessage(data, toastFn);
  renderAll(el, actions);
}

document.addEventListener("DOMContentLoaded", () => {
  initElements();
  applyTheme(document.documentElement.dataset.theme || "light");

  initBle({
    onToast: toastFn,
    onUpdate: () => renderAll(el, actions),
    onMeasurement: (record) => {
      localQueueMeasurement(record).catch((error) => console.warn(error));
    },
  });
  el.scalePill.addEventListener("click", () => toggleScale());
  el.offlineSync.addEventListener("click", () => {
    localSyncPending({ manual: true }).catch((error) => console.warn(error));
  });

  localInitSync({
    onUpdate: () => renderAll(el, actions),
    onToast: toastFn,
  });

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    installPrompt = event;
    el.installBtn.hidden = false;
  });
  window.addEventListener("appinstalled", () => {
    installPrompt = null;
    el.installBtn.hidden = true;
    toastFn("ok", "已安装到桌面");
  });
  el.installBtn.addEventListener("click", async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    try {
      await installPrompt.userChoice;
    } catch (error) {
      // 用户取消或浏览器不支持时忽略
    }
    installPrompt = null;
    el.installBtn.hidden = true;
  });

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/sw.js").catch((error) => {
        console.warn("Service Worker 注册失败", error);
      });
    });
  }

  el.themeToggle.addEventListener("click", () => {
    applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark", true);
  });

  document.querySelectorAll("[data-range]").forEach((button) => {
    button.addEventListener("click", () => {
      state.trendRange = Number(button.dataset.range) === 30 ? 30 : 7;
      renderAll(el, actions);
    });
  });

  el.addUserBtn.addEventListener("click", () => {
    openUserModal(null, openModal, closeModal, el.modalLayer, el.modalTitle, el.modalBody, el.modalFoot, toastFn);
  });

  el.drawerToggle.addEventListener("click", () => {
    setDrawerOpen(!el.metricsDrawer.classList.contains("open"));
  });

  document.addEventListener("click", (event) => {
    if (!el.metricsDrawer.contains(event.target) && !el.drawerToggle.contains(event.target)) {
      setDrawerOpen(false);
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!el.modalLayer.hidden) closeModal(el.modalLayer, el.modalBody, el.modalFoot);
    setDrawerOpen(false);
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      tickClock();
      renderAll(el, actions);
    }
  });

  el.modalClose.addEventListener("click", () => closeModal(el.modalLayer, el.modalBody, el.modalFoot));
  el.modalLayer.addEventListener("click", (event) => {
    if (event.target === el.modalLayer) closeModal(el.modalLayer, el.modalBody, el.modalFoot);
  });

  try {
    if (typeof THREE !== "undefined") initThreeEffects();
  } catch (error) {
    console.warn("3D 背景不可用，已保留基础仪表盘。", error);
  }

  connect(onMessage, toastFn);
  tickClock();
  setInterval(tickClock, 1_000);
  renderAll(el, actions);
});

window.__antaf = { push: onMessage, state, send };

