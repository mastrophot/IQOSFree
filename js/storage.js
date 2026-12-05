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

function scoreStateRichness(candidate) {
  if (!candidate || typeof candidate !== "object") return -1;
  const smokes = Array.isArray(candidate.smokeHistory) ? candidate.smokeHistory.length : 0;
  const urges = Array.isArray(candidate.urgeHistory) ? candidate.urgeHistory.length : 0;
  const onboarded = candidate.onboarded ? 1 : 0;
  const quitBonus = candidate.phase === "quit" && candidate.quitStartTime ? 2 : 0;
  const updated = Number(candidate.updatedAt) || 0;
  return (smokes + urges + onboarded + quitBonus) * 1e13 + updated;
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
  const candidates = [currentState, idbPrimary, cacheState].filter(Boolean);
  if (candidates.length <= 1) {
    // Ensure secondary vaults get seeded with current state if meaningful
    if (currentState && currentState.onboarded) {
      await Promise.all([idbWrite("primary", currentState), cacheVaultWrite(currentState)]);
    }
    return null;
  }

  let best = currentState;
  let bestScore = scoreStateRichness(currentState);

  for (const raw of [idbPrimary, cacheState]) {
    if (!raw) continue;
    const clean = sanitizeFn(raw);
    const sc = scoreStateRichness(clean);
    if (sc > bestScore) {
      best = clean;
      bestScore = sc;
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
  if (bumpTimestamp) state.updatedAt = Date.now();

  try {
    const serialized = JSON.stringify(state);
    localStorage.setItem(LS_PRIMARY_KEY, serialized);
    if (state.onboarded || state.smokeHistory.length > 0 || state.urgeHistory.length > 0) {
      localStorage.setItem(LS_BACKUP_KEY, serialized);
    }
  } catch (err) {
    console.warn("[Vault] localStorage write warning:", err);
  }

  const dayKey = `checkpoint_${new Date().toISOString().slice(0, 10)}`;
  await Promise.all([
    idbWrite("primary", state),
    idbWrite(dayKey, state),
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

export function encodeRecoveryString(state) {
  const payload = JSON.stringify({ schema: "iqosfree-v5", data: state });
  const bytes = new TextEncoder().encode(payload);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return `IQOS5:${btoa(binary)}`;
}

export function decodeRecoveryInput(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) throw new Error("Empty input");

  if (trimmed.startsWith("IQOS5:")) {
    const b64 = trimmed.slice(6).trim();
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
