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

export function localReadProfile() {
  try {
    const raw = localStorage.getItem(LOCAL_PROFILE_KEY);
    if (raw) return localNormalizeProfile(JSON.parse(raw));
  } catch (error) {
    // 无痕模式或存储被禁用时使用默认档案
  }
  return { ...LOCAL_DEFAULT_PROFILE };
}

export function localHasCachedProfile() {
  try {
    return Boolean(localStorage.getItem(LOCAL_PROFILE_KEY));
  } catch (error) {
    return false;
  }
}

export function localSaveProfile(profile) {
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

export function localParseFrame(bytes) {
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

export function localBuildProfilePacket(profile, deviceType = 0x29) {
  const active = localNormalizeProfile(profile);
  const now = Math.floor(Date.now() / 1000);
  const packet = [0xac, deviceType & 0xff];
  packet.push((now >>> 24) & 0xff, (now >>> 16) & 0xff, (now >>> 8) & 0xff, now & 0xff);
  packet.push(Math.round(-new Date().getTimezoneOffset() / 15) & 0xff);
  packet.push(0, 1, active.height_cm & 0xff, 0, 0, active.age & 0xff, active.sex === "male" ? 1 : 2, 0, 0, 0x03, 0, 0xd0);
  packet.push(packet.slice(2, 19).reduce((sum, value) => sum + value, 0) & 0xff);
  return Uint8Array.from(packet);
}

export function localProfileFromPacketHex(hex) {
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

export function calculateLocalBody(weightKg, impedanceOhm, heightCm, age, isMale) {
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

export class LocalScaleSession {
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
