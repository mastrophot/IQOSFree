import {
  getStickPluralForm,
  getTriggerLabel,
  TRIGGER_LABELS,
  VALID_TRIGGERS,
  normalizeTriggerKey,
  formatHoursToReadable,
  formatMinutesToReadable,
  formatCountdownMs,
  formatFreedomClockMs,
  formatMoney,
  formatExactTargetDateUk,
  getWakeShiftMinutes,
  getWorldNowMs,
  getWorldClockMeta,
  syncWorldClock,
} from "./utils.js?v=27";
import { renderSmokeChart } from "./charts.js?v=52";
import {
  loadFastSyncState,
  reconcileAsyncVaults,
  saveToAllVaults,
  wipeAllVaults,
  requestPersistentStorageProtection,
  encodeRecoveryString,
  decodeRecoveryInput,
} from "./storage.js?v=25";

// --- Bio-Core 6.4 Pharmacokinetic & Clinical Constants ---
// 1. Biphasic nicotine & cotinine elimination: plasma T1/2 = 120 min, tissue T1/2 = 11 h, cotinine T1/2 = 18 h (Benowitz et al., Handb. Exp. Pharmacol., 2009)
// 2. Scheduled Gradual Reduction (Cinciripini et al., J. Consult. Clin. Psychol., 1995): 7 / 14 / 21d interval expansion
// 3. Acute HTP arterial stiffness PWV/RHI 60-90 min recovery (Atherosclerosis 2024; Medicines 2022), withdrawal time-course (Hughes 2007), SPECT beta2*-nAChR normalization 6-12 wk (Cosgrove et al., 2009)
const NICOTINE_HALF_LIFE_MIN = 120;
const NICOTINE_HALF_LIFE_MS = NICOTINE_HALF_LIFE_MIN * 60 * 1000;
const TISSUE_NICOTINE_HALF_LIFE_MS = 11 * 3600000;
const COTININE_HALF_LIFE_MS = 18 * 3600000;
const NICOTINE_CUTOFF_MS = 72 * 3600000;

const RECEPTOR_NORM_DAYS = 56;
const RECEPTOR_NORM_MS = RECEPTOR_NORM_DAYS * 86400000;
const PLATEAU_ADHERENCE_MIN = 0.6;
const SGR_TARGET_CEILING_MIN = 140;
const ARC_CIRCUMFERENCE = 2 * Math.PI * 102;

export const DETOX_STAGES = [
  {
    id: "30m",
    ms: 30 * 60 * 1000,
    kinetics: "window",
    scienceNote:
      "Після затяжок IQOS пульс і периферичний тиск пікують на 5–15 хв та повертаються до базового рівня за 25–30 хв (TID 2022, Atherosclerosis 2024).",
  },
  {
    id: "90m",
    ms: 90 * 60 * 1000,
    kinetics: "window",
    scienceNote:
      "За кросовер-РКД IQOS на людях жорсткість артерій (PWV) і спазм ендотелію тримаються 60–90 хв. Коротші паузи не дають судинам розслабитись (Atherosclerosis 2024, Medicines 2022).",
  },
  {
    id: "8h",
    ms: 8 * 60 * 60 * 1000,
    kinetics: "exp",
    halfLifeMs: NICOTINE_HALF_LIFE_MS,
    chemLabel: "Із плазми вже виведено",
    scienceNote:
      "Виведення першого порядку з плазми має середній T½ ≈ 2 год: за 8 год без нових стіків минає 4 періоди напіврозпаду й концентрація в плазмі падає на 93.8% (Benowitz 2009).",
  },
  {
    id: "72h",
    ms: 72 * 60 * 60 * 1000,
    kinetics: "exp",
    halfLifeMs: TISSUE_NICOTINE_HALF_LIFE_MS,
    chemLabel: "Із тканин вимито",
    scienceNote:
      "Повільна тканинна фаза (T½ ≈ 11 год) вимиває >99% вільного нікотину за 72 год, але симптоми абстиненції пікують упродовж усього 1-го тижня і спадають за 2–4 тижні (Hughes 2007).",
  },
  {
    id: "10d",
    ms: 10 * 24 * 60 * 60 * 1000,
    kinetics: "exp",
    halfLifeMs: COTININE_HALF_LIFE_MS,
    chemLabel: "Маса котиніну знизилась на",
    scienceNote:
      "Метаболіт котинін має T½ = 16–20 год: до порогу некурця в плазмі (<3 нг/мл) падає за 5–6 діб, а повне очищення сечі й тканин займає 7–10 діб (Benowitz 2009).",
  },
  {
    id: "56d",
    ms: 56 * 24 * 60 * 60 * 1000,
    kinetics: "window",
    scienceNote:
      "За SPECT-скануванням мозку людей підвищена щільність β2-нікотинових рецепторів зберігається до 4 тижнів і вирівнюється з некурцями у вікні 6–12 тижнів, хоча умовні рефлекси тривають довше (Cosgrove 2009).",
  },
];

export function computeDetoxStagePct(stage, cleanMs) {
  if (!cleanMs || cleanMs <= 0) return 0;
  if (cleanMs >= stage.ms) return 100;
  return Math.min(99, Math.max(0, Math.floor((cleanMs / stage.ms) * 100)));
}

const DEFAULT_REASON = "Чиста голова, здорові судини і свобода від девайса";

// --- Adaptive Sleep & Wake-Shift Detection (Zero Manual Input) ---
// Quiet / probable sleep starts when inactivity exceeds max(120 min, planInterval + 35 min).
// Full sleep reset (new waking shift anchored by the first stick upon waking) triggers when gap >= max(240 min, planInterval + 90 min).
export function getSleepThresholdsMs(planIntervalMinutes = 60) {
  const quietMin = Math.max(120, planIntervalMinutes + 35);
  const wakeShiftMin = getWakeShiftMinutes(planIntervalMinutes);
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
      estimatedWakingMinutes: 960,
      sessions: [],
    };
  }

  const processStartTs = smokeHistory[0].timestamp;
  let currentShiftStartTs = smokeHistory[0].timestamp;
  const rawSessions = [
    { startTs: smokeHistory[0].timestamp, endTs: smokeHistory[0].timestamp, sticks: [smokeHistory[0]] },
  ];

  for (let i = 1; i < smokeHistory.length; i++) {
    const prevTs = smokeHistory[i - 1].timestamp;
    const curTs = smokeHistory[i].timestamp;
    const gap = curTs - prevTs;

    if (gap >= wakeShiftMs || curTs - currentShiftStartTs > 20 * 3600000) {
      currentShiftStartTs = curTs;
      rawSessions.push({ startTs: curTs, endTs: curTs, sticks: [smokeHistory[i]] });
    } else {
      const curSess = rawSessions[rawSessions.length - 1];
      curSess.endTs = curTs;
      curSess.sticks.push(smokeHistory[i]);
    }
  }

  // Merge isolated single-stick night wake-ups into whichever neighboring session is closest in time
  const sessions = [];
  for (let i = 0; i < rawSessions.length; i++) {
    const cur = rawSessions[i];
    const isIsolatedNightStick =
      cur.sticks.length === 1 &&
      i > 0 &&
      i < rawSessions.length - 1;

    if (isIsolatedNightStick) {
      const prevSess = sessions[sessions.length - 1];
      const nextSess = rawSessions[i + 1];
      const gapPrev = cur.startTs - prevSess.endTs;
      const gapNext = nextSess.startTs - cur.endTs;
      if (gapPrev <= gapNext) {
        prevSess.sticks.push(cur.sticks[0]);
        prevSess.endTs = cur.endTs;
      } else {
        nextSess.sticks.unshift(cur.sticks[0]);
        nextSess.startTs = cur.startTs;
      }
      continue;
    }

    sessions.push({
      startTs: cur.startTs,
      endTs: cur.endTs,
      sticks: [...cur.sticks],
    });
  }

  const lastSess = sessions[sessions.length - 1];
  const lastTs = smokeHistory[smokeHistory.length - 1].timestamp;
  const currentSilenceMs = Math.max(0, now - lastTs);
  const isQuietSleepNow = currentSilenceMs >= quietMs;
  const willNextStickBeWakeUp = currentSilenceMs >= wakeShiftMs;

  let smokedInCurrentShift = lastSess ? lastSess.sticks.length : 0;
  currentShiftStartTs = lastSess ? lastSess.startTs : now;

  if (willNextStickBeWakeUp) {
    smokedInCurrentShift = 0;
    currentShiftStartTs = now;
  }

  return {
    hasStarted: true,
    processStartTs,
    currentShiftStartTs,
    smokedInCurrentShift,
    isQuietSleepNow,
    willNextStickBeWakeUp,
    estimatedWakingMinutes: 960,
    sessions,
  };
}

export function analyzeRhythmMetrics(smokeHistory, shiftInfo, oldHabit = 20, planIntervalMinutes = 60) {
  // Pre-app baseline is a static historical reference (standard 16h = 960m waking day) and must never drift with current sleep
  const oldBaselineMin = Math.max(10, Math.round(960 / Math.max(1, oldHabit)));
  const { wakeShiftMs } = getSleepThresholdsMs(planIntervalMinutes);

  const shiftGapsMin = [];
  const wakingIntervals = [];

  for (let i = 1; i < smokeHistory.length; i++) {
    const prevTs = smokeHistory[i - 1].timestamp;
    const curTs = smokeHistory[i].timestamp;
    const gapMs = curTs - prevTs;

    if (gapMs > 0 && gapMs < wakeShiftMs) {
      const gapMin = gapMs / 60000;
      wakingIntervals.push({ startTs: prevTs, endTs: curTs, gapMin });
      if (!shiftInfo.willNextStickBeWakeUp && prevTs >= shiftInfo.currentShiftStartTs) {
        shiftGapsMin.push(gapMin);
      }
    }
  }

  const shiftAvgMin =
    shiftGapsMin.length > 0
      ? Math.round(shiftGapsMin.reduce((a, b) => a + b, 0) / shiftGapsMin.length)
      : null;

  const allTimeAvgMin =
    wakingIntervals.length > 0
      ? Math.round(wakingIntervals.reduce((a, b) => a + b.gapMin, 0) / wakingIntervals.length)
      : null;

  const baselineAvgMin = oldBaselineMin;
  const deltaMin = allTimeAvgMin !== null ? allTimeAvgMin - oldBaselineMin : null;
  const baselineLabel = `До старту: ~${oldBaselineMin} хв`;

  const evaluatedCount = Math.max(0, smokeHistory.length - 1);
  let regularCount = 0;
  for (let i = 1; i < smokeHistory.length; i++) {
    if (smokeHistory[i].type === "regular") regularCount++;
  }
  const onSchedulePct = evaluatedCount > 0 ? Math.round((regularCount / evaluatedCount) * 100) : null;

  return {
    shiftAvgMin,
    allTimeAvgMin,
    baselineAvgMin,
    deltaMin,
    baselineLabel,
    wakingIntervals,
    evaluatedCount,
    regularCount,
    onSchedulePct,
  };
}

function detectSmartDefaultTrigger(isWakeUpStick = false, stickType = "regular") {
  if (isWakeUpStick) return "wake";
  const h = new Date(getWorldNowMs()).getHours();
  if (h >= 23 || h < 5) return "bed";
  if (stickType === "regular") return "craving";
  return "habit";
}

function getDefaultAppData() {
  const now = getWorldNowMs();
  return {
    onboarded: false,
    phase: "prep",
    prepStartDate: null,
    quitStartTime: null,
    lastSmokeTime: null,
    personalReason: DEFAULT_REASON,
    smokeHistory: [],
    urgeHistory: [],
    deletedSticksCount: 0,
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
    triggerV6Migrated: true,
    appStartDate: now,
    settingsUpdatedAt: now,
    updatedAt: now,
  };
}

function sanitizeSmokeHistory(rawHistory, migrateLegacyBoredom = false) {
  if (!Array.isArray(rawHistory)) return [];
  const seen = new Set();
  const cleaned = [];

  for (const item of rawHistory) {
    const rawTs = typeof item === "number" ? item : Number(item && item.timestamp);
    if (!Number.isFinite(rawTs) || rawTs <= 0) continue;
    let ts = Math.floor(rawTs / 1000) * 1000;
    while (seen.has(ts)) ts += 1000;
    seen.add(ts);
    let type = "regular";
    if (item && (item.type === "emergency" || item.type === "slip")) {
      type = item.type;
    }
    const rawTrig = item && item.trigger;
    const mappedTrig =
      migrateLegacyBoredom && rawTrig === "boredom" ? "craving" : rawTrig;
    const trigger = normalizeTriggerKey(mappedTrig, type === "regular");
    cleaned.push({ timestamp: ts, type, trigger });
  }

  cleaned.sort((a, b) => a.timestamp - b.timestamp);
  return cleaned;
}

function sanitizeUrgeHistory(rawUrges) {
  if (!Array.isArray(rawUrges)) return [];
  const rawList = [];
  for (const item of rawUrges) {
    const rawTs = typeof item === "number" ? item : Number(item && item.timestamp);
    if (!Number.isFinite(rawTs) || rawTs <= 0) continue;
    const ts = Math.floor(rawTs / 1000) * 1000;
    const phase = item && item.phase === "prep" ? "prep" : "quit";
    rawList.push({ timestamp: ts, phase });
  }
  rawList.sort((a, b) => a.timestamp - b.timestamp);
  const deduped = [];
  for (const u of rawList) {
    if (deduped.length === 0 || u.timestamp - deduped[deduped.length - 1].timestamp >= 10000) {
      deduped.push(u);
    }
  }
  return deduped;
}

export function computeHistoricalLongestStreakHours(state, nowMs = null) {
  if (!state || typeof state !== "object") return 0;
  const history = Array.isArray(state.smokeHistory) ? state.smokeHistory : [];
  let maxGapMs = 0;

  for (let i = 1; i < history.length; i++) {
    const gap = history[i].timestamp - history[i - 1].timestamp;
    if (gap > maxGapMs) maxGapMs = gap;
  }

  const quitTs = Number(state.quitStartTime);
  if (Number.isFinite(quitTs) && quitTs > 0) {
    const firstSlipAfterQuit = history.find((s) => s.timestamp > quitTs);
    if (firstSlipAfterQuit) {
      maxGapMs = Math.max(maxGapMs, firstSlipAfterQuit.timestamp - quitTs);
    }
  }

  if (Number.isFinite(nowMs) && nowMs > 0) {
    const cleanOrigin = getCleanOriginTime(state);
    if (cleanOrigin) {
      maxGapMs = Math.max(maxGapMs, Math.max(0, nowMs - cleanOrigin));
    }
  }

  return Math.max(0, Math.floor(maxGapMs / 3600000));
}

export function sanitizeAppData(raw) {
  const defaults = getDefaultAppData();
  if (!raw || typeof raw !== "object") return defaults;

  const migrateLegacyBoredom = !raw.triggerV6Migrated;
  const history = sanitizeSmokeHistory(raw.smokeHistory, migrateLegacyBoredom);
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

  let prepStartDate = Number(raw.prepStartDate);
  if (firstSmokeTs) {
    prepStartDate = firstSmokeTs;
  } else if (!Number.isFinite(prepStartDate) || prepStartDate <= 0) {
    prepStartDate = null;
  }

  let quitStartTime = Number(raw.quitStartTime);
  if (phase === "quit") {
    if (!Number.isFinite(quitStartTime) || quitStartTime <= 0) {
      quitStartTime = lastSmokeTime || getWorldNowMs();
    }
  } else {
    quitStartTime = Number.isFinite(quitStartTime) && quitStartTime > 0 ? quitStartTime : null;
  }

  const appStartDate = firstSmokeTs || quitStartTime || Number(raw.appStartDate) || getWorldNowMs();
  const hasPriorActivity = history.length > 0 || phase === "quit";
  const onboarded = Boolean(raw.onboarded || hasPriorActivity);

  const rawReason = typeof raw.personalReason === "string" ? raw.personalReason.trim().slice(0, 90) : "";
  const personalReason = rawReason || DEFAULT_REASON;

  const urges = sanitizeUrgeHistory(raw.urgeHistory);
  const deletedSticksCount = Math.max(0, Math.floor(Number(raw.deletedSticksCount) || 0));
  const storedLongestHours = Math.max(0, Math.floor(Number(raw.longestSmokeFreeStreakHours) || 0));
  const historicalGapHours = computeHistoricalLongestStreakHours(
    { phase, quitStartTime, lastSmokeTime, smokeHistory: history },
    null
  );
  const longestSmokeFreeStreakHours = Math.max(storedLongestHours, historicalGapHours);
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
    deletedSticksCount,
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
    triggerV6Migrated: true,
    appStartDate,
    settingsUpdatedAt: Number(raw.settingsUpdatedAt) || getWorldNowMs(),
    updatedAt: Number(raw.updatedAt) || getWorldNowMs(),
  };
}

// --- Adaptive Linear-Minute SGR with 140m Ceiling, Plateau & 3-Fail Soft Rollback ---
export function evaluateAdaptiveStepProgression(smokeHistory, anchorStart, now, planIntervalMinutes = 60) {
  if (!anchorStart || !smokeHistory || smokeHistory.length === 0) {
    return {
      completedSessions: 0,
      advancedSteps: 0,
      plateauDays: 0,
      isPlateauToday: false,
      isRollbackToday: false,
    };
  }

  const shiftData = analyzeWakeShiftAndWakingHours(smokeHistory, now, planIntervalMinutes);
  const sessions = shiftData.sessions || [];
  const completedCount = shiftData.willNextStickBeWakeUp
    ? sessions.length
    : Math.max(0, sessions.length - 1);

  if (completedCount === 0) {
    return {
      completedSessions: 0,
      advancedSteps: 0,
      plateauDays: 0,
      isPlateauToday: false,
      isRollbackToday: false,
    };
  }

  let advancedSteps = 0;
  let plateauDays = 0;
  let consecutiveFails = 0;
  let isPlateauToday = false;
  let isRollbackToday = false;

  for (let sIdx = 0; sIdx < completedCount; sIdx++) {
    const sticks = sessions[sIdx].sticks;
    // Skip stub 1-stick sessions (0 intra-session pauses)
    if (sticks.length <= 1) continue;

    let ev = 0;
    let reg = 0;
    for (let j = 1; j < sticks.length; j++) {
      ev++;
      if (sticks[j].type === "regular") reg++;
    }
    if (ev === 0) continue;

    const passed = reg / ev >= PLATEAU_ADHERENCE_MIN;
    if (passed) {
      advancedSteps++;
      consecutiveFails = 0;
      if (sIdx === completedCount - 1) {
        isPlateauToday = false;
        isRollbackToday = false;
      }
    } else {
      plateauDays++;
      consecutiveFails++;
      if (consecutiveFails >= 3) {
        advancedSteps = Math.max(0, advancedSteps - 1);
        consecutiveFails = 0;
        if (sIdx === completedCount - 1) {
          isRollbackToday = true;
          isPlateauToday = false;
        }
      } else if (sIdx === completedCount - 1) {
        isPlateauToday = true;
        isRollbackToday = false;
      }
    }
  }

  return {
    completedSessions: completedCount,
    advancedSteps,
    plateauDays,
    isPlateauToday,
    isRollbackToday,
  };
}

export function getPrepStepMeta(state, now) {
  const totalDays = state.settings.prepDurationDays || 14;
  const oldH = Math.max(4, state.settings.oldHabit || 20);
  const hasFirstStick = state.smokeHistory.length > 0;
  const anchorStart = hasFirstStick ? state.smokeHistory[0].timestamp : null;

  const prepDay = anchorStart
    ? Math.max(1, Math.floor(Math.max(0, now - anchorStart) / 86400000) + 1)
    : 1;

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
        ? `Ліміт на зміну: до ${state.settings.desiredDailySticks} стіків`
        : "Натисніть кнопку нижче при першому стіку — запуститься таймер пауз",
      readyForQuit: false,
    };
  }

  const startQuota = Math.max(4, Math.round(oldH * 0.8));
  // Anchor step ladder to fixed 960m standard waking day so step durations never drift mid-course when sleep fluctuates
  const startInterval = Math.max(25, Math.round(960 / startQuota / 5) * 5);
  const endInterval = Math.max(SGR_TARGET_CEILING_MIN, startInterval + 30);

  const calcStepSchedule = (stepNum) => {
    const clamped = Math.max(1, Math.min(totalDays, stepNum));
    const ratio = totalDays > 1 ? (clamped - 1) / (totalDays - 1) : 1;
    const interval = Math.max(
      25,
      Math.round((startInterval + (endInterval - startInterval) * ratio) / 5) * 5
    );
    const limit = Math.max(3, Math.round(960 / interval));
    return { limit, interval };
  };

  const stepProg = evaluateAdaptiveStepProgression(state.smokeHistory, anchorStart, now, startInterval);
  const currentStepNum = Math.min(totalDays, stepProg.advancedSteps + 1);
  const readyForQuit = hasFirstStick && stepProg.advancedSteps >= totalDays;

  const todaySched = calcStepSchedule(currentStepNum);
  const dailyLimit = todaySched.limit;
  const intervalMinutes = todaySched.interval;

  const shiftInfo = analyzeWakeShiftAndWakingHours(state.smokeHistory, now, intervalMinutes);

  // Annotate every session with its active historical targetInterval and dailyLimit
  if (shiftInfo.sessions && shiftInfo.sessions.length > 0) {
    const completedCount = shiftInfo.willNextStickBeWakeUp
      ? shiftInfo.sessions.length
      : Math.max(0, shiftInfo.sessions.length - 1);
    let adv = 0;
    let fails = 0;
    for (let sIdx = 0; sIdx < shiftInfo.sessions.length; sIdx++) {
      const sess = shiftInfo.sessions[sIdx];
      const sNum = Math.min(totalDays, adv + 1);
      const sched = calcStepSchedule(sNum);
      sess.stepNum = sNum;
      sess.targetInterval = sched.interval;
      sess.dailyLimit = sched.limit;

      if (sIdx < completedCount && sess.sticks.length > 1) {
        let ev = 0;
        let reg = 0;
        for (let j = 1; j < sess.sticks.length; j++) {
          ev++;
          if (sess.sticks[j].type === "regular") reg++;
        }
        if (ev > 0) {
          if (reg / ev >= PLATEAU_ADHERENCE_MIN) {
            adv++;
            fails = 0;
          } else {
            fails++;
            if (fails >= 3) {
              adv = Math.max(0, adv - 1);
              fails = 0;
            }
          }
        }
      }
    }
  }

  if (!hasFirstStick) {
    return {
      hasFirstStick: false,
      prepDay: 1,
      totalDays,
      intervalMinutes,
      dailyLimit,
      shiftInfo,
      stepTitle: `План на ${totalDays} кроків готовий · Чекаємо 1-й стік`,
      stepSub: `Рівномірно від ${startInterval} хв до ${endInterval} хв із плато при зривах`,
      readyForQuit: false,
    };
  }

  let stepSub = "";
  if (readyForQuit) {
    stepSub = `Рубіж ${endInterval} хв закріплено · час переходити на 0 стіків`;
  } else if (stepProg.isRollbackToday) {
    stepSub = "3 сесії <60% · м'який відкат на 1 крок для закріплення";
  } else if (stepProg.isPlateauToday) {
    stepSub = "Минула сесія <60% вчасно · пауза заморожена для закріплення";
  }

  const titleSuffix = stepProg.isRollbackToday
    ? " · Відкат −1"
    : stepProg.isPlateauToday
      ? " · Плато"
      : "";

  return {
    hasFirstStick: true,
    prepDay: currentStepNum,
    totalDays,
    intervalMinutes,
    dailyLimit,
    shiftInfo,
    isPlateauToday: stepProg.isPlateauToday,
    plateauDays: stepProg.plateauDays,
    stepTitle: readyForQuit
      ? `Усі ${totalDays} сходинок (${endInterval} хв) пройдено`
      : `Крок 1 · Сходинка ${currentStepNum} із ${totalDays}${titleSuffix}`,
    stepSub,
    readyForQuit,
  };
}

export function getCleanOriginTime(state) {
  if (state.phase === "quit") {
    if (state.lastSmokeTime && state.quitStartTime) {
      return Math.max(state.lastSmokeTime, state.quitStartTime);
    }
    return state.quitStartTime || state.lastSmokeTime || null;
  }
  return state.lastSmokeTime || null;
}
export function evaluateStickTypeAtIndex(state, index) {
  const history = state && Array.isArray(state.smokeHistory) ? state.smokeHistory : [];
  if (index < 0 || index >= history.length) return "regular";
  const item = history[index];
  if (state.phase === "quit" && state.quitStartTime && item.timestamp >= state.quitStartTime) {
    return "slip";
  }
  if (index === 0) return "regular";
  const prevItem = history[index - 1];
  const histBefore = history.slice(0, index);
  const metaAtStick = getPrepStepMeta(
    { ...state, phase: "prep", smokeHistory: histBefore },
    item.timestamp
  );
  const { wakeShiftMs } = getSleepThresholdsMs(metaAtStick.intervalMinutes);
  const gapMs = item.timestamp - prevItem.timestamp;
  if (gapMs >= wakeShiftMs) return "regular";
  return gapMs < metaAtStick.intervalMinutes * 60000 ? "emergency" : "regular";
}


function computePrepCourseProgress(state, now) {
  const totalDays = state.settings.autoStepProtocol ? state.settings.prepDurationDays || 14 : 14;
  if (state.smokeHistory.length === 0) {
    return { progress: 0, earnedStage: 1, totalDays };
  }

  const anchorTs = state.smokeHistory[0].timestamp;
  const endRef =
    state.phase === "quit" && state.quitStartTime ? Math.min(now, state.quitStartTime) : now;

  const oldH = Math.max(4, (state.settings && state.settings.oldHabit) || 20);
  const startQuota = Math.max(4, Math.round(oldH * 0.8));
  const baseIv = state.settings && !state.settings.autoStepProtocol
    ? state.settings.smokeIntervalMinutes || 60
    : Math.max(25, Math.round(960 / startQuota / 5) * 5);
  const stepProg = evaluateAdaptiveStepProgression(state.smokeHistory, anchorTs, endRef, baseIv);
  const shiftNow = analyzeWakeShiftAndWakingHours(state.smokeHistory, endRef, baseIv);
  const activeSessionFraction = shiftNow.willNextStickBeWakeUp
    ? 0
    : Math.min(1, Math.max(0, (endRef - shiftNow.currentShiftStartTs) / (16 * 3600000)));
  const effectiveCompleted = Math.min(
    totalDays,
    stepProg.advancedSteps + (stepProg.isPlateauToday ? 0 : activeSessionFraction * 0.85)
  );
  const progress = Math.max(0, Math.min(1, effectiveCompleted / totalDays));
  const earnedStage = progress >= 0.8 ? 3 : progress >= 0.35 ? 2 : 1;
  return { progress, earnedStage, totalDays };
}

// --- Bio-Core 6.0: First-Order Nicotine Pharmacokinetics & Course-Adaptive Botanical Lungs ---
export function calculateBioCore(state, now, prepMeta) {
  let activeLoad = 0;
  for (let i = state.smokeHistory.length - 1; i >= 0; i--) {
    const ageMs = now - state.smokeHistory[i].timestamp;
    if (ageMs < 0) continue;
    if (ageMs > NICOTINE_CUTOFF_MS) break;
    activeLoad += Math.pow(0.5, ageMs / NICOTINE_HALF_LIFE_MS);
  }

  const oldH = Math.max(4, state.settings.oldHabit || 20);
  const wakingMin = 960;
  const oldGapMin = wakingMin / oldH;
  const decayPerOldGap = Math.pow(0.5, oldGapMin / NICOTINE_HALF_LIFE_MIN);
  const decayFullDay = Math.pow(0.5, wakingMin / NICOTINE_HALF_LIFE_MIN);
  const baselinePeakLoad = (1 - decayFullDay) / Math.max(0.02, 1 - decayPerOldGap);

  const cleanOrigin = getCleanOriginTime(state);
  const cleanMs = cleanOrigin ? Math.max(0, now - cleanOrigin) : 0;

  const lastStick =
    state.smokeHistory.length > 0 ? state.smokeHistory[state.smokeHistory.length - 1] : null;
  let acuteSpasmPenalty = 0;
  if (lastStick && (lastStick.type === "emergency" || lastStick.type === "slip")) {
    const sinceLastMin = Math.max(0, (now - lastStick.timestamp) / 60000);
    const maxPen = lastStick.type === "slip" ? 20 : 12;
    acuteSpasmPenalty = maxPen * Math.pow(0.5, sinceLastMin / 35);
  }

  const hasSyntheticQuitOriginLoad =
    state.phase === "quit" &&
    state.smokeHistory.length === 0 &&
    Boolean(cleanOrigin) &&
    cleanMs < NICOTINE_CUTOFF_MS;
  const effectiveActiveLoad = hasSyntheticQuitOriginLoad
    ? baselinePeakLoad * Math.pow(0.5, cleanMs / NICOTINE_HALF_LIFE_MS)
    : activeLoad;

  const loadRatio = baselinePeakLoad > 0 ? effectiveActiveLoad / baselinePeakLoad : 0;
  const rawTone = 100 - loadRatio * 68 - acuteSpasmPenalty;
  const health =
    state.smokeHistory.length === 0 && state.phase === "prep"
      ? 100
      : Math.max(5, Math.min(100, Math.round(rawTone)));

  const rawLoadPct = loadRatio * 100;
  const hasActiveLoadSource = state.smokeHistory.length > 0 || hasSyntheticQuitOriginLoad;
  const nicotineLoadPct =
    !cleanOrigin || cleanMs >= NICOTINE_CUTOFF_MS || !hasActiveLoadSource
      ? 0
      : Math.min(150, Math.round(rawLoadPct));

  let plasmaClearPct = 100;
  if (cleanOrigin && cleanMs < NICOTINE_CUTOFF_MS && hasActiveLoadSource) {
    if (effectiveActiveLoad < 0.05) {
      plasmaClearPct = 99;
    } else {
      plasmaClearPct = Math.max(
        0,
        Math.min(
          98,
          Math.round((1 - Math.min(1, effectiveActiveLoad / Math.max(1, baselinePeakLoad))) * 100)
        )
      );
    }
  }

  const formatDailyPaceStatus = () => {
    if (!cleanOrigin || state.smokeHistory.length === 0) {
      return {
        bioStatusText: `Стара норма: ${oldH} шт/добу · Чекаємо 1-й стік`,
        bioStatusTone: "hp-neutral",
      };
    }

    const anchorTs = state.smokeHistory[0].timestamp;
    const elapsedMs = Math.max(0, now - anchorTs);
    const elapsedHours = elapsedMs / 3600000;
    const totalSticks = state.smokeHistory.length;

    let dailyRate = null;
    if (totalSticks >= 2 || elapsedHours >= 1) {
      const safeHours = Math.max(1, elapsedHours);
      const sticksPerHour = totalSticks / safeHours;
      dailyRate = sticksPerHour * 24;
    }

    if (dailyRate === null) {
      return {
        bioStatusText: `Стара норма: ${oldH} шт/добу · Йде 1-ша пауза`,
        bioStatusTone: "hp-neutral",
      };
    }

    const rateStr = dailyRate.toFixed(1).replace(/\.0$/, "");
    const diffPct = Math.round(((dailyRate - oldH) / oldH) * 100);

    if (diffPct < 0) {
      return {
        bioStatusText: `Темп: ${rateStr} шт/добу проти старих ${oldH} шт · −${Math.abs(diffPct)}%`,
        bioStatusTone: diffPct <= -15 ? "hp-good" : "hp-warn",
      };
    }
    if (diffPct === 0) {
      return {
        bioStatusText: `Темп: ${rateStr} шт/добу · на рівні старих ${oldH} шт`,
        bioStatusTone: "hp-warn",
      };
    }
    return {
      bioStatusText: `Темп: ${rateStr} шт/добу проти старих ${oldH} шт · +${diffPct}%`,
      bioStatusTone: "hp-bad",
    };
  };

  if (state.phase === "prep") {
    if (!cleanOrigin) {
      return {
        health: 100,
        nicotineLoadPct: 0,
        plasmaClearPct: 100,
        stage: 1,
        arcPct: 0,
        bioStatusText: `Стара норма: ${oldH} шт/добу · Чекаємо 1-й стік`,
        bioStatusTone: "hp-neutral",
        cleanMs: 0,
      };
    }

    const { progress } = computePrepCourseProgress(state, now);
    const stage = progress >= 0.8 ? 3 : progress >= 0.35 ? 2 : 1;
    const arcPct = Math.min(100, Math.round(progress * 100));
    const { bioStatusText, bioStatusTone } = formatDailyPaceStatus();

    return {
      health,
      nicotineLoadPct,
      plasmaClearPct,
      stage,
      arcPct,
      bioStatusText,
      bioStatusTone,
      cleanMs,
    };
  }

  // Phase 2: Full Abstinence (0 sticks) — 8-week (6-12 wk midpoint) SPECT receptor normalization
  const hasSlipInQuit = state.smokeHistory.some(
    (s) => state.quitStartTime && s.timestamp > state.quitStartTime
  );
  const prepFloor = hasSlipInQuit ? 1 : computePrepCourseProgress(state, now).earnedStage;

  const cleanHours = cleanMs / 3600000;
  const h3d = 72;
  const h10d = 240;
  const h21d = 504;
  const h56d = 1344;

  let stage = 1;
  if (cleanHours >= h56d) stage = 5;
  else if (cleanHours >= h21d) stage = 4;
  else if (cleanHours >= h10d || prepFloor >= 3) stage = 3;
  else if (cleanHours >= h3d || prepFloor >= 2) stage = 2;

  const arcPct = Math.min(100, Math.floor((cleanMs / RECEPTOR_NORM_MS) * 100));
  const bioStatusText = `Темп: 0 шт/добу проти старих ${oldH} шт · −100%`;
  const bioStatusTone = "hp-good";

  return {
    health,
    nicotineLoadPct,
    plasmaClearPct: cleanHours >= h3d ? 100 : plasmaClearPct,
    stage,
    arcPct,
    bioStatusText,
    bioStatusTone,
    cleanMs,
  };
}

// --- Honest Actual vs Counterfactual Financial Comparison ---
export function calculateHonestFinances(state, now, shiftInfo) {
  const { currency, packPrice, packSize, oldHabit } = state.settings;
  const pricePerStick = packSize > 0 ? packPrice / packSize : 0;

  if (state.smokeHistory.length === 0 && state.phase === "prep") {
    return {
      primaryLabel: "Витрачено з сайтом",
      primaryValue: formatMoney(0, currency, false),
      isGood: true,
      subText: `Без сайта було б: ${formatMoney(0, currency, false)}`,
      subBase: `Стара норма: ${formatMoney(oldHabit * pricePerStick, currency, false)}/день`,
    };
  }

  let originTs = state.appStartDate || now;
  if (state.smokeHistory.length > 0 && state.quitStartTime) {
    originTs = Math.min(state.smokeHistory[0].timestamp, state.quitStartTime);
  } else if (state.smokeHistory.length > 0) {
    originTs = state.smokeHistory[0].timestamp;
  } else if (state.quitStartTime) {
    originTs = state.quitStartTime;
  }

  const elapsedDays = Math.max(0, (now - originTs) / 86400000);
  const actualSticks = state.smokeHistory.length;
  const hasStarterAtOrigin =
    actualSticks > 0 && Math.abs(state.smokeHistory[0].timestamp - originTs) < 60000;
  const withoutAppSticks = (hasStarterAtOrigin ? 1 : 0) + elapsedDays * oldHabit;

  const actualSpent = actualSticks * pricePerStick;
  const withoutAppSpent = withoutAppSticks * pricePerStick;
  const netSaved = withoutAppSpent - actualSpent;

  return {
    primaryLabel: "Витрачено з сайтом",
    primaryValue: formatMoney(actualSpent, currency, false),
    isGood: netSaved >= -0.005,
    subText: `Без сайта було б: ${formatMoney(withoutAppSpent, currency, false)}`,
    subBase:
      netSaved >= -0.005
        ? `Збережено: ${formatMoney(Math.max(0, netSaved), currency, true)}`
        : `Перевитрата: ${formatMoney(netSaved, currency, true)}`,
  };
}

function computeCurrentPauseState(state, now) {
  const prepMeta = getPrepStepMeta(state, now);
  const cleanOrigin = getCleanOriginTime(state);
  if (!prepMeta.hasFirstStick || !cleanOrigin) {
    return { prepMeta, remainingMs: 0, elapsedMs: 0, isEarly: false };
  }
  const intervalMs = prepMeta.intervalMinutes * 60 * 1000;
  const elapsedMs = Math.max(0, now - cleanOrigin);
  const remainingMs = intervalMs - elapsedMs;
  return {
    prepMeta,
    remainingMs,
    elapsedMs,
    isEarly: remainingMs > 0,
  };
}

// --- Runtime State ---
const initialLoad = loadFastSyncState(sanitizeAppData);
let appData = initialLoad.state;
let isStoragePersisted = false;

let currentChartPeriod = "day";
let currentChartMode = "sticks";
let onboardingSelectedMode = "prep";
let onboardingPrepDays = 14;

let tickIntervalId = null;
let undoTimeoutId = null;
let undoIntervalId = null;
let toastTimeoutId = null;
let waveIntervalId = null;
let waveSecondsLeft = 90;
let historyVisibleLimit = 10;

let lastRenderedStage = -1;
let lastRenderedHealth = -1;
let lastRenderedArcPct = -1;
let lastRenderedAura = "";
let lastRenderedQuotaKey = "";
let expandedDetoxId = null;
let lastNotificationPushTs = 0;
let pendingSwReload = false;

const dom = {};

function persistState(state, bumpTimestamp = true) {
  saveToAllVaults(state, bumpTimestamp);
  maybeUpdateLiveNotificationWidget(state);
}

async function maybeUpdateLiveNotificationWidget(state, force = false) {
  if (!state.settings.liveNotificationWidget) return;
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  if (!("serviceWorker" in navigator)) return;

  const throttleNow = Date.now();
  if (!force && throttleNow - lastNotificationPushTs < 45000) return;
  lastNotificationPushTs = throttleNow;

  try {
    const reg = await navigator.serviceWorker.ready;
    const now = getWorldNowMs();
    const prepMeta = getPrepStepMeta(state, now);
    const bio = calculateBioCore(state, now, prepMeta);
    const fin = calculateHonestFinances(state, now, prepMeta.shiftInfo);
    const cleanReadable = formatMinutesToReadable(Math.floor(bio.cleanMs / 60000));

    const title =
      state.phase === "quit"
        ? `Без IQOS: ${cleanReadable}`
        : prepMeta.hasFirstStick
          ? `Зміна: ${prepMeta.shiftInfo.smokedInCurrentShift}/${prepMeta.dailyLimit} · Пауза ${prepMeta.intervalMinutes} хв`
          : "IQOSFree · Очікує 1-го стіка для старту";
    const body = `${bio.bioStatusText} · ${fin.subText}`;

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
  dom.healthValue = document.getElementById("healthValue");
  dom.timer = document.getElementById("timer");
  dom.statusMessage = document.getElementById("statusMessage");

  dom.prepSmokeRow = document.getElementById("prepSmokeRow");
  dom.quitSlipRow = document.getElementById("quitSlipRow");
  dom.smokeButton = document.getElementById("smokeButton");
  dom.smokeButtonLabel = document.getElementById("smokeButtonLabel");
  dom.quitSlipButton = document.getElementById("quitSlipButton");

  dom.streakCardLabel = document.getElementById("streakCardLabel");
  dom.smokeFreeStreak = document.getElementById("smokeFreeStreak");
  dom.longestSmokeFreeStreak = document.getElementById("longestSmokeFreeStreak");

  dom.rhythmCardLabel = document.getElementById("rhythmCardLabel");
  dom.rhythmCardValue = document.getElementById("rhythmCardValue");
  dom.rhythmCardSub = document.getElementById("rhythmCardSub");
  dom.rhythmTrendBadge = document.getElementById("rhythmTrendBadge");
  dom.rhythmCardBase = document.getElementById("rhythmCardBase");

  dom.smokedTodayLabel = document.getElementById("smokedTodayLabel");
  dom.smokedTodayValue = document.getElementById("smokedTodayValue");
  dom.shiftQuotaBar = document.getElementById("shiftQuotaBar");
  dom.smokedTodayPlanned = document.getElementById("smokedTodayPlanned");

  dom.financialBalanceLabel = document.getElementById("financialBalanceLabel");
  dom.financialBalanceValue = document.getElementById("financialBalanceValue");
  dom.allTimeSavingsSub = document.getElementById("allTimeSavingsSub");
  dom.financialSavedBase = document.getElementById("financialSavedBase");

  dom.detoxOriginBadge = document.getElementById("detoxOriginBadge");
  dom.detoxEls = DETOX_STAGES.map((stage) => {
    const scienceEl = document.getElementById(`detoxScience-${stage.id}`);
    if (scienceEl) scienceEl.textContent = stage.scienceNote;
    return {
      ...stage,
      rowEl: document.getElementById(`detoxRow-${stage.id}`),
      valEl: document.getElementById(`detoxVal-${stage.id}`),
      barEl: document.getElementById(`detoxBar-${stage.id}`),
      etaEl: document.getElementById(`detoxEta-${stage.id}`),
      forecastEl: document.getElementById(`detoxForecast-${stage.id}`),
      scienceEl,
    };
  });

  dom.modeBtns = document.querySelectorAll(".mode-btn");
  dom.statsTabs = document.querySelectorAll(".stats-tab");
  dom.statsPeriodTag = document.getElementById("statsPeriodTag");
  dom.totalSmokesAllTime = document.getElementById("totalSmokesAllTime");
  dom.avgPausePeriod = document.getElementById("avgPausePeriod");
  dom.onScheduleRateVal = document.getElementById("onScheduleRateVal");
  dom.smokeChart = document.getElementById("smokeChart");
  dom.insightsTitle = document.getElementById("insightsTitle");
  dom.peakPrefix = document.getElementById("peakPrefix");
  dom.peakHourValue = document.getElementById("peakHourValue");
  dom.topTriggerLabel = document.getElementById("topTriggerLabel");
  dom.topTriggerMeta = document.getElementById("topTriggerMeta");
  dom.topTriggerValue = document.getElementById("topTriggerValue");
  dom.activityHeatmap = document.getElementById("activityHeatmap");
  dom.heatmapLabels = document.getElementById("heatmapLabels");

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
  dom.quitLaunchTitle = document.getElementById("quitLaunchTitle");
  dom.quitLaunchDesc = document.getElementById("quitLaunchDesc");
  dom.quitKeepStreakBtn = document.getElementById("quitKeepStreakBtn");
  dom.quitKeepStreakSub = document.getElementById("quitKeepStreakSub");
  dom.quitFreshNowBtn = document.getElementById("quitFreshNowBtn");
  dom.quitCancelBtn = document.getElementById("quitCancelBtn");

  dom.slipShieldModal = document.getElementById("slipShieldModal");
  dom.slipAnchorQuote = document.getElementById("slipAnchorQuote");
  dom.slipShieldStreakText = document.getElementById("slipShieldStreakText");
  dom.slipUrgeCountMeta = document.getElementById("slipUrgeCountMeta");
  dom.slipWaveClock = document.getElementById("slipWaveClock");
  dom.slipWaveBar = document.getElementById("slipWaveBar");
  dom.slipStartWaveBtn = document.getElementById("slipStartWaveBtn");
  dom.slipHoldStreakBtn = document.getElementById("slipHoldStreakBtn");
  dom.slipConfirmBtn = document.getElementById("slipConfirmBtn");

  dom.vaultModal = document.getElementById("vaultModal");
  dom.closeVaultModalBtn = document.getElementById("closeVaultModalBtn");
  dom.persistProtectionBadge = document.getElementById("persistProtectionBadge");
  dom.shareCloudBackupBtn = document.getElementById("shareCloudBackupBtn");
  dom.copyRecoveryCodeBtn = document.getElementById("copyRecoveryCodeBtn");
  dom.pasteRecoveryInput = document.getElementById("pasteRecoveryInput");
  dom.restoreFromCodeBtn = document.getElementById("restoreFromCodeBtn");
  dom.vaultSyncMeta = document.getElementById("vaultSyncMeta");
  dom.vaultScreenDesc = document.getElementById("vaultScreenDesc");
  dom.installPwaFromVaultBtn = document.getElementById("installPwaFromVaultBtn");
  dom.liveNotifToggleBtn = document.getElementById("liveNotifToggleBtn");

  dom.openHistoryLogBtn = document.getElementById("openHistoryLogBtn");
  dom.historyLogModal = document.getElementById("historyLogModal");
  dom.closeHistoryLogBtn = document.getElementById("closeHistoryLogBtn");
  dom.historyPresetBtns = document.querySelectorAll(".history-preset-btn");
  dom.addStickTimeInput = document.getElementById("addStickTimeInput");
  dom.addStickTriggerSelect = document.getElementById("addStickTriggerSelect");
  dom.addBackdatedStickBtn = document.getElementById("addBackdatedStickBtn");
  dom.historyListTitle = document.getElementById("historyListTitle");
  dom.historyLogCountMeta = document.getElementById("historyLogCountMeta");
  dom.recentSticksList = document.getElementById("recentSticksList");
  dom.loadMoreHistoryBtn = document.getElementById("loadMoreHistoryBtn");

  dom.settingsModal = document.getElementById("settingsModal");
  dom.closeSettingsButton = document.getElementById("closeSettingsButton");
  dom.saveSettingsButton = document.getElementById("saveSettingsButton");
  dom.personalReasonSetting = document.getElementById("personalReasonSetting");
  dom.currencySelect = document.getElementById("currencySelect");
  dom.packPrice = document.getElementById("packPrice");
  dom.packSize = document.getElementById("packSize");
  dom.oldHabit = document.getElementById("oldHabit");
  dom.oldHabitMoney = document.getElementById("oldHabitMoney");
  dom.autoStepDurationRow = document.getElementById("autoStepDurationRow");
  dom.prepDurationSelect = document.getElementById("prepDurationSelect");
  dom.autoStepProtocolToggle = document.getElementById("autoStepProtocolToggle");
  dom.manualDailyLimitRow = document.getElementById("manualDailyLimitRow");
  dom.desiredDailySticks = document.getElementById("desiredDailySticks");
  dom.desiredDailySticksMoney = document.getElementById("desiredDailySticksMoney");
  dom.manualIntervalRow = document.getElementById("manualIntervalRow");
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

  dom.undoNotification = document.getElementById("undoNotification");
  dom.undoToastTitle = document.getElementById("undoToastTitle");
  dom.undoTimerText = document.getElementById("undoTimerText");
  dom.toastTriggerBtns = document.querySelectorAll(".toast-trig-btn");
  dom.undoActionBtn = document.getElementById("undoActionBtn");
  dom.saveTriggerBtn = document.getElementById("saveTriggerBtn");

  dom.pwaInstallBanner = document.getElementById("pwaInstallBanner");
  dom.pwaInstallBtn = document.getElementById("pwaInstallBtn");
  dom.pwaDismissBtn = document.getElementById("pwaDismissBtn");
  dom.statusToast = document.getElementById("statusToast");
  dom.statusToastTitle = document.getElementById("statusToastTitle");
  dom.statusToastSub = document.getElementById("statusToastSub");
  dom.statusToastAction = document.getElementById("statusToastAction");
}

function computeDetoxEtaText(item, cleanOrigin, cleanMs, now) {
  if (!cleanOrigin) {
    return "Відлік етапу стартує одразу після першого зафіксованого стіка";
  }
  const targetTs = cleanOrigin + item.ms;
  if (cleanMs >= item.ms) {
    return `Рубіж досягнуто ${formatExactTargetDateUk(targetTs, now)}`;
  }
  if (item.kinetics === "exp" && item.halfLifeMs > 0) {
    const clearedPct = ((1 - Math.pow(0.5, cleanMs / item.halfLifeMs)) * 100).toFixed(1);
    const leftMin = Math.max(1, Math.ceil((targetTs - now) / 60000));
    return `${item.chemLabel} ${clearedPct}% · рубіж ${formatExactTargetDateUk(targetTs, now)} (ще ${formatMinutesToReadable(leftMin)})`;
  }
  const leftMin = Math.max(1, Math.ceil((targetTs - now) / 60000));
  return `Завершення вікна ${formatExactTargetDateUk(targetTs, now)} · ще ${formatMinutesToReadable(leftMin)}`;
}

function toggleDetoxStageForecast(stageId) {
  expandedDetoxId = expandedDetoxId === stageId ? null : stageId;
  const now = getWorldNowMs();
  const cleanOrigin = getCleanOriginTime(appData);
  const cleanMs = cleanOrigin ? Math.max(0, now - cleanOrigin) : 0;

  for (const item of dom.detoxEls) {
    const isExp = item.id === expandedDetoxId;
    if (item.rowEl) {
      item.rowEl.classList.toggle("is-expanded", isExp);
      item.rowEl.setAttribute("aria-expanded", isExp ? "true" : "false");
    }
    if (item.etaEl) {
      item.etaEl.classList.toggle("hidden", !isExp);
      if (isExp && item.forecastEl) {
        item.forecastEl.textContent = computeDetoxEtaText(item, cleanOrigin, cleanMs, now);
      }
    }
  }
}

function renderShiftQuotaSegments(isQuit, shiftInfo, effectiveDailyLimit, now) {
  if (!dom.shiftQuotaBar) return;

  if (isQuit) {
    const quitOriginDay = appData.quitStartTime || appData.appStartDate;
    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);
    const states = [];

    for (let i = 6; i >= 0; i--) {
      const dayStart = todayStart.getTime() - i * 86400000;
      const dayEnd = dayStart + 86400000;
      if (dayEnd <= quitOriginDay) {
        states.push("is-future");
      } else {
        const hadSlip = appData.smokeHistory.some(
          (s) => s.timestamp >= Math.max(dayStart, quitOriginDay) && s.timestamp < dayEnd
        );
        states.push(hadSlip ? "is-over" : "is-free");
      }
    }

    const key = `quit:${states.join(",")}`;
    if (key === lastRenderedQuotaKey) return;
    lastRenderedQuotaKey = key;

    const frag = document.createDocumentFragment();
    for (const cls of states) {
      const seg = document.createElement("span");
      seg.className = `quota-seg ${cls}`;
      frag.appendChild(seg);
    }
    dom.shiftQuotaBar.replaceChildren(frag);
    return;
  }

  const limit = Math.max(1, effectiveDailyLimit || 1);
  const smoked = Math.max(0, shiftInfo.smokedInCurrentShift || 0);
  const key = `prep:${smoked}:${limit}`;
  if (key === lastRenderedQuotaKey) return;
  lastRenderedQuotaKey = key;

  const segCount = limit <= 25 ? limit : 20;
  const frag = document.createDocumentFragment();

  if (smoked > limit) {
    for (let i = 0; i < segCount; i++) {
      const seg = document.createElement("span");
      seg.className = "quota-seg is-over";
      frag.appendChild(seg);
    }
  } else {
    const usedSegs = limit <= 25 ? smoked : Math.round((smoked / limit) * segCount);
    const freeLeft = limit - smoked;
    const freeCls = freeLeft <= 2 && limit >= 5 ? "is-low" : "is-free";

    for (let i = 0; i < segCount; i++) {
      const seg = document.createElement("span");
      seg.className = `quota-seg ${i < usedSegs ? "is-used" : freeCls}`;
      frag.appendChild(seg);
    }
  }

  dom.shiftQuotaBar.replaceChildren(frag);
}

// --- 1 Hz Realtime Tick ---
function tickRealtimeUI() {
  const now = getWorldNowMs();
  const { prepMeta, remainingMs, elapsedMs } = computeCurrentPauseState(appData, now);
  const bio = calculateBioCore(appData, now, prepMeta);
  const cleanOrigin = getCleanOriginTime(appData);
  const shiftInfo = prepMeta.shiftInfo;

  let targetAura = "ready";
  if (appData.phase === "quit") {
    targetAura = "freedom";
  } else if (prepMeta.hasFirstStick && remainingMs > 0) {
    targetAura = "locked";
  } else if (shiftInfo.isQuietSleepNow) {
    targetAura = "sleep";
  }
  if (targetAura !== lastRenderedAura) {
    lastRenderedAura = targetAura;
    document.body.dataset.aura = targetAura;
  }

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
    dom.timer.textContent = "00:00";
    dom.timer.classList.remove("is-locked", "is-freedom");
    dom.timer.classList.add("is-open");
    dom.statusMessage.textContent = "Відлік і таймер запустяться після першого зафіксованого стіка";

    dom.smokeButton.classList.remove("is-early-warning");
    dom.smokeButton.classList.add("is-ready");
    dom.smokeButtonLabel.textContent = "Перший стік · Почати відлік";
  } else {
    dom.timer.classList.remove("is-freedom");

    if (remainingMs > 0) {
      const formatted = formatCountdownMs(remainingMs);
      dom.timer.textContent = formatted;
      dom.timer.classList.add("is-locked");
      dom.timer.classList.remove("is-open");
      dom.statusMessage.textContent = `Планова пауза: ${prepMeta.intervalMinutes} хв`;

      dom.smokeButton.classList.remove("is-ready");
      dom.smokeButton.classList.add("is-early-warning");
      dom.smokeButtonLabel.textContent = "Покурив стік";
    } else {
      dom.timer.textContent = formatFreedomClockMs(elapsedMs);
      dom.timer.classList.remove("is-locked");
      dom.timer.classList.add("is-open");

      dom.smokeButton.classList.remove("is-early-warning");
      dom.smokeButton.classList.add("is-ready");

      if (shiftInfo.willNextStickBeWakeUp) {
        dom.statusMessage.textContent = "Режим сну активний · Наступний стік відкриє нову зміну";
        dom.smokeButtonLabel.textContent = "Покурив стік · Пробудження";
      } else if (shiftInfo.isQuietSleepNow) {
        dom.statusMessage.textContent = "Довга пауза / імовірний сон · Рівень нікотину падає";
        dom.smokeButtonLabel.textContent = "Покурив стік";
      } else {
        dom.statusMessage.textContent = "Паузу витримано · Не тягне — не куріть, час іде в плюс";
        dom.smokeButtonLabel.textContent = "Покурив стік";
      }
    }
  }

  const streakMinutes = Math.floor(bio.cleanMs / 60000);
  const streakHours = Math.floor(streakMinutes / 60);

  if (cleanOrigin && streakHours > appData.longestSmokeFreeStreakHours) {
    appData.longestSmokeFreeStreakHours = streakHours;
    persistState(appData, false);
  }

  dom.streakCardLabel.textContent = appData.phase === "quit" ? "Час без нікотину" : "Час без стіка";
  dom.smokeFreeStreak.textContent = cleanOrigin ? formatMinutesToReadable(streakMinutes) : "Чекає 1-й стік";
  dom.longestSmokeFreeStreak.textContent = formatHoursToReadable(appData.longestSmokeFreeStreakHours);

  // KPI Card 2: Live Plasma Clearance in Phase 2, or Waking Pause Rhythm in Phase 1
  if (appData.phase === "quit") {
    const receptorPct = Math.min(100, Math.floor((bio.cleanMs / RECEPTOR_NORM_MS) * 100));
    dom.rhythmCardLabel.textContent = "Виведення нікотину";
    dom.rhythmCardValue.textContent = `${bio.plasmaClearPct}%`;
    dom.rhythmCardValue.classList.remove("val-warn");
    dom.rhythmCardValue.classList.toggle("val-good", bio.plasmaClearPct >= 90);
    dom.rhythmCardValue.classList.toggle("val-cyan", bio.plasmaClearPct < 90);
    dom.rhythmCardSub.textContent = `Рецептори мозку: ${receptorPct}%`;
    if (dom.rhythmTrendBadge) dom.rhythmTrendBadge.className = "kpi-trend hidden";
    if (dom.rhythmCardBase) dom.rhythmCardBase.textContent = "Вікно норми: 6–12 тижнів";
  } else {
    const rhythm = analyzeRhythmMetrics(
      appData.smokeHistory,
      shiftInfo,
      appData.settings.oldHabit,
      prepMeta.intervalMinutes
    );
    dom.rhythmCardLabel.textContent = "Пауза за сесію";

    if (rhythm.shiftAvgMin !== null) {
      dom.rhythmCardValue.textContent = `${rhythm.shiftAvgMin} хв`;
      const isGrowingOrHolding =
        rhythm.allTimeAvgMin === null || rhythm.shiftAvgMin >= rhythm.allTimeAvgMin;
      dom.rhythmCardValue.classList.remove("val-cyan");
      dom.rhythmCardValue.classList.toggle("val-good", isGrowingOrHolding);
      dom.rhythmCardValue.classList.toggle("val-warn", !isGrowingOrHolding);
    } else {
      dom.rhythmCardValue.textContent = `Ціль ${prepMeta.intervalMinutes} хв`;
      dom.rhythmCardValue.classList.remove("val-good", "val-warn");
      dom.rhythmCardValue.classList.add("val-cyan");
    }

    dom.rhythmCardSub.textContent =
      rhythm.allTimeAvgMin !== null ? `Весь час: ${rhythm.allTimeAvgMin} хв` : "Весь час: —";

    if (dom.rhythmTrendBadge) {
      if (rhythm.deltaMin !== null) {
        if (rhythm.deltaMin > 0) {
          dom.rhythmTrendBadge.textContent = `↑ +${rhythm.deltaMin}`;
          dom.rhythmTrendBadge.className = "kpi-trend is-up";
        } else if (rhythm.deltaMin < 0) {
          dom.rhythmTrendBadge.textContent = `↓ −${Math.abs(rhythm.deltaMin)}`;
          dom.rhythmTrendBadge.className = "kpi-trend is-down";
        } else {
          dom.rhythmTrendBadge.textContent = "0";
          dom.rhythmTrendBadge.className = "kpi-trend is-flat";
        }
      } else {
        dom.rhythmTrendBadge.className = "kpi-trend hidden";
      }
    }

    if (dom.rhythmCardBase) {
      dom.rhythmCardBase.textContent = rhythm.baselineLabel;
    }
  }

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
  if (dom.financialSavedBase && dom.financialSavedBase.textContent !== fin.subBase) {
    dom.financialSavedBase.textContent = fin.subBase;
  }

  // 6 HTP-Specific Clinical Recovery Timeline Nodes
  if (!cleanOrigin) {
    dom.detoxOriginBadge.textContent = "Старт після 1-го стіка";
    dom.detoxEls.forEach((item, idx) => {
      if (item.valEl.textContent !== "0%") {
        item.valEl.textContent = "0%";
        item.barEl.style.width = "0%";
        item.valEl.classList.remove("is-complete");
        item.barEl.classList.remove("is-complete");
      }
      if (item.rowEl) {
        item.rowEl.classList.toggle("is-done", false);
        item.rowEl.classList.toggle("is-active", idx === 0);
        item.rowEl.classList.toggle("is-upcoming", idx > 0);
      }
      if (item.forecastEl && item.id === expandedDetoxId) {
        item.forecastEl.textContent = computeDetoxEtaText(item, null, 0, now);
      }
    });
  } else {
    dom.detoxOriginBadge.textContent =
      appData.phase === "quit"
        ? "Повна відмова"
        : shiftInfo.isQuietSleepNow
          ? "Режим сну / очищення"
          : `Чисто ${formatMinutesToReadable(streakMinutes)}`;

    let foundActive = false;
    for (const item of dom.detoxEls) {
      const pct = computeDetoxStagePct(item, bio.cleanMs);
      const pctText = `${pct}%`;
      const isDone = pct === 100;
      const isActive = !isDone && !foundActive;
      if (isActive) foundActive = true;

      if (item.valEl.textContent !== pctText) {
        item.valEl.textContent = pctText;
        item.barEl.style.width = pctText;
        item.valEl.classList.toggle("is-complete", isDone);
        item.barEl.classList.toggle("is-complete", isDone);
      }
      if (item.rowEl) {
        item.rowEl.classList.toggle("is-done", isDone);
        item.rowEl.classList.toggle("is-active", isActive);
        item.rowEl.classList.toggle("is-upcoming", !isDone && !isActive);
      }
      if (item.forecastEl && item.id === expandedDetoxId) {
        item.forecastEl.textContent = computeDetoxEtaText(item, cleanOrigin, bio.cleanMs, now);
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

    const targetSrc = `assets/lungs_${bio.stage}.webp`;
    if (dom.treeImage.getAttribute("src") !== targetSrc) {
      dom.treeImage.setAttribute("src", targetSrc);
    }

    const healthLevel = Math.max(1, Math.min(10, Math.ceil(bio.health / 10) || 1));
    dom.treeImage.className = `tree-lvl-${healthLevel}${bio.stage === 5 ? " tree-stage-5" : ""}`;

    if (dom.treeProgressArc) {
      const dashOffset = ARC_CIRCUMFERENCE * (1 - bio.arcPct / 100);
      dom.treeProgressArc.style.strokeDasharray = `${ARC_CIRCUMFERENCE.toFixed(1)}`;
      dom.treeProgressArc.style.strokeDashoffset = `${dashOffset.toFixed(1)}`;
    }
  }

  if (dom.healthValue.textContent !== bio.bioStatusText) {
    dom.healthValue.textContent = bio.bioStatusText;
    dom.healthValue.className = `meta-pill ${bio.bioStatusTone}`;
  }
}

// --- Full Dashboard Render ---
function renderFullDashboard() {
  const now = getWorldNowMs();
  const prepMeta = getPrepStepMeta(appData, now);
  const isQuit = appData.phase === "quit";
  const shiftInfo = prepMeta.shiftInfo;

  dom.prepSmokeRow.classList.toggle("hidden", isQuit);
  dom.quitSlipRow.classList.toggle("hidden", !isQuit);
  dom.launchQuitCta.classList.toggle("hidden", isQuit);
  dom.switchPhaseLinkBtn.classList.toggle("hidden", !isQuit);

  if (isQuit) {
    const quitSub = `Якір: «${appData.personalReason}»`;
    dom.stepTitleText.textContent = "Крок 2 · Повна відмова (0 стіків)";
    dom.stepSubText.textContent = quitSub;
    dom.stepSubText.classList.remove("hidden");
  } else {
    dom.stepTitleText.textContent = prepMeta.stepTitle;
    dom.stepSubText.textContent = prepMeta.stepSub;
    dom.stepSubText.classList.toggle("hidden", !prepMeta.stepSub);
    dom.launchQuitCta.textContent = prepMeta.readyForQuit ? "Кинути зовсім →" : "Кинути зовсім";
    dom.launchQuitCta.classList.toggle("is-pulsing", prepMeta.readyForQuit);
  }

  tickRealtimeUI();

  const effectiveDailyLimit = isQuit ? 0 : prepMeta.dailyLimit;
  const sessionStartTs = shiftInfo.willNextStickBeWakeUp ? now : shiftInfo.currentShiftStartTs;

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
    const slipsInSession = shiftInfo.smokedInCurrentShift;
    dom.smokedTodayLabel.textContent = "Чистих днів";
    dom.smokedTodayValue.textContent = `${cleanDaysCount} з ${daysSinceQuitMode}`;
    dom.smokedTodayValue.classList.toggle("val-good", slipsInSession === 0);
    dom.smokedTodayValue.classList.toggle("val-bad", slipsInSession > 0);
    dom.smokedTodayPlanned.textContent =
      slipsInSession === 0 ? "За сесію: 0 стіків" : `Осічок за сесію: ${slipsInSession}`;
  } else {
    const freeReserve = Math.max(0, effectiveDailyLimit - shiftInfo.smokedInCurrentShift);
    const overBy = Math.max(0, shiftInfo.smokedInCurrentShift - effectiveDailyLimit);
    dom.smokedTodayLabel.textContent = "Залишок на сесію";
    dom.smokedTodayValue.textContent =
      overBy > 0
        ? `+${overBy} перебір`
        : `${freeReserve} ${getStickPluralForm(freeReserve)}`;
    dom.smokedTodayValue.classList.toggle("val-bad", overBy > 0);
    dom.smokedTodayValue.classList.toggle("val-good", overBy === 0);
    dom.smokedTodayPlanned.textContent = !prepMeta.hasFirstStick
      ? `Викурено: 0 із ${effectiveDailyLimit}\u00A0шт`
      : `Викурено: ${shiftInfo.smokedInCurrentShift} із ${effectiveDailyLimit}\u00A0шт`;
  }

  renderShiftQuotaSegments(isQuit, shiftInfo, effectiveDailyLimit, now);

  const rhythm = analyzeRhythmMetrics(
    appData.smokeHistory,
    shiftInfo,
    appData.settings.oldHabit,
    prepMeta.intervalMinutes
  );

  const processOrigin = shiftInfo.processStartTs || appData.quitStartTime || now;
  const dNow = new Date(now);
  let periodCutoff = 0;
  let periodTag = "Весь час:";

  if (currentChartPeriod === "day") {
    periodCutoff = 0;
    periodTag = "Весь час:";
  } else if (currentChartPeriod === "week") {
    periodCutoff = new Date(dNow.getFullYear(), dNow.getMonth(), dNow.getDate() - 6).getTime();
    periodTag = "7 днів:";
  } else {
    const cutoff6m = new Date(dNow.getFullYear(), dNow.getMonth() - 5, 1).getTime();
    const isAllWithin6m =
      appData.smokeHistory.length === 0 || appData.smokeHistory[0].timestamp >= cutoff6m;
    periodCutoff = isAllWithin6m ? 0 : cutoff6m;
    periodTag = isAllWithin6m ? "Весь час:" : "6 міс:";
  }

  let periodSticks = 0;
  let periodEvaluated = 0;
  let periodRegular = 0;
  for (let i = 0; i < appData.smokeHistory.length; i++) {
    const s = appData.smokeHistory[i];
    if (s.timestamp >= periodCutoff) {
      periodSticks++;
      if (i >= 1) {
        periodEvaluated++;
        if (s.type === "regular") periodRegular++;
      }
    }
  }

  const periodPauses = rhythm.wakingIntervals.filter((iv) => iv.startTs >= periodCutoff);
  const periodPauseAvg =
    periodPauses.length > 0
      ? Math.round(periodPauses.reduce((a, b) => a + b.gapMin, 0) / periodPauses.length)
      : null;
  const periodOnSchedulePct =
    periodEvaluated > 0 ? Math.round((periodRegular / periodEvaluated) * 100) : null;

  if (dom.statsPeriodTag) dom.statsPeriodTag.textContent = periodTag;
  dom.totalSmokesAllTime.textContent = String(periodSticks);
  if (dom.avgPausePeriod) {
    dom.avgPausePeriod.textContent = periodPauseAvg !== null ? `${periodPauseAvg} хв` : "—";
  }
  dom.onScheduleRateVal.textContent =
    periodOnSchedulePct !== null ? `${periodOnSchedulePct}%` : "—";

  const weeklyLimits = [];
  const weeklyTargetIntervals = [];
  if (!isQuit && currentChartPeriod === "week") {
    for (let i = 6; i >= 0; i--) {
      const d = new Date(dNow.getFullYear(), dNow.getMonth(), dNow.getDate() - i);
      const dayEnd = d.getTime() + 86400000;
      if (dayEnd <= processOrigin) {
        weeklyLimits.push(null);
        weeklyTargetIntervals.push(null);
      } else {
        const refTs = i === 0 ? now : Math.min(now, dayEnd - 1);
        const histUpToDay = appData.smokeHistory.filter((s) => s.timestamp <= refTs);
        const dayMeta = getPrepStepMeta({ ...appData, smokeHistory: histUpToDay }, refTs);
        weeklyLimits.push(dayMeta.dailyLimit);
        weeklyTargetIntervals.push(dayMeta.intervalMinutes);
      }
    }
  }

  renderSmokeChart(
    dom.smokeChart,
    appData.smokeHistory,
    currentChartPeriod,
    currentChartMode,
    appData.settings,
    appData.phase,
    effectiveDailyLimit,
    prepMeta.intervalMinutes,
    processOrigin,
    shiftInfo,
    weeklyLimits,
    weeklyTargetIntervals
  );
  renderInsightsAndTriggers(now, shiftInfo);
}

function renderInsightsAndTriggers(now, shiftInfo) {
  let buckets = [];
  let axisLabels = [];
  let peakText = "Збираємо дані";

  const events = appData.smokeHistory;
  const dNow = new Date(now);
  const sessionStartTs =
    shiftInfo && !shiftInfo.willNextStickBeWakeUp ? shiftInfo.currentShiftStartTs : now;

  let triggerCutoff = 0;
  let triggerHeading = "Причини за весь час";

  if (currentChartPeriod === "day") {
    triggerCutoff = 0;
    triggerHeading = "Причини за весь час";
  } else if (currentChartPeriod === "week") {
    triggerCutoff = new Date(dNow.getFullYear(), dNow.getMonth(), dNow.getDate() - 6).getTime();
    triggerHeading = "Причини за 7 днів";
  } else {
    triggerCutoff = new Date(dNow.getFullYear(), dNow.getMonth() - 5, 1).getTime();
    triggerHeading = "Причини за 6 міс";
  }

  if (dom.topTriggerLabel) {
    dom.topTriggerLabel.textContent = triggerHeading;
  }

  const triggerCounts = {};
  let triggerTotal = 0;

  for (const ev of events) {
    if (ev.timestamp >= triggerCutoff) {
      const k = normalizeTriggerKey(ev.trigger, ev.type === "regular");
      triggerCounts[k] = (triggerCounts[k] || 0) + 1;
      triggerTotal++;
    }
  }

  if (dom.topTriggerMeta) {
    dom.topTriggerMeta.textContent =
      triggerTotal > 0 ? `${triggerTotal} ${getStickPluralForm(triggerTotal)}` : "";
  }

  if (triggerTotal > 0) {
    const sorted = Object.entries(triggerCounts).sort((a, b) => b[1] - a[1]);
    const displayItems = [];
    if (sorted.length <= 4) {
      for (const [k, v] of sorted) {
        displayItems.push({ key: k, label: getTriggerLabel(k), count: v });
      }
    } else {
      for (const [k, v] of sorted.slice(0, 3)) {
        displayItems.push({ key: k, label: getTriggerLabel(k), count: v });
      }
      const restCount = sorted.slice(3).reduce((acc, [, v]) => acc + v, 0);
      displayItems.push({ key: "other", label: "Інші причини", count: restCount });
    }

    const exactPcts = displayItems.map((entry) => (entry.count / triggerTotal) * 100);
    const roundedPcts = exactPcts.map((p) => Math.floor(p));
    let remainderBudget = 100 - roundedPcts.reduce((a, b) => a + b, 0);
    const orderByRem = exactPcts
      .map((p, idx) => ({ idx, rem: p - Math.floor(p) }))
      .sort((a, b) => b.rem - a.rem);
    for (let r = 0; r < remainderBudget && r < orderByRem.length; r++) {
      roundedPcts[orderByRem[r].idx]++;
    }

    const frag = document.createDocumentFragment();
    for (let dIdx = 0; dIdx < displayItems.length; dIdx++) {
      const entry = displayItems[dIdx];
      const pct = roundedPcts[dIdx];
      const barWidth = Math.max(4, pct);
      let toneClass = "is-routine";
      if (entry.key === "craving") {
        toneClass = "is-scheduled";
      } else if (entry.key === "stress" || entry.key === "boredom" || entry.key === "habit") {
        toneClass = "is-impulsive";
      }

      const itemEl = document.createElement("div");
      itemEl.className = "trigger-meter-item";

      const topRow = document.createElement("div");
      topRow.className = "trigger-meter-top";

      const nameSpan = document.createElement("span");
      nameSpan.className = "trigger-stat-name";
      nameSpan.textContent = entry.label;

      const metricsSpan = document.createElement("span");
      metricsSpan.className = "trigger-stat-metrics";

      const countSpan = document.createElement("span");
      countSpan.className = "trigger-stat-count";
      countSpan.textContent = `${entry.count} шт`;

      const pctSpan = document.createElement("span");
      pctSpan.className = "trigger-stat-pct";
      pctSpan.textContent = `${pct}%`;

      metricsSpan.append(countSpan, pctSpan);
      topRow.append(nameSpan, metricsSpan);

      const trackEl = document.createElement("div");
      trackEl.className = "trigger-meter-track";
      const fillEl = document.createElement("div");
      fillEl.className = `trigger-meter-fill ${toneClass}`;
      fillEl.style.width = `${barWidth}%`;
      trackEl.appendChild(fillEl);

      itemEl.append(topRow, trackEl);
      frag.appendChild(itemEl);
    }
    dom.topTriggerValue.replaceChildren(frag);
  } else {
    const emptySpan = document.createElement("span");
    emptySpan.className = "trigger-stat-empty";
    emptySpan.textContent = "З'явиться після записів";
    dom.topTriggerValue.replaceChildren(emptySpan);
  }

  let hasPeak = false;
  if (currentChartPeriod === "day") {
    dom.insightsTitle.textContent = "Добовий ритм";
    buckets = new Array(24).fill(0);
    axisLabels = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, "0"));

    for (const ev of events) {
      buckets[new Date(ev.timestamp).getHours()]++;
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
      hasPeak = true;
      peakText = `${String(bestHour).padStart(2, "0")}:00–${String(bestHour + 3).padStart(2, "0")}:00`;
    }
  } else if (currentChartPeriod === "week") {
    dom.insightsTitle.textContent = "Тижневий ритм";
    const rawDays = new Array(7).fill(0);
    for (const ev of events) {
      rawDays[new Date(ev.timestamp).getDay()]++;
    }
    const order = [1, 2, 3, 4, 5, 6, 0];
    axisLabels = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Нд"];
    buckets = order.map((idx) => rawDays[idx]);

    const maxVal = Math.max(...buckets, 0);
    if (maxVal > 0) {
      hasPeak = true;
      peakText = axisLabels[buckets.indexOf(maxVal)];
    }
  } else {
    dom.insightsTitle.textContent = "Річний ритм";
    buckets = new Array(12).fill(0);
    const months = ["Січ", "Лют", "Бер", "Кві", "Тра", "Чер", "Лип", "Сер", "Вер", "Жов", "Лис", "Гру"];
    axisLabels = months;

    for (const ev of events) {
      buckets[new Date(ev.timestamp).getMonth()]++;
    }
    const maxVal = Math.max(...buckets, 0);
    if (maxVal > 0) {
      hasPeak = true;
      peakText = months[buckets.indexOf(maxVal)];
    }
  }

  if (dom.peakPrefix) {
    dom.peakPrefix.classList.toggle("hidden", !hasPeak);
  }
  dom.peakHourValue.textContent = peakText;
  dom.peakHourValue.classList.toggle("is-empty", !hasPeak);

  const HEATMAP_PALETTE = [
    "#86efac", // 0: 0 стіків — світло-зелений
    "#34d399", // 1: мінімум — смарагдовий
    "#84cc16", // 2: дуже низька — лаймовий
    "#cde01a", // 3: низька — жовто-зелений
    "#facc15", // 4: помірна — жовтий
    "#f59e0b", // 5: середня — бурштиновий
    "#f97316", // 6: підвищена — помаранчевий
    "#f44d1f", // 7: висока — червоно-оранжевий
    "#ef4444", // 8: дуже висока — червоний
    "#dc0f22", // 9: пік — дуже червоний
  ];

  const hasAnyBucketData = buckets.some((v) => v > 0);
  const maxBucket = Math.max(...buckets, 1);
  const frag = document.createDocumentFragment();
  for (let i = 0; i < buckets.length; i++) {
    const val = buckets[i];
    const cell = document.createElement("div");
    cell.className = "heatmap-cell";
    cell.title = `${axisLabels[i] || i}: ${val} шт`;
    if (!hasAnyBucketData) {
      cell.style.backgroundColor = "rgba(255, 255, 255, 0.05)";
    } else if (val === 0) {
      cell.style.backgroundColor = HEATMAP_PALETTE[0];
    } else {
      const level = Math.min(9, Math.max(1, Math.round(1 + (val / maxBucket) * 8)));
      cell.style.backgroundColor = HEATMAP_PALETTE[level];
      if (level === 9) {
        cell.style.boxShadow = "0 0 6px rgba(220, 15, 34, 0.55)";
      }
    }
    frag.appendChild(cell);
  }
  dom.activityHeatmap.replaceChildren(frag);

  const isAlignedHourly = currentChartPeriod === "day" && axisLabels.length === 24;
  const rhythmBlock = dom.activityHeatmap.closest(".insights-rhythm-block");
  if (rhythmBlock) {
    rhythmBlock.classList.toggle("is-fused-hourly", isAlignedHourly);
  }

  dom.heatmapLabels.classList.toggle("hidden", isAlignedHourly);
  dom.heatmapLabels.classList.toggle("is-dense-24", axisLabels.length === 24);
  dom.heatmapLabels.classList.toggle("is-dense-12", axisLabels.length === 12);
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

function handleUnifiedSmokeClick() {
  if (appData.phase === "quit") {
    openSlipShieldModal();
    return;
  }
  const now = getWorldNowMs();
  const { isEarly } = computeCurrentPauseState(appData, now);
  handleSmoke(isEarly ? "emergency" : "regular");
}

function handleSmoke(type = "regular") {
  if (navigator.vibrate) {
    navigator.vibrate(type === "regular" ? 30 : [45, 40, 45]);
  }

  let now = Math.floor(getWorldNowMs() / 1000) * 1000;
  if (
    appData.lastSmokeTime &&
    now <= appData.lastSmokeTime &&
    appData.lastSmokeTime - now < 5000
  ) {
    now = appData.lastSmokeTime + 1000;
  }
  const prepMetaBefore = getPrepStepMeta(appData, now);
  const isFirstEverStick = appData.smokeHistory.length === 0;
  const isWakeUpStick = !isFirstEverStick && prepMetaBefore.shiftInfo.willNextStickBeWakeUp;

  const isHeavy = type === "emergency" || type === "slip";
  if (!isFirstEverStick) {
    const shakeClass = isHeavy ? "tree-shake-heavy" : "tree-shake-light";
    dom.treeContainer.classList.add(shakeClass);
    dom.toxicCloud.classList.add("active");
    triggerLeafFall(isHeavy ? 9 : 3, isHeavy ? "var(--crimson)" : "var(--amber)");

    setTimeout(() => {
      dom.treeContainer.classList.remove(shakeClass);
      dom.toxicCloud.classList.remove("active");
    }, 900);
  }

  const autoTrigger = detectSmartDefaultTrigger(isWakeUpStick, type);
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

  let toastTitle = "Стік за графіком записано";
  if (isFirstEverStick) {
    toastTitle = "Відлік запущено · 1-й стік";
  } else if (isWakeUpStick) {
    toastTitle = "З пробудженням · Нова зміна";
  } else if (type === "emergency") {
    toastTitle = "Достроковий стік записано";
  } else if (type === "slip") {
    toastTitle = "Осічку зафіксовано";
  }
  showUndoAndTriggerToast(toastTitle, autoTrigger);
}

function showUndoAndTriggerToast(titleText, activeTrig) {
  clearTimeout(undoTimeoutId);
  clearInterval(undoIntervalId);

  dom.toastTriggerBtns.forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.trigger === activeTrig);
  });

  let secondsLeft = 25;
  dom.undoToastTitle.textContent = titleText;
  dom.undoTimerText.textContent = `Оберіть причину · автозбереження через ${secondsLeft} с`;
  if (dom.undoNotification && !dom.undoNotification.open) {
    dom.undoNotification.showModal();
  }

  undoIntervalId = setInterval(() => {
    secondsLeft--;
    if (secondsLeft <= 0) {
      hideUndoToast();
    } else {
      dom.undoTimerText.textContent = `Оберіть причину · автозбереження через ${secondsLeft} с`;
    }
  }, 1000);

  undoTimeoutId = setTimeout(hideUndoToast, 25000);
}

function updateLastEventTrigger(newTrigger) {
  if (!VALID_TRIGGERS.includes(newTrigger)) return;
  if (appData.smokeHistory.length === 0) return;

  appData.smokeHistory[appData.smokeHistory.length - 1].trigger = newTrigger;
  dom.toastTriggerBtns.forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.trigger === newTrigger);
  });
  persistState(appData, true);
  const now = getWorldNowMs();
  const prepMeta = getPrepStepMeta(appData, now);
  renderInsightsAndTriggers(now, prepMeta.shiftInfo);
}

function handleSaveTriggerModal() {
  if (!dom.undoNotification || !dom.undoNotification.open) return;
  hideUndoToast();
  const last = appData.smokeHistory[appData.smokeHistory.length - 1];
  const trigLabel = last ? getTriggerLabel(last.trigger) : "";
  showStatusToast("Збережено", trigLabel ? `Причина: ${trigLabel}` : "", "", null, 1800);
}

function hideUndoToast() {
  if (dom.undoNotification && dom.undoNotification.open) {
    dom.undoNotification.close();
  }
  clearInterval(undoIntervalId);
  clearTimeout(undoTimeoutId);
}

function handleUndoAction() {
  if (appData.smokeHistory.length === 0) return;
  appData.smokeHistory.pop();
  appData.deletedSticksCount = (appData.deletedSticksCount || 0) + 1;
  appData.lastSmokeTime =
    appData.smokeHistory.length > 0
      ? appData.smokeHistory[appData.smokeHistory.length - 1].timestamp
      : null;
  if (appData.smokeHistory.length === 0 && appData.phase === "prep") {
    appData.prepStartDate = null;
  }
  appData.longestSmokeFreeStreakHours = computeHistoricalLongestStreakHours(
    appData,
    getWorldNowMs()
  );

  hideUndoToast();
  lastRenderedStage = -1;
  lastRenderedHealth = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  renderFullDashboard();
  showStatusToast("Останній стік скасовано", "Таймер і стан відновлено");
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
  const now = getWorldNowMs();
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
      "Таймер і відлік курсу почнуться після першого зафіксованого стіка",
      "",
      null,
      5500
    );
  }
}

// --- Phase Transition & Stop-Valve Modal ---
function openQuitLaunchModal() {
  if (appData.phase === "quit") return;

  const now = getWorldNowMs();
  const prepMeta = getPrepStepMeta(appData, now);
  const origin = getCleanOriginTime(appData);

  if (dom.quitLaunchTitle && dom.quitLaunchDesc) {
    if (prepMeta.readyForQuit) {
      dom.quitLaunchTitle.textContent = "Курс пауз пройдено · Повна відмова";
      dom.quitLaunchDesc.textContent =
        "Час прибрати девайс і пачки з дому. Вмикаємо Крок 2: життя без стіків, виведення котиніну та нормалізацію рецепторів мозку (6–12 тижнів).";
      dom.quitCancelBtn.textContent = "Ще залишитись на таймері";
    } else if (prepMeta.hasFirstStick) {
      dom.quitLaunchTitle.textContent = "Кинути курити вже зараз?";
      dom.quitLaunchDesc.textContent = `Зараз активна сходинка ${prepMeta.prepDay} із ${prepMeta.totalDays} адаптивного курсу. Ця дія достроково вимкне таймер пауз і запустить Крок 2: повну відмову (0 стіків).`;
      dom.quitCancelBtn.textContent = "Продовжити курс за таймером";
    } else {
      dom.quitLaunchTitle.textContent = "Кинути курити без підготовки?";
      dom.quitLaunchDesc.textContent =
        "Замість плавного курсу пауз одразу ввімкнеться Крок 2 — секундомір повної свободи від стіків та відновлення рецепторів.";
      dom.quitCancelBtn.textContent = "Залишити плавний старт";
    }
  }

  if (origin && now - origin > 60000) {
    const mins = Math.floor((now - origin) / 60000);
    dom.quitKeepStreakBtn.classList.remove("hidden");
    dom.quitKeepStreakSub.textContent = `Вже без стіків: ${formatMinutesToReadable(mins)}`;
  } else {
    dom.quitKeepStreakBtn.classList.add("hidden");
  }

  dom.quitLaunchModal.showModal();
}

function activateQuitPhase(mode = "fresh") {
  const now = getWorldNowMs();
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

function stopCravingWaveTimer() {
  if (waveIntervalId !== null) {
    clearInterval(waveIntervalId);
    waveIntervalId = null;
  }
}

function recordDefeatedUrge() {
  const now = Math.floor(getWorldNowMs() / 1000) * 1000;
  if (!Array.isArray(appData.urgeHistory)) appData.urgeHistory = [];
  const last = appData.urgeHistory[appData.urgeHistory.length - 1];
  if (!last || now - last.timestamp >= 30000) {
    appData.urgeHistory.push({ timestamp: now, phase: appData.phase });
    persistState(appData, true);
  }
  return appData.urgeHistory.length;
}

function syncSlipWaveUI() {
  const urgeCount = Array.isArray(appData.urgeHistory) ? appData.urgeHistory.length : 0;
  if (dom.slipUrgeCountMeta) {
    dom.slipUrgeCountMeta.textContent = `Відбито хвиль тяги: ${urgeCount}`;
  }
  if (dom.slipWaveClock) {
    dom.slipWaveClock.textContent = formatCountdownMs(waveSecondsLeft * 1000);
  }
  if (dom.slipWaveBar) {
    const pct = Math.min(100, Math.max(0, Math.round(((90 - waveSecondsLeft) / 90) * 100)));
    dom.slipWaveBar.style.width = `${pct}%`;
    dom.slipWaveBar.classList.toggle("is-complete", waveSecondsLeft <= 0);
  }
}

function startCravingWaveTimer() {
  if (waveIntervalId !== null) {
    stopCravingWaveTimer();
    waveSecondsLeft = 90;
    if (dom.slipStartWaveBtn) {
      dom.slipStartWaveBtn.textContent = "Дихальний таймер хвилі · 90 с";
      dom.slipStartWaveBtn.classList.remove("is-active");
    }
    syncSlipWaveUI();
    return;
  }

  waveSecondsLeft = 90;
  if (dom.slipStartWaveBtn) {
    dom.slipStartWaveBtn.classList.add("is-active");
    dom.slipStartWaveBtn.textContent = "Вдих носом · 4 с (зупинити)";
  }
  syncSlipWaveUI();

  waveIntervalId = setInterval(() => {
    waveSecondsLeft = Math.max(0, waveSecondsLeft - 1);
    const elapsed = 90 - waveSecondsLeft;
    if (dom.slipStartWaveBtn && waveSecondsLeft > 0) {
      const inCycle = elapsed % 10;
      dom.slipStartWaveBtn.textContent =
        inCycle < 4 ? "Вдих носом · 4 с (зупинити)" : "Плавний видих · 6 с (зупинити)";
    }
    syncSlipWaveUI();

    if (waveSecondsLeft <= 0) {
      stopCravingWaveTimer();
      const count = recordDefeatedUrge();
      syncSlipWaveUI();
      if (dom.slipStartWaveBtn) {
        dom.slipStartWaveBtn.classList.remove("is-active");
        dom.slipStartWaveBtn.textContent = "Хвилю подолано · Запустити ще раз";
      }
      if (dom.healGlow) {
        dom.healGlow.classList.add("active");
        setTimeout(() => dom.healGlow.classList.remove("active"), 900);
      }
      showStatusToast("Хвилю тяги подолано", `Відбито хвиль: ${count} · серія триває`);
    }
  }, 1000);
}

function openSlipShieldModal() {
  stopCravingWaveTimer();
  waveSecondsLeft = 90;
  if (dom.slipStartWaveBtn) {
    dom.slipStartWaveBtn.textContent = "Дихальний таймер хвилі · 90 с";
    dom.slipStartWaveBtn.classList.remove("is-active");
  }
  syncSlipWaveUI();

  const now = getWorldNowMs();
  const cleanOrigin = getCleanOriginTime(appData);
  const mins = cleanOrigin ? Math.floor(Math.max(0, now - cleanOrigin) / 60000) : 0;
  dom.slipAnchorQuote.textContent = `Ваш якір: «${appData.personalReason}»`;
  dom.slipShieldStreakText.textContent =
    mins > 0
      ? `Позаду вже ${formatMinutesToReadable(mins)} чистого часу. Гостра біохімічна хвиля тяги спадає сама за 60–90 секунд, якщо не підкидати нікотин.`
      : "Гостра біохімічна хвиля тяги спадає сама за 60–90 секунд, якщо не підкидати нікотин.";
  dom.slipShieldModal.showModal();
}

// --- Data Vault & Android Screen Modal ---
function isRunningStandalonePwa() {
  return (
    (window.matchMedia &&
      (window.matchMedia("(display-mode: standalone)").matches ||
        window.matchMedia("(display-mode: fullscreen)").matches ||
        window.matchMedia("(display-mode: minimal-ui)").matches)) ||
    window.navigator.standalone === true
  );
}

function syncVaultStandaloneUI() {
  const standalone = isRunningStandalonePwa();
  if (dom.installPwaFromVaultBtn) {
    dom.installPwaFromVaultBtn.classList.toggle("hidden", standalone);
  }
  if (dom.vaultScreenDesc) {
    dom.vaultScreenDesc.textContent = standalone
      ? "Застосунок уже на головному екрані. Затисніть іконку IQOSFree на робочому столі, щоб витягнути швидкий ярлик «Покурив стік»."
      : "Додайте застосунок на головний екран — це захистить пам'ять від автоочищення ОС і дасть швидкий ярлик «Покурив стік» при затисканні іконки.";
  }
}

const APP_BUILD_VERSION = "v6.6.30";

function updateVaultSyncMetaUI() {
  if (!dom.vaultSyncMeta) return;
  const { synced, offsetMs } = getWorldClockMeta();
  if (!synced) {
    dom.vaultSyncMeta.textContent = `Версія ${APP_BUILD_VERSION} · Світовий час UTC (офлайн / локальний)`;
    return;
  }
  const absSec = Math.abs(offsetMs) / 1000;
  if (absSec < 1) {
    dom.vaultSyncMeta.textContent = `Версія ${APP_BUILD_VERSION} · Світовий час UTC синхронізовано`;
  } else {
    const sign = offsetMs > 0 ? "+" : "−";
    const deltaStr = absSec >= 60 ? `${(absSec / 60).toFixed(1)} хв` : `${absSec.toFixed(1)} с`;
    dom.vaultSyncMeta.textContent = `Версія ${APP_BUILD_VERSION} · Світовий час UTC (поправка ${sign}${deltaStr})`;
  }
}

async function openVaultModal() {
  updateVaultSyncMetaUI();
  syncWorldClock(true).then((shifted) => {
    updateVaultSyncMetaUI();
    if (shifted) renderFullDashboard();
  });
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker
      .getRegistration()
      .then((r) => r && r.update())
      .catch(() => {});
  }

  const res = await requestPersistentStorageProtection();
  isStoragePersisted = res.persisted;
  const standalone = isRunningStandalonePwa();

  if (isStoragePersisted || standalone) {
    dom.persistProtectionBadge.textContent = "Захищено ОС · 3 контури";
    dom.persistProtectionBadge.className = "meta-pill hp-good";
  } else {
    dom.persistProtectionBadge.textContent = "3 контури локально";
    dom.persistProtectionBadge.className = "meta-pill hp-warn";
  }

  syncVaultStandaloneUI();
  updateLiveNotifButtonUI();
  updateVaultSyncMetaUI();
  dom.pasteRecoveryInput.value = "";
  dom.vaultModal.showModal();
}

// --- Recent Sticks History & Backdate Log Modal ---
function toLocalDateTimeInputValue(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatRecentStickTimeLabel(ts, now) {
  const d = new Date(ts);
  const n = new Date(now);
  const pad = (v) => String(v).padStart(2, "0");
  const timeStr = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay =
    d.getFullYear() === n.getFullYear() &&
    d.getMonth() === n.getMonth() &&
    d.getDate() === n.getDate();
  if (sameDay) return `${timeStr} · сьогодні`;
  const yest = new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1);
  const isYest =
    d.getFullYear() === yest.getFullYear() &&
    d.getMonth() === yest.getMonth() &&
    d.getDate() === yest.getDate();
  if (isYest) return `${timeStr} · вчора`;
  return `${timeStr} · ${pad(d.getDate())}.${pad(d.getMonth() + 1)}`;
}

export function applyJournalMutationRecalc(state, affectedIndices = [], nowMs = getWorldNowMs()) {
  state.smokeHistory.sort((a, b) => a.timestamp - b.timestamp);
  const len = state.smokeHistory.length;
  const uniqueSorted = [...new Set(affectedIndices)]
    .filter((i) => Number.isInteger(i) && i >= 0 && i < len)
    .sort((a, b) => a - b);

  for (const idx of uniqueSorted) {
    state.smokeHistory[idx].type = evaluateStickTypeAtIndex(state, idx);
  }

  state.lastSmokeTime = len > 0 ? state.smokeHistory[len - 1].timestamp : null;
  if (len > 0) {
    state.prepStartDate = state.smokeHistory[0].timestamp;
  } else if (state.phase === "prep") {
    state.prepStartDate = null;
  }
  state.longestSmokeFreeStreakHours = computeHistoricalLongestStreakHours(state, nowMs);
}

function syncAfterHistoryMutation(affectedIndices = []) {
  applyJournalMutationRecalc(appData, affectedIndices, getWorldNowMs());
  lastRenderedStage = -1;
  lastRenderedHealth = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  renderFullDashboard();
}

function renderRecentSticksList() {
  const total = appData.smokeHistory.length;
  if (dom.historyLogCountMeta) {
    dom.historyLogCountMeta.textContent = total > 0 ? `Усього ${total} шт` : "";
  }
  if (dom.historyListTitle) {
    dom.historyListTitle.textContent =
      total > historyVisibleLimit
        ? `Останні ${historyVisibleLimit} із ${total}`
        : "Історія записів";
  }

  if (total === 0) {
    const empty = document.createElement("span");
    empty.className = "trigger-stat-empty";
    empty.textContent = "Записів ще немає";
    dom.recentSticksList.replaceChildren(empty);
    if (dom.loadMoreHistoryBtn) dom.loadMoreHistoryBtn.classList.add("hidden");
    return;
  }

  const now = getWorldNowMs();
  const startIdx = Math.max(0, total - historyVisibleLimit);
  const remainingCount = startIdx;
  if (dom.loadMoreHistoryBtn) {
    dom.loadMoreHistoryBtn.classList.toggle("hidden", remainingCount <= 0);
    if (remainingCount > 0) {
      dom.loadMoreHistoryBtn.textContent = `Показати ще (${remainingCount} старіших)`;
    }
  }

  const frag = document.createDocumentFragment();

  for (let idx = total - 1; idx >= startIdx; idx--) {
    const item = appData.smokeHistory[idx];
    const card = document.createElement("div");
    card.className = "recent-stick-item";

    const row = document.createElement("div");
    row.className = "recent-stick-row";

    const main = document.createElement("div");
    main.className = "recent-stick-main";

    const top = document.createElement("div");
    top.className = "recent-stick-top";

    const timeEl = document.createElement("span");
    timeEl.className = "recent-stick-time";
    timeEl.textContent = formatRecentStickTimeLabel(item.timestamp, now);
    top.appendChild(timeEl);

    if (item.type === "emergency" || item.type === "slip") {
      const badge = document.createElement("span");
      badge.className = "recent-stick-badge";
      badge.textContent = item.type === "slip" ? "осічка" : "достроковий";
      top.appendChild(badge);
    }

    const sub = document.createElement("span");
    sub.className = "recent-stick-sub";
    sub.textContent = getTriggerLabel(item.trigger);

    main.append(top, sub);

    const actions = document.createElement("div");
    actions.className = "recent-stick-actions";

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "btn-mini";
    editBtn.textContent = "Змінити";

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn-mini btn-mini-danger";
    delBtn.textContent = "✕";
    delBtn.setAttribute("aria-label", "Видалити запис");

    const editRow = document.createElement("div");
    editRow.className = "recent-stick-edit-row hidden";

    const dtInput = document.createElement("input");
    dtInput.type = "datetime-local";
    dtInput.className = "reason-text-input history-dt-input";
    dtInput.value = toLocalDateTimeInputValue(item.timestamp);
    dtInput.max = toLocalDateTimeInputValue(getWorldNowMs());
    dtInput.setAttribute("aria-label", "Час запису");

    const trigSelect = document.createElement("select");
    trigSelect.className = "setting-select history-trig-select";
    trigSelect.setAttribute("aria-label", "Причина");
    const activeTrig = normalizeTriggerKey(item.trigger, item.type === "regular");
    for (const [tKey, tLabel] of Object.entries(TRIGGER_LABELS)) {
      const opt = document.createElement("option");
      opt.value = tKey;
      opt.textContent = tLabel;
      if (tKey === activeTrig) opt.selected = true;
      trigSelect.appendChild(opt);
    }

    const saveEditBtn = document.createElement("button");
    saveEditBtn.type = "button";
    saveEditBtn.className = "btn-mini btn-mini-save";
    saveEditBtn.textContent = "Ок";

    editRow.append(dtInput, trigSelect, saveEditBtn);

    editBtn.addEventListener("click", () => {
      const willOpen = editRow.classList.contains("hidden");
      editRow.classList.toggle("hidden", !willOpen);
      if (willOpen) {
        dtInput.max = toLocalDateTimeInputValue(getWorldNowMs());
        dtInput.focus();
      }
    });

    saveEditBtn.addEventListener("click", () => {
      const parsedTs = new Date(dtInput.value).getTime();
      if (!Number.isFinite(parsedTs) || parsedTs <= 0) {
        showStatusToast("Невірний час", "Оберіть коректну дату й час");
        return;
      }
      if (parsedTs > getWorldNowMs() + 60000) {
        showStatusToast("Час у майбутньому", "Неможливо записати стік наперед");
        return;
      }

      const prevMinuteTs = Math.floor(item.timestamp / 60000) * 60000;
      const newMinuteTs = Math.floor(parsedTs / 60000) * 60000;
      const timeChanged = newMinuteTs !== prevMinuteTs;
      const newTrig = normalizeTriggerKey(trigSelect.value, item.type === "regular");

      item.trigger = newTrig;
      if (timeChanged) {
        let finalTs = Math.floor(parsedTs / 1000) * 1000;
        while (
          appData.smokeHistory.some((ev, i) => i !== idx && ev.timestamp === finalTs)
        ) {
          finalTs += 1000;
        }
        const oldRightNeighbor =
          idx + 1 < appData.smokeHistory.length ? appData.smokeHistory[idx + 1] : null;
        item.timestamp = finalTs;
        appData.smokeHistory.sort((a, b) => a.timestamp - b.timestamp);
        const newIdx = appData.smokeHistory.indexOf(item);
        const oldRightIdx = oldRightNeighbor
          ? appData.smokeHistory.indexOf(oldRightNeighbor)
          : -1;
        syncAfterHistoryMutation([newIdx, newIdx + 1, oldRightIdx]);
      } else {
        persistState(appData, true);
        renderFullDashboard();
      }
      renderRecentSticksList();
      showStatusToast("Запис оновлено", "Статистику та графіки перераховано");
    });

    delBtn.addEventListener("click", async () => {
      const ok = await askConfirm(
        "Видалити цей запис?",
        `Стік ${formatRecentStickTimeLabel(item.timestamp, getWorldNowMs())} буде видалено з історії.`,
        "Видалити"
      );
      if (!ok) return;
      appData.smokeHistory.splice(idx, 1);
      appData.deletedSticksCount = (appData.deletedSticksCount || 0) + 1;
      syncAfterHistoryMutation([idx]);
      renderRecentSticksList();
      showStatusToast("Запис видалено", "Таймер та графіки оновлено");
    });

    actions.append(editBtn, delBtn);
    row.append(main, actions);
    card.append(row, editRow);
    frag.appendChild(card);
  }

  dom.recentSticksList.replaceChildren(frag);
}

function openHistoryLogModal() {
  historyVisibleLimit = 10;
  const now = getWorldNowMs();
  dom.addStickTimeInput.max = toLocalDateTimeInputValue(now);
  dom.addStickTimeInput.value = toLocalDateTimeInputValue(now - 15 * 60000);
  dom.addStickTriggerSelect.value = "craving";
  renderRecentSticksList();
  dom.historyLogModal.showModal();
}

function handleAddBackdatedStick() {
  const parsedTs = new Date(dom.addStickTimeInput.value).getTime();
  const now = getWorldNowMs();
  if (!Number.isFinite(parsedTs) || parsedTs <= 0) {
    showStatusToast("Оберіть час", "Вкажіть коректну дату та час стіка");
    return;
  }
  if (parsedTs > now + 60000) {
    showStatusToast("Час у майбутньому", "Неможливо додати стік наперед");
    return;
  }

  let finalTs = Math.floor(Math.min(parsedTs, now) / 1000) * 1000;
  while (appData.smokeHistory.some((ev) => ev.timestamp === finalTs)) {
    finalTs += 1000;
  }

  const trigger = normalizeTriggerKey(dom.addStickTriggerSelect.value, true);
  const newEntry = { timestamp: finalTs, type: "regular", trigger };

  appData.onboarded = true;
  appData.smokeHistory.push(newEntry);
  appData.smokeHistory.sort((a, b) => a.timestamp - b.timestamp);
  const newIdx = appData.smokeHistory.indexOf(newEntry);
  syncAfterHistoryMutation([newIdx, newIdx + 1]);
  dom.addStickTimeInput.max = toLocalDateTimeInputValue(getWorldNowMs());
  renderRecentSticksList();
  showStatusToast("Стік додано заднім числом", "Таймер та графіки перераховано");
}

async function handleShareCloudBackup() {
  const nowIso = new Date(getWorldNowMs()).toISOString();
  const dateTag = nowIso.slice(0, 10);
  const code = await encodeRecoveryString(appData);
  const payloadObj = {
    schema: "iqosfree-v7",
    exportedAt: nowIso,
    recoveryCode: code,
    data: appData,
  };
  const jsonBlob = new Blob([JSON.stringify(payloadObj, null, 2)], { type: "application/json" });
  const file = new File([jsonBlob], `iqosfree-backup-${dateTag}.json`, { type: "application/json" });

  appData.lastExternalBackupAt = getWorldNowMs();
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
  const code = await encodeRecoveryString(appData);
  appData.lastExternalBackupAt = getWorldNowMs();
  persistState(appData, false);

  try {
    await navigator.clipboard.writeText(code);
    showStatusToast("Код скопійовано у буфер", `${code.length} симв. · перешліть собі у Telegram`);
  } catch {
    dom.pasteRecoveryInput.value = code;
    dom.pasteRecoveryInput.select();
    showStatusToast("Скопіюйте код із поля", "Автокопіювання обмежене браузером");
  }
}

async function handleRestoreFromCode() {
  const raw = dom.pasteRecoveryInput.value.trim();
  if (!raw) {
    showStatusToast("Поле порожнє", "Вставте код IQOS7:... / IQOS6:... або JSON резервної копії");
    return;
  }

  try {
    const parsed = await decodeRecoveryInput(raw);
    const candidate = parsed && parsed.data && typeof parsed.data === "object" ? parsed.data : parsed;
    if (!candidate || (!Array.isArray(candidate.smokeHistory) && !candidate.settings)) {
      showStatusToast("Невірний код", "Рядок не містить даних IQOSFree");
      return;
    }
    const sanitized = sanitizeAppData({ ...candidate, onboarded: true });
    const ok = await askConfirm(
      "Відновити прогрес із коду?",
      `Записів стіків: ${sanitized.smokeHistory.length}. Поточні дані буде замінено.`,
      "Відновити"
    );
    if (!ok) return;

    appData = sanitized;
    lastRenderedStage = -1;
    lastRenderedHealth = -1;
    lastRenderedArcPct = -1;
    await Promise.all([saveToAllVaults(appData, true), syncWorldClock(true)]);
    dom.vaultModal.close();
    if (pendingSwReload) {
      window.location.reload();
      return;
    }
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker
        .getRegistration()
        .then((r) => r && r.update())
        .catch(() => {});
    }
    renderFullDashboard();
    showStatusToast("Прогрес успішно відновлено", "Таймер синхронізовано зі світовим часом UTC");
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
  if (dom.autoStepDurationRow) dom.autoStepDurationRow.classList.toggle("hidden", !autoOn);
  if (dom.manualDailyLimitRow) dom.manualDailyLimitRow.classList.toggle("hidden", autoOn);
  if (dom.manualIntervalRow) dom.manualIntervalRow.classList.toggle("hidden", autoOn);

  const startQuota = Math.max(4, Math.round(Math.max(1, oldHabit || 20) * 0.8));
  const startIv = Math.max(25, Math.round(960 / startQuota / 5) * 5);
  const endIv = Math.max(SGR_TARGET_CEILING_MIN, startIv + 30);
  const spanIv = endIv - startIv;
  for (const opt of dom.prepDurationSelect.options) {
    const steps = Number(opt.value);
    if (steps > 1) {
      const perStep = Math.max(2, Math.round(spanIv / (steps - 1)));
      const noun = steps === 21 ? "крок" : "кроків";
      opt.textContent = `${steps} ${noun} · +${perStep} хв`;
    }
  }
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
  appData.settingsUpdatedAt = getWorldNowMs();

  lastRenderedStage = -1;
  lastRenderedHealth = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  closeSettingsModal();
  renderFullDashboard();
  showStatusToast("Збережено", "Курс, стадію легень та інтервали адаптовано без втрати прогресу");
}

async function handleExportBackup() {
  const nowMs = getWorldNowMs();
  const nowIso = new Date(nowMs).toISOString();
  appData.lastExternalBackupAt = nowMs;
  persistState(appData, false);

  const payload = {
    schema: "iqosfree-v7",
    exportedAt: nowIso,
    recoveryCode: await encodeRecoveryString(appData),
    data: appData,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const dateTag = nowIso.slice(0, 10);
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
    const parsed = await decodeRecoveryInput(text);
    const candidate = parsed && parsed.data && typeof parsed.data === "object" ? parsed.data : parsed;
    if (!candidate || (!Array.isArray(candidate.smokeHistory) && !candidate.settings)) {
      showStatusToast("Некоректний файл", "JSON не містить даних IQOSFree");
      return;
    }

    const sanitized = sanitizeAppData({ ...candidate, onboarded: true });
    const ok = await askConfirm(
      "Відновити резервну копію?",
      `Записів стіків: ${sanitized.smokeHistory.length}. Поточні дані буде замінено.`,
      "Відновити"
    );
    if (!ok) return;

    appData = sanitized;
    lastRenderedStage = -1;
    lastRenderedHealth = -1;
    lastRenderedArcPct = -1;
    await Promise.all([saveToAllVaults(appData, true), syncWorldClock(true)]);
    if (dom.vaultModal && dom.vaultModal.open) dom.vaultModal.close();
    closeSettingsModal();
    if (pendingSwReload) {
      window.location.reload();
      return;
    }
    renderFullDashboard();
    showStatusToast("Дані відновлено", `Записів стіків: ${appData.smokeHistory.length}`);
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
  await fetch(window.location.href, { cache: "reload" }).catch(() => {});
  window.location.reload();
}

async function handleResetData() {
  const ok = await askConfirm(
    "Скинути весь прогрес?",
    "Усі записи стіків та рекорди буде видалено з усіх 3 контурів пам'яті.",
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

// --- Timer Lifecycle (Aligned to World UTC Second Boundary) ---
function scheduleNextAlignedTick() {
  const remainder = ((getWorldNowMs() % 1000) + 1000) % 1000;
  const delay = Math.max(120, 1015 - remainder);
  tickIntervalId = setTimeout(() => {
    if (tickIntervalId === null) return;
    tickRealtimeUI();
    scheduleNextAlignedTick();
  }, delay);
}

function startRealtimeTicker() {
  if (tickIntervalId !== null) return;
  scheduleNextAlignedTick();
}

function stopRealtimeTicker() {
  if (tickIntervalId !== null) {
    clearTimeout(tickIntervalId);
    tickIntervalId = null;
  }
}

// --- PWA Install & Service Worker ---
const PWA_DISMISSED_KEY = "iqosfree_pwa_dismissed_v3";
let deferredInstallPrompt = null;

function setupPwaAndServiceWorker() {
  syncVaultStandaloneUI();

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (!isRunningStandalonePwa() && appData.onboarded && localStorage.getItem(PWA_DISMISSED_KEY) !== "1") {
      dom.pwaInstallBanner.classList.add("is-visible");
    }
  });

  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    dom.pwaInstallBanner.classList.remove("is-visible");
    syncVaultStandaloneUI();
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

  const hadInitialController = Boolean(navigator.serviceWorker.controller);
  let swReloading = false;
  const modalList = [
    dom.vaultModal,
    dom.settingsModal,
    dom.historyLogModal,
    dom.onboardingModal,
    dom.confirmModal,
    dom.undoNotification,
    dom.slipShieldModal,
  ].filter(Boolean);
  const isAnyInputModalOpen = () => modalList.some((m) => m.open);

  const triggerSafeSwReload = () => {
    if (swReloading) return;
    swReloading = true;
    pendingSwReload = false;
    saveToAllVaults(appData, false).finally(() => {
      window.location.reload();
    });
  };

  for (const modalEl of modalList) {
    modalEl.addEventListener("close", () => {
      if (pendingSwReload && !isAnyInputModalOpen()) {
        triggerSafeSwReload();
      }
    });
  }

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadInitialController || swReloading) return;
    if (isAnyInputModalOpen()) {
      pendingSwReload = true;
      return;
    }
    triggerSafeSwReload();
  });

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

  if (action === "smoke") {
    handleUnifiedSmokeClick();
    return true;
  }
  if (action === "vault") {
    openVaultModal();
    return true;
  }
  if (action === "stats") {
    currentChartMode = "intervals";
    dom.modeBtns.forEach((b) => b.classList.toggle("active", b.dataset.mode === "intervals"));
    renderFullDashboard();
    const sec = document.getElementById("statisticsSection");
    if (sec) sec.scrollIntoView({ behavior: "smooth" });
    return true;
  }
  if (action === "quit_now") {
    if (appData.phase !== "quit") openQuitLaunchModal();
    return true;
  }
  return false;
}

// --- Bootstrap ---


if (typeof document !== "undefined")
document.addEventListener("DOMContentLoaded", async () => {
  cacheDom();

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

  dom.launchQuitCta.addEventListener("click", openQuitLaunchModal);
  dom.switchPhaseLinkBtn.addEventListener("click", handleSwitchBackToPrep);
  dom.quitKeepStreakBtn.addEventListener("click", () => activateQuitPhase("keep"));
  dom.quitFreshNowBtn.addEventListener("click", () => activateQuitPhase("fresh"));
  dom.quitCancelBtn.addEventListener("click", () => dom.quitLaunchModal.close());

  // Unified Smart Smoke Action & Slip Shield
  dom.smokeButton.addEventListener("click", handleUnifiedSmokeClick);
  dom.quitSlipButton.addEventListener("click", openSlipShieldModal);
  dom.undoActionBtn.addEventListener("click", handleUndoAction);
  dom.saveTriggerBtn.addEventListener("click", handleSaveTriggerModal);
  dom.undoNotification.addEventListener("click", (e) => {
    if (e.target === dom.undoNotification) handleSaveTriggerModal();
  });
  dom.undoNotification.addEventListener("cancel", (e) => {
    e.preventDefault();
    handleSaveTriggerModal();
  });

  dom.toastTriggerBtns.forEach((btn) => {
    btn.addEventListener("click", () => updateLastEventTrigger(btn.dataset.trigger));
  });

  if (dom.slipStartWaveBtn) {
    dom.slipStartWaveBtn.addEventListener("click", startCravingWaveTimer);
  }
  dom.slipShieldModal.addEventListener("close", stopCravingWaveTimer);
  dom.slipShieldModal.addEventListener("click", (e) => {
    if (e.target === dom.slipShieldModal) dom.slipShieldModal.close();
  });
  dom.slipHoldStreakBtn.addEventListener("click", () => {
    stopCravingWaveTimer();
    const count = recordDefeatedUrge();
    dom.slipShieldModal.close();
    if (dom.healGlow) {
      dom.healGlow.classList.add("active");
      setTimeout(() => dom.healGlow.classList.remove("active"), 900);
    }
    showStatusToast("Серію збережено", `Відбито хвиль тяги: ${count} — випийте холодної води`);
  });
  dom.slipConfirmBtn.addEventListener("click", () => {
    stopCravingWaveTimer();
    dom.slipShieldModal.close();
    handleSmoke("slip");
  });

  dom.openVaultModalBtn.addEventListener("click", openVaultModal);
  dom.closeVaultModalBtn.addEventListener("click", () => dom.vaultModal.close());
  dom.vaultModal.addEventListener("click", (e) => {
    if (e.target === dom.vaultModal) dom.vaultModal.close();
  });

  dom.openHistoryLogBtn.addEventListener("click", openHistoryLogModal);
  dom.closeHistoryLogBtn.addEventListener("click", () => dom.historyLogModal.close());
  dom.historyLogModal.addEventListener("click", (e) => {
    if (e.target === dom.historyLogModal) dom.historyLogModal.close();
  });
  dom.historyPresetBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const offsetMin = Number(btn.dataset.offsetMin) || 15;
      const nowMs = getWorldNowMs();
      const targetTs = nowMs - offsetMin * 60000;
      dom.addStickTimeInput.max = toLocalDateTimeInputValue(nowMs);
      dom.addStickTimeInput.value = toLocalDateTimeInputValue(targetTs);
    });
  });
  dom.addBackdatedStickBtn.addEventListener("click", handleAddBackdatedStick);
  if (dom.loadMoreHistoryBtn) {
    dom.loadMoreHistoryBtn.addEventListener("click", () => {
      historyVisibleLimit += 15;
      renderRecentSticksList();
    });
  }
  dom.shareCloudBackupBtn.addEventListener("click", handleShareCloudBackup);
  dom.copyRecoveryCodeBtn.addEventListener("click", handleCopyRecoveryCode);
  dom.restoreFromCodeBtn.addEventListener("click", handleRestoreFromCode);
  dom.liveNotifToggleBtn.addEventListener("click", handleToggleLiveNotificationWidget);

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

  dom.detoxEls.forEach((item) => {
    if (!item.rowEl) return;
    item.rowEl.addEventListener("click", () => toggleDetoxStageForecast(item.id));
    item.rowEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleDetoxStageForecast(item.id);
      }
    });
  });

  let lastWakeTs = 0;
  let lastSwCheckTs = 0;
  const wakeRealtimeDashboard = () => {
    if (document.hidden) return;
    document.body.classList.remove("is-bg-paused");
    startRealtimeTicker();
    const now = Date.now();
    if (now - lastWakeTs < 250) return;
    lastWakeTs = now;
    renderFullDashboard();
    maybeUpdateLiveNotificationWidget(appData);
    syncWorldClock().then((shifted) => {
      if (shifted) renderFullDashboard();
    });
    if ("serviceWorker" in navigator && now - lastSwCheckTs > 60000) {
      lastSwCheckTs = now;
      navigator.serviceWorker
        .getRegistration()
        .then((r) => r && r.update())
        .catch(() => {});
    }
  };

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      document.body.classList.add("is-bg-paused");
      stopRealtimeTicker();
    } else {
      wakeRealtimeDashboard();
    }
  });
  window.addEventListener("pageshow", wakeRealtimeDashboard);
  window.addEventListener("focus", wakeRealtimeDashboard);
  document.addEventListener("resume", wakeRealtimeDashboard);

  renderFullDashboard();
  startRealtimeTicker();
  setupPwaAndServiceWorker();
  syncWorldClock(true).then((shifted) => {
    if (shifted) renderFullDashboard();
  });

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
  } else if (appData.onboarded || appData.smokeHistory.length > 0) {
    await saveToAllVaults(appData, false);
  }
  renderFullDashboard();

  const deepLinked = handleShortcutDeepLink();
  if (!deepLinked && !appData.onboarded) {
    openOnboardingWizard();
  }
});
