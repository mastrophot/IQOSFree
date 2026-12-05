import {
  getStickPluralForm,
  getTriggerLabel,
  VALID_TRIGGERS,
  formatHoursToReadable,
  formatMinutesToReadable,
  formatCountdownMs,
  formatFreedomClockMs,
  formatMoney,
} from "./utils.js";
import { renderSmokeChart } from "./charts.js?v=16";
import {
  loadFastSyncState,
  reconcileAsyncVaults,
  saveToAllVaults,
  wipeAllVaults,
  requestPersistentStorageProtection,
  encodeRecoveryString,
  decodeRecoveryInput,
} from "./storage.js?v=16";

// --- Bio-Core 5.3 Clinical & Behavioral Constants ---
// SGR (Cinciripini 14/21d), Wake-Anchored Shift Detection, ACT (Bricker), HTP Vascular & SPECT nAChR (Cosgrove)
const REGEN_AWAKE_PER_HOUR = 6;
const REGEN_SLEEP_PER_HOUR = 2;
const DAMAGE_REGULAR = 5;
const DAMAGE_EMERGENCY = 14;
const DAMAGE_SLIP = 28;
const URGE_HP_BONUS = 4;
const URGE_BONUS_COOLDOWN_MS = 15 * 60 * 1000;

const RECEPTOR_NORM_DAYS = 42; // 6 weeks SPECT/PET beta2*-nAChR normalization
const RECEPTOR_NORM_MS = RECEPTOR_NORM_DAYS * 86400000;
const ARC_CIRCUMFERENCE = 2 * Math.PI * 102;

export const DETOX_STAGES = [
  { id: "20m", ms: 20 * 60 * 1000 },
  { id: "8h", ms: 8 * 60 * 60 * 1000 },
  { id: "24h", ms: 24 * 60 * 60 * 1000 },
  { id: "72h", ms: 72 * 60 * 60 * 1000 },
  { id: "5d", ms: 5 * 24 * 60 * 60 * 1000 },
  { id: "42d", ms: 42 * 24 * 60 * 60 * 1000 },
];

const DEFAULT_REASON = "Чиста голова, здорові судини і свобода від девайса";

// --- Adaptive Sleep & Wake-Shift Detection (Zero Manual Input) ---
// Quiet / probable sleep starts when inactivity exceeds max(120 min, planInterval + 35 min).
// Full sleep reset (new waking day anchored by the first stick after waking) triggers when gap >= max(210 min, planInterval + 60 min).
export function getSleepThresholdsMs(planIntervalMinutes = 60) {
  const quietMin = Math.max(120, planIntervalMinutes + 35);
  const wakeShiftMin = Math.max(210, planIntervalMinutes + 60);
  return {
    quietMs: quietMin * 60000,
    wakeShiftMs: wakeShiftMin * 60000,
  };
}

export function analyzeWakeShiftAndWakingHours(smokeHistory, now, planIntervalMinutes = 60) {
  const { quietMs, wakeShiftMs } = getSleepThresholdsMs(planIntervalMinutes);

  if (!smokeHistory || smokeHistory.length === 0) {
    return {
      hasStarted: false,
      processStartTs: null,
      currentShiftStartTs: now,
      smokedInCurrentShift: 0,
      isQuietSleepNow: false,
      willNextStickBeWakeUp: false,
      estimatedWakingMinutes: 960, // 16h default until history builds
    };
  }

  const processStartTs = smokeHistory[0].timestamp;
  let currentShiftStartTs = smokeHistory[0].timestamp;
  let smokedInCurrentShift = 1;
  const completedSleepMinutes = [];

  for (let i = 1; i < smokeHistory.length; i++) {
    const prevTs = smokeHistory[i - 1].timestamp;
    const curTs = smokeHistory[i].timestamp;
    const gap = curTs - prevTs;

    if (gap >= wakeShiftMs) {
      // Previous gap was a sleep period; curTs is the first stick upon waking!
      const sleepMin = gap / 60000;
      if (sleepMin >= 180 && sleepMin <= 780) {
        completedSleepMinutes.push(sleepMin);
      }
      currentShiftStartTs = curTs;
      smokedInCurrentShift = 1;
    } else if (curTs - currentShiftStartTs > 20 * 3600000) {
      // Safety cap if awake > 20h continuously
      currentShiftStartTs = curTs;
      smokedInCurrentShift = 1;
    } else {
      smokedInCurrentShift++;
    }
  }

  const lastTs = smokeHistory[smokeHistory.length - 1].timestamp;
  const currentSilenceMs = Math.max(0, now - lastTs);
  const isQuietSleepNow = currentSilenceMs >= quietMs;
  const willNextStickBeWakeUp = currentSilenceMs >= wakeShiftMs;

  // If user is already past wakeShiftMs right now (woke up, looking at screen before smoking), shift counter resets to 0!
  if (willNextStickBeWakeUp) {
    smokedInCurrentShift = 0;
  }

  let avgSleepMin = 480; // 8h default
  if (completedSleepMinutes.length > 0) {
    const recent = completedSleepMinutes.slice(-7);
    avgSleepMin = recent.reduce((a, b) => a + b, 0) / recent.length;
  }
  const estimatedWakingMinutes = Math.max(720, Math.min(1080, Math.round(1440 - avgSleepMin)));

  return {
    hasStarted: true,
    processStartTs,
    currentShiftStartTs,
    smokedInCurrentShift,
    isQuietSleepNow,
    willNextStickBeWakeUp,
    estimatedWakingMinutes,
  };
}

function detectSmartDefaultTrigger(isWakeUpStick = false) {
  if (isWakeUpStick) return "wake";
  const h = new Date().getHours();
  if (h >= 6 && h < 10) return "coffee";
  if (h >= 10 && h < 18) return "work";
  if (h >= 23 || h < 5) return "bed";
  return "habit";
}

function getDefaultAppData() {
  const now = Date.now();
  return {
    onboarded: false,
    phase: "prep",
    prepStartDate: null,
    quitStartTime: null,
    lastSmokeTime: null,
    personalReason: DEFAULT_REASON,
    smokeHistory: [],
    urgeHistory: [],
    settings: {
      currency: "UAH",
      packPrice: 135,
      packSize: 20,
      oldHabit: 20,
      prepDurationDays: 14,
      smokeIntervalMinutes: 90,
      desiredDailySticks: 12,
      autoStepProtocol: true,
      liveNotificationWidget: false,
    },
    longestSmokeFreeStreakHours: 0,
    lastExternalBackupAt: 0,
    appStartDate: now,
    settingsUpdatedAt: now,
    updatedAt: now,
  };
}

function sanitizeSmokeHistory(rawHistory) {
  if (!Array.isArray(rawHistory)) return [];
  const seen = new Set();
  const cleaned = [];

  for (const item of rawHistory) {
    const ts = typeof item === "number" ? item : Number(item && item.timestamp);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    if (seen.has(ts)) continue;
    seen.add(ts);
    let type = "regular";
    if (item && (item.type === "emergency" || item.type === "slip")) {
      type = item.type;
    }
    const trigger = item && VALID_TRIGGERS.includes(item.trigger) ? item.trigger : "habit";
    cleaned.push({ timestamp: ts, type, trigger });
  }

  cleaned.sort((a, b) => a.timestamp - b.timestamp);
  return cleaned;
}

function sanitizeUrgeHistory(rawUrges) {
  if (!Array.isArray(rawUrges)) return [];
  const seen = new Set();
  const cleaned = [];

  for (const item of rawUrges) {
    const ts = typeof item === "number" ? item : Number(item && item.timestamp);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    if (seen.has(ts)) continue;
    seen.add(ts);
    const source = item && ["sos60", "sos180", "manual", "shortcut"].includes(item.source) ? item.source : "manual";
    const trigger = item && VALID_TRIGGERS.includes(item.trigger) ? item.trigger : "habit";
    cleaned.push({ timestamp: ts, source, trigger });
  }

  cleaned.sort((a, b) => a.timestamp - b.timestamp);
  return cleaned;
}

function sanitizeAppData(raw) {
  const defaults = getDefaultAppData();
  if (!raw || typeof raw !== "object") return defaults;

  const history = sanitizeSmokeHistory(raw.smokeHistory);
  const urges = sanitizeUrgeHistory(raw.urgeHistory);
  const rawSettings = raw.settings && typeof raw.settings === "object" ? raw.settings : {};

  const packPrice =
    Number.isFinite(Number(rawSettings.packPrice)) && Number(rawSettings.packPrice) >= 0
      ? Number(rawSettings.packPrice)
      : defaults.settings.packPrice;

  let currency = rawSettings.currency;
  if (!["UAH", "USD", "EUR"].includes(currency)) {
    currency = rawSettings.packPrice !== undefined && packPrice > 0 && packPrice <= 25 ? "USD" : "UAH";
  }

  const packSize =
    Number.isFinite(Number(rawSettings.packSize)) && Number(rawSettings.packSize) >= 1
      ? Math.round(Number(rawSettings.packSize))
      : defaults.settings.packSize;

  const oldHabit =
    Number.isFinite(Number(rawSettings.oldHabit)) && Number(rawSettings.oldHabit) >= 1
      ? Math.round(Number(rawSettings.oldHabit))
      : defaults.settings.oldHabit;

  const rawPrepDur = Math.round(Number(rawSettings.prepDurationDays));
  const prepDurationDays = [7, 14, 21].includes(rawPrepDur) ? rawPrepDur : 14;

  const desiredDailySticks =
    Number.isFinite(Number(rawSettings.desiredDailySticks)) && Number(rawSettings.desiredDailySticks) >= 0
      ? Math.round(Number(rawSettings.desiredDailySticks))
      : defaults.settings.desiredDailySticks;

  const smokeIntervalMinutes =
    Number.isFinite(Number(rawSettings.smokeIntervalMinutes)) && Number(rawSettings.smokeIntervalMinutes) >= 5
      ? Math.round(Number(rawSettings.smokeIntervalMinutes))
      : defaults.settings.smokeIntervalMinutes;

  const autoStepProtocol =
    typeof rawSettings.autoStepProtocol === "boolean" ? rawSettings.autoStepProtocol : true;
  const liveNotificationWidget = Boolean(rawSettings.liveNotificationWidget);

  const phase = raw.phase === "quit" ? "quit" : "prep";
  const firstSmokeTs = history.length > 0 ? history[0].timestamp : null;
  const lastSmokeTime = history.length > 0 ? history[history.length - 1].timestamp : null;

  // Prep start is anchored to the VERY FIRST recorded stick (so Day 1 lasts an honest 24h from first stick!)
  let prepStartDate = Number(raw.prepStartDate);
  if (firstSmokeTs) {
    prepStartDate = firstSmokeTs;
  } else if (!Number.isFinite(prepStartDate) || prepStartDate <= 0) {
    prepStartDate = null;
  }

  let quitStartTime = Number(raw.quitStartTime);
  if (phase === "quit") {
    if (!Number.isFinite(quitStartTime) || quitStartTime <= 0) {
      quitStartTime = lastSmokeTime || Date.now();
    }
  } else {
    quitStartTime = Number.isFinite(quitStartTime) && quitStartTime > 0 ? quitStartTime : null;
  }

  const appStartDate = firstSmokeTs || quitStartTime || Number(raw.appStartDate) || Date.now();
  const hasPriorActivity = history.length > 0 || urges.length > 0 || phase === "quit";
  const onboarded = Boolean(raw.onboarded || hasPriorActivity);

  const rawReason = typeof raw.personalReason === "string" ? raw.personalReason.trim().slice(0, 90) : "";
  const personalReason = rawReason || DEFAULT_REASON;

  const longestSmokeFreeStreakHours = Math.max(0, Math.floor(Number(raw.longestSmokeFreeStreakHours) || 0));
  const lastExternalBackupAt = Math.max(0, Number(raw.lastExternalBackupAt) || 0);

  return {
    onboarded,
    phase,
    prepStartDate,
    quitStartTime,
    lastSmokeTime,
    personalReason,
    smokeHistory: history,
    urgeHistory: urges,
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
    lastExternalBackupAt,
    appStartDate,
    settingsUpdatedAt: Number(raw.settingsUpdatedAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
  };
}

// --- Personalized SGR Schedule Anchored to First Stick & Adaptive Waking Hours ---
function getPrepStepMeta(state, now) {
  const totalDays = state.settings.prepDurationDays || 14;
  const oldH = Math.max(4, state.settings.oldHabit || 20);
  const hasFirstStick = state.smokeHistory.length > 0;
  const anchorStart = hasFirstStick ? state.smokeHistory[0].timestamp : null;

  const prepDay = anchorStart
    ? Math.max(1, Math.floor(Math.max(0, now - anchorStart) / 86400000) + 1)
    : 1;

  // Estimate waking hours from actual history (default 16h = 960m)
  const prelimShift = analyzeWakeShiftAndWakingHours(state.smokeHistory, now, 90);
  const activeWakingMin = prelimShift.estimatedWakingMinutes;

  if (!state.settings.autoStepProtocol) {
    const shiftInfo = analyzeWakeShiftAndWakingHours(
      state.smokeHistory,
      now,
      state.settings.smokeIntervalMinutes
    );
    return {
      hasFirstStick,
      prepDay,
      totalDays,
      intervalMinutes: state.settings.smokeIntervalMinutes,
      dailyLimit: state.settings.desiredDailySticks,
      shiftInfo,
      stepTitle: hasFirstStick
        ? `Крок 1 · Ручний таймер (${state.settings.smokeIntervalMinutes} хв)`
        : "Крок 1 · Очікує першого стіка для старту",
      stepSub: hasFirstStick
        ? "Куріть лише після завершення паузи таймера"
        : "Коли закурите наступний звичний стік — натисніть кнопку нижче, і процес почнеться",
      readyForQuit: hasFirstStick && prepDay > totalDays,
    };
  }

  const startQuota = Math.max(3, Math.round(oldH * 0.8));
  const endQuota = 3;
  const progressRatio = totalDays > 1 ? Math.min(1, (prepDay - 1) / (totalDays - 1)) : 1;
  const dailyLimit = Math.max(2, Math.round(startQuota - (startQuota - endQuota) * progressRatio));
  const rawInterval = activeWakingMin / dailyLimit;
  const intervalMinutes = Math.max(45, Math.round(rawInterval / 5) * 5);

  const shiftInfo = analyzeWakeShiftAndWakingHours(state.smokeHistory, now, intervalMinutes);
  const readyForQuit = hasFirstStick && prepDay > totalDays;
  const clampedDay = Math.min(prepDay, totalDays);

  if (!hasFirstStick) {
    return {
      hasFirstStick: false,
      prepDay: 1,
      totalDays,
      intervalMinutes,
      dailyLimit,
      shiftInfo,
      stepTitle: `План на ${totalDays} дн готовий · Чекаємо 1-й стік`,
      stepSub: `Зафіксуйте свій наступний стік — він запустить таймер на ${intervalMinutes} хв і відлік усього курсу`,
      readyForQuit: false,
    };
  }

  let stepSub = `Ліміт на зміну бадьорості: до ${dailyLimit} шт · Сон визначається автоматично за довгою паузою`;
  if (readyForQuit) {
    stepSub = "Курс розширення пауз завершено — час прибрати девайс і перейти на 0 стіків";
  } else if (prepDay === totalDays) {
    stepSub = "Фінальний день підготовки — завтра повний перехід на 0 стіків";
  }

  return {
    hasFirstStick: true,
    prepDay: clampedDay,
    totalDays,
    intervalMinutes,
    dailyLimit,
    shiftInfo,
    stepTitle: readyForQuit
      ? `Підготовку (${totalDays} дн) пройдено`
      : `Крок 1 · День ${clampedDay}/${totalDays} (пауза ${intervalMinutes} хв)`,
    stepSub,
    readyForQuit,
  };
}

function getCleanOriginTime(state) {
  if (state.phase === "quit") {
    if (state.lastSmokeTime && state.quitStartTime) {
      return Math.max(state.lastSmokeTime, state.quitStartTime);
    }
    return state.quitStartTime || state.lastSmokeTime || null;
  }
  return state.lastSmokeTime || null;
}

// Compute adaptive HP regeneration over a single gap [tStart, tEnd]:
// First quietMs of a gap regenerates at awake rate (+6%/h); beyond quietMs (automatic sleep detection) at sleep rate (+2%/h).
function computeGapRegen(tStart, tEnd, quietMs) {
  const gapMs = Math.max(0, tEnd - tStart);
  if (gapMs <= 0) return 0;
  const awakePartMs = Math.min(gapMs, quietMs);
  const sleepPartMs = Math.max(0, gapMs - quietMs);
  return (awakePartMs / 3600000) * REGEN_AWAKE_PER_HOUR + (sleepPartMs / 3600000) * REGEN_SLEEP_PER_HOUR;
}

// --- Bio-Core 5.3 Health & 42-Day Neuro-Evolution ---
function calculateBioCore(state, now, currentPlanIntervalMin = 90) {
  const { quietMs } = getSleepThresholdsMs(currentPlanIntervalMin);
  const windowCutoff = now - 7 * 86400000;
  const events = [];

  for (const s of state.smokeHistory) {
    if (s.timestamp >= windowCutoff) {
      events.push({ ts: s.timestamp, kind: "smoke", sub: s.type });
    }
  }

  let lastUrgeBonusTs = 0;
  for (const u of state.urgeHistory) {
    if (u.timestamp >= windowCutoff && u.timestamp - lastUrgeBonusTs >= URGE_BONUS_COOLDOWN_MS) {
      events.push({ ts: u.timestamp, kind: "urge" });
      lastUrgeBonusTs = u.timestamp;
    }
  }

  events.sort((a, b) => a.ts - b.ts);

  let health = 100;
  if (events.length > 0) {
    let lastSmokeCursor = events[0].ts;
    for (let idx = 0; idx < events.length; idx++) {
      const ev = events[idx];
      if (ev.ts > lastSmokeCursor) {
        health = Math.min(100, health + computeGapRegen(lastSmokeCursor, ev.ts, quietMs));
      }
      if (ev.kind === "smoke") {
        // First ever stick that starts the protocol doesn't penalize starting HP
        const isProtocolStarter =
          state.smokeHistory.length > 0 && ev.ts === state.smokeHistory[0].timestamp && ev.sub === "regular";
        if (!isProtocolStarter) {
          const dmg =
            ev.sub === "slip" ? DAMAGE_SLIP : ev.sub === "emergency" ? DAMAGE_EMERGENCY : DAMAGE_REGULAR;
          health = Math.max(5, health - dmg);
        }
      } else if (ev.kind === "urge") {
        health = Math.min(100, health + URGE_HP_BONUS);
      }
      lastSmokeCursor = ev.ts;
    }

    if (now > lastSmokeCursor) {
      health = Math.min(100, health + computeGapRegen(lastSmokeCursor, now, quietMs));
    }
  }

  const cleanOrigin = getCleanOriginTime(state);
  const cleanMs = cleanOrigin ? Math.max(0, now - cleanOrigin) : 0;

  if (state.phase === "prep") {
    if (!cleanOrigin) {
      return {
        health: 100,
        stage: 1,
        title: "Паросток · Готовий",
        arcPct: 0,
        nextMilestoneText: "Відлік стартує після першого зафіксованого стіка",
        cleanMs: 0,
      };
    }

    const prepScoreHours = cleanMs / 3600000 + Math.min(18, state.urgeHistory.length * 1.5);
    if (prepScoreHours >= 14) {
      const pct = Math.min(100, Math.round(((prepScoreHours - 14) / 28) * 100));
      return {
        health: Math.round(health),
        stage: 2,
        title: "Саджанець",
        arcPct: pct,
        nextMilestoneText: "Стадії 3–5 відкриються після переходу на 0 стіків",
        cleanMs,
      };
    }
    const pct = Math.min(100, Math.round((prepScoreHours / 14) * 100));
    return {
      health: Math.round(health),
      stage: 1,
      title: "Паросток",
      arcPct: pct,
      nextMilestoneText: "Витримуйте паузи за таймером і тренуйте SOS",
      cleanMs,
    };
  }

  const cleanHours = cleanMs / 3600000;
  const h3d = 72;
  const h7d = 168;
  const h21d = 504;
  const h42d = 1008;

  if (cleanHours >= h42d) {
    return {
      health: Math.round(health),
      stage: 5,
      title: "Міфічний дуб · Свобода",
      arcPct: 100,
      nextMilestoneText: "Щільність нікотинових рецепторів мозку в нормі некурця",
      cleanMs,
    };
  }
  if (cleanHours >= h21d) {
    const pct = Math.min(99, Math.floor(((cleanHours - h21d) / (h42d - h21d)) * 100));
    return {
      health: Math.round(health),
      stage: 4,
      title: "Могутнє дерево",
      arcPct: pct,
      nextMilestoneText: `Рефлекси згасли · До повної норми рецепторів (42 дн): ${formatHoursToReadable(Math.ceil(h42d - cleanHours))}`,
      cleanMs,
    };
  }
  if (cleanHours >= h7d) {
    const pct = Math.min(99, Math.floor(((cleanHours - h7d) / (h21d - h7d)) * 100));
    return {
      health: Math.round(health),
      stage: 3,
      title: "Молоде дерево",
      arcPct: pct,
      nextMilestoneText: `Котинін виведено · До зламу автоматизмів (21 дн): ${formatHoursToReadable(Math.ceil(h21d - cleanHours))}`,
      cleanMs,
    };
  }
  if (cleanHours >= h3d) {
    const pct = Math.min(99, Math.floor(((cleanHours - h3d) / (h7d - h3d)) * 100));
    return {
      health: Math.round(health),
      stage: 2,
      title: "Саджанець",
      arcPct: pct,
      nextMilestoneText: `Кров без нікотину · Проходимо тижневий пік рецепторів (${formatHoursToReadable(Math.ceil(h7d - cleanHours))})`,
      cleanMs,
    };
  }

  const pct = Math.min(99, Math.floor((cleanHours / h3d) * 100));
  return {
    health: Math.round(health),
    stage: 1,
    title: "Паросток",
    arcPct: pct,
    nextMilestoneText: `До повного виходу нікотину з крові (72 год): ${formatHoursToReadable(Math.max(1, Math.ceil(h3d - cleanHours)))}`,
    cleanMs,
  };
}

// --- Honest Pro-Rata Financial Calculation ---
export function calculateHonestFinances(state, now, shiftInfo) {
  const { currency, packPrice, packSize, oldHabit } = state.settings;
  const pricePerStick = packSize > 0 ? packPrice / packSize : 0;

  if (state.phase === "quit") {
    const origin = state.quitStartTime || state.appStartDate;
    const elapsedDays = Math.max(0, (now - origin) / 86400000);
    let slipsSinceQuit = 0;
    for (const s of state.smokeHistory) {
      if (s.timestamp >= origin) slipsSinceQuit++;
    }
    const savedSinceQuit = (elapsedDays * oldHabit - slipsSinceQuit) * pricePerStick;

    // Also include any savings accumulated prior to quit phase if history existed
    let totalSavedAllTime = savedSinceQuit;
    if (state.smokeHistory.length > 0 && state.smokeHistory[0].timestamp < origin) {
      const fullElapsedDays = Math.max(0, (now - state.smokeHistory[0].timestamp) / 86400000);
      const postStarterSmokes = Math.max(0, state.smokeHistory.length - 1);
      totalSavedAllTime = Math.max(savedSinceQuit, (fullElapsedDays * oldHabit - postStarterSmokes) * pricePerStick);
    }

    return {
      primaryLabel: "Збережено на відмові",
      primaryValue: formatMoney(savedSinceQuit, currency, true),
      isGood: savedSinceQuit >= 0,
      subText: `За весь час: ${formatMoney(totalSavedAllTime, currency, true)}`,
    };
  }

  // Phase 1 (Prep): before first stick -> honest 0.00
  if (!shiftInfo.hasStarted || !shiftInfo.processStartTs) {
    return {
      primaryLabel: "Витрати за зміну",
      primaryValue: formatMoney(0, currency, false),
      isGood: true,
      subText: "Економія рахуватиметься після 1-го стіка",
    };
  }

  const spentThisShift = shiftInfo.smokedInCurrentShift * pricePerStick;
  const elapsedDaysFromFirstStick = Math.max(0, (now - shiftInfo.processStartTs) / 86400000);
  const postStarterSmokes = Math.max(0, state.smokeHistory.length - 1);
  const netSavedTotal = (elapsedDaysFromFirstStick * oldHabit - postStarterSmokes) * pricePerStick;

  return {
    primaryLabel: "Витрати за зміну",
    primaryValue: formatMoney(spentThisShift, currency, false),
    isGood: true,
    subText: `Баланс економії: ${formatMoney(netSavedTotal, currency, true)}`,
  };
}

// --- Runtime State ---
const initialLoad = loadFastSyncState(sanitizeAppData);
let appData = initialLoad.state;
let isStoragePersisted = false;

let currentChartPeriod = "day";
let currentChartMode = "sticks";
let breatheDurationSec = 60;
let onboardingSelectedMode = "prep";
let onboardingPrepDays = 14;

let tickIntervalId = null;
let undoTimeoutId = null;
let undoIntervalId = null;
let toastTimeoutId = null;
let breatheRafId = null;
let breatheStartMs = 0;
let lastBreathPhase = "";
let lastUndoKind = null;

let lastRenderedStage = -1;
let lastRenderedHealth = -1;
let lastRenderedArcPct = -1;
let lastNotificationPushTs = 0;

const dom = {};

function persistState(state, bumpTimestamp = true) {
  saveToAllVaults(state, bumpTimestamp);
  maybeUpdateLiveNotificationWidget(state);
}

async function maybeUpdateLiveNotificationWidget(state, force = false) {
  if (!state.settings.liveNotificationWidget) return;
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  if (!("serviceWorker" in navigator)) return;

  const now = Date.now();
  if (!force && now - lastNotificationPushTs < 45000) return;
  lastNotificationPushTs = now;

  try {
    const reg = await navigator.serviceWorker.ready;
    const prepMeta = getPrepStepMeta(state, now);
    const bio = calculateBioCore(state, now, prepMeta.intervalMinutes);
    const fin = calculateHonestFinances(state, now, prepMeta.shiftInfo);
    const cleanReadable = formatMinutesToReadable(Math.floor(bio.cleanMs / 60000));

    const title =
      state.phase === "quit"
        ? `Без IQOS: ${cleanReadable} · Стадія ${bio.stage}/5`
        : prepMeta.hasFirstStick
          ? `Зміна: ${prepMeta.shiftInfo.smokedInCurrentShift}/${prepMeta.dailyLimit} · Пауза ${prepMeta.intervalMinutes} хв`
          : "IQOSFree · Очікує 1-го стіка для старту";
    const body = `Здоров'я ${bio.health}% · Відбито накатів: ${state.urgeHistory.length} · ${fin.subText}`;

    await reg.showNotification(title, {
      body,
      tag: "iqosfree-live-widget",
      renotify: false,
      silent: true,
      icon: "./assets/icons/icon-192.png",
      badge: "./assets/icons/icon-192.png",
      data: { url: "./" },
    });
  } catch {}
}

async function closeLiveNotificationWidget() {
  if (!("serviceWorker" in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.ready;
    const list = await reg.getNotifications({ tag: "iqosfree-live-widget" });
    for (const n of list) n.close();
  } catch {}
}

function cacheDom() {
  dom.storageStatusBtn = document.getElementById("storageStatusBtn");
  dom.storageStatusText = document.getElementById("storageStatusText");
  dom.openVaultModalBtn = document.getElementById("openVaultModalBtn");
  dom.openSettingsButton = document.getElementById("openSettingsButton");

  dom.stepTitleText = document.getElementById("stepTitleText");
  dom.stepSubText = document.getElementById("stepSubText");
  dom.launchQuitCta = document.getElementById("launchQuitCta");
  dom.switchPhaseLinkBtn = document.getElementById("switchPhaseLinkBtn");

  dom.treeContainer = document.getElementById("treeContainer");
  dom.treeProgressArc = document.getElementById("treeProgressArc");
  dom.toxicCloud = document.getElementById("toxicCloud");
  dom.healGlow = document.getElementById("healGlow");
  dom.treeImage = document.getElementById("treeImage");
  dom.growthStage = document.getElementById("growthStage");
  dom.healthValue = document.getElementById("healthValue");
  dom.nextMilestoneCaption = document.getElementById("nextMilestoneCaption");
  dom.timer = document.getElementById("timer");
  dom.statusMessage = document.getElementById("statusMessage");

  dom.sosButton = document.getElementById("sosButton");
  dom.urgeWinButton = document.getElementById("urgeWinButton");
  dom.prepSmokeRow = document.getElementById("prepSmokeRow");
  dom.quitSlipRow = document.getElementById("quitSlipRow");
  dom.smokeButton = document.getElementById("smokeButton");
  dom.smokeButtonLabel = document.getElementById("smokeButtonLabel");
  dom.smokeButtonSub = document.getElementById("smokeButtonSub");
  dom.emergencySmokeButton = document.getElementById("emergencySmokeButton");
  dom.quitSlipButton = document.getElementById("quitSlipButton");

  dom.smokeFreeStreak = document.getElementById("smokeFreeStreak");
  dom.longestSmokeFreeStreak = document.getElementById("longestSmokeFreeStreak");
  dom.urgesDefeatedValue = document.getElementById("urgesDefeatedValue");
  dom.resilienceSub = document.getElementById("resilienceSub");
  dom.smokedTodayLabel = document.getElementById("smokedTodayLabel");
  dom.smokedTodayValue = document.getElementById("smokedTodayValue");
  dom.smokedTodayPlanned = document.getElementById("smokedTodayPlanned");
  dom.financialBalanceLabel = document.getElementById("financialBalanceLabel");
  dom.financialBalanceValue = document.getElementById("financialBalanceValue");
  dom.allTimeSavingsSub = document.getElementById("allTimeSavingsSub");

  dom.detoxOriginBadge = document.getElementById("detoxOriginBadge");
  dom.detoxEls = DETOX_STAGES.map((stage) => ({
    ...stage,
    valEl: document.getElementById(`detoxVal-${stage.id}`),
    barEl: document.getElementById(`detoxBar-${stage.id}`),
  }));

  dom.modeBtns = document.querySelectorAll(".mode-btn");
  dom.statsTabs = document.querySelectorAll(".stats-tab");
  dom.totalSmokesAllTime = document.getElementById("totalSmokesAllTime");
  dom.totalUrgesAllTime = document.getElementById("totalUrgesAllTime");
  dom.avgSmokesPerDay = document.getElementById("avgSmokesPerDay");
  dom.smokeChart = document.getElementById("smokeChart");
  dom.insightsTitle = document.getElementById("insightsTitle");
  dom.peakHourValue = document.getElementById("peakHourValue");
  dom.topTriggerValue = document.getElementById("topTriggerValue");
  dom.activityHeatmap = document.getElementById("activityHeatmap");
  dom.heatmapLabels = document.getElementById("heatmapLabels");

  // Onboarding Wizard
  dom.onboardingModal = document.getElementById("onboardingModal");
  dom.onboardModePrep = document.getElementById("onboardModePrep");
  dom.onboardModeQuit = document.getElementById("onboardModeQuit");
  dom.onboardPrepDurationRow = document.getElementById("onboardPrepDurationRow");
  dom.prepDurBtns = document.querySelectorAll(".prep-dur-btn");
  dom.onboardOldHabit = document.getElementById("onboardOldHabit");
  dom.onboardPackPrice = document.getElementById("onboardPackPrice");
  dom.onboardCurrency = document.getElementById("onboardCurrency");
  dom.onboardReasonInput = document.getElementById("onboardReasonInput");
  dom.reasonPresets = document.querySelectorAll(".reason-preset");
  dom.onboardStartBtn = document.getElementById("onboardStartBtn");

  dom.quitLaunchModal = document.getElementById("quitLaunchModal");
  dom.quitKeepStreakBtn = document.getElementById("quitKeepStreakBtn");
  dom.quitKeepStreakSub = document.getElementById("quitKeepStreakSub");
  dom.quitFreshNowBtn = document.getElementById("quitFreshNowBtn");
  dom.quitCancelBtn = document.getElementById("quitCancelBtn");

  dom.slipShieldModal = document.getElementById("slipShieldModal");
  dom.slipAnchorQuote = document.getElementById("slipAnchorQuote");
  dom.slipShieldStreakText = document.getElementById("slipShieldStreakText");
  dom.slipRescueSosBtn = document.getElementById("slipRescueSosBtn");
  dom.slipConfirmBtn = document.getElementById("slipConfirmBtn");
  dom.slipCancelBtn = document.getElementById("slipCancelBtn");

  dom.vaultModal = document.getElementById("vaultModal");
  dom.closeVaultModalBtn = document.getElementById("closeVaultModalBtn");
  dom.persistProtectionBadge = document.getElementById("persistProtectionBadge");
  dom.shareCloudBackupBtn = document.getElementById("shareCloudBackupBtn");
  dom.copyRecoveryCodeBtn = document.getElementById("copyRecoveryCodeBtn");
  dom.pasteRecoveryInput = document.getElementById("pasteRecoveryInput");
  dom.restoreFromCodeBtn = document.getElementById("restoreFromCodeBtn");
  dom.installPwaFromVaultBtn = document.getElementById("installPwaFromVaultBtn");
  dom.liveNotifToggleBtn = document.getElementById("liveNotifToggleBtn");

  dom.settingsModal = document.getElementById("settingsModal");
  dom.closeSettingsButton = document.getElementById("closeSettingsButton");
  dom.saveSettingsButton = document.getElementById("saveSettingsButton");
  dom.personalReasonSetting = document.getElementById("personalReasonSetting");
  dom.currencySelect = document.getElementById("currencySelect");
  dom.packPrice = document.getElementById("packPrice");
  dom.packSize = document.getElementById("packSize");
  dom.oldHabit = document.getElementById("oldHabit");
  dom.oldHabitMoney = document.getElementById("oldHabitMoney");
  dom.prepDurationSelect = document.getElementById("prepDurationSelect");
  dom.autoStepProtocolToggle = document.getElementById("autoStepProtocolToggle");
  dom.desiredDailySticks = document.getElementById("desiredDailySticks");
  dom.desiredDailySticksMoney = document.getElementById("desiredDailySticksMoney");
  dom.smokeIntervalMinutes = document.getElementById("smokeIntervalMinutes");
  dom.reopenWizardBtn = document.getElementById("reopenWizardBtn");
  dom.exportBackupButton = document.getElementById("exportBackupButton");
  dom.importBackupButton = document.getElementById("importBackupButton");
  dom.importBackupInput = document.getElementById("importBackupInput");
  dom.hardRefreshButton = document.getElementById("hardRefreshButton");
  dom.resetDataButton = document.getElementById("resetDataButton");

  dom.confirmModal = document.getElementById("confirmModal");
  dom.confirmTitle = document.getElementById("confirmTitle");
  dom.modalText = document.getElementById("modalText");
  dom.confirmNo = document.getElementById("confirmNo");
  dom.confirmYes = document.getElementById("confirmYes");

  dom.breatheModal = document.getElementById("breatheModal");
  dom.breatheDur60 = document.getElementById("breatheDur60");
  dom.breatheDur180 = document.getElementById("breatheDur180");
  dom.breatheAnchorText = document.getElementById("breatheAnchorText");
  dom.breatheCircle = document.getElementById("breatheCircle");
  dom.breatheText = document.getElementById("breatheText");
  dom.breatheTimer = document.getElementById("breatheTimer");
  dom.groundingChips = document.querySelectorAll(".grounding-chip");
  dom.finishBreatheWinBtn = document.getElementById("finishBreatheWinBtn");
  dom.closeBreatheBtn = document.getElementById("closeBreatheBtn");

  dom.undoNotification = document.getElementById("undoNotification");
  dom.undoToastTitle = document.getElementById("undoToastTitle");
  dom.undoTimerText = document.getElementById("undoTimerText");
  dom.toastTriggerBtns = document.querySelectorAll(".toast-trig-btn");
  dom.undoActionBtn = document.getElementById("undoActionBtn");

  dom.pwaInstallBanner = document.getElementById("pwaInstallBanner");
  dom.pwaInstallBtn = document.getElementById("pwaInstallBtn");
  dom.pwaDismissBtn = document.getElementById("pwaDismissBtn");
  dom.statusToast = document.getElementById("statusToast");
  dom.statusToastTitle = document.getElementById("statusToastTitle");
  dom.statusToastSub = document.getElementById("statusToastSub");
  dom.statusToastAction = document.getElementById("statusToastAction");
}

// --- 1 Hz Realtime Tick ---
function tickRealtimeUI() {
  const now = Date.now();
  const prepMeta = getPrepStepMeta(appData, now);
  const bio = calculateBioCore(appData, now, prepMeta.intervalMinutes);
  const cleanOrigin = getCleanOriginTime(appData);
  const shiftInfo = prepMeta.shiftInfo;

  if (appData.phase === "quit") {
    dom.timer.textContent = formatFreedomClockMs(bio.cleanMs);
    dom.timer.classList.remove("is-locked", "is-open");
    dom.timer.classList.add("is-freedom");
    const normPct = Math.min(100, Math.floor((bio.cleanMs / RECEPTOR_NORM_MS) * 100));
    dom.statusMessage.textContent =
      normPct >= 100
        ? "Рецептори мозку в нормі некурця"
        : `Чистий час без нікотину · Нейроадаптація: ${normPct}%`;
  } else if (!prepMeta.hasFirstStick) {
    // Explicit pre-start state requested by user: starts cleanly on first recorded stick!
    dom.timer.textContent = "00:00";
    dom.timer.classList.remove("is-locked", "is-freedom");
    dom.timer.classList.add("is-open");
    dom.statusMessage.textContent = "Відлік і таймер запустяться після першого зафіксованого стіка";
    dom.smokeButton.disabled = false;
    dom.smokeButtonLabel.textContent = "Перший стік · Почати відлік";
    dom.smokeButtonSub.textContent = `Запустить таймер на ${prepMeta.intervalMinutes} хв`;
    dom.emergencySmokeButton.disabled = true;
  } else {
    dom.emergencySmokeButton.disabled = false;
    dom.timer.classList.remove("is-freedom");
    const intervalMs = prepMeta.intervalMinutes * 60 * 1000;
    const elapsedMs = Math.max(0, now - cleanOrigin);
    const remainingMs = intervalMs - elapsedMs;

    if (remainingMs > 0) {
      const formatted = formatCountdownMs(remainingMs);
      dom.timer.textContent = formatted;
      dom.timer.classList.add("is-locked");
      dom.timer.classList.remove("is-open");
      dom.statusMessage.textContent = `Обов'язкова пауза (${prepMeta.intervalMinutes} хв) · Вікно закрите`;
      dom.smokeButton.disabled = true;
      dom.smokeButtonLabel.textContent = `Пауза ще ${formatted}`;
      dom.smokeButtonSub.textContent = "Накрило раніше — тисніть SOS";
    } else {
      dom.timer.textContent = formatFreedomClockMs(elapsedMs);
      dom.timer.classList.remove("is-locked");
      dom.timer.classList.add("is-open");
      dom.smokeButton.disabled = false;

      if (shiftInfo.willNextStickBeWakeUp) {
        dom.statusMessage.textContent = "Режим сну активний · Наступний стік зафіксує пробудження";
        dom.smokeButtonLabel.textContent = "Прокинувся · Перший стік";
        dom.smokeButtonSub.textContent = "Почне нову зміну бадьорості";
      } else if (shiftInfo.isQuietSleepNow) {
        dom.statusMessage.textContent = "Довга пауза / імовірний сон · Тіло очищується";
        dom.smokeButtonLabel.textContent = "Стік за таймером";
        dom.smokeButtonSub.textContent = "Запустити нову паузу";
      } else {
        dom.statusMessage.textContent = "Паузу витримано · Не тягне — не куріть, час іде в плюс";
        dom.smokeButtonLabel.textContent = "Стік за таймером";
        dom.smokeButtonSub.textContent = `Наступна пауза: ${prepMeta.intervalMinutes} хв`;
      }
    }
  }

  const streakMinutes = Math.floor(bio.cleanMs / 60000);
  const streakHours = Math.floor(streakMinutes / 60);

  if (cleanOrigin && streakHours > appData.longestSmokeFreeStreakHours) {
    appData.longestSmokeFreeStreakHours = streakHours;
    persistState(appData, false);
  }

  dom.smokeFreeStreak.textContent = cleanOrigin ? formatMinutesToReadable(streakMinutes) : "Чекає 1-й стік";
  dom.longestSmokeFreeStreak.textContent = formatHoursToReadable(appData.longestSmokeFreeStreakHours);

  // Live pro-rata financial update
  const fin = calculateHonestFinances(appData, now, shiftInfo);
  if (dom.financialBalanceLabel.textContent !== fin.primaryLabel) {
    dom.financialBalanceLabel.textContent = fin.primaryLabel;
  }
  if (dom.financialBalanceValue.textContent !== fin.primaryValue) {
    dom.financialBalanceValue.textContent = fin.primaryValue;
    dom.financialBalanceValue.classList.toggle("val-good", fin.isGood);
    dom.financialBalanceValue.classList.toggle("val-bad", !fin.isGood);
  }
  if (dom.allTimeSavingsSub.textContent !== fin.subText) {
    dom.allTimeSavingsSub.textContent = fin.subText;
  }

  // 6 HTP-Specific Clinical Recovery Bars
  if (!cleanOrigin) {
    dom.detoxOriginBadge.textContent = "Старт після 1-го стіка";
    for (const item of dom.detoxEls) {
      if (item.valEl.textContent !== "0%") {
        item.valEl.textContent = "0%";
        item.barEl.style.width = "0%";
        item.valEl.classList.remove("is-complete");
        item.barEl.classList.remove("is-complete");
      }
    }
  } else {
    dom.detoxOriginBadge.textContent =
      appData.phase === "quit"
        ? "Повна відмова"
        : shiftInfo.isQuietSleepNow
          ? "Режим сну / очищення"
          : `Чисто ${formatMinutesToReadable(streakMinutes)}`;
    for (const item of dom.detoxEls) {
      const pct = Math.min(100, Math.floor((bio.cleanMs / item.ms) * 100));
      const pctText = `${pct}%`;
      if (item.valEl.textContent !== pctText) {
        item.valEl.textContent = pctText;
        item.barEl.style.width = pctText;
        item.valEl.classList.toggle("is-complete", pct === 100);
        item.barEl.classList.toggle("is-complete", pct === 100);
      }
    }
  }

  if (
    bio.stage !== lastRenderedStage ||
    bio.health !== lastRenderedHealth ||
    bio.arcPct !== lastRenderedArcPct
  ) {
    lastRenderedStage = bio.stage;
    lastRenderedHealth = bio.health;
    lastRenderedArcPct = bio.arcPct;

    const targetSrc = `assets/tree_${bio.stage}.webp`;
    if (dom.treeImage.getAttribute("src") !== targetSrc) {
      dom.treeImage.setAttribute("src", targetSrc);
    }

    const healthLevel = Math.max(1, Math.min(10, Math.ceil(bio.health / 10) || 1));
    dom.treeImage.className = `tree-lvl-${healthLevel}${bio.stage === 5 ? " tree-stage-5" : ""}`;

    dom.growthStage.textContent = `Стадія ${bio.stage}/5 · ${bio.title}`;
    dom.healthValue.textContent = `Здоров'я: ${bio.health}%`;

    if (dom.treeProgressArc) {
      const dashOffset = ARC_CIRCUMFERENCE * (1 - bio.arcPct / 100);
      dom.treeProgressArc.style.strokeDasharray = `${ARC_CIRCUMFERENCE.toFixed(1)}`;
      dom.treeProgressArc.style.strokeDashoffset = `${dashOffset.toFixed(1)}`;
    }

    dom.healthValue.classList.remove("hp-good", "hp-warn", "hp-bad");
    if (bio.health > 70) dom.healthValue.classList.add("hp-good");
    else if (bio.health > 35) dom.healthValue.classList.add("hp-warn");
    else dom.healthValue.classList.add("hp-bad");
  }

  if (dom.nextMilestoneCaption && dom.nextMilestoneCaption.textContent !== bio.nextMilestoneText) {
    dom.nextMilestoneCaption.textContent = bio.nextMilestoneText;
  }
}

// --- Full Dashboard Render ---
function renderFullDashboard() {
  const now = Date.now();
  const prepMeta = getPrepStepMeta(appData, now);
  const isQuit = appData.phase === "quit";
  const shiftInfo = prepMeta.shiftInfo;

  dom.prepSmokeRow.classList.toggle("hidden", isQuit);
  dom.quitSlipRow.classList.toggle("hidden", !isQuit);
  dom.launchQuitCta.classList.toggle("hidden", isQuit);
  dom.switchPhaseLinkBtn.classList.toggle("hidden", !isQuit);

  if (isQuit) {
    dom.stepTitleText.textContent = "Крок 2 · Повна відмова (0 стіків)";
    dom.stepSubText.textContent = `Якір: «${appData.personalReason}»`;
  } else {
    dom.stepTitleText.textContent = prepMeta.stepTitle;
    dom.stepSubText.textContent = prepMeta.stepSub;
    dom.launchQuitCta.classList.toggle("is-pulsing", prepMeta.readyForQuit);
  }

  tickRealtimeUI();

  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const todayTs = startOfToday.getTime();
  const effectiveDailyLimit = isQuit ? 0 : prepMeta.dailyLimit;

  let smokedTodayCalendar = 0;
  for (let i = appData.smokeHistory.length - 1; i >= 0; i--) {
    if (appData.smokeHistory[i].timestamp >= todayTs) smokedTodayCalendar++;
    else break;
  }

  let urgesTodayCount = 0;
  for (let i = appData.urgeHistory.length - 1; i >= 0; i--) {
    if (appData.urgeHistory[i].timestamp >= (shiftInfo.hasStarted ? shiftInfo.currentShiftStartTs : todayTs)) {
      urgesTodayCount++;
    } else {
      break;
    }
  }

  const totalUrges = appData.urgeHistory.length;
  const totalSmokes = appData.smokeHistory.length;
  const shiftDecisions = shiftInfo.smokedInCurrentShift + urgesTodayCount;
  const todayResiliencePct =
    shiftDecisions > 0 ? Math.round((urgesTodayCount / shiftDecisions) * 100) : isQuit ? 100 : 0;

  dom.urgesDefeatedValue.textContent = `${urgesTodayCount} за зміну · ${totalUrges} всього`;
  dom.resilienceSub.textContent =
    shiftDecisions > 0
      ? `Стійкість за зміну: ${todayResiliencePct}%`
      : "Натискайте SOS при кожній хвилі тяги";

  if (isQuit) {
    const quitOriginDay = appData.quitStartTime || appData.appStartDate;
    const daysSinceQuitMode = Math.max(1, Math.ceil((now - quitOriginDay) / 86400000));
    const slipDaysSet = new Set();
    for (const s of appData.smokeHistory) {
      if (s.timestamp >= quitOriginDay) {
        const d = new Date(s.timestamp);
        slipDaysSet.add(`${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`);
      }
    }
    const cleanDaysCount = Math.max(0, daysSinceQuitMode - slipDaysSet.size);
    dom.smokedTodayLabel.textContent = "Чистих днів";
    dom.smokedTodayValue.textContent = `${cleanDaysCount} з ${daysSinceQuitMode}`;
    dom.smokedTodayValue.classList.toggle("val-good", smokedTodayCalendar === 0);
    dom.smokedTodayValue.classList.toggle("val-bad", smokedTodayCalendar > 0);
    dom.smokedTodayPlanned.textContent =
      smokedTodayCalendar === 0 ? "Сьогодні: 0 стіків" : `Осічок сьогодні: ${smokedTodayCalendar}`;
  } else {
    dom.smokedTodayLabel.textContent = "За поточну зміну";
    dom.smokedTodayValue.textContent = `${shiftInfo.smokedInCurrentShift} ${getStickPluralForm(shiftInfo.smokedInCurrentShift)}`;
    dom.smokedTodayValue.classList.toggle("val-bad", shiftInfo.smokedInCurrentShift > effectiveDailyLimit);
    dom.smokedTodayValue.classList.toggle("val-good", shiftInfo.smokedInCurrentShift <= effectiveDailyLimit);
    dom.smokedTodayPlanned.textContent = prepMeta.hasFirstStick
      ? `Ліміт від пробудження до сну: ${effectiveDailyLimit} шт`
      : `Ліміт 1-ї зміни: ${effectiveDailyLimit} шт`;
  }

  const processOrigin = shiftInfo.processStartTs || appData.quitStartTime || now;
  const activeDaysExact = Math.max(1, (now - processOrigin) / 86400000);
  dom.totalSmokesAllTime.textContent = String(totalSmokes);
  dom.totalUrgesAllTime.textContent = String(totalUrges);
  dom.avgSmokesPerDay.textContent = totalSmokes > 0 ? (totalSmokes / activeDaysExact).toFixed(1) : "0.0";

  dom.storageStatusText.textContent = isStoragePersisted
    ? "Потрійний сейф · Вічне зберігання"
    : "Потрійний сейф · Автозбереження";

  renderSmokeChart(
    dom.smokeChart,
    appData.smokeHistory,
    appData.urgeHistory,
    currentChartPeriod,
    currentChartMode,
    appData.settings,
    appData.phase,
    effectiveDailyLimit,
    processOrigin
  );
  renderInsightsAndTriggers(now);
}

function renderInsightsAndTriggers(now) {
  let buckets = [];
  let axisLabels = [];
  let peakText = "Збираємо дані";

  const combinedEvents = [
    ...appData.smokeHistory.map((s) => ({ timestamp: s.timestamp, trigger: s.trigger })),
    ...appData.urgeHistory.map((u) => ({ timestamp: u.timestamp, trigger: u.trigger })),
  ];

  const triggerCounts = {};
  const cutoff30d = now - 30 * 86400000;
  let triggerTotal = 0;
  for (const ev of combinedEvents) {
    if (ev.timestamp >= cutoff30d) {
      const k = VALID_TRIGGERS.includes(ev.trigger) ? ev.trigger : "habit";
      triggerCounts[k] = (triggerCounts[k] || 0) + 1;
      triggerTotal++;
    }
  }

  if (triggerTotal > 0) {
    const sorted = Object.entries(triggerCounts).sort((a, b) => b[1] - a[1]);
    const topItems = sorted.slice(0, 2).map(([k, v]) => `${getTriggerLabel(k)} (${Math.round((v / triggerTotal) * 100)}%)`);
    dom.topTriggerValue.textContent = topItems.join(" · ");
  } else {
    dom.topTriggerValue.textContent = "З'явиться після записів";
  }

  if (currentChartPeriod === "day") {
    dom.insightsTitle.textContent = "Пікове вікно тяги";
    buckets = new Array(24).fill(0);
    axisLabels = ["00:00", "06:00", "12:00", "18:00", "23:59"];

    for (const ev of combinedEvents) {
      if (ev.timestamp >= cutoff30d) {
        buckets[new Date(ev.timestamp).getHours()]++;
      }
    }

    let maxSum = 0;
    let bestHour = 0;
    for (let h = 0; h <= 21; h++) {
      const sum = buckets[h] + buckets[h + 1] + buckets[h + 2];
      if (sum > maxSum) {
        maxSum = sum;
        bestHour = h;
      }
    }
    if (maxSum > 0) {
      peakText = `${String(bestHour).padStart(2, "0")}:00–${String(bestHour + 3).padStart(2, "0")}:00`;
    }
  } else if (currentChartPeriod === "week") {
    dom.insightsTitle.textContent = "Найважчий день";
    const rawDays = new Array(7).fill(0);
    const cutoff90d = now - 90 * 86400000;
    for (const ev of combinedEvents) {
      if (ev.timestamp >= cutoff90d) {
        rawDays[new Date(ev.timestamp).getDay()]++;
      }
    }
    const order = [1, 2, 3, 4, 5, 6, 0];
    axisLabels = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Нд"];
    buckets = order.map((idx) => rawDays[idx]);

    const maxVal = Math.max(...buckets, 0);
    if (maxVal > 0) {
      peakText = axisLabels[buckets.indexOf(maxVal)];
    }
  } else {
    dom.insightsTitle.textContent = "Піковий місяць";
    buckets = new Array(12).fill(0);
    const months = ["Січ", "Лют", "Бер", "Кві", "Тра", "Чер", "Лип", "Сер", "Вер", "Жов", "Лис", "Гру"];
    axisLabels = ["Січ", "Кві", "Лип", "Жов", "Гру"];

    for (const ev of combinedEvents) {
      buckets[new Date(ev.timestamp).getMonth()]++;
    }
    const maxVal = Math.max(...buckets, 0);
    if (maxVal > 0) {
      peakText = months[buckets.indexOf(maxVal)];
    }
  }

  dom.peakHourValue.textContent = peakText;

  const maxBucket = Math.max(...buckets, 1);
  const frag = document.createDocumentFragment();
  for (const val of buckets) {
    const cell = document.createElement("div");
    cell.className = "heatmap-cell";
    const ratio = val / maxBucket;
    cell.style.backgroundColor =
      val === 0 ? "rgba(255, 255, 255, 0.04)" : `rgba(245, 158, 11, ${(0.2 + ratio * 0.76).toFixed(2)})`;
    frag.appendChild(cell);
  }
  dom.activityHeatmap.replaceChildren(frag);

  const labelFrag = document.createDocumentFragment();
  for (const text of axisLabels) {
    const span = document.createElement("span");
    span.textContent = text;
    labelFrag.appendChild(span);
  }
  dom.heatmapLabels.replaceChildren(labelFrag);
}

// --- Core User Actions ---
function triggerLeafFall(count, colorVar = "var(--emerald)") {
  for (let i = 0; i < count; i++) {
    const leaf = document.createElement("div");
    leaf.className = "leaf-falling";
    leaf.style.background = colorVar;
    leaf.style.left = `${105 + (Math.random() * 58 - 29)}px`;
    leaf.style.top = `${78 + (Math.random() * 36 - 18)}px`;
    dom.treeContainer.appendChild(leaf);
    setTimeout(() => leaf.remove(), 1550);
  }
}

function handleUrgeDefeated(source = "manual") {
  if (navigator.vibrate) {
    navigator.vibrate([22, 35, 22]);
  }

  if (dom.healGlow) {
    dom.healGlow.classList.add("active");
    setTimeout(() => dom.healGlow.classList.remove("active"), 850);
  }

  const now = Date.now();
  const autoTrigger = detectSmartDefaultTrigger(false);
  appData.onboarded = true;
  appData.urgeHistory.push({
    timestamp: now,
    source,
    trigger: autoTrigger,
  });

  lastRenderedHealth = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  renderFullDashboard();
  showUndoAndTriggerToast("urge", "Накат відбито (+1) · Чому тягнуло?", autoTrigger);
}

function handleSmoke(type = "regular") {
  if (navigator.vibrate) {
    navigator.vibrate(type === "regular" ? 35 : [45, 40, 45]);
  }

  const now = Date.now();
  const prepMetaBefore = getPrepStepMeta(appData, now);
  const isFirstEverStick = appData.smokeHistory.length === 0;
  const isWakeUpStick = !isFirstEverStick && prepMetaBefore.shiftInfo.willNextStickBeWakeUp;

  const isHeavy = type === "emergency" || type === "slip";
  if (!isFirstEverStick) {
    const shakeClass = isHeavy ? "tree-shake-heavy" : "tree-shake-light";
    dom.treeContainer.classList.add(shakeClass);
    dom.toxicCloud.classList.add("active");
    triggerLeafFall(isHeavy ? 10 : 4, isHeavy ? "var(--crimson)" : "var(--amber)");

    setTimeout(() => {
      dom.treeContainer.classList.remove(shakeClass);
      dom.toxicCloud.classList.remove("active");
    }, 900);
  }

  const autoTrigger = detectSmartDefaultTrigger(isWakeUpStick);
  appData.onboarded = true;
  if (isFirstEverStick) {
    appData.prepStartDate = now;
    appData.appStartDate = now;
  }
  appData.lastSmokeTime = now;
  appData.smokeHistory.push({
    timestamp: now,
    type,
    trigger: autoTrigger,
  });

  lastRenderedHealth = -1;
  lastRenderedStage = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  renderFullDashboard();

  let toastTitle = "Стік записано · Оберіть причину:";
  if (isFirstEverStick) {
    toastTitle = "Відлік запущено! Оберіть причину 1-го стіка:";
  } else if (isWakeUpStick) {
    toastTitle = "З пробудженням! Запущено нову зміну:";
  } else if (type === "slip") {
    toastTitle = "Осічку записано · Чому зірвались?";
  }
  showUndoAndTriggerToast("smoke", toastTitle, autoTrigger);
}

function showUndoAndTriggerToast(kind, titleText, activeTrig) {
  clearTimeout(undoTimeoutId);
  clearInterval(undoIntervalId);
  lastUndoKind = kind;

  dom.toastTriggerBtns.forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.trigger === activeTrig);
  });

  let secondsLeft = 45;
  dom.undoToastTitle.textContent = titleText;
  dom.undoTimerText.textContent = `Скасувати можна ще ${secondsLeft} с`;
  dom.undoNotification.classList.add("is-visible");

  undoIntervalId = setInterval(() => {
    secondsLeft--;
    if (secondsLeft <= 0) {
      hideUndoToast();
    } else {
      dom.undoTimerText.textContent = `Скасувати можна ще ${secondsLeft} с`;
    }
  }, 1000);

  undoTimeoutId = setTimeout(hideUndoToast, 45000);
}

function updateLastEventTrigger(newTrigger) {
  if (!VALID_TRIGGERS.includes(newTrigger)) return;
  if (lastUndoKind === "urge" && appData.urgeHistory.length > 0) {
    appData.urgeHistory[appData.urgeHistory.length - 1].trigger = newTrigger;
  } else if (lastUndoKind === "smoke" && appData.smokeHistory.length > 0) {
    appData.smokeHistory[appData.smokeHistory.length - 1].trigger = newTrigger;
  } else {
    return;
  }
  dom.toastTriggerBtns.forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.trigger === newTrigger);
  });
  persistState(appData, true);
  renderInsightsAndTriggers(Date.now());
}

function hideUndoToast() {
  dom.undoNotification.classList.remove("is-visible");
  clearInterval(undoIntervalId);
  clearTimeout(undoTimeoutId);
  lastUndoKind = null;
}

function handleUndoAction() {
  if (lastUndoKind === "urge") {
    if (appData.urgeHistory.length === 0) return;
    appData.urgeHistory.pop();
    hideUndoToast();
    lastRenderedHealth = -1;
    persistState(appData, true);
    renderFullDashboard();
    showStatusToast("Скасовано", "Останню відмітку накату прибрано");
    return;
  }

  if (appData.smokeHistory.length === 0) return;
  appData.smokeHistory.pop();
  appData.lastSmokeTime =
    appData.smokeHistory.length > 0
      ? appData.smokeHistory[appData.smokeHistory.length - 1].timestamp
      : null;
  if (appData.smokeHistory.length === 0 && appData.phase === "prep") {
    appData.prepStartDate = null;
  }

  hideUndoToast();
  lastRenderedStage = -1;
  lastRenderedHealth = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  renderFullDashboard();
  showStatusToast("Останній запис скасовано", "Стан відновлено");
}

// --- Onboarding Wizard ---
function openOnboardingWizard() {
  onboardingSelectedMode = appData.phase === "quit" ? "quit" : "prep";
  onboardingPrepDays = appData.settings.prepDurationDays || 14;

  dom.onboardModePrep.classList.toggle("active", onboardingSelectedMode === "prep");
  dom.onboardModeQuit.classList.toggle("active", onboardingSelectedMode === "quit");
  dom.onboardPrepDurationRow.classList.toggle("hidden", onboardingSelectedMode === "quit");

  dom.prepDurBtns.forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.days) === onboardingPrepDays);
  });

  dom.onboardOldHabit.value = appData.settings.oldHabit || 20;
  dom.onboardPackPrice.value = appData.settings.packPrice || 135;
  dom.onboardCurrency.value = appData.settings.currency || "UAH";
  dom.onboardReasonInput.value = appData.personalReason || DEFAULT_REASON;
  dom.onboardingModal.showModal();
}

function completeOnboarding() {
  const now = Date.now();
  const oldHabit = Math.max(1, Math.round(Number(dom.onboardOldHabit.value) || 20));
  const packPrice = Math.max(0, Number(dom.onboardPackPrice.value) || 135);
  const currency = ["UAH", "USD", "EUR"].includes(dom.onboardCurrency.value)
    ? dom.onboardCurrency.value
    : "UAH";
  const reason = dom.onboardReasonInput.value.trim().slice(0, 90) || DEFAULT_REASON;

  appData.onboarded = true;
  appData.personalReason = reason;
  appData.settings.oldHabit = oldHabit;
  appData.settings.packPrice = packPrice;
  appData.settings.currency = currency;
  appData.settings.prepDurationDays = onboardingPrepDays;

  if (onboardingSelectedMode === "quit") {
    appData.phase = "quit";
    appData.quitStartTime = appData.lastSmokeTime || now;
    appData.appStartDate = appData.smokeHistory.length > 0 ? appData.smokeHistory[0].timestamp : now;
  } else {
    appData.phase = "prep";
    if (appData.smokeHistory.length === 0) {
      appData.prepStartDate = null;
      appData.lastSmokeTime = null;
    }
  }

  if (dom.onboardingModal.open) dom.onboardingModal.close();
  lastRenderedStage = -1;
  lastRenderedHealth = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  requestPersistentStorageProtection().then((res) => {
    isStoragePersisted = res.persisted;
    renderFullDashboard();
  });
  renderFullDashboard();

  if (onboardingSelectedMode === "quit") {
    showStatusToast("Режим 0 стіків запущено", "Відлік відновлення вже працює");
  } else if (appData.smokeHistory.length === 0) {
    showStatusToast(
      "План налаштовано",
      "Таймер і відлік курсу почнуться після першого зафіксованого вами стіка",
      "",
      null,
      5500
    );
  }
}

// --- Phase Transition & ACT Friction Shield ---
function openQuitLaunchModal() {
  if (appData.phase === "quit") return;

  const now = Date.now();
  const origin = getCleanOriginTime(appData);
  if (origin && now - origin > 60000) {
    const mins = Math.floor((now - origin) / 60000);
    dom.quitKeepStreakBtn.classList.remove("hidden");
    dom.quitKeepStreakSub.textContent = `Зберегти вже витримані ${formatMinutesToReadable(mins)}`;
  } else {
    dom.quitKeepStreakBtn.classList.add("hidden");
  }

  dom.quitLaunchModal.showModal();
}

function activateQuitPhase(mode = "fresh") {
  const now = Date.now();
  const origin = getCleanOriginTime(appData);
  appData.onboarded = true;
  appData.phase = "quit";

  if (mode === "keep" && origin) {
    appData.quitStartTime = origin;
  } else {
    appData.quitStartTime = now;
  }

  if (dom.quitLaunchModal.open) dom.quitLaunchModal.close();
  lastRenderedStage = -1;
  lastRenderedHealth = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  renderFullDashboard();
  showStatusToast("Повну відмову увімкнено", "Приберіть тримач і пачки з дому прямо зараз");
}

async function handleSwitchBackToPrep() {
  const ok = await askConfirm(
    "Повернутися до режиму Таймера?",
    "Уся історія, рекорди та збережені кошти залишаться недоторканими.",
    "Так, увімкнути таймер"
  );
  if (!ok) return;
  appData.phase = "prep";
  lastRenderedStage = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  renderFullDashboard();
}

function openSlipShieldModal() {
  const now = Date.now();
  const cleanOrigin = getCleanOriginTime(appData);
  const mins = cleanOrigin ? Math.floor(Math.max(0, now - cleanOrigin) / 60000) : 0;
  dom.slipAnchorQuote.textContent = `Ваш якір: «${appData.personalReason}»`;
  dom.slipShieldStreakText.textContent =
    mins > 0
      ? `Позаду вже ${formatMinutesToReadable(mins)} чистого часу. Пік нікотинового імпульсу спадає за 60–90 секунд — перечекайте хвилю.`
      : "Гостра хвиля тяги триває 60–90 секунд. Ввімкніть дихання і дайте імпульсу згаснути.";
  dom.slipShieldModal.showModal();
}

// --- HRV 0.1Hz Resonance Breathing ---
function setBreathingDuration(seconds) {
  breatheDurationSec = seconds === 180 ? 180 : 60;
  dom.breatheDur60.classList.toggle("active", breatheDurationSec === 60);
  dom.breatheDur180.classList.toggle("active", breatheDurationSec === 180);
  if (dom.breatheModal.open) {
    breatheStartMs = performance.now();
    dom.breatheTimer.textContent = String(breatheDurationSec);
  }
}

function stepBreathingFrame(nowPerf) {
  const totalMs = breatheDurationSec * 1000;
  const elapsedMs = nowPerf - breatheStartMs;
  const remainingMs = totalMs - elapsedMs;

  if (remainingMs <= 0) {
    const source = breatheDurationSec === 180 ? "sos180" : "sos60";
    stopBreathing();
    handleUrgeDefeated(source);
    return;
  }

  const secondsLeft = Math.ceil(remainingMs / 1000);
  if (dom.breatheTimer.textContent !== String(secondsLeft)) {
    dom.breatheTimer.textContent = String(secondsLeft);
  }

  const cyclePos = elapsedMs % 10000;
  const isInhale = cyclePos < 5000;
  const phaseLabel = isInhale ? "Вдих · 5с" : "Видих · 5с";

  if (lastBreathPhase !== phaseLabel) {
    lastBreathPhase = phaseLabel;
    dom.breatheText.textContent = phaseLabel;
    if (navigator.vibrate) {
      navigator.vibrate(14);
    }
  }

  const progress01 = (1 - Math.cos((cyclePos / 5000) * Math.PI)) / 2;
  const scale = 1 + progress01 * 0.28;
  dom.breatheCircle.style.transform = `scale(${scale.toFixed(4)})`;

  breatheRafId = requestAnimationFrame(stepBreathingFrame);
}

function startBreathing() {
  cancelAnimationFrame(breatheRafId);
  breatheStartMs = performance.now();
  lastBreathPhase = "";
  dom.breatheAnchorText.textContent = `«${appData.personalReason}»`;
  dom.breatheTimer.textContent = String(breatheDurationSec);
  dom.breatheText.textContent = "Вдих · 5с";
  dom.breatheCircle.style.transform = "scale(1)";
  dom.groundingChips.forEach((c) => c.classList.remove("done"));

  if (!dom.breatheModal.open) {
    dom.breatheModal.showModal();
  }
  breatheRafId = requestAnimationFrame(stepBreathingFrame);
}

function stopBreathing() {
  cancelAnimationFrame(breatheRafId);
  breatheRafId = null;
  dom.breatheCircle.style.transform = "scale(1)";
  if (dom.breatheModal.open) {
    dom.breatheModal.close();
  }
}

// --- Data Vault & Android Screen Modal ---
async function openVaultModal() {
  const res = await requestPersistentStorageProtection();
  isStoragePersisted = res.persisted;

  if (isStoragePersisted) {
    dom.persistProtectionBadge.textContent = "Захищено ОС · Вічне зберігання";
    dom.persistProtectionBadge.className = "meta-pill hp-good";
  } else {
    dom.persistProtectionBadge.textContent = "3 контури активні · Додайте на екран";
    dom.persistProtectionBadge.className = "meta-pill hp-warn";
  }

  updateLiveNotifButtonUI();
  dom.pasteRecoveryInput.value = "";
  dom.vaultModal.showModal();
}

async function handleShareCloudBackup() {
  const dateTag = new Date().toISOString().slice(0, 10);
  const code = encodeRecoveryString(appData);
  const payloadObj = {
    schema: "iqosfree-v5",
    exportedAt: new Date().toISOString(),
    recoveryCode: code,
    data: appData,
  };
  const jsonBlob = new Blob([JSON.stringify(payloadObj, null, 2)], { type: "application/json" });
  const file = new File([jsonBlob], `iqosfree-backup-${dateTag}.json`, { type: "application/json" });

  appData.lastExternalBackupAt = Date.now();
  persistState(appData, false);

  if (navigator.share) {
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          title: `IQOSFree · Бекап (${dateTag})`,
          text: `Резервна копія прогресу IQOSFree (${dateTag})`,
          files: [file],
        });
        showStatusToast("Бекап відправлено", "Зберігайте його у вибраному Telegram або на диску");
        return;
      }
      await navigator.share({
        title: `IQOSFree · Код відновлення (${dateTag})`,
        text: code,
      });
      showStatusToast("Код відправлено", "Вставте його у цьому вікні для миттєвого відновлення");
      return;
    } catch (err) {
      if (err && err.name === "AbortError") return;
    }
  }

  handleExportBackup();
}

async function handleCopyRecoveryCode() {
  const code = encodeRecoveryString(appData);
  appData.lastExternalBackupAt = Date.now();
  persistState(appData, false);

  try {
    await navigator.clipboard.writeText(code);
    showStatusToast("Код скопійовано у буфер", "Перешліть його собі у «Збережене» в Telegram");
  } catch {
    dom.pasteRecoveryInput.value = code;
    dom.pasteRecoveryInput.select();
    showStatusToast("Скопіюйте код із поля", "Автокопіювання обмежене браузером");
  }
}

async function handleRestoreFromCode() {
  const raw = dom.pasteRecoveryInput.value.trim();
  if (!raw) {
    showStatusToast("Поле порожнє", "Вставте код IQOS5:... або JSON резервної копії");
    return;
  }

  try {
    const parsed = decodeRecoveryInput(raw);
    const candidate = parsed && parsed.data && typeof parsed.data === "object" ? parsed.data : parsed;
    if (!candidate || (!Array.isArray(candidate.smokeHistory) && !candidate.settings)) {
      showStatusToast("Невірний код", "Рядок не містить даних IQOSFree");
      return;
    }
    const sanitized = sanitizeAppData({ ...candidate, onboarded: true });
    const ok = await askConfirm(
      "Відновити прогрес із коду?",
      `Записів стіків: ${sanitized.smokeHistory.length}, відбитих накатів: ${sanitized.urgeHistory.length}.`,
      "Відновити"
    );
    if (!ok) return;

    appData = sanitized;
    lastRenderedStage = -1;
    lastRenderedHealth = -1;
    lastRenderedArcPct = -1;
    await saveToAllVaults(appData, true);
    dom.vaultModal.close();
    renderFullDashboard();
    showStatusToast("Прогрес успішно відновлено", "Усі 3 контури сховища синхронізовано");
  } catch {
    showStatusToast("Помилка розпізнавання коду", "Перевірте, чи код скопійовано повністю");
  }
}

function updateLiveNotifButtonUI() {
  const enabled = Boolean(appData.settings.liveNotificationWidget);
  dom.liveNotifToggleBtn.textContent = enabled
    ? "Статус на екрані блокування: УВІМКНЕНО"
    : "Увімкнути живий статус на екрані блокування";
  dom.liveNotifToggleBtn.classList.toggle("is-active", enabled);
}

async function handleToggleLiveNotificationWidget() {
  if (appData.settings.liveNotificationWidget) {
    appData.settings.liveNotificationWidget = false;
    await closeLiveNotificationWidget();
    persistState(appData, true);
    updateLiveNotifButtonUI();
    renderFullDashboard();
    showStatusToast("Живий статус вимкнено", "Панель зі шторки прибрано");
    return;
  }

  if (!("Notification" in window)) {
    showStatusToast("Сповіщення недоступні", "Встановіть сайт на головний екран через Chrome");
    return;
  }

  const perm = await Notification.requestPermission();
  if (perm !== "granted") {
    showStatusToast("Немає дозволу на сповіщення", "Дозвольте сповіщення у налаштуваннях браузера");
    return;
  }

  appData.settings.liveNotificationWidget = true;
  persistState(appData, true);
  await maybeUpdateLiveNotificationWidget(appData, true);
  updateLiveNotifButtonUI();
  renderFullDashboard();
  showStatusToast("Панель активна", "Прогрес видно на екрані блокування Android");
}

// --- Accessible Native Dialog Helpers ---
function askConfirm(title, message, confirmLabel = "Підтвердити") {
  return new Promise((resolve) => {
    dom.confirmTitle.textContent = title;
    dom.modalText.textContent = message;
    dom.confirmYes.textContent = confirmLabel;

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      dom.confirmYes.removeEventListener("click", onYes);
      dom.confirmNo.removeEventListener("click", onNo);
      dom.confirmModal.removeEventListener("close", onClose);
      if (dom.confirmModal.open) dom.confirmModal.close();
      resolve(result);
    };

    const onYes = () => finish(true);
    const onNo = () => finish(false);
    const onClose = () => finish(false);

    dom.confirmYes.addEventListener("click", onYes);
    dom.confirmNo.addEventListener("click", onNo);
    dom.confirmModal.addEventListener("close", onClose);

    dom.confirmModal.showModal();
  });
}

function showStatusToast(title, sub = "", actionLabel = "", onAction = null, durationMs = 3600) {
  clearTimeout(toastTimeoutId);
  dom.statusToastTitle.textContent = title;
  dom.statusToastSub.textContent = sub;

  if (actionLabel && typeof onAction === "function") {
    dom.statusToastAction.textContent = actionLabel;
    dom.statusToastAction.classList.remove("hidden");
    dom.statusToastAction.onclick = () => {
      dom.statusToast.classList.remove("is-visible");
      onAction();
    };
  } else {
    dom.statusToastAction.classList.add("hidden");
    dom.statusToastAction.onclick = null;
  }

  dom.statusToast.classList.add("is-visible");
  if (!onAction && durationMs > 0) {
    toastTimeoutId = setTimeout(() => {
      dom.statusToast.classList.remove("is-visible");
    }, durationMs);
  }
}

// --- Settings & File Export ---
function updateSettingsMoneyPreviews() {
  const currency = dom.currencySelect.value || "UAH";
  const packPrice = Math.max(0, Number(dom.packPrice.value) || 0);
  const packSize = Math.max(1, Number(dom.packSize.value) || 1);
  const oldHabit = Math.max(0, Number(dom.oldHabit.value) || 0);
  const desiredDaily = Math.max(0, Number(dom.desiredDailySticks.value) || 0);
  const perStick = packPrice / packSize;

  dom.oldHabitMoney.textContent = `${formatMoney(oldHabit * perStick, currency)}/день`;
  dom.desiredDailySticksMoney.textContent = `${formatMoney(desiredDaily * perStick, currency)}/день`;

  const autoOn = dom.autoStepProtocolToggle.checked;
  dom.desiredDailySticks.disabled = autoOn;
  dom.smokeIntervalMinutes.disabled = autoOn;
  dom.prepDurationSelect.disabled = !autoOn;
}

function populateSettingsForm() {
  const s = appData.settings;
  dom.personalReasonSetting.value = appData.personalReason || DEFAULT_REASON;
  dom.currencySelect.value = s.currency || "UAH";
  dom.packPrice.value = s.packPrice;
  dom.packSize.value = s.packSize;
  dom.oldHabit.value = s.oldHabit;
  dom.prepDurationSelect.value = String(s.prepDurationDays || 14);
  dom.autoStepProtocolToggle.checked = Boolean(s.autoStepProtocol);
  dom.desiredDailySticks.value = s.desiredDailySticks;
  dom.smokeIntervalMinutes.value = s.smokeIntervalMinutes;
  updateSettingsMoneyPreviews();
}

function openSettingsModal() {
  populateSettingsForm();
  document.body.style.overflow = "hidden";
  dom.settingsModal.showModal();
}

function closeSettingsModal() {
  if (dom.settingsModal.open) {
    dom.settingsModal.close();
  }
  document.body.style.overflow = "";
}

function handleSaveSettings() {
  const dur = Number(dom.prepDurationSelect.value);
  appData.onboarded = true;
  appData.personalReason = dom.personalReasonSetting.value.trim().slice(0, 90) || DEFAULT_REASON;
  appData.settings = {
    ...appData.settings,
    currency: ["UAH", "USD", "EUR"].includes(dom.currencySelect.value) ? dom.currencySelect.value : "UAH",
    packPrice: Math.max(0, Number(dom.packPrice.value) || 0),
    packSize: Math.max(1, Math.round(Number(dom.packSize.value) || 20)),
    oldHabit: Math.max(1, Math.round(Number(dom.oldHabit.value) || 20)),
    prepDurationDays: [7, 14, 21].includes(dur) ? dur : 14,
    autoStepProtocol: Boolean(dom.autoStepProtocolToggle.checked),
    desiredDailySticks: Math.max(0, Math.round(Number(dom.desiredDailySticks.value) || 0)),
    smokeIntervalMinutes: Math.max(5, Math.round(Number(dom.smokeIntervalMinutes.value) || 90)),
  };
  appData.settingsUpdatedAt = Date.now();

  lastRenderedHealth = -1;
  persistState(appData, true);
  closeSettingsModal();
  renderFullDashboard();
  showStatusToast("Збережено", "Параметри курсу та економіки оновлено");
}

function handleExportBackup() {
  appData.lastExternalBackupAt = Date.now();
  persistState(appData, false);

  const payload = {
    schema: "iqosfree-v5",
    exportedAt: new Date().toISOString(),
    recoveryCode: encodeRecoveryString(appData),
    data: appData,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const dateTag = new Date().toISOString().slice(0, 10);
  const link = document.createElement("a");
  link.href = url;
  link.download = `iqosfree-backup-${dateTag}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  showStatusToast("Файл бекапу завантажено", `iqosfree-backup-${dateTag}.json`);
}

async function handleImportFile(event) {
  const file = event.target.files && event.target.files[0];
  event.target.value = "";
  if (!file) return;

  try {
    const text = await file.text();
    const parsed = decodeRecoveryInput(text);
    const candidate = parsed && parsed.data && typeof parsed.data === "object" ? parsed.data : parsed;
    if (!candidate || (!Array.isArray(candidate.smokeHistory) && !candidate.settings)) {
      showStatusToast("Некоректний файл", "JSON не містить даних IQOSFree");
      return;
    }

    const sanitized = sanitizeAppData({ ...candidate, onboarded: true });
    const ok = await askConfirm(
      "Відновити резервну копію?",
      `Стіків: ${sanitized.smokeHistory.length}, відбитих накатів: ${sanitized.urgeHistory.length}. Поточні дані буде замінено.`,
      "Відновити"
    );
    if (!ok) return;

    appData = sanitized;
    lastRenderedStage = -1;
    lastRenderedHealth = -1;
    lastRenderedArcPct = -1;
    await saveToAllVaults(appData, true);
    closeSettingsModal();
    renderFullDashboard();
    showStatusToast("Дані відновлено", `Стіків: ${appData.smokeHistory.length} · Відбито: ${appData.urgeHistory.length}`);
  } catch {
    showStatusToast("Помилка читання файлу", "Перевірте цілісність JSON резервної копії");
  }
}

async function handleHardRefresh() {
  const ok = await askConfirm(
    "Оновити код застосунку?",
    "Ваш прогрес захищено в окремому сейфі й збережеться на 100%.",
    "Оновити"
  );
  if (!ok) return;

  await saveToAllVaults(appData, false);
  if ("serviceWorker" in navigator) {
    const regs = await navigator.serviceWorker.getRegistrations();
    for (const reg of regs) await reg.unregister();
  }
  if ("caches" in window) {
    const keys = await caches.keys();
    for (const key of keys) {
      if (key !== "iqosfree-user-vault-preserve") {
        await caches.delete(key);
      }
    }
  }
  window.location.reload();
}

async function handleResetData() {
  const ok = await askConfirm(
    "Скинути весь прогрес?",
    "Усі записи стіків, відбитих накатів та рекорди буде видалено з усіх 3 контурів пам'яті.",
    "Видалити все"
  );
  if (!ok) return;

  await wipeAllVaults();
  appData = getDefaultAppData();
  lastRenderedStage = -1;
  lastRenderedHealth = -1;
  lastRenderedArcPct = -1;
  hideUndoToast();
  closeSettingsModal();
  renderFullDashboard();
  openOnboardingWizard();
}

// --- Timer Lifecycle ---
function startRealtimeTicker() {
  if (tickIntervalId !== null) return;
  tickIntervalId = setInterval(tickRealtimeUI, 1000);
}

function stopRealtimeTicker() {
  if (tickIntervalId !== null) {
    clearInterval(tickIntervalId);
    tickIntervalId = null;
  }
}

// --- PWA Install & Service Worker ---
const PWA_DISMISSED_KEY = "iqosfree_pwa_dismissed_v3";
let deferredInstallPrompt = null;

function setupPwaAndServiceWorker() {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (appData.onboarded && localStorage.getItem(PWA_DISMISSED_KEY) !== "1") {
      dom.pwaInstallBanner.classList.add("is-visible");
    }
  });

  const triggerPwaInstall = async () => {
    if (!deferredInstallPrompt) {
      showStatusToast(
        "Як додати на екран Android",
        "Натисніть меню Chrome (⋮) → «Додати на головний екран» / «Встановити додаток»"
      );
      return;
    }
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    dom.pwaInstallBanner.classList.remove("is-visible");
    const res = await requestPersistentStorageProtection();
    isStoragePersisted = res.persisted;
    renderFullDashboard();
  };

  dom.pwaInstallBtn.addEventListener("click", triggerPwaInstall);
  dom.installPwaFromVaultBtn.addEventListener("click", triggerPwaInstall);

  if (dom.pwaDismissBtn) {
    dom.pwaDismissBtn.addEventListener("click", () => {
      dom.pwaInstallBanner.classList.remove("is-visible");
      try {
        localStorage.setItem(PWA_DISMISSED_KEY, "1");
      } catch {}
    });
  }

  if (!("serviceWorker" in navigator)) return;

  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("./sw.js")
      .then((reg) => {
        reg.addEventListener("updatefound", () => {
          const worker = reg.installing;
          if (!worker) return;
          worker.addEventListener("statechange", () => {
            if (worker.state === "installed" && navigator.serviceWorker.controller) {
              showStatusToast(
                "Доступне оновлення IQOSFree",
                "Натисніть, щоб застосувати нову версію без втрати даних",
                "Оновити",
                () => {
                  worker.postMessage({ type: "SKIP_WAITING" });
                  window.location.reload();
                },
                0
              );
            }
          });
        });
      })
      .catch((err) => console.warn("[SW] Registration skipped:", err));
  });
}

// --- Handle Manifest Shortcut Deep Links ---
function handleShortcutDeepLink() {
  const params = new URLSearchParams(window.location.search);
  const action = params.get("action");
  if (!action) return false;

  window.history.replaceState({}, document.title, window.location.pathname);
  if (action === "sos") {
    startBreathing();
    return true;
  }
  if (action === "urge_win") {
    handleUrgeDefeated("shortcut");
    return true;
  }
  if (action === "quit_now") {
    if (appData.phase !== "quit") openQuitLaunchModal();
    return true;
  }
  if (action === "smoke") {
    if (appData.phase === "quit") {
      openSlipShieldModal();
    } else if (!dom.smokeButton.disabled) {
      handleSmoke("regular");
    } else {
      askConfirm(
        "Пауза за таймером ще триває",
        "Стік уже фактично викурено поза графіком чи спробуємо перетерпіти хвилю?",
        "Вже покурив · Записати"
      ).then((confirmed) => {
        if (confirmed) {
          handleSmoke("emergency");
        } else {
          startBreathing();
        }
      });
    }
    return true;
  }
  return false;
}

// --- Bootstrap ---
document.addEventListener("DOMContentLoaded", async () => {
  cacheDom();

  // Onboarding events
  dom.onboardModePrep.addEventListener("click", () => {
    onboardingSelectedMode = "prep";
    dom.onboardModePrep.classList.add("active");
    dom.onboardModeQuit.classList.remove("active");
    dom.onboardPrepDurationRow.classList.remove("hidden");
  });
  dom.onboardModeQuit.addEventListener("click", () => {
    onboardingSelectedMode = "quit";
    dom.onboardModeQuit.classList.add("active");
    dom.onboardModePrep.classList.remove("active");
    dom.onboardPrepDurationRow.classList.add("hidden");
  });
  dom.prepDurBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      onboardingPrepDays = Number(btn.dataset.days) || 14;
      dom.prepDurBtns.forEach((b) => b.classList.toggle("active", b === btn));
    });
  });
  dom.reasonPresets.forEach((chip) => {
    chip.addEventListener("click", () => {
      dom.onboardReasonInput.value = chip.dataset.reason || DEFAULT_REASON;
      dom.reasonPresets.forEach((c) => c.classList.toggle("active", c === chip));
    });
  });
  dom.onboardStartBtn.addEventListener("click", completeOnboarding);

  // Step Guide & Phase Transition
  dom.launchQuitCta.addEventListener("click", openQuitLaunchModal);
  dom.switchPhaseLinkBtn.addEventListener("click", handleSwitchBackToPrep);
  dom.quitKeepStreakBtn.addEventListener("click", () => activateQuitPhase("keep"));
  dom.quitFreshNowBtn.addEventListener("click", () => activateQuitPhase("fresh"));
  dom.quitCancelBtn.addEventListener("click", () => dom.quitLaunchModal.close());

  // Primary Actions
  dom.sosButton.addEventListener("click", startBreathing);
  dom.urgeWinButton.addEventListener("click", () => handleUrgeDefeated("manual"));
  dom.smokeButton.addEventListener("click", () => handleSmoke("regular"));
  dom.emergencySmokeButton.addEventListener("click", () => handleSmoke("emergency"));
  dom.quitSlipButton.addEventListener("click", openSlipShieldModal);
  dom.undoActionBtn.addEventListener("click", handleUndoAction);

  dom.toastTriggerBtns.forEach((btn) => {
    btn.addEventListener("click", () => updateLastEventTrigger(btn.dataset.trigger));
  });

  // Slip Shield Actions
  dom.slipRescueSosBtn.addEventListener("click", () => {
    dom.slipShieldModal.close();
    startBreathing();
  });
  dom.slipConfirmBtn.addEventListener("click", () => {
    dom.slipShieldModal.close();
    handleSmoke("slip");
  });
  dom.slipCancelBtn.addEventListener("click", () => dom.slipShieldModal.close());

  // Breathing Dialog
  dom.breatheDur60.addEventListener("click", () => setBreathingDuration(60));
  dom.breatheDur180.addEventListener("click", () => setBreathingDuration(180));
  dom.groundingChips.forEach((chip) => {
    chip.addEventListener("click", () => chip.classList.toggle("done"));
  });
  dom.finishBreatheWinBtn.addEventListener("click", () => {
    stopBreathing();
    handleUrgeDefeated(breatheDurationSec === 180 ? "sos180" : "sos60");
  });
  dom.closeBreatheBtn.addEventListener("click", stopBreathing);
  dom.breatheModal.addEventListener("close", stopBreathing);

  // Vault & Android Screen Modal
  dom.openVaultModalBtn.addEventListener("click", openVaultModal);
  dom.storageStatusBtn.addEventListener("click", openVaultModal);
  dom.closeVaultModalBtn.addEventListener("click", () => dom.vaultModal.close());
  dom.vaultModal.addEventListener("click", (e) => {
    if (e.target === dom.vaultModal) dom.vaultModal.close();
  });
  dom.shareCloudBackupBtn.addEventListener("click", handleShareCloudBackup);
  dom.copyRecoveryCodeBtn.addEventListener("click", handleCopyRecoveryCode);
  dom.restoreFromCodeBtn.addEventListener("click", handleRestoreFromCode);
  dom.liveNotifToggleBtn.addEventListener("click", handleToggleLiveNotificationWidget);

  // Settings Modal
  dom.openSettingsButton.addEventListener("click", openSettingsModal);
  dom.closeSettingsButton.addEventListener("click", closeSettingsModal);
  dom.settingsModal.addEventListener("close", () => {
    document.body.style.overflow = "";
  });
  dom.settingsModal.addEventListener("click", (e) => {
    if (e.target === dom.settingsModal) closeSettingsModal();
  });
  dom.reopenWizardBtn.addEventListener("click", () => {
    closeSettingsModal();
    openOnboardingWizard();
  });

  dom.saveSettingsButton.addEventListener("click", handleSaveSettings);
  dom.currencySelect.addEventListener("change", updateSettingsMoneyPreviews);
  dom.packPrice.addEventListener("input", updateSettingsMoneyPreviews);
  dom.packSize.addEventListener("input", updateSettingsMoneyPreviews);
  dom.oldHabit.addEventListener("input", updateSettingsMoneyPreviews);
  dom.autoStepProtocolToggle.addEventListener("change", updateSettingsMoneyPreviews);
  dom.desiredDailySticks.addEventListener("input", updateSettingsMoneyPreviews);

  dom.exportBackupButton.addEventListener("click", handleExportBackup);
  dom.importBackupButton.addEventListener("click", () => dom.importBackupInput.click());
  dom.importBackupInput.addEventListener("change", handleImportFile);
  dom.hardRefreshButton.addEventListener("click", handleHardRefresh);
  dom.resetDataButton.addEventListener("click", handleResetData);

  // Analytics Tabs
  dom.statsTabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      currentChartPeriod = tab.dataset.period || "day";
      dom.statsTabs.forEach((t) => t.classList.toggle("active", t === tab));
      renderFullDashboard();
    });
  });

  dom.modeBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      currentChartMode = btn.dataset.mode || "sticks";
      dom.modeBtns.forEach((b) => b.classList.toggle("active", b === btn));
      renderFullDashboard();
    });
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopRealtimeTicker();
    } else {
      renderFullDashboard();
      startRealtimeTicker();
    }
  });

  renderFullDashboard();
  startRealtimeTicker();
  setupPwaAndServiceWorker();

  const [recovered, persistStatus] = await Promise.all([
    reconcileAsyncVaults(appData, sanitizeAppData),
    requestPersistentStorageProtection(),
  ]);
  isStoragePersisted = persistStatus.persisted;

  if (recovered) {
    appData = recovered;
    lastRenderedStage = -1;
    lastRenderedHealth = -1;
    lastRenderedArcPct = -1;
  }
  renderFullDashboard();

  const deepLinked = handleShortcutDeepLink();
  if (!deepLinked && !appData.onboarded) {
    openOnboardingWizard();
  }
});
