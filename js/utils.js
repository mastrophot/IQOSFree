function pluralizeUk(value, one, few, many) {
  const n = Math.abs(Math.trunc(Number(value) || 0));
  const lastTwo = n % 100;
  const lastOne = n % 10;

  if (lastTwo >= 11 && lastTwo <= 14) return many;
  if (lastOne === 1) return one;
  if (lastOne >= 2 && lastOne <= 4) return few;
  return many;
}

export function getStickPluralForm(number) {
  return pluralizeUk(number, "стік", "стіки", "стіків");
}

export function getHourPluralForm(number) {
  return pluralizeUk(number, "година", "години", "годин");
}

export function getMinutePluralForm(number) {
  return pluralizeUk(number, "хвилина", "хвилини", "хвилин");
}

export function getDayPluralForm(number) {
  return pluralizeUk(number, "день", "дні", "днів");
}

export function getWakeShiftMinutes(planIntervalMinutes = 60) {
  const iv = Number(planIntervalMinutes) || 60;
  return Math.max(240, iv + 90);
}

// 6 practical smoking motives + explicit "none" when skipped
export const TRIGGER_LABELS = {
  craving: "Тяга / за графіком",
  habit: "На автоматі",
  meal: "Після їжі",
  stress: "Стрес / нерви",
  bed: "Перед сном",
  wake: "Прокинувся",
};

export const VALID_TRIGGERS = Object.keys(TRIGGER_LABELS);
export const NO_TRIGGER_KEY = "none";

export const REGULAR_TRIGGERS = ["craving", "wake", "meal", "bed"];
export const SLIP_TRIGGERS = ["habit", "stress", "meal", "bed"];

export function getAllowedTriggersForType(stickType = "regular") {
  return stickType === "emergency" || stickType === "slip" ? SLIP_TRIGGERS : REGULAR_TRIGGERS;
}

export function isTriggerAllowedForType(triggerKey, stickType = "regular") {
  const norm = normalizeTriggerKey(triggerKey);
  if (norm === NO_TRIGGER_KEY) return true;
  return getAllowedTriggersForType(stickType).includes(norm);
}

const LEGACY_TRIGGER_MAP = {
  boredom: "habit",
  focus: "habit",
  reward: "habit",
  coffee: "habit",
  work: "habit",
  wc: "habit",
  alcohol: "habit",
  road: "habit",
};

export function normalizeTriggerKey(rawKey) {
  if (rawKey === NO_TRIGGER_KEY) return NO_TRIGGER_KEY;
  if (VALID_TRIGGERS.includes(rawKey)) return rawKey;
  if (rawKey && LEGACY_TRIGGER_MAP[rawKey]) return LEGACY_TRIGGER_MAP[rawKey];
  return NO_TRIGGER_KEY;
}

export function getTriggerLabel(key) {
  const norm = normalizeTriggerKey(key);
  if (norm === NO_TRIGGER_KEY) return "Причину не вказано";
  return TRIGGER_LABELS[norm] || "Причину не вказано";
}

export function formatHoursToReadable(totalHours) {
  const hoursInt = Math.max(0, Math.floor(Number(totalHours) || 0));
  if (hoursInt < 24) {
    return `${hoursInt} ${getHourPluralForm(hoursInt)}`;
  }
  const days = Math.floor(hoursInt / 24);
  const remainingHours = hoursInt % 24;
  let result = `${days} ${getDayPluralForm(days)}`;
  if (remainingHours > 0) {
    result += ` ${remainingHours} год`;
  }
  return result;
}

export function formatMinutesToReadable(totalMinutes) {
  const minsInt = Math.max(0, Math.floor(Number(totalMinutes) || 0));
  if (minsInt < 60) {
    return `${minsInt} ${getMinutePluralForm(minsInt)}`;
  }
  if (minsInt < 1440) {
    const hours = Math.floor(minsInt / 60);
    const remainingMinutes = minsInt % 60;
    let result = `${hours} ${getHourPluralForm(hours)}`;
    if (remainingMinutes > 0) {
      result += ` ${remainingMinutes} хв`;
    }
    return result;
  }
  const days = Math.floor(minsInt / 1440);
  const hours = Math.floor((minsInt % 1440) / 60);
  let result = `${days} ${getDayPluralForm(days)}`;
  if (hours > 0) {
    result += ` ${hours} год`;
  }
  return result;
}

export function formatCountdownMs(ms) {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");

  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

export function formatFreedomClockMs(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const hh = String(hours).padStart(2, "0");
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");

  if (days > 0) {
    return `${days}д ${hh}:${mm}:${ss}`;
  }
  return `${hh}:${mm}:${ss}`;
}

export function getCurrencySymbol(currency = "UAH") {
  if (currency === "USD") return "$";
  if (currency === "EUR") return "€";
  return "₴";
}

export function formatMoney(amount, currency = "UAH", signed = false) {
  const numeric = Number.isFinite(Number(amount)) ? Number(amount) : 0;
  const absVal = Math.abs(numeric);
  const signPrefix = signed ? (numeric < -0.004 ? "−" : "+") : numeric < -0.004 ? "−" : "";
  const formatted = absVal.toFixed(2);

  if (currency === "USD") return `${signPrefix}$${formatted}`;
  if (currency === "EUR") return `${signPrefix}€${formatted}`;
  return `${signPrefix}${formatted} ₴`;
}

export function formatAxisMoneyTick(val, yMax, currency = "UAH") {
  const numVal = Math.max(0, Number(val) || 0);
  let numStr = "0";
  if (numVal > 0) {
    if (numVal >= 100) numStr = `${Math.round(numVal)}`;
    else if (yMax <= 4) numStr = `${Number(numVal.toFixed(2))}`;
    else numStr = `${Number(numVal.toFixed(numVal % 1 === 0 ? 0 : 1))}`;
  }
  if (currency === "USD") return `$${numStr}`;
  if (currency === "EUR") return `€${numStr}`;
  return `${numStr}₴`;
}

export function formatExactTargetDateUk(targetMs, nowMs = getWorldNowMs()) {
  const target = new Date(targetMs);
  const now = new Date(nowMs);

  const hh = String(target.getHours()).padStart(2, "0");
  const mm = String(target.getMinutes()).padStart(2, "0");
  const timePart = `о ${hh}:${mm}`;

  const targetDayStart = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const nowDayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diffDays = Math.round((targetDayStart - nowDayStart) / 86400000);

  if (diffDays === 0) return `сьогодні ${timePart}`;
  if (diffDays === 1) return `завтра ${timePart}`;
  if (diffDays === -1) return `вчора ${timePart}`;

  if (diffDays > 1 && diffDays <= 6) {
    const weekday = target.toLocaleDateString("uk-UA", { weekday: "short" });
    const dayMonth = target.toLocaleDateString("uk-UA", { day: "numeric", month: "short" });
    return `${weekday}, ${dayMonth} ${timePart}`;
  }

  const sameYear = target.getFullYear() === now.getFullYear();
  const dateStr = target.toLocaleDateString(
    "uk-UA",
    sameYear ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" }
  );
  return `${dateStr} ${timePart}`;
}

// --- NTP-Backed Same-Origin UTC World Clock Sync ---
const WT_OFFSET_SESSION_KEY = "iqosfree_wt_offset_v1";
let worldClockOffsetMs = (() => {
  try {
    if (typeof sessionStorage !== "undefined") {
      const saved = Number(sessionStorage.getItem(WT_OFFSET_SESSION_KEY));
      if (Number.isFinite(saved) && Math.abs(saved) < 365 * 86400000) return saved;
    }
  } catch {}
  return 0;
})();
let worldClockSynced = false;
let lastWorldSyncSuccessTs = 0;
let inFlightWorldSync = null;

export function getWorldNowMs() {
  return Date.now() + worldClockOffsetMs;
}

export function getWorldClockMeta() {
  return {
    synced: worldClockSynced,
    offsetMs: worldClockOffsetMs,
  };
}

async function probeServerTimeOnce(seed) {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = setTimeout(() => {
    if (controller) controller.abort();
  }, 3000);
  try {
    const t0 = performance.now();
    const res = await fetch(`./manifest.json?wt=${seed}`, {
      method: "HEAD",
      cache: "no-store",
      ...(controller ? { signal: controller.signal } : {}),
    });
    clearTimeout(timer);
    const rtt = performance.now() - t0;
    if (!res || !res.ok || rtt > 3000) return null;

    const dateHeader = res.headers && res.headers.get("date");
    if (!dateHeader) return null;
    const serverMs = Date.parse(dateHeader);
    if (!Number.isFinite(serverMs) || serverMs <= 0) return null;

    const localAfter = Date.now();
    const estimatedWorldNow = serverMs + 500 + rtt / 2;
    return {
      rtt,
      offsetMs: Math.round(estimatedWorldNow - localAfter),
    };
  } catch {
    clearTimeout(timer);
    return null;
  }
}

export async function syncWorldClock(force = false) {
  if (inFlightWorldSync) return inFlightWorldSync;
  const localNow = Date.now();
  if (!force && worldClockSynced && localNow - lastWorldSyncSuccessTs < 60000) return false;

  if (typeof fetch !== "function" || typeof window === "undefined") return false;

  inFlightWorldSync = (async () => {
    try {
      let best = await probeServerTimeOnce(`${localNow}_1`);
      if (!best) return false;
      // If first probe paid TLS handshake cost (>180ms), run a fast warm-connection probe
      if (best.rtt > 180) {
        const second = await probeServerTimeOnce(`${Date.now()}_2`);
        if (second && second.rtt <= best.rtt) {
          best = second;
        }
      }

      const prevOffset = worldClockOffsetMs;
      worldClockOffsetMs = Math.abs(best.offsetMs) >= 350 ? best.offsetMs : 0;
      worldClockSynced = true;
      lastWorldSyncSuccessTs = Date.now();

      try {
        if (typeof sessionStorage !== "undefined") {
          sessionStorage.setItem(WT_OFFSET_SESSION_KEY, String(worldClockOffsetMs));
        }
      } catch {}
      return Math.abs(worldClockOffsetMs - prevOffset) >= 350;
    } finally {
      inFlightWorldSync = null;
    }
  })();

  return inFlightWorldSync;
}
