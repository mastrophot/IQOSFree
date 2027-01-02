import { getWorldNowMs } from "./utils.js?v=29";

const LS_PRIMARY_KEY = "iqosfree_data_v5";
const LS_BACKUP_KEY = "iqosfree_data_v5_backup";
const LEGACY_KEYS = [
  "iqosfree_data_v4",
  "iqosfree_data_v4_backup",
  "iqosfree_data_1:53877466841:web:cde808b8a76596b19740c8",
  "iqosfree_data_quit-smoking-app-default",
];

export const VAULT_CACHE_NAME = "iqosfree-user-vault-preserve";
const VAULT_CACHE_URL = "./__iqosfree_vault_state__.json";

const IDB_NAME = "iqosfree_vault_db";
const IDB_VERSION = 1;
const IDB_STORE = "snapshots";

let idbPromise = null;

function openVaultDb() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (idbPromise) return idbPromise;

  idbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return idbPromise;
}

async function idbRead(key) {
  const db = await openVaultDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbWrite(key, value) {
  const db = await openVaultDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbWriteCheckpointAndPrune(dayKey, value, maxKeep = 14) {
  const db = await openVaultDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      store.put(value, dayKey);
      const keysReq = store.getAllKeys();
      keysReq.onsuccess = () => {
        const cpKeys = (Array.isArray(keysReq.result) ? keysReq.result : [])
          .filter((k) => typeof k === "string" && k.startsWith("checkpoint_"))
          .sort();
        if (cpKeys.length > maxKeep) {
          const toDelete = cpKeys.slice(0, cpKeys.length - maxKeep);
          for (const oldKey of toDelete) {
            store.delete(oldKey);
          }
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbReadLatestCheckpoint() {
  const db = await openVaultDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const store = tx.objectStore(IDB_STORE);
      const keysReq = store.getAllKeys();
      keysReq.onsuccess = () => {
        const cpKeys = (Array.isArray(keysReq.result) ? keysReq.result : [])
          .filter((k) => typeof k === "string" && k.startsWith("checkpoint_"))
          .sort();
        if (cpKeys.length === 0) {
          resolve(null);
          return;
        }
        const latestKey = cpKeys[cpKeys.length - 1];
        const valReq = store.get(latestKey);
        valReq.onsuccess = () => resolve(valReq.result || null);
        valReq.onerror = () => resolve(null);
      };
      keysReq.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbClearAll() {
  const db = await openVaultDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function cacheVaultRead() {
  if (typeof caches === "undefined") return null;
  try {
    const cache = await caches.open(VAULT_CACHE_NAME);
    const res = await cache.match(VAULT_CACHE_URL);
    if (!res) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function cacheVaultWrite(state) {
  if (typeof caches === "undefined") return;
  try {
    const cache = await caches.open(VAULT_CACHE_NAME);
    const body = JSON.stringify(state);
    const res = new Response(body, {
      headers: { "Content-Type": "application/json" },
    });
    await cache.put(VAULT_CACHE_URL, res);
  } catch {}
}

async function cacheVaultClear() {
  if (typeof caches === "undefined") return;
  try {
    await caches.delete(VAULT_CACHE_NAME);
  } catch {}
}

function readLsJson(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function getStateRichnessTuple(candidate) {
  if (!candidate || typeof candidate !== "object") return { rank: -1, updated: 0 };
  const smokes = Array.isArray(candidate.smokeHistory) ? candidate.smokeHistory.length : 0;
  const deleted = Math.max(0, Math.floor(Number(candidate.deletedSticksCount) || 0));
  const urges = Array.isArray(candidate.urgeHistory) ? candidate.urgeHistory.length : 0;
  const heatpaqs = Array.isArray(candidate.heatpaqHistory) ? candidate.heatpaqHistory.length : 0;
  const stepCtrls = Array.isArray(candidate.stepControlEvents) ? candidate.stepControlEvents.length : 0;
  const wakeDelays = Array.isArray(candidate.wakeDelayHistory) ? candidate.wakeDelayHistory.length : 0;
  const onboarded = candidate.onboarded ? 1 : 0;
  const quitBonus = candidate.phase === "quit" && candidate.quitStartTime ? 2 : 0;
  if (!onboarded && smokes === 0 && !quitBonus && urges === 0 && heatpaqs === 0) {
    return { rank: 0, updated: 0 };
  }
  const updated = Number(candidate.updatedAt) || 0;
  return {
    rank: smokes + deleted + urges + heatpaqs + stepCtrls + wakeDelays + onboarded + quitBonus,
    updated,
  };
}

export function compareStateRichness(a, b) {
  const ta = getStateRichnessTuple(a);
  const tb = getStateRichnessTuple(b);
  if (ta.rank !== tb.rank) return ta.rank - tb.rank;
  return ta.updated - tb.updated;
}

export function scoreStateRichness(candidate) {
  const t = getStateRichnessTuple(candidate);
  if (t.rank <= 0) return t.rank;
  return t.rank * 1e13 + t.updated;
}

export function loadFastSyncState(sanitizeFn) {
  const primary = readLsJson(LS_PRIMARY_KEY);
  if (primary) return { state: sanitizeFn(primary), hadExistingData: true };

  for (const key of LEGACY_KEYS) {
    const legacy = readLsJson(key) || readLsJson(`${key}_backup`);
    if (legacy) {
      const migrated = sanitizeFn({ ...legacy, onboarded: true });
      saveToAllVaults(migrated);
      return { state: migrated, hadExistingData: true };
    }
  }

  const backup = readLsJson(LS_BACKUP_KEY);
  if (backup) return { state: sanitizeFn(backup), hadExistingData: true };

  return { state: sanitizeFn(null), hadExistingData: false };
}

export async function reconcileAsyncVaults(currentState, sanitizeFn) {
  const [idbPrimary, cacheState] = await Promise.all([idbRead("primary"), cacheVaultRead()]);
  const idbFallback =
    !idbPrimary || getStateRichnessTuple(idbPrimary).rank <= 0
      ? await idbReadLatestCheckpoint()
      : null;
  const asyncPool = [idbPrimary, idbFallback, cacheState].filter(Boolean);
  if (asyncPool.length === 0) {
    if (currentState && currentState.onboarded) {
      await Promise.all([idbWrite("primary", currentState), cacheVaultWrite(currentState)]);
    }
    return null;
  }

  let best = currentState;
  for (const raw of asyncPool) {
    const clean = sanitizeFn(raw);
    if (compareStateRichness(clean, best) > 0) {
      best = clean;
    }
  }

  if (best !== currentState) {
    await saveToAllVaults(best, false);
    return best;
  }
  return null;
}

export async function saveToAllVaults(state, bumpTimestamp = true) {
  if (!state) return;
  if (bumpTimestamp) state.updatedAt = getWorldNowMs();

  try {
    const serialized = JSON.stringify(state);
    localStorage.setItem(LS_PRIMARY_KEY, serialized);
    if (state.onboarded || (Array.isArray(state.smokeHistory) && state.smokeHistory.length > 0)) {
      localStorage.setItem(LS_BACKUP_KEY, serialized);
    }
  } catch (err) {
    console.warn("[Vault] localStorage write warning:", err);
  }

  const dayKey = `checkpoint_${new Date(getWorldNowMs()).toISOString().slice(0, 10)}`;
  await Promise.all([
    idbWrite("primary", state),
    idbWriteCheckpointAndPrune(dayKey, state, 14),
    cacheVaultWrite(state),
  ]);
}

export async function wipeAllVaults() {
  try {
    localStorage.removeItem(LS_PRIMARY_KEY);
    localStorage.removeItem(LS_BACKUP_KEY);
    for (const key of LEGACY_KEYS) {
      localStorage.removeItem(key);
      localStorage.removeItem(`${key}_backup`);
    }
  } catch {}
  await Promise.all([idbClearAll(), cacheVaultClear()]);
}

export async function requestPersistentStorageProtection() {
  if (!navigator.storage || typeof navigator.storage.persisted !== "function") {
    return { supported: false, persisted: false };
  }
  try {
    let persisted = await navigator.storage.persisted();
    if (!persisted && typeof navigator.storage.persist === "function") {
      persisted = await navigator.storage.persist();
    }
    return { supported: true, persisted };
  } catch {
    return { supported: true, persisted: false };
  }
}

const CURRENCY_TABLE = ["UAH", "USD", "EUR"];
const TYPE_TABLE = ["regular", "emergency", "slip"];
const TRIGGER_TABLE = [
  "craving",
  "wake",
  "meal",
  "stress",
  "boredom",
  "focus",
  "reward",
  "bed",
  "habit",
  "none",
];
const URGE_EXTENSION_TAG = 0x55; // 'U' legacy minute-resolution urge block
const HEATPAQ_EXTENSION_TAG = 0x48; // 'H' legacy minute-resolution HeaTPAQ block
const FREEZE_EXTENSION_TAG = 0x46; // 'F' legacy minute-resolution step freeze block
const WAKE_DELAY_EXTENSION_TAG = 0x57; // 'W' legacy minute-resolution morning buffer block

const URGE_SEC_EXTENSION_TAG = 0x75; // 'u' second-resolution urge block
const HEATPAQ_SEC_EXTENSION_TAG = 0x68; // 'h' second-resolution HeaTPAQ block
const FREEZE_SEC_EXTENSION_TAG = 0x66; // 'f' second-resolution step freeze block
const WAKE_DELAY_SEC_EXTENSION_TAG = 0x77; // 'w' second-resolution morning buffer block
const AWAKE_GAP_EXTENSION_TAG = 0x61; // 'a' daytime >=4h pause indices (non-sleep)

function writeVarint(out, value) {
  let v = Math.max(0, Math.floor(Number(value) || 0));
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
}

function readVarint(bytes, cursor) {
  let result = 0;
  let multiplier = 1;
  while (cursor.offset < bytes.length) {
    const byte = bytes[cursor.offset++];
    result += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) return result;
    multiplier *= 128;
    if (multiplier > Number.MAX_SAFE_INTEGER) throw new Error("Varint overflow");
  }
  throw new Error("Truncated varint");
}

function toBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str) {
  let b64 = str.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4 !== 0) b64 += "=";
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function compressDeflateRaw(bytes) {
  if (typeof CompressionStream === "undefined") return null;
  const cs = new CompressionStream("deflate-raw");
  const writer = cs.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const buf = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(buf);
}

async function decompressDeflateRaw(bytes) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("DecompressionStream not supported");
  }
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const buf = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(buf);
}

function packStateBinary(state) {
  const out = [];
  const s = (state && state.settings) || {};
  const history = Array.isArray(state && state.smokeHistory)
    ? [...state.smokeHistory]
        .filter((x) => x && Number.isFinite(Number(x.timestamp)) && Number(x.timestamp) > 0)
        .sort((a, b) => Number(a.timestamp) - Number(b.timestamp))
    : [];
  const urges = Array.isArray(state && state.urgeHistory)
    ? [...state.urgeHistory]
        .map((u) => {
          const ts = typeof u === "number" ? u : Number(u && u.timestamp);
          const ph = u && u.phase === "quit" ? 1 : 0;
          return { timestamp: ts, phaseBit: ph };
        })
        .filter((u) => Number.isFinite(u.timestamp) && u.timestamp > 0)
        .sort((a, b) => a.timestamp - b.timestamp)
    : [];

  const curIdx = Math.max(0, CURRENCY_TABLE.indexOf(s.currency || "UAH")) & 0x03;
  const hasQuit = Number.isFinite(Number(state && state.quitStartTime)) && Number(state.quitStartTime) > 0;
  const hasPrep = Number.isFinite(Number(state && state.prepStartDate)) && Number(state.prepStartDate) > 0;
  const hasAppStart = Number.isFinite(Number(state && state.appStartDate)) && Number(state.appStartDate) > 0;

  let flags = curIdx << 6;
  if (state && state.phase === "quit") flags |= 1;
  if (s.autoStepProtocol !== false) flags |= 2;
  if (s.liveNotificationWidget) flags |= 4;
  if (hasQuit) flags |= 8;
  if (hasPrep) flags |= 16;
  if (hasAppStart) flags |= 32;

  out.push(2); // binary format v2 (backward + forward compatible with v6.6.27)
  out.push(flags);

  writeVarint(out, Math.round(Math.max(0, Number(s.packPrice) || 0) * 100));
  writeVarint(out, Math.max(1, Math.round(Number(s.packSize) || 20)));
  writeVarint(out, Math.max(1, Math.round(Number(s.oldHabit) || 20)));
  writeVarint(out, Math.max(1, Math.round(Number(s.prepDurationDays) || 14)));
  writeVarint(out, Math.max(5, Math.round(Number(s.smokeIntervalMinutes) || 90)));
  writeVarint(out, Math.max(0, Math.round(Number(s.desiredDailySticks) || 12)));
  writeVarint(out, Math.round(Math.max(0, Number(state && state.longestSmokeFreeStreakHours) || 0) * 60));

  if (hasQuit) writeVarint(out, Math.floor(Number(state.quitStartTime) / 60000));
  if (hasPrep) writeVarint(out, Math.floor(Number(state.prepStartDate) / 60000));
  if (hasAppStart) writeVarint(out, Math.floor(Number(state.appStartDate) / 60000));

  const reasonBytes = new TextEncoder().encode(String((state && state.personalReason) || "").slice(0, 90));
  writeVarint(out, reasonBytes.length);
  for (let i = 0; i < reasonBytes.length; i++) out.push(reasonBytes[i]);

  writeVarint(out, history.length);
  if (history.length > 0) {
    let prevMin = Math.floor(Number(history[0].timestamp) / 60000);
    writeVarint(out, prevMin);
    for (let i = 0; i < history.length; i++) {
      const item = history[i];
      const curMin = Math.floor(Number(item.timestamp) / 60000);
      if (i > 0) {
        const deltaMin = Math.max(0, curMin - prevMin);
        writeVarint(out, deltaMin);
        prevMin = prevMin + deltaMin;
      }
      const typeIdx = Math.max(0, TYPE_TABLE.indexOf(item.type));
      const rawTrigIdx = TRIGGER_TABLE.indexOf(item.trigger);
      const trigIdx = rawTrigIdx >= 0 ? rawTrigIdx : 9;
      out.push(((typeIdx & 0x03) << 4) | (trigIdx & 0x0f));
    }
    for (let i = 0; i < history.length; i++) {
      const ts = Math.floor(Number(history[i].timestamp));
      out.push(Math.max(0, Math.min(59, Math.floor((ts % 60000) / 1000))));
    }
  }
  if (hasQuit) {
    const qTs = Math.floor(Number(state.quitStartTime));
    out.push(Math.max(0, Math.min(59, Math.floor((qTs % 60000) / 1000))));
  }

  // Optional trailing urgeHistory block (second precision; ignored safely by legacy v6.6.27 decoders)
  if (urges.length > 0) {
    out.push(URGE_SEC_EXTENSION_TAG);
    writeVarint(out, urges.length);
    let prevUrgeSec = Math.floor(urges[0].timestamp / 1000);
    writeVarint(out, prevUrgeSec);
    out.push(urges[0].phaseBit);
    for (let i = 1; i < urges.length; i++) {
      const curSec = Math.floor(urges[i].timestamp / 1000);
      const delta = Math.max(0, curSec - prevUrgeSec);
      writeVarint(out, delta);
      prevUrgeSec += delta;
      out.push(urges[i].phaseBit);
    }
  }

  const heatpaqs = Array.isArray(state && state.heatpaqHistory)
    ? [...state.heatpaqHistory]
        .filter(
          (h) =>
            h &&
            Number.isFinite(Number(h.timestamp)) &&
            Number(h.timestamp) > 0 &&
            Array.isArray(h.answers) &&
            h.answers.length === 13
        )
        .sort((a, b) => Number(a.timestamp) - Number(b.timestamp))
    : [];
  if (heatpaqs.length > 0) {
    out.push(HEATPAQ_SEC_EXTENSION_TAG);
    writeVarint(out, heatpaqs.length);
    let prevSec = 0;
    for (let i = 0; i < heatpaqs.length; i++) {
      const curSec = Math.floor(Number(heatpaqs[i].timestamp) / 1000);
      const delta = i === 0 ? curSec : Math.max(0, curSec - prevSec);
      writeVarint(out, delta);
      prevSec = i === 0 ? curSec : prevSec + delta;
      const ans = heatpaqs[i].answers.map((v) => Math.max(0, Math.min(4, Math.round(Number(v) || 0))));
      for (let k = 0; k < 6; k++) {
        out.push(((ans[k * 2] & 0x0f) << 4) | (ans[k * 2 + 1] & 0x0f));
      }
      out.push(ans[12] & 0x0f);
    }
  }

  const stepCtrls = Array.isArray(state && state.stepControlEvents)
    ? [...state.stepControlEvents]
        .filter(
          (ev) =>
            ev &&
            Number.isFinite(Number(ev.timestamp)) &&
            Number(ev.timestamp) > 0 &&
            (ev.action === "freeze" || ev.action === "unfreeze")
        )
        .sort((a, b) => Number(a.timestamp) - Number(b.timestamp))
    : [];
  if (stepCtrls.length > 0) {
    out.push(FREEZE_SEC_EXTENSION_TAG);
    writeVarint(out, stepCtrls.length);
    let prevSec = 0;
    for (let i = 0; i < stepCtrls.length; i++) {
      const curSec = Math.floor(Number(stepCtrls[i].timestamp) / 1000);
      const delta = i === 0 ? curSec : Math.max(0, curSec - prevSec);
      writeVarint(out, delta);
      prevSec = i === 0 ? curSec : prevSec + delta;
      out.push(stepCtrls[i].action === "freeze" ? 1 : 0);
    }
  }

  const wakeDelays = Array.isArray(state && state.wakeDelayHistory)
    ? [...state.wakeDelayHistory]
        .filter((w) => w && Number.isFinite(Number(w.timestamp)) && Number(w.timestamp) > 0)
        .sort((a, b) => Number(a.timestamp) - Number(b.timestamp))
    : [];
  if (wakeDelays.length > 0) {
    out.push(WAKE_DELAY_SEC_EXTENSION_TAG);
    writeVarint(out, wakeDelays.length);
    let prevSec = 0;
    for (let i = 0; i < wakeDelays.length; i++) {
      const curSec = Math.floor(Number(wakeDelays[i].timestamp) / 1000);
      const delta = i === 0 ? curSec : Math.max(0, curSec - prevSec);
      writeVarint(out, delta);
      prevSec = i === 0 ? curSec : prevSec + delta;
      writeVarint(out, Math.max(0, Math.round(Number(wakeDelays[i].sleepMin) || 0)));
      writeVarint(out, Math.max(0, Math.round(Number(wakeDelays[i].delayMin) || 0)));
    }
  }

  const awakeIndices = [];
  for (let i = 0; i < history.length; i++) {
    if (history[i] && history[i].awake) {
      awakeIndices.push(i);
    }
  }
  if (awakeIndices.length > 0) {
    out.push(AWAKE_GAP_EXTENSION_TAG);
    writeVarint(out, awakeIndices.length);
    let prevIdx = 0;
    for (let i = 0; i < awakeIndices.length; i++) {
      const idx = awakeIndices[i];
      const delta = i === 0 ? idx : Math.max(0, idx - prevIdx);
      writeVarint(out, delta);
      prevIdx = idx;
    }
  }

  return new Uint8Array(out);
}

function unpackStateBinary(bytes) {
  if (!bytes || bytes.length < 3) throw new Error("Invalid IQOS7 payload");
  const cursor = { offset: 0 };
  const version = bytes[cursor.offset++];
  if (version !== 1 && version !== 2) throw new Error(`Unsupported IQOS7 version: ${version}`);

  const flags = bytes[cursor.offset++];
  const phase = flags & 1 ? "quit" : "prep";
  const autoStepProtocol = Boolean(flags & 2);
  const liveNotificationWidget = Boolean(flags & 4);
  const hasQuit = Boolean(flags & 8);
  const hasPrep = Boolean(flags & 16);
  const hasAppStart = Boolean(flags & 32);
  const currency = CURRENCY_TABLE[(flags >> 6) & 0x03] || "UAH";

  const packPrice = readVarint(bytes, cursor) / 100;
  const packSize = readVarint(bytes, cursor);
  const oldHabit = readVarint(bytes, cursor);
  const prepDurationDays = readVarint(bytes, cursor);
  const smokeIntervalMinutes = readVarint(bytes, cursor);
  const desiredDailySticks = readVarint(bytes, cursor);
  const longestSmokeFreeStreakHours = readVarint(bytes, cursor) / 60;

  const quitStartTime = hasQuit ? readVarint(bytes, cursor) * 60000 : null;
  const prepStartDate = hasPrep ? readVarint(bytes, cursor) * 60000 : null;
  const appStartDate = hasAppStart ? readVarint(bytes, cursor) * 60000 : getWorldNowMs();

  const reasonLen = readVarint(bytes, cursor);
  if (cursor.offset + reasonLen > bytes.length) throw new Error("Truncated reason");
  const personalReason = new TextDecoder().decode(bytes.subarray(cursor.offset, cursor.offset + reasonLen));
  cursor.offset += reasonLen;

  const count = readVarint(bytes, cursor);
  const smokeHistory = [];
  if (count > 0) {
    let curMin = readVarint(bytes, cursor);
    const rawMins = [];
    for (let i = 0; i < count; i++) {
      if (i > 0) {
        curMin += readVarint(bytes, cursor);
      }
      if (cursor.offset >= bytes.length) throw new Error("Truncated history");
      const meta = bytes[cursor.offset++];
      const type = TYPE_TABLE[(meta >> 4) & 0x03] || "regular";
      const trigger = TRIGGER_TABLE[meta & 0x0f] || "none";
      rawMins.push(curMin);
      smokeHistory.push({ timestamp: curMin * 60000, type, trigger });
    }

    const reservedQuitByte = version >= 2 && hasQuit ? 1 : 0;
    const availSecBytes = bytes.length - cursor.offset - reservedQuitByte;
    if (version >= 2 && availSecBytes >= count) {
      for (let i = 0; i < count; i++) {
        const sec = Math.min(59, bytes[cursor.offset++]);
        smokeHistory[i].timestamp = rawMins[i] * 60000 + sec * 1000;
      }
    } else if (version >= 2 && availSecBytes >= 1) {
      const lastSec = Math.min(59, bytes[cursor.offset++]);
      smokeHistory[count - 1].timestamp = rawMins[count - 1] * 60000 + lastSec * 1000;
    }

    let lastTs = 0;
    for (let i = 0; i < count; i++) {
      if (smokeHistory[i].timestamp <= lastTs) {
        smokeHistory[i].timestamp = lastTs + 1000;
      }
      lastTs = smokeHistory[i].timestamp;
    }
  }
  let exactQuitStartTime = quitStartTime;
  if (version >= 2 && hasQuit && cursor.offset < bytes.length) {
    const qSec = Math.min(59, bytes[cursor.offset++]);
    exactQuitStartTime = quitStartTime + qSec * 1000;
  }

  const urgeHistory = [];
  const heatpaqHistory = [];
  const stepControlEvents = [];
  const wakeDelayHistory = [];

  while (version >= 2 && cursor.offset < bytes.length) {
    const extTag = bytes[cursor.offset];
    if (extTag === URGE_EXTENSION_TAG || extTag === URGE_SEC_EXTENSION_TAG) {
      const unitMs = extTag === URGE_SEC_EXTENSION_TAG ? 1000 : 60000;
      try {
        cursor.offset++;
        const urgeCount = readVarint(bytes, cursor);
        if (urgeCount > 0) {
          let uVal = readVarint(bytes, cursor);
          const p0 = cursor.offset < bytes.length ? bytes[cursor.offset++] : 0;
          urgeHistory.push({ timestamp: uVal * unitMs, phase: p0 ? "quit" : "prep" });
          for (let i = 1; i < urgeCount; i++) {
            uVal += readVarint(bytes, cursor);
            const pb = cursor.offset < bytes.length ? bytes[cursor.offset++] : 0;
            urgeHistory.push({ timestamp: uVal * unitMs, phase: pb ? "quit" : "prep" });
          }
        }
      } catch {
        urgeHistory.length = 0;
        break;
      }
    } else if (extTag === HEATPAQ_EXTENSION_TAG || extTag === HEATPAQ_SEC_EXTENSION_TAG) {
      const unitMs = extTag === HEATPAQ_SEC_EXTENSION_TAG ? 1000 : 60000;
      try {
        cursor.offset++;
        const hCount = readVarint(bytes, cursor);
        let hVal = 0;
        for (let i = 0; i < hCount; i++) {
          const d = readVarint(bytes, cursor);
          hVal = i === 0 ? d : hVal + d;
          if (cursor.offset + 7 > bytes.length) throw new Error("Truncated HeaTPAQ");
          const answers = [];
          for (let k = 0; k < 6; k++) {
            const b = bytes[cursor.offset++];
            answers.push(Math.min(4, (b >> 4) & 0x0f), Math.min(4, b & 0x0f));
          }
          answers.push(Math.min(4, bytes[cursor.offset++] & 0x0f));
          const score = answers.reduce((a, b) => a + b, 0);
          heatpaqHistory.push({ timestamp: hVal * unitMs, score, answers });
        }
      } catch {
        heatpaqHistory.length = 0;
        break;
      }
    } else if (extTag === FREEZE_EXTENSION_TAG || extTag === FREEZE_SEC_EXTENSION_TAG) {
      const unitMs = extTag === FREEZE_SEC_EXTENSION_TAG ? 1000 : 60000;
      try {
        cursor.offset++;
        const fCount = readVarint(bytes, cursor);
        let fVal = 0;
        for (let i = 0; i < fCount; i++) {
          const d = readVarint(bytes, cursor);
          fVal = i === 0 ? d : fVal + d;
          if (cursor.offset >= bytes.length) throw new Error("Truncated freeze event");
          const actBit = bytes[cursor.offset++];
          stepControlEvents.push({
            timestamp: fVal * unitMs,
            action: actBit ? "freeze" : "unfreeze",
          });
        }
      } catch {
        stepControlEvents.length = 0;
        break;
      }
    } else if (extTag === WAKE_DELAY_EXTENSION_TAG || extTag === WAKE_DELAY_SEC_EXTENSION_TAG) {
      const unitMs = extTag === WAKE_DELAY_SEC_EXTENSION_TAG ? 1000 : 60000;
      try {
        cursor.offset++;
        const wCount = readVarint(bytes, cursor);
        let wVal = 0;
        for (let i = 0; i < wCount; i++) {
          const d = readVarint(bytes, cursor);
          wVal = i === 0 ? d : wVal + d;
          const sleepMin = readVarint(bytes, cursor);
          const delayMin = readVarint(bytes, cursor);
          wakeDelayHistory.push({ timestamp: wVal * unitMs, sleepMin, delayMin });
        }
      } catch {
        wakeDelayHistory.length = 0;
        break;
      }
    } else if (extTag === AWAKE_GAP_EXTENSION_TAG) {
      try {
        cursor.offset++;
        const aCount = readVarint(bytes, cursor);
        let aIdx = 0;
        for (let i = 0; i < aCount; i++) {
          const d = readVarint(bytes, cursor);
          aIdx = i === 0 ? d : aIdx + d;
          if (aIdx >= 0 && aIdx < smokeHistory.length) {
            smokeHistory[aIdx].awake = true;
          }
        }
      } catch {
        for (const s of smokeHistory) delete s.awake;
        break;
      }
    } else {
      break;
    }
  }

  return {
    schema: "iqosfree-v7",
    data: {
      onboarded: true,
      phase,
      prepStartDate: smokeHistory.length > 0 ? smokeHistory[0].timestamp : prepStartDate,
      quitStartTime: exactQuitStartTime,
      lastSmokeTime: smokeHistory.length > 0 ? smokeHistory[smokeHistory.length - 1].timestamp : null,
      personalReason,
      smokeHistory,
      urgeHistory,
      heatpaqHistory,
      stepControlEvents,
      wakeDelayHistory,
      deletedSticksCount: 0,
      settings: {
        currency,
        packPrice,
        packSize,
        oldHabit,
        prepDurationDays,
        smokeIntervalMinutes,
        desiredDailySticks,
        autoStepProtocol,
        liveNotificationWidget,
      },
      longestSmokeFreeStreakHours,
      triggerV6Migrated: true,
      appStartDate: smokeHistory.length > 0 ? smokeHistory[0].timestamp : appStartDate,
      updatedAt: getWorldNowMs(),
    },
  };
}

export async function encodeRecoveryString(state) {
  const rawBytes = packStateBinary(state);
  try {
    const compressed = await compressDeflateRaw(rawBytes);
    if (compressed && compressed.length < rawBytes.length) {
      return `IQOS7:${toBase64Url(compressed)}`;
    }
  } catch {}
  return `IQOS7R:${toBase64Url(rawBytes)}`;
}

export async function decodeRecoveryInput(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) throw new Error("Empty input");

  const compact = trimmed.replace(/\s+/g, "");
  if (compact.startsWith("IQOS7:")) {
    const compressed = fromBase64Url(compact.slice(6));
    const rawBytes = await decompressDeflateRaw(compressed);
    return unpackStateBinary(rawBytes);
  }

  if (compact.startsWith("IQOS7R:")) {
    const rawBytes = fromBase64Url(compact.slice(7));
    return unpackStateBinary(rawBytes);
  }

  if (compact.startsWith("IQOS6:") || compact.startsWith("IQOS5:")) {
    const b64 = compact.slice(6);
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const jsonStr = new TextDecoder().decode(bytes);
    return JSON.parse(jsonStr);
  }

  return JSON.parse(trimmed);
}
