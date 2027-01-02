import {
  getStickPluralForm,
  getTriggerLabel,
  TRIGGER_LABELS,
  VALID_TRIGGERS,
  NO_TRIGGER_KEY,
  getAllowedTriggersForType,
  isTriggerAllowedForType,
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
} from "./utils.js?v=29";
import { renderSmokeChart } from "./charts.js?v=56";
import {
  loadFastSyncState,
  reconcileAsyncVaults,
  saveToAllVaults,
  wipeAllVaults,
  requestPersistentStorageProtection,
  encodeRecoveryString,
  decodeRecoveryInput,
} from "./storage.js?v=31";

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
export const NIGHT_PEEK_RESET_MS = 60 * 60 * 1000;
export const WAKE_BUFFER_TARGET_MIN = 20;
const DIRECT_LOG_GRACE_MS = 2 * 60 * 1000;

export const HEATPAQ_ITEMS = [
  "Мені важко почати день без IQOS.",
  "Відколи я почав користуватися IQOS, добова кількість стіків поступово зросла.",
  "Без звичної дози IQOS мені стає фізично зле.",
  "Без IQOS з'являється дискомфорт, пригніченість, важче спати або концентруватися.",
  "Якщо утримуюсь від IQOS, стаю дратівливим і неспокійним.",
  "Я курю IQOS, коли треба сісти за важливе завдання.",
  "Через перекури IQOS я часто відкладаю або не роблю заплановані справи.",
  "Мені здається, що я не зміг би нормально функціонувати без IQOS.",
  "Мені було б важко кинути IQOS навіть попри напругу з близькими.",
  "Важко стриматися від IQOS там, де курити заборонено.",
  "Я б продовжував курити IQOS навіть при появі проблем зі здоров'ям.",
  "Я курю IQOS навіть під час хвороби (застуда, температура), коли лежу в ліжку.",
  "Я вже намагався кинути IQOS раніше, але зірвався.",
];

export function analyzeHeatpaqProfile(answers) {
  const clean = Array.isArray(answers)
    ? answers.slice(0, 13).map((v) => Math.max(0, Math.min(4, Math.round(Number(v) || 0))))
    : [];
  while (clean.length < 13) clean.push(0);
  const score = clean.reduce((a, b) => a + b, 0);

  let bandLabel = "Висока залежність";
  let bandClass = "band-high";
  if (score <= 12) {
    bandLabel = "Низька прив'язка";
    bandClass = "band-low";
  } else if (score <= 24) {
    bandLabel = "Помірна прив'язка";
    bandClass = "band-mid";
  } else if (score <= 36) {
    bandLabel = "Підвищена залежність";
    bandClass = "band-elevated";
  }

  const physAvg = (clean[2] + clean[3] + clean[4]) / 3;
  const behavAvg = (clean[0] + clean[5] + clean[6] + clean[11]) / 4;

  let profileNote = "Змішана фізична та ритуальна прив'язка · Медіана курців IQOS: 24/52";
  if (score === 0) {
    profileNote = "Нульова прив'язка до девайса · Медіана курців IQOS: 24/52";
  } else if (behavAvg >= physAvg + 0.45) {
    profileNote = "Домінує домашньо-робочий ритуал без гальм · Медіана курців IQOS: 24/52";
  } else if (physAvg >= behavAvg + 0.45) {
    profileNote = "Виражена фізична абстиненція без дози · Медіана курців IQOS: 24/52";
  }

  return { score, answers: clean, bandLabel, bandClass, profileNote };
}

export const DETOX_STAGES = [
  {
    id: "30m",
    ms: 30 * 60 * 1000,
    kinetics: "window",
    scienceNote:
      "За метааналізом 30 досліджень (Nicotine Tob Res 2025, PMID 39162577) стік IQOS дає такий самий пік Cmax і швидкість удару нікотину в кров Tmax, як звичайна сигарета. Пульс і тиск спадають за 25–30 хв.",
  },
  {
    id: "90m",
    ms: 90 * 60 * 1000,
    kinetics: "window",
    scienceNote:
      "Консенсус кардіологів Європи (Eur Heart J 2025, PMID 41406987) визнав нікотин прямим судинним токсином навіть без диму: жорсткість артерій (PWV) і спазм ендотелію після стіка тримаються 60–90 хв.",
  },
  {
    id: "8h",
    ms: 8 * 60 * 60 * 1000,
    kinetics: "exp",
    halfLifeMs: NICOTINE_HALF_LIFE_MS,
    chemLabel: "Із плазми вже виведено",
    scienceNote:
      "Виведення першого порядку з плазми має середній T½ ≈ 2 год: за 8 год сну чи паузи минає 4 періоди напіврозпаду й концентрація нікотину в крові падає на 93.8% (Benowitz 2009).",
  },
  {
    id: "72h",
    ms: 72 * 60 * 60 * 1000,
    kinetics: "exp",
    halfLifeMs: TISSUE_NICOTINE_HALF_LIFE_MS,
    chemLabel: "Із тканин вимито",
    scienceNote:
      "Повільна тканинна фаза (T½ ≈ 11 год) вимиває >99% вільного нікотину за 72 год; тяга пікує у 1-й тиждень, тому не можна перебивати її вейпом чи сигаретою (ріст залежності у 5.4 раза, TID 2026).",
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
      "Щільність β2-рецепторів мозку вирівнюється з некурцями за 6–12 тижнів (Cosgrove 2009). Моторний рефлекс «на автоматі» запускає дофамін у дорсолатеральному стріатумі від вигляду девайса під рукою (JPET 2025, PMID 40812200).",
  },
];

export function computeDetoxStagePct(stage, cleanMs) {
  if (!cleanMs || cleanMs <= 0) return 0;
  if (cleanMs >= stage.ms) return 100;
  return Math.min(99, Math.max(0, Math.floor((cleanMs / stage.ms) * 100)));
}

const DEFAULT_REASON = "Чиста голова, здорові судини і свобода від девайса";

// --- Adaptive Sleep & Wake-Shift Detection (Locked/Closed Screen Verified) ---
// Full sleep reset (new waking shift anchored by the first stick upon waking) triggers ONLY when
// both inactivity since last stick >= wakeShiftMs AND continuous closed/locked screen gap >= wakeShiftMs.
export function getSleepThresholdsMs(planIntervalMinutes = 60) {
  const quietMin = Math.max(120, planIntervalMinutes + 35);
  const wakeShiftMin = getWakeShiftMinutes(planIntervalMinutes);
  return {
    quietMs: quietMin * 60000,
    wakeShiftMs: wakeShiftMin * 60000,
  };
}

export function syncSleepGate(state, now, isPageVisible = true, planIntervalMinutes = 60) {
  if (!state || typeof state !== "object") {
    return { changed: false, sleepConfirmed: false, maxHiddenGapMs: 0 };
  }
  const history = Array.isArray(state.smokeHistory) ? state.smokeHistory : [];
  if (state.phase !== "prep" || history.length === 0) {
    if (state.sleepGate !== null && state.sleepGate !== undefined) {
      state.sleepGate = null;
      return { changed: true, sleepConfirmed: false, maxHiddenGapMs: 0 };
    }
    return { changed: false, sleepConfirmed: false, maxHiddenGapMs: 0 };
  }

  const lastSmokeTs = history[history.length - 1].timestamp;
  const { wakeShiftMs } = getSleepThresholdsMs(planIntervalMinutes);
  const silenceSinceSmokeMs = Math.max(0, now - lastSmokeTs);
  const gate = state.sleepGate;

  if (!gate || gate.forLastSmokeTs !== lastSmokeTs) {
    const initialHiddenGapMs = silenceSinceSmokeMs;
    const confirmed = silenceSinceSmokeMs >= wakeShiftMs && initialHiddenGapMs >= wakeShiftMs;
    state.sleepGate = {
      forLastSmokeTs: lastSmokeTs,
      lastVisibleTs: isPageVisible ? Math.max(lastSmokeTs, now) : lastSmokeTs,
      maxHiddenGapMs: isPageVisible ? initialHiddenGapMs : 0,
      sleepConfirmed: confirmed,
    };
    return {
      changed: true,
      sleepConfirmed: confirmed,
      maxHiddenGapMs: state.sleepGate.maxHiddenGapMs,
    };
  }

  if (!isPageVisible) {
    return {
      changed: false,
      sleepConfirmed: Boolean(gate.sleepConfirmed),
      maxHiddenGapMs: Number(gate.maxHiddenGapMs) || 0,
    };
  }

  const hiddenGapMs = Math.max(0, now - gate.lastVisibleTs);
  let changed = false;

  if (hiddenGapMs > (gate.maxHiddenGapMs || 0)) {
    gate.maxHiddenGapMs = hiddenGapMs;
    changed = true;
  }

  if (
    !gate.sleepConfirmed &&
    silenceSinceSmokeMs >= wakeShiftMs &&
    gate.maxHiddenGapMs >= wakeShiftMs
  ) {
    gate.sleepConfirmed = true;
    changed = true;
  }

  if (now - gate.lastVisibleTs >= 30000) {
    changed = true;
  }
  if (now > gate.lastVisibleTs) {
    gate.lastVisibleTs = now;
  }

  return {
    changed,
    sleepConfirmed: Boolean(gate.sleepConfirmed),
    maxHiddenGapMs: gate.maxHiddenGapMs,
  };
}

function resolveSleepGateIntervalMin(state, now) {
  if (!state || !state.settings) return 60;
  if (!state.settings.autoStepProtocol) {
    return state.settings.smokeIntervalMinutes || 60;
  }
  const oldH = Math.max(4, state.settings.oldHabit || 20);
  const startQuota = Math.max(4, Math.round(oldH * 0.8));
  const startInterval = Math.max(25, Math.round(960 / startQuota / 5) * 5);
  const endInterval = Math.max(SGR_TARGET_CEILING_MIN, startInterval + 30);
  if (endInterval + 90 <= 240) {
    return startInterval;
  }
  return getPrepStepMeta({ ...state, sleepGate: null }, now).intervalMinutes;
}

export function analyzeWakeShiftAndWakingHours(
  smokeHistory,
  now,
  planIntervalMinutes = 60,
  sleepGate = null
) {
  const { wakeShiftMs } = getSleepThresholdsMs(planIntervalMinutes);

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

    if (gap >= wakeShiftMs && !smokeHistory[i].awake) {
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
  const hasMatchingGate = Boolean(sleepGate && sleepGate.forLastSmokeTs === lastTs);
  const willNextStickBeWakeUp =
    currentSilenceMs >= wakeShiftMs && (!hasMatchingGate || Boolean(sleepGate.sleepConfirmed));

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
    isQuietSleepNow: false,
    willNextStickBeWakeUp,
    estimatedWakingMinutes: 960,
    sessions,
  };
}

export function computePeriodPauseAvgMin(
  allIntervals,
  smokeHistory,
  nowMs = null,
  periodCutoff = 0,
  planIntervalMinutes = 60
) {
  const list = Array.isArray(allIntervals) ? allIntervals : [];
  const closed = periodCutoff > 0 ? list.filter((iv) => iv.endTs >= periodCutoff) : list;
  const closedCount = closed.length;
  const closedSum = closed.reduce((acc, iv) => acc + iv.gapMin, 0);

  let openGapMin = null;
  if (
    Array.isArray(smokeHistory) &&
    smokeHistory.length > 0 &&
    Number.isFinite(nowMs) &&
    nowMs >= periodCutoff
  ) {
    const lastTs = smokeHistory[smokeHistory.length - 1].timestamp;
    if (nowMs > lastTs) {
      openGapMin = (nowMs - lastTs) / 60000;
    }
  }

  if (closedCount > 0) {
    const closedAvg = closedSum / closedCount;
    if (openGapMin !== null && openGapMin > closedAvg) {
      return Math.round((closedSum + openGapMin) / (closedCount + 1));
    }
    return Math.round(closedAvg);
  }

  const minFirstPause = Math.max(1, Number(planIntervalMinutes) || 60);
  if (openGapMin !== null && openGapMin >= minFirstPause) {
    return Math.round(openGapMin);
  }
  return null;
}

function formatAllTimePauseValue(mins) {
  const m = Math.max(0, Math.round(Number(mins) || 0));
  if (m >= 600) return formatCompactPauseMin(m);
  return `${m} хв`;
}

export function formatStreakCardValue(cleanOrigin, streakMinutes, phase = "prep") {
  if (!cleanOrigin) return "Чекає 1-й стік";
  const mins = Math.max(0, Math.floor(Number(streakMinutes) || 0));
  if (phase === "quit") return formatMinutesToReadable(mins);
  return `${mins} хв`;
}

function formatPauseDeltaBadge(deltaMin) {
  const d = Math.round(Number(deltaMin) || 0);
  const abs = Math.abs(d);
  if (d === 0) return "0";
  const formatted = abs >= 600 ? formatCompactPauseMin(abs) : String(abs);
  return d > 0 ? `↑ +${formatted}` : `↓ −${formatted}`;
}

export function analyzeRhythmMetrics(
  smokeHistory,
  shiftInfo,
  oldHabit = 20,
  planIntervalMinutes = 60,
  nowMs = null
) {
  // Pre-app 24h baseline (1440m full day including sleep) matches all-time average pause including sleep
  const oldBaselineMin = Math.max(10, Math.round(1440 / Math.max(1, oldHabit)));
  const { wakeShiftMs } = getSleepThresholdsMs(planIntervalMinutes);

  const shiftGapsMin = [];
  const wakingIntervals = [];
  const allIntervals = [];

  for (let i = 1; i < smokeHistory.length; i++) {
    const prevTs = smokeHistory[i - 1].timestamp;
    const curTs = smokeHistory[i].timestamp;
    const gapMs = curTs - prevTs;

    if (gapMs > 0) {
      const gapMin = gapMs / 60000;
      allIntervals.push({ startTs: prevTs, endTs: curTs, gapMin });
      if (gapMs < wakeShiftMs || smokeHistory[i].awake) {
        wakingIntervals.push({ startTs: prevTs, endTs: curTs, gapMin });
        if (shiftInfo && !shiftInfo.willNextStickBeWakeUp && prevTs >= shiftInfo.currentShiftStartTs) {
          shiftGapsMin.push(gapMin);
        }
      }
    }
  }

  const shiftAvgMin =
    shiftGapsMin.length > 0
      ? Math.round(shiftGapsMin.reduce((a, b) => a + b, 0) / shiftGapsMin.length)
      : null;

  const wakingAllTimeAvgMin =
    wakingIntervals.length > 0
      ? Math.round(wakingIntervals.reduce((a, b) => a + b.gapMin, 0) / wakingIntervals.length)
      : null;

  const allTimeAvgMin = computePeriodPauseAvgMin(
    allIntervals,
    smokeHistory,
    nowMs,
    0,
    planIntervalMinutes
  );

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
    wakingAllTimeAvgMin,
    baselineAvgMin,
    deltaMin,
    baselineLabel,
    allIntervals,
    wakingIntervals,
    evaluatedCount,
    regularCount,
    onSchedulePct,
  };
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
    heatpaqHistory: [],
    stepControlEvents: [],
    sleepGate: null,
    wakeTracker: null,
    wakeDelayHistory: [],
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
    const trigger = normalizeTriggerKey(mappedTrig);
    const entry = { timestamp: ts, type, trigger };
    if (item && item.awake === true) {
      entry.awake = true;
    }
    cleaned.push(entry);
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

function sanitizeHeatpaqHistory(rawList) {
  if (!Array.isArray(rawList)) return [];
  const cleaned = [];
  for (const item of rawList) {
    const ts = Math.floor(Number(item && item.timestamp) / 1000) * 1000;
    if (!Number.isFinite(ts) || ts <= 0 || !Array.isArray(item.answers) || item.answers.length < 13) {
      continue;
    }
    const answers = item.answers
      .slice(0, 13)
      .map((v) => Math.max(0, Math.min(4, Math.round(Number(v) || 0))));
    const score = answers.reduce((a, b) => a + b, 0);
    cleaned.push({ timestamp: ts, score, answers });
  }
  cleaned.sort((a, b) => a.timestamp - b.timestamp);
  return cleaned;
}

function sanitizeStepControlEvents(rawEvents) {
  if (!Array.isArray(rawEvents)) return [];
  const cleaned = [];
  for (const ev of rawEvents) {
    const ts = Math.round(Number(ev && ev.timestamp));
    const action = ev && (ev.action === "freeze" || ev.action === "unfreeze") ? ev.action : null;
    if (!Number.isFinite(ts) || ts <= 0 || !action) continue;
    cleaned.push({ timestamp: ts, action });
  }
  cleaned.sort((a, b) => a.timestamp - b.timestamp);
  const deduped = [];
  for (const ev of cleaned) {
    if (deduped.length === 0 || deduped[deduped.length - 1].action !== ev.action) {
      deduped.push(ev);
    }
  }
  return deduped;
}

function sanitizeSleepGate(rawGate, lastSmokeTime) {
  if (!rawGate || typeof rawGate !== "object") return null;
  const forLastSmokeTs = Number(rawGate.forLastSmokeTs);
  const lastVisibleTs = Number(rawGate.lastVisibleTs);
  const maxHiddenGapMs = Math.max(0, Number(rawGate.maxHiddenGapMs) || 0);
  const sleepConfirmed = Boolean(rawGate.sleepConfirmed);
  if (
    !Number.isFinite(forLastSmokeTs) ||
    forLastSmokeTs <= 0 ||
    (lastSmokeTime && forLastSmokeTs !== lastSmokeTime) ||
    !Number.isFinite(lastVisibleTs) ||
    lastVisibleTs < forLastSmokeTs
  ) {
    return null;
  }
  return { forLastSmokeTs, lastVisibleTs, maxHiddenGapMs, sleepConfirmed };
}

function sanitizeWakeTracker(rawTracker) {
  if (!rawTracker || typeof rawTracker !== "object") return null;
  const forLastSmokeTs = Number(rawTracker.forLastSmokeTs);
  const wakeOpenTs = Number(rawTracker.wakeOpenTs);
  const lastSeenOpenTs = Number(rawTracker.lastSeenOpenTs);
  if (
    !Number.isFinite(forLastSmokeTs) ||
    forLastSmokeTs <= 0 ||
    !Number.isFinite(wakeOpenTs) ||
    wakeOpenTs <= 0 ||
    !Number.isFinite(lastSeenOpenTs) ||
    lastSeenOpenTs < wakeOpenTs
  ) {
    return null;
  }
  return { forLastSmokeTs, wakeOpenTs, lastSeenOpenTs };
}

function sanitizeWakeDelayHistory(rawDelays) {
  if (!Array.isArray(rawDelays)) return [];
  const cleaned = [];
  for (const item of rawDelays) {
    const ts = Math.floor(Number(item && item.timestamp) / 1000) * 1000;
    if (!Number.isFinite(ts) || ts <= 0) continue;
    const sleepMin = Math.max(0, Math.round(Number(item.sleepMin) || 0));
    const delayMin = Math.max(0, Math.round(Number(item.delayMin) || 0));
    cleaned.push({ timestamp: ts, sleepMin, delayMin });
  }
  cleaned.sort((a, b) => a.timestamp - b.timestamp);
  return cleaned;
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
  const heatpaqHistory = sanitizeHeatpaqHistory(raw.heatpaqHistory);
  const stepControlEvents = sanitizeStepControlEvents(raw.stepControlEvents);
  const sleepGate = sanitizeSleepGate(raw.sleepGate, lastSmokeTime);
  const wakeTracker = sanitizeWakeTracker(raw.wakeTracker);
  const wakeDelayHistory = sanitizeWakeDelayHistory(raw.wakeDelayHistory);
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
    heatpaqHistory,
    stepControlEvents,
     ...(sleepGate ? { sleepGate } : { sleepGate: null }),
    wakeTracker,
    wakeDelayHistory,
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

// --- Adaptive Linear-Minute SGR with 140m Ceiling, Plateau, Freeze & Grace-Shift Rollback ---
function replaySessionsWithStepControls(
  sessions,
  completedCount,
  stepControlEvents = [],
  now = 0,
  willNextStickBeWakeUp = false,
  planIntervalMinutes = 60
) {
  const { wakeShiftMs: baseWakeShiftMs } = getSleepThresholdsMs(planIntervalMinutes);
  const events = sanitizeStepControlEvents(stepControlEvents);
  let evIdx = 0;
  let advancedSteps = 0;
  let plateauDays = 0;
  let consecutiveFails = 0;
  let isFrozen = false;
  let graceArmedForNextShift = false;
  let isPlateauToday = false;
  let isRollbackToday = false;
  let ongoingSessionIsGrace = false;
  const sessionAdvAtStart = [];

  for (let sIdx = 0; sIdx < sessions.length; sIdx++) {
    const sess = sessions[sIdx];
    while (evIdx < events.length && events[evIdx].timestamp <= sess.startTs) {
      const act = events[evIdx++].action;
      if (act === "freeze") {
        isFrozen = true;
        graceArmedForNextShift = false;
      } else if (act === "unfreeze" && isFrozen) {
        isFrozen = false;
        graceArmedForNextShift = true;
      }
    }

    sessionAdvAtStart.push(advancedSteps);
    let isGraceSession = !isFrozen && graceArmedForNextShift;
    let unfrozeDuringThisSession = false;
    const boundTs = sIdx < completedCount ? sess.endTs : Math.max(sess.endTs, now);

    while (evIdx < events.length && events[evIdx].timestamp <= boundTs) {
      const act = events[evIdx++].action;
      if (act === "freeze") {
        isFrozen = true;
        graceArmedForNextShift = false;
        isGraceSession = false;
        unfrozeDuringThisSession = false;
      } else if (act === "unfreeze" && isFrozen) {
        isFrozen = false;
        graceArmedForNextShift = true;
        unfrozeDuringThisSession = true;
      }
    }

    if (sIdx < completedCount) {
      const sticks = sess.sticks;
      if (sticks.length <= 1) continue;

      let ev = 0;
      let reg = 0;
      for (let j = 1; j < sticks.length; j++) {
        if (sticks[j].timestamp - sticks[j - 1].timestamp >= baseWakeShiftMs && !sticks[j].awake) {
          continue;
        }
        ev++;
        if (sticks[j].type === "regular") reg++;
      }
      if (ev === 0) continue;

      const passed = reg / ev >= PLATEAU_ADHERENCE_MIN;
      if (passed) {
        advancedSteps++;
        consecutiveFails = 0;
        if (isGraceSession) {
          graceArmedForNextShift = false;
        }
        if (sIdx === completedCount - 1) {
          isPlateauToday = false;
          isRollbackToday = false;
        }
      } else {
        plateauDays++;
        if (isFrozen || unfrozeDuringThisSession) {
          consecutiveFails = 0;
          if (sIdx === completedCount - 1) {
            isPlateauToday = true;
            isRollbackToday = false;
          }
        } else if (isGraceSession) {
          advancedSteps = Math.max(0, advancedSteps - 1);
          consecutiveFails = 0;
          graceArmedForNextShift = false;
          if (sIdx === completedCount - 1) {
            isRollbackToday = true;
            isPlateauToday = false;
          }
        } else {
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
    } else {
      ongoingSessionIsGrace = isGraceSession;
    }
  }

  const effectiveNow =
    events.length > 0 ? Math.max(now, events[events.length - 1].timestamp) : now;
  while (evIdx < events.length && events[evIdx].timestamp <= effectiveNow) {
    const act = events[evIdx++].action;
    if (act === "freeze") {
      isFrozen = true;
      graceArmedForNextShift = false;
    } else if (act === "unfreeze" && isFrozen) {
      isFrozen = false;
      graceArmedForNextShift = true;
    }
  }

  const isFrozenNow = isFrozen;
  const isGraceShiftNow =
    sessions.length > 0 &&
    !isFrozen &&
    (willNextStickBeWakeUp ? graceArmedForNextShift : ongoingSessionIsGrace);
  const isGraceArmedNextShift =
    sessions.length > 0 &&
    !willNextStickBeWakeUp &&
    !isFrozen &&
    !ongoingSessionIsGrace &&
    graceArmedForNextShift;

  return {
    completedSessions: completedCount,
    advancedSteps,
    consecutiveFails,
    plateauDays,
    isPlateauToday,
    isRollbackToday,
    isFrozenNow,
    isGraceShiftNow,
    isGraceArmedNextShift,
    sessionAdvAtStart,
  };
}

export function evaluateAdaptiveStepProgression(
  smokeHistory,
  anchorStart,
  now,
  planIntervalMinutes = 60,
  stepControlEvents = [],
  sleepGate = null
) {
  const shiftData =
    anchorStart && smokeHistory && smokeHistory.length > 0
      ? analyzeWakeShiftAndWakingHours(smokeHistory, now, planIntervalMinutes, sleepGate)
      : { sessions: [], willNextStickBeWakeUp: false };
  const sessions = shiftData.sessions || [];
  const completedCount = shiftData.willNextStickBeWakeUp
    ? sessions.length
    : Math.max(0, sessions.length - 1);

  return replaySessionsWithStepControls(
    sessions,
    completedCount,
    stepControlEvents,
    now,
    shiftData.willNextStickBeWakeUp,
    planIntervalMinutes
  );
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
      state.settings.smokeIntervalMinutes,
      state.sleepGate
    );
    return {
      hasFirstStick,
      prepDay,
      totalDays,
      intervalMinutes: state.settings.smokeIntervalMinutes,
      dailyLimit: state.settings.desiredDailySticks,
      shiftInfo,
      consecutiveFails: 0,
      isFrozenNow: false,
      isGraceShiftNow: false,
      isGraceArmedNextShift: false,
      stepTitle: hasFirstStick
        ? "Ручний режим пауз"
        : "Очікує першого стіка",
      stepSub: hasFirstStick ? `Ціль паузи ${state.settings.smokeIntervalMinutes} хв` : "Натисніть при 1-му стіку",
      prevStepInterval: state.settings.smokeIntervalMinutes,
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

  const stepProg = evaluateAdaptiveStepProgression(
    state.smokeHistory,
    anchorStart,
    now,
    startInterval,
    state.stepControlEvents,
    state.sleepGate
  );
  const currentStepNum = Math.min(totalDays, stepProg.advancedSteps + 1);
  const readyForQuit = hasFirstStick && stepProg.advancedSteps >= totalDays;

  const todaySched = calcStepSchedule(currentStepNum);
  const dailyLimit = todaySched.limit;
  const intervalMinutes = todaySched.interval;

  const shiftInfo = analyzeWakeShiftAndWakingHours(
    state.smokeHistory,
    now,
    intervalMinutes,
    state.sleepGate
  );

  // Annotate every session with its active historical targetInterval and dailyLimit (respecting freeze/grace history)
  if (shiftInfo.sessions && shiftInfo.sessions.length > 0) {
    const completedCount = shiftInfo.willNextStickBeWakeUp
      ? shiftInfo.sessions.length
      : Math.max(0, shiftInfo.sessions.length - 1);
    const annotatedProg = replaySessionsWithStepControls(
      shiftInfo.sessions,
      completedCount,
      state.stepControlEvents,
      now,
      shiftInfo.willNextStickBeWakeUp,
      startInterval
    );
    for (let sIdx = 0; sIdx < shiftInfo.sessions.length; sIdx++) {
      const sess = shiftInfo.sessions[sIdx];
      const adv = annotatedProg.sessionAdvAtStart[sIdx] || 0;
      const sNum = Math.min(totalDays, adv + 1);
      const sched = calcStepSchedule(sNum);
      sess.stepNum = sNum;
      sess.targetInterval = sched.interval;
      sess.dailyLimit = sched.limit;
    }
  }

  if (!hasFirstStick) {
    return {
      hasFirstStick: false,
      prepDay: 1,
      totalDays,
      intervalMinutes,
      prevStepInterval: intervalMinutes,
      dailyLimit,
      shiftInfo,
      consecutiveFails: 0,
      isFrozenNow: stepProg.isFrozenNow,
      isGraceShiftNow: false,
      isGraceArmedNextShift: false,
      stepTitle: `Рівень 1 із ${totalDays}`,
      stepSub: `Старт ${startInterval} хв → ${endInterval} хв`,
      readyForQuit: false,
    };
  }

  const prevStepInterval = calcStepSchedule(Math.max(1, currentStepNum - 1)).interval;
  const sessionCount = (shiftInfo.sessions && shiftInfo.sessions.length) || 1;
  const sessLabel = shiftInfo.willNextStickBeWakeUp
    ? `Нова зміна №${sessionCount + 1}`
    : `Зміна №${sessionCount}`;

  let stepSub = "";
  if (readyForQuit) {
    stepSub = `Рубіж ${endInterval} хв закріплено`;
  } else if (stepProg.isFrozenNow) {
    stepSub = `Утримуємо паузу ${intervalMinutes} хв`;
  } else if (stepProg.isRollbackToday) {
    stepSub = `Крок назад · пауза ${intervalMinutes} хв`;
  } else if (stepProg.isPlateauToday) {
    stepSub = `Закріплюємо паузу ${intervalMinutes} хв`;
  } else {
    stepSub = `Ціль паузи ${intervalMinutes} хв`;
  }

  let titleSuffix = "";
  if (stepProg.isFrozenNow) {
    titleSuffix = " · Утримання";
  } else if (stepProg.isGraceShiftNow) {
    titleSuffix = " · День-шанс";
  }

  let isStrugglingCurrentShift = false;
  if (!shiftInfo.willNextStickBeWakeUp && shiftInfo.sessions && shiftInfo.sessions.length > 0) {
    const curSess = shiftInfo.sessions[shiftInfo.sessions.length - 1];
    if (curSess && Array.isArray(curSess.sticks) && curSess.sticks.length >= 3) {
      let ev = 0;
      let reg = 0;
      for (let j = 1; j < curSess.sticks.length; j++) {
        ev++;
        if (curSess.sticks[j].type === "regular") reg++;
      }
      if (ev >= 2 && reg / ev < PLATEAU_ADHERENCE_MIN) {
        isStrugglingCurrentShift = true;
      }
    }
  }

  return {
    hasFirstStick: true,
    prepDay: currentStepNum,
    totalDays,
    intervalMinutes,
    prevStepInterval,
    dailyLimit,
    shiftInfo,
    consecutiveFails: stepProg.consecutiveFails || 0,
    isPlateauToday: stepProg.isPlateauToday,
    isRollbackToday: stepProg.isRollbackToday,
    isStrugglingCurrentShift,
    isFrozenNow: stepProg.isFrozenNow,
    isGraceShiftNow: stepProg.isGraceShiftNow,
    isGraceArmedNextShift: stepProg.isGraceArmedNextShift,
    plateauDays: stepProg.plateauDays,
    stepTitle: readyForQuit
      ? `Усі ${totalDays} рівнів (${endInterval} хв) пройдено`
      : `Рівень ${currentStepNum} із ${totalDays}${titleSuffix}`,
    stepSub,
    readyForQuit,
  };
}

export function buildStepProtectionCopy(prepMeta, adherence = null) {
  const iv = (prepMeta && prepMeta.intervalMinutes) || 60;
  const prevIv = (prepMeta && prepMeta.prevStepInterval) || iv;
  const isFailingNow = Boolean(adherence && adherence.hasEvaluated && !adherence.passed);

  if (prepMeta && prepMeta.isFrozenNow) {
    return {
      tone: "is-frozen",
      text: `Мінімум ${iv}\u00A0хв утримується (≥60% — ріст)`,
      btnLabel: "Зняти утримання",
    };
  }
  if (prepMeta && (prepMeta.isGraceShiftNow || prepMeta.isGraceArmedNextShift)) {
    return {
      tone: "is-grace",
      text: isFailingNow
        ? `День-шанс <60% · далі спад до ${prevIv}\u00A0хв`
        : `День-шанс · при <60% спад до ${prevIv}\u00A0хв`,
      btnLabel: `Утримати ${iv} хв`,
    };
  }
  return {
    tone: "is-warn",
    text: isFailingNow
      ? `3-тя зміна <60% · далі спад до ${prevIv}\u00A0хв`
      : `2 зміни <60% позаду · при зриві спад до ${prevIv}\u00A0хв`,
    btnLabel: `Утримати ${iv} хв`,
  };
}

export function computeLiveRingState(state, prepMeta, bio, remainingMs, elapsedMs) {
  if (state && state.phase === "quit") {
    return {
      ringPct: Math.max(0, Math.min(100, (bio && bio.arcPct) || 0)),
      ringTone: "emerald",
    };
  }
  if (!prepMeta || !prepMeta.hasFirstStick) {
    return { ringPct: 0, ringTone: "emerald" };
  }
  if (remainingMs > 0) {
    const totalMs = Math.max(1000, prepMeta.intervalMinutes * 60000);
    const ratio = Math.max(0, Math.min(1, elapsedMs / totalMs));
    return {
      ringPct: Math.round(ratio * 1000) / 10,
      ringTone: "amber",
    };
  }
  return { ringPct: 100, ringTone: "emerald" };
}

const CHRONO_SVG_WIDTH = 348;

export function buildChronographScaleSpec(
  targetMinutes = 60,
  isQuit = false,
  svgWidth = CHRONO_SVG_WIDTH
) {
  const width = Math.max(200, Math.round(Number(svgWidth) || CHRONO_SVG_WIDTH));
  if (isQuit) {
    const totalDays = RECEPTOR_NORM_DAYS; // 56 days
    const ticks = [];
    const labels = [];
    for (let d = 0; d <= totalDays; d += 7) {
      const x = Math.round((d / totalDays) * (width - 1) * 10) / 10 + 0.5;
      const isMajor = d % 14 === 0;
      ticks.push({ x, isMajor });
      if (isMajor) {
        labels.push({
          x: d === 0 ? 0 : d === totalDays ? width : x,
          anchor: d === 0 ? "start" : d === totalDays ? "end" : "middle",
          text: `${d}д`,
          isGoal: d === totalDays,
        });
      }
    }
    return { key: "quit-56d", width, ticks, labels };
  }

  const totalMin = Math.max(15, Math.round(Number(targetMinutes) || 60));
  let majorStep = 10;
  if (totalMin > 110) majorStep = 20;
  else if (totalMin > 80) majorStep = 15;

  const minorStep = majorStep / 2;
  const ticks = [];
  const labels = [];
  const toX = (m) => Math.round((m / totalMin) * (width - 1) * 10) / 10 + 0.5;

  for (let m = 0; m < totalMin; m += minorStep) {
    const isMajor = Math.abs(m % majorStep) < 0.01;
    const x = toX(m);
    ticks.push({ x, isMajor });
    if (isMajor) {
      const xEnd = width;
      // Leave room for the final target minute label if too close (< 32px)
      if (m > 0 && xEnd - x < 32) continue;
      labels.push({
        x: m === 0 ? 0 : x,
        anchor: m === 0 ? "start" : "middle",
        text: String(Math.round(m)).padStart(2, "0"),
        isGoal: false,
      });
    }
  }

  ticks.push({ x: width - 0.5, isMajor: true });
  labels.push({
    x: width,
    anchor: "end",
    text: String(totalMin),
    isGoal: true,
  });

  return { key: `prep-${totalMin}`, width, ticks, labels };
}

export function computeCurrentShiftAdherence(state, prepMeta) {
  if (!prepMeta || !prepMeta.hasFirstStick) {
    return {
      hasEvaluated: false,
      pct: null,
      regularCount: 0,
      evaluatedCount: 0,
      passed: true,
      valueText: "Ціль ≥60%",
      tone: "val-cyan",
      subText: "Чекає 1-й стік",
      fillPct: 0,
    };
  }

  const shiftInfo = prepMeta.shiftInfo || {};
  if (shiftInfo.willNextStickBeWakeUp) {
    return {
      hasEvaluated: false,
      pct: null,
      regularCount: 0,
      evaluatedCount: 0,
      passed: true,
      valueText: "Ціль ≥60%",
      tone: "val-cyan",
      subText: "Нова зміна після сну",
      fillPct: 0,
    };
  }

  const sessions = Array.isArray(shiftInfo.sessions) ? shiftInfo.sessions : [];
  const curSess = sessions.length > 0 ? sessions[sessions.length - 1] : null;
  const sticks = curSess && Array.isArray(curSess.sticks) ? curSess.sticks : [];
  const startJ = sessions.length <= 1 ? 1 : 0;

  let ev = 0;
  let reg = 0;
  for (let j = startJ; j < sticks.length; j++) {
    ev++;
    if (sticks[j].type === "regular") reg++;
  }

  if (ev === 0) {
    return {
      hasEvaluated: false,
      pct: null,
      regularCount: 0,
      evaluatedCount: 0,
      passed: true,
      valueText: "Ціль ≥60%",
      tone: "val-cyan",
      subText: "1-й стік старту · ≥60%",
      fillPct: 0,
    };
  }

  const ratio = reg / ev;
  const pct = Math.round(ratio * 100);
  const passed = ratio >= PLATEAU_ADHERENCE_MIN;
  const stickGenitive = ev % 10 === 1 && ev % 100 !== 11 ? "стіка" : "стіків";

  return {
    hasEvaluated: true,
    pct,
    regularCount: reg,
    evaluatedCount: ev,
    passed,
    valueText: `${pct}%`,
    tone: passed ? "val-good" : "val-warn",
    subText: `${reg} з ${ev} ${stickGenitive} · ≥60%`,
    fillPct: Math.max(4, Math.min(100, pct)),
  };
}

export function shouldShowStepFreezeControl(state, prepMeta, adherence = null) {
  if (!state || state.phase !== "prep") return false;
  if (!state.settings || !state.settings.autoStepProtocol) return false;
  if (!prepMeta || !prepMeta.hasFirstStick || prepMeta.readyForQuit) return false;
  if (prepMeta.isFrozenNow) return true;

  const iv = prepMeta.intervalMinutes || 60;
  const prevIv = prepMeta.prevStepInterval || iv;
  if (prevIv >= iv) return false;

  const isGraceThreat = Boolean(prepMeta.isGraceShiftNow || prepMeta.isGraceArmedNextShift);
  const isThirdFailThreat = (prepMeta.consecutiveFails || 0) >= 2;
  if (!isGraceThreat && !isThirdFailThreat) return false;

  const adh = adherence || computeCurrentShiftAdherence(state, prepMeta);
  if (adh && adh.hasEvaluated && adh.passed) return false;

  return true;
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

export function recalculateAllStickTypes(state) {
  if (!state || !Array.isArray(state.smokeHistory)) return;
  state.smokeHistory.sort((a, b) => a.timestamp - b.timestamp);
  const history = state.smokeHistory;
  const len = history.length;
  if (len === 0) return;

  const isQuitPhase = state.phase === "quit" && Number(state.quitStartTime) > 0;
  const quitTs = isQuitPhase ? Number(state.quitStartTime) : Infinity;

  if (!state.settings || !state.settings.autoStepProtocol) {
    const manualIv = (state.settings && state.settings.smokeIntervalMinutes) || 60;
    const { wakeShiftMs } = getSleepThresholdsMs(manualIv);
    for (let i = 0; i < len; i++) {
      const item = history[i];
      if (isQuitPhase && item.timestamp >= quitTs) {
        item.type = "slip";
      } else if (i === 0 || item.timestamp - history[i - 1].timestamp >= wakeShiftMs) {
        item.type = "regular";
      } else {
        item.type =
          item.timestamp - history[i - 1].timestamp < manualIv * 60000 ? "emergency" : "regular";
      }
    }
    return;
  }

  const totalDays = (state.settings && state.settings.prepDurationDays) || 14;
  const oldH = Math.max(4, (state.settings && state.settings.oldHabit) || 20);
  const startQuota = Math.max(4, Math.round(oldH * 0.8));
  const startInterval = Math.max(25, Math.round(960 / startQuota / 5) * 5);
  const endInterval = Math.max(SGR_TARGET_CEILING_MIN, startInterval + 30);

  const calcIntervalForAdv = (adv) => {
    const clamped = Math.max(1, Math.min(totalDays, adv + 1));
    const ratio = totalDays > 1 ? (clamped - 1) / (totalDays - 1) : 1;
    return Math.max(25, Math.round((startInterval + (endInterval - startInterval) * ratio) / 5) * 5);
  };

  const prepHistory = isQuitPhase ? history.filter((s) => s.timestamp < quitTs) : history;
  if (prepHistory.length > 0) {
    const lastPrepTs = prepHistory[prepHistory.length - 1].timestamp;
    const shiftData = analyzeWakeShiftAndWakingHours(prepHistory, lastPrepTs, startInterval);
    const sessions = shiftData.sessions || [];
    const events = sanitizeStepControlEvents(state.stepControlEvents);
    let evIdx = 0;
    let advancedSteps = 0;
    let consecutiveFails = 0;
    let isFrozen = false;
    let graceArmedForNextShift = false;

    for (let sIdx = 0; sIdx < sessions.length; sIdx++) {
      const sess = sessions[sIdx];
      while (evIdx < events.length && events[evIdx].timestamp <= sess.startTs) {
        const act = events[evIdx++].action;
        if (act === "freeze") {
          isFrozen = true;
          graceArmedForNextShift = false;
        } else if (act === "unfreeze" && isFrozen) {
          isFrozen = false;
          graceArmedForNextShift = true;
        }
      }

      const targetIv = calcIntervalForAdv(advancedSteps);
      const { wakeShiftMs } = getSleepThresholdsMs(targetIv);
      const sticks = sess.sticks;

      for (let j = 0; j < sticks.length; j++) {
        const st = sticks[j];
        if (j === 0) {
          st.type = "regular";
        } else {
          const gap = st.timestamp - sticks[j - 1].timestamp;
          st.type = gap >= wakeShiftMs || gap >= targetIv * 60000 ? "regular" : "emergency";
        }
      }

      let isGraceSession = !isFrozen && graceArmedForNextShift;
      let unfrozeDuringThisSession = false;
      while (evIdx < events.length && events[evIdx].timestamp <= sess.endTs) {
        const act = events[evIdx++].action;
        if (act === "freeze") {
          isFrozen = true;
          graceArmedForNextShift = false;
          isGraceSession = false;
          unfrozeDuringThisSession = false;
        } else if (act === "unfreeze" && isFrozen) {
          isFrozen = false;
          graceArmedForNextShift = true;
          unfrozeDuringThisSession = true;
        }
      }

      if (sIdx < sessions.length - 1 && sticks.length > 1) {
        let ev = 0;
        let reg = 0;
        for (let j = 1; j < sticks.length; j++) {
          if (sticks[j].timestamp - sticks[j - 1].timestamp >= wakeShiftMs && !sticks[j].awake) {
            continue;
          }
          ev++;
          if (sticks[j].type === "regular") reg++;
        }
        if (ev > 0) {
          if (reg / ev >= PLATEAU_ADHERENCE_MIN) {
            advancedSteps++;
            consecutiveFails = 0;
            if (isGraceSession) graceArmedForNextShift = false;
          } else if (isFrozen || unfrozeDuringThisSession) {
            consecutiveFails = 0;
          } else if (isGraceSession) {
            advancedSteps = Math.max(0, advancedSteps - 1);
            consecutiveFails = 0;
            graceArmedForNextShift = false;
          } else {
            consecutiveFails++;
            if (consecutiveFails >= 3) {
              advancedSteps = Math.max(0, advancedSteps - 1);
              consecutiveFails = 0;
            }
          }
        }
      }
    }
  }

  if (isQuitPhase) {
    for (let i = 0; i < len; i++) {
      if (history[i].timestamp >= quitTs) {
        history[i].type = "slip";
      }
    }
  }
}

export function predictStickTypeAtTimestamp(state, candidateTs, excludeIndex = -1) {
  const rawTs = Number(candidateTs);
  if (!state || !Number.isFinite(rawTs) || rawTs <= 0) {
    return state && state.phase === "quit" ? "slip" : "regular";
  }
  const history = Array.isArray(state.smokeHistory) ? state.smokeHistory : [];
  const pool = [];
  for (let i = 0; i < history.length; i++) {
    if (i === excludeIndex) continue;
    const s = history[i];
    if (s && Number.isFinite(Number(s.timestamp)) && Number(s.timestamp) > 0) {
      pool.push({
        timestamp: Number(s.timestamp),
        type: s.type || "regular",
        trigger: s.trigger || NO_TRIGGER_KEY,
        ...(s.awake ? { awake: true } : {}),
      });
    }
  }
  let finalTs = Math.floor(rawTs / 1000) * 1000;
  while (pool.some((ev) => ev.timestamp === finalTs)) {
    finalTs += 1000;
  }
  const probe = { timestamp: finalTs, type: "regular", trigger: NO_TRIGGER_KEY };
  pool.push(probe);
  recalculateAllStickTypes({
    ...state,
    smokeHistory: pool,
  });
  return probe.type;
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
  const stepProg = evaluateAdaptiveStepProgression(
    state.smokeHistory,
    anchorTs,
    endRef,
    baseIv,
    state.stepControlEvents,
    state.sleepGate
  );
  const shiftNow = analyzeWakeShiftAndWakingHours(
    state.smokeHistory,
    endRef,
    baseIv,
    state.sleepGate
  );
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
    const decayedFraction = 1 - Math.pow(0.5, cleanMs / NICOTINE_HALF_LIFE_MS);
    plasmaClearPct = Math.max(0, Math.min(99, Math.round(decayedFraction * 100)));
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
      subText: `Без сайта: ${formatMoney(0, currency, false)}`,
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
    subText: `Без сайта: ${formatMoney(withoutAppSpent, currency, false)}`,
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

export function formatCircularThreeHourWindow(startHour) {
  const h = ((Math.floor(Number(startHour) || 0) % 24) + 24) % 24;
  const endH = (h + 3) % 24;
  const endLabel = h === 21 ? "24:00" : `${String(endH).padStart(2, "0")}:00`;
  return `${String(h).padStart(2, "0")}:00–${endLabel}`;
}

export function findCircularPeakThreeHourWindow(buckets) {
  if (!Array.isArray(buckets) || buckets.length < 24) {
    return { bestHour: -1, maxSum: 0 };
  }
  let maxSum = 0;
  let bestHour = -1;
  let bestPrimaryPair = -1;
  for (let h = 0; h < 24; h++) {
    const b0 = Number(buckets[h]) || 0;
    const b1 = Number(buckets[(h + 1) % 24]) || 0;
    const b2 = Number(buckets[(h + 2) % 24]) || 0;
    const sum = b0 + b1 + b2;
    const primaryPair = b0 + b1;
    if (sum > maxSum || (sum === maxSum && sum > 0 && primaryPair > bestPrimaryPair)) {
      maxSum = sum;
      bestHour = h;
      bestPrimaryPair = primaryPair;
    }
  }
  return { bestHour, maxSum };
}

export function computeAdaptiveRedZone(smokeHistory, now) {
  const empty = {
    hasZone: false,
    isActiveNow: false,
    startHour: -1,
    windowLabel: "",
    slipCount: 0,
    sharePct: 0,
  };
  if (!Array.isArray(smokeHistory) || smokeHistory.length === 0) return empty;

  // All-time statistical pool of premature / slip sticks (no artificial 14-day cutoff)
  const allSlips = smokeHistory.filter((s) => s && (s.type === "emergency" || s.type === "slip"));
  if (allSlips.length < 4) return empty;

  const buckets = new Array(24).fill(0);
  for (const s of allSlips) {
    buckets[new Date(s.timestamp).getHours()]++;
  }

  const { bestHour, maxSum } = findCircularPeakThreeHourWindow(buckets);
  if (bestHour < 0 || maxSum < 3) return empty;

  const share = maxSum / allSlips.length;
  if (share < 0.2) return empty;

  const curHour = new Date(now).getHours();
  const isActiveNow =
    curHour === bestHour || curHour === (bestHour + 1) % 24 || curHour === (bestHour + 2) % 24;

  return {
    hasZone: true,
    isActiveNow,
    startHour: bestHour,
    windowLabel: formatCircularThreeHourWindow(bestHour),
    slipCount: maxSum,
    sharePct: Math.round(share * 100),
  };
}

export function syncWakeOpenTracker(state, shiftInfo, now, isPageVisible = true) {
  if (!state || typeof state !== "object") {
    return { changed: false, wasNightPeekReset: false, holdMin: 0 };
  }
  const isWakeSleepState =
    state.phase === "prep" &&
    Array.isArray(state.smokeHistory) &&
    state.smokeHistory.length > 0 &&
    Boolean(shiftInfo && shiftInfo.willNextStickBeWakeUp);

  if (!isWakeSleepState) {
    if (state.wakeTracker !== null) {
      state.wakeTracker = null;
      return { changed: true, wasNightPeekReset: false, holdMin: 0 };
    }
    return { changed: false, wasNightPeekReset: false, holdMin: 0 };
  }

  const lastSmokeTs = state.smokeHistory[state.smokeHistory.length - 1].timestamp;
  const tr = state.wakeTracker;

  if (isPageVisible) {
    if (!tr || tr.forLastSmokeTs !== lastSmokeTs) {
      state.wakeTracker = {
        forLastSmokeTs: lastSmokeTs,
        wakeOpenTs: now,
        lastSeenOpenTs: now,
      };
      return { changed: true, wasNightPeekReset: false, holdMin: 0 };
    }

    if (now - tr.lastSeenOpenTs >= NIGHT_PEEK_RESET_MS) {
      state.wakeTracker = {
        forLastSmokeTs: lastSmokeTs,
        wakeOpenTs: now,
        lastSeenOpenTs: now,
      };
      return { changed: true, wasNightPeekReset: true, holdMin: 0 };
    }

    const shouldPersist = now - tr.lastSeenOpenTs >= 45000;
    if (now > tr.lastSeenOpenTs) {
      tr.lastSeenOpenTs = now;
    }
    const holdMin = Math.max(0, Math.floor((now - tr.wakeOpenTs) / 60000));
    return { changed: shouldPersist, wasNightPeekReset: false, holdMin };
  }

  if (!tr || tr.forLastSmokeTs !== lastSmokeTs || now - tr.lastSeenOpenTs >= NIGHT_PEEK_RESET_MS) {
    return { changed: false, wasNightPeekReset: false, holdMin: 0 };
  }
  const holdMin = Math.max(0, Math.floor((now - tr.wakeOpenTs) / 60000));
  return { changed: false, wasNightPeekReset: false, holdMin };
}

export function consumeWakeDelayOnStick(state, prevLastSmokeTs, stickNowTs) {
  const sleepMin = Math.max(0, Math.round((stickNowTs - prevLastSmokeTs) / 60000));
  let delayMin = 0;
  const tr = state && state.wakeTracker;
  if (
    tr &&
    tr.forLastSmokeTs === prevLastSmokeTs &&
    stickNowTs - tr.lastSeenOpenTs < NIGHT_PEEK_RESET_MS
  ) {
    const rawHoldMs = Math.max(0, stickNowTs - tr.wakeOpenTs);
    if (rawHoldMs >= DIRECT_LOG_GRACE_MS) {
      delayMin = Math.round(rawHoldMs / 60000);
    }
  }
  if (!Array.isArray(state.wakeDelayHistory)) state.wakeDelayHistory = [];
  state.wakeDelayHistory.push({
    timestamp: stickNowTs,
    sleepMin,
    delayMin,
  });
  state.wakeTracker = null;
  return { sleepMin, delayMin };
}

export function summarizeAllTimeWakeDelays(wakeDelayHistory) {
  const list = Array.isArray(wakeDelayHistory) ? wakeDelayHistory : [];
  if (list.length === 0) {
    return {
      count: 0,
      avgMin: 0,
      maxMin: 0,
      goalHits: 0,
      text: "Весь час: 1-й замір · збір статистики витримок",
    };
  }
  let sum = 0;
  let maxMin = 0;
  let goalHits = 0;
  for (const item of list) {
    const d = Math.max(0, Math.round(Number(item && item.delayMin) || 0));
    sum += d;
    if (d > maxMin) maxMin = d;
    if (d >= WAKE_BUFFER_TARGET_MIN) goalHits++;
  }
  const count = list.length;
  const avgMin = Math.round(sum / count);
  return {
    count,
    avgMin,
    maxMin,
    goalHits,
    text: `Весь час: сер. +${avgMin} хв · макс. +${maxMin} хв · 20+ хв: ${goalHits}/${count}`,
  };
}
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
let historyVisibleLimit = 20;
let currentJournalFilter = "all";
let expandedJournalTs = null;

let lastRenderedStage = -1;
let lastRenderedHealth = -1;
let lastRenderedArcPct = -1;
let lastRenderedRingTone = "";
let lastRenderedAura = "";
let lastRenderedQuotaKey = "";
let lastRenderedLadderKey = "";
let expandedDetoxId = null;
let detoxLongExpandedManual = false;
let pendingSwReload = false;

const dom = {};

function persistState(state, bumpTimestamp = true) {
  saveToAllVaults(state, bumpTimestamp);
}

function cacheDom() {
  dom.openVaultModalBtn = document.getElementById("openVaultModalBtn");
  dom.openSettingsButton = document.getElementById("openSettingsButton");

  dom.stepGuideCard = document.querySelector(".step-guide-card");
  dom.stepTitleText = document.getElementById("stepTitleText");
  dom.stepSubText = document.getElementById("stepSubText");
  dom.stepLadderTrack = document.getElementById("stepLadderTrack");
  dom.stepProtectionBanner = document.getElementById("stepProtectionBanner");
  dom.stepProtectionText = document.getElementById("stepProtectionText");
  dom.stepFreezeToggleBtn = document.getElementById("stepFreezeToggleBtn");
  dom.bottomQuitFooter = document.getElementById("bottomQuitFooter");
  dom.launchQuitCta = document.getElementById("launchQuitCta");
  dom.launchQuitCtaLabel = document.getElementById("launchQuitCtaLabel");
  dom.switchPhaseLinkBtn = document.getElementById("switchPhaseLinkBtn");

  dom.appShell = document.getElementById("appShell");
  dom.tabBtns = document.querySelectorAll("[data-tab-target]");
  dom.tabPanels = document.querySelectorAll("[data-tab-panel]");

  dom.chronoModule = document.getElementById("chronoModule");
  dom.chronoCaptionLabel = document.getElementById("chronoCaptionLabel");
  dom.chronoPctBadge = document.getElementById("chronoPctBadge");
  dom.chronoRulerSvg = document.getElementById("chronoRulerSvg");
  dom.chronoRulerWell = dom.chronoRulerSvg
    ? dom.chronoRulerSvg.querySelector(".chrono-ruler-well")
    : null;
  dom.chronoRulerFill = document.getElementById("chronoRulerFill");
  dom.chronoRulerTicks = document.getElementById("chronoRulerTicks");
  dom.chronoRulerLabels = document.getElementById("chronoRulerLabels");
  dom.chronoNeedleGroup = document.getElementById("chronoNeedleGroup");
  dom.smokeLedPip = document.getElementById("smokeLedPip");
  dom.healthValue = document.getElementById("healthValue");
  dom.redZoneBanner = document.getElementById("redZoneBanner");
  dom.redZoneText = document.getElementById("redZoneText");
  dom.wakeMorningBanner = document.getElementById("wakeMorningBanner");
  dom.wakeSleepSummary = document.getElementById("wakeSleepSummary");
  dom.wakeHoldSummary = document.getElementById("wakeHoldSummary");
  dom.wakeStatsSummary = document.getElementById("wakeStatsSummary");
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
  dom.shiftAdherenceTrack = document.getElementById("shiftAdherenceTrack");
  dom.shiftAdherenceFill = document.getElementById("shiftAdherenceFill");
  dom.shiftQuotaBar = document.getElementById("shiftQuotaBar");
  dom.smokedTodayPlanned = document.getElementById("smokedTodayPlanned");

  dom.financialBalanceLabel = document.getElementById("financialBalanceLabel");
  dom.financialBalanceValue = document.getElementById("financialBalanceValue");
  dom.allTimeSavingsSub = document.getElementById("allTimeSavingsSub");
  dom.financialSavedBase = document.getElementById("financialSavedBase");

  dom.detoxOriginBadge = document.getElementById("detoxOriginBadge");
  dom.detoxLongStagesGroup = document.getElementById("detoxLongStagesGroup");
  dom.detoxLongStagesToggle = document.getElementById("detoxLongStagesToggle");
  dom.detoxLongStagesToggleLabel = document.getElementById("detoxLongStagesToggleLabel");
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
  dom.openHeatpaqBtn = document.getElementById("openHeatpaqBtn");
  dom.heatpaqSummaryBox = document.getElementById("heatpaqSummaryBox");
  dom.heatpaqModal = document.getElementById("heatpaqModal");
  dom.closeHeatpaqModalBtn = document.getElementById("closeHeatpaqModalBtn");
  dom.heatpaqQuestionsList = document.getElementById("heatpaqQuestionsList");
  dom.heatpaqProgressText = document.getElementById("heatpaqProgressText");
  dom.heatpaqLiveScoreText = document.getElementById("heatpaqLiveScoreText");
  dom.saveHeatpaqBtn = document.getElementById("saveHeatpaqBtn");
  dom.heatpaqHistoryWrap = document.getElementById("heatpaqHistoryWrap");
  dom.heatpaqHistoryList = document.getElementById("heatpaqHistoryList");

  dom.onboardingModal = document.getElementById("onboardingModal");
  dom.onboardModePrep = document.getElementById("onboardModePrep");
  dom.onboardModeQuit = document.getElementById("onboardModeQuit");
  dom.onboardPrepDurationRow = document.getElementById("onboardPrepDurationRow");
  dom.prepDurBtns = document.querySelectorAll(".prep-dur-btn");
  dom.onboardOldHabit = document.getElementById("onboardOldHabit");
  dom.onboardPackPrice = document.getElementById("onboardPackPrice");
  dom.onboardCurrency = document.getElementById("onboardCurrency");
  dom.onboardStartBtn = document.getElementById("onboardStartBtn");
  dom.onboardHaveCodeBtn = document.getElementById("onboardHaveCodeBtn");

  dom.quitLaunchModal = document.getElementById("quitLaunchModal");
  dom.quitLaunchTitle = document.getElementById("quitLaunchTitle");
  dom.quitLaunchDesc = document.getElementById("quitLaunchDesc");
  dom.quitKeepStreakBtn = document.getElementById("quitKeepStreakBtn");
  dom.quitKeepStreakSub = document.getElementById("quitKeepStreakSub");
  dom.quitFreshNowBtn = document.getElementById("quitFreshNowBtn");
  dom.quitCancelBtn = document.getElementById("quitCancelBtn");

  dom.slipShieldModal = document.getElementById("slipShieldModal");
  dom.slipShieldStreakText = document.getElementById("slipShieldStreakText");
  dom.slipUrgeCountMeta = document.getElementById("slipUrgeCountMeta");
  dom.slipWaveClock = document.getElementById("slipWaveClock");
  dom.slipWaveBar = document.getElementById("slipWaveBar");
  dom.slipStartWaveBtn = document.getElementById("slipStartWaveBtn");
  dom.slipHoldStreakBtn = document.getElementById("slipHoldStreakBtn");
  dom.slipConfirmBtn = document.getElementById("slipConfirmBtn");

  dom.vaultModal = document.getElementById("vaultModal");
  dom.closeVaultModalBtn = document.getElementById("closeVaultModalBtn");
  dom.vaultSticksCountMeta = document.getElementById("vaultSticksCountMeta");
  dom.persistProtectionBadge = document.getElementById("persistProtectionBadge");
  dom.copyRecoveryCodeBtn = document.getElementById("copyRecoveryCodeBtn");
  dom.pasteRecoveryInput = document.getElementById("pasteRecoveryInput");
  dom.restoreFromCodeBtn = document.getElementById("restoreFromCodeBtn");
  dom.vaultSyncMeta = document.getElementById("vaultSyncMeta");

  dom.openHistoryLogBtn = document.getElementById("openHistoryLogBtn");
  dom.openHistoryLogBtnLabel = document.getElementById("openHistoryLogBtnLabel");
  dom.historyLogModal = document.getElementById("historyLogModal");
  dom.closeHistoryLogBtn = document.getElementById("closeHistoryLogBtn");
  dom.toggleAddStickPanelBtn = document.getElementById("toggleAddStickPanelBtn");
  dom.toggleAddStickLabel = document.getElementById("toggleAddStickLabel");
  dom.addStickPanel = document.getElementById("addStickPanel");
  dom.journalFilterBtns = document.querySelectorAll(".journal-filter-btn");
  dom.historyPresetBtns = document.querySelectorAll(".history-preset-btn");
  dom.addStickTimeInput = document.getElementById("addStickTimeInput");
  dom.addStickTriggerSelect = document.getElementById("addStickTriggerSelect");
  dom.addBackdatedStickBtn = document.getElementById("addBackdatedStickBtn");
  dom.historyLogCountMeta = document.getElementById("historyLogCountMeta");
  dom.recentSticksList = document.getElementById("recentSticksList");
  dom.loadMoreHistoryBtn = document.getElementById("loadMoreHistoryBtn");

  dom.settingsModal = document.getElementById("settingsModal");
  dom.closeSettingsButton = document.getElementById("closeSettingsButton");
  dom.saveSettingsButton = document.getElementById("saveSettingsButton");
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

function renderStepLadderSegments(isQuit, prepMeta) {
  if (!dom.stepLadderTrack) return;
  const showLadder =
    !isQuit &&
    Boolean(appData.settings && appData.settings.autoStepProtocol) &&
    prepMeta &&
    prepMeta.totalDays > 1;
  dom.stepLadderTrack.classList.toggle("hidden", !showLadder);
  if (!showLadder) return;

  const total = Math.max(2, prepMeta.totalDays || 14);
  const current = prepMeta.hasFirstStick ? Math.max(1, Math.min(total, prepMeta.prepDay || 1)) : 0;
  const isComplete = Boolean(prepMeta.readyForQuit);
  const key = `${total}:${current}:${isComplete ? 1 : 0}`;
  if (key === lastRenderedLadderKey) return;
  lastRenderedLadderKey = key;

  dom.stepLadderTrack.setAttribute("aria-valuemax", String(total));
  dom.stepLadderTrack.setAttribute("aria-valuenow", String(Math.max(1, current)));
  dom.stepLadderTrack.setAttribute(
    "aria-label",
    `Прогрес сходинок ${Math.max(1, current)} із ${total}`
  );

  const frag = document.createDocumentFragment();
  for (let s = 1; s <= total; s++) {
    const seg = document.createElement("span");
    let cls = "step-ladder-seg";
    if (isComplete || s < current) {
      cls += " is-done";
    } else if (s === current) {
      cls += " is-current";
    }
    seg.className = cls;
    frag.appendChild(seg);
  }
  dom.stepLadderTrack.replaceChildren(frag);
}

function syncDetoxLongStagesVisibility(cleanMs) {
  if (!dom.detoxLongStagesGroup || !dom.detoxLongStagesToggle) return;
  const autoShowAll = appData.phase === "quit" || cleanMs >= 8 * 3600000;
  if (autoShowAll) {
    dom.detoxLongStagesGroup.classList.remove("hidden");
    dom.detoxLongStagesToggle.classList.add("hidden");
    return;
  }
  dom.detoxLongStagesToggle.classList.remove("hidden");
  dom.detoxLongStagesGroup.classList.toggle("hidden", !detoxLongExpandedManual);
  dom.detoxLongStagesToggle.classList.toggle("is-open", detoxLongExpandedManual);
  dom.detoxLongStagesToggle.setAttribute(
    "aria-expanded",
    detoxLongExpandedManual ? "true" : "false"
  );
  if (dom.detoxLongStagesToggleLabel) {
    dom.detoxLongStagesToggleLabel.textContent = detoxLongExpandedManual
      ? "Сховати етапи повної відмови (72 год – 8 тижнів)"
      : "Етапи повної відмови (72 год – 8 тижнів)";
  }
}

function renderShiftQuotaSegments(isQuit, shiftInfo, effectiveDailyLimit, now) {
  if (dom.shiftAdherenceTrack) {
    dom.shiftAdherenceTrack.classList.toggle("hidden", isQuit);
  }
  if (dom.shiftQuotaBar) {
    dom.shiftQuotaBar.classList.toggle("hidden", !isQuit);
  }
  if (!isQuit || !dom.shiftQuotaBar) return;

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
}

// --- 1 Hz Realtime Tick ---
function tickRealtimeUI() {
  const now = getWorldNowMs();
  const isPageVisible = typeof document !== "undefined" ? !document.hidden : true;
  const gateSync = syncSleepGate(
    appData,
    now,
    isPageVisible,
    resolveSleepGateIntervalMin(appData, now)
  );
  const { prepMeta, remainingMs, elapsedMs } = computeCurrentPauseState(appData, now);
  const bio = calculateBioCore(appData, now, prepMeta);
  const cleanOrigin = getCleanOriginTime(appData);
  const shiftInfo = prepMeta.shiftInfo;

  let targetAura = "ready";
  if (appData.phase === "quit") {
    targetAura = "freedom";
  } else if (prepMeta.hasFirstStick && remainingMs > 0) {
    targetAura = "locked";
  }
  if (targetAura !== lastRenderedAura) {
    lastRenderedAura = targetAura;
    document.body.dataset.aura = targetAura;
  }

  const wakeSync = syncWakeOpenTracker(appData, shiftInfo, now, isPageVisible);
  if (gateSync.changed || wakeSync.changed) {
    saveToAllVaults(appData, false);
  }

  const redZone = computeAdaptiveRedZone(appData.smokeHistory, now);
  const showWakeStrip =
    appData.phase === "prep" && prepMeta.hasFirstStick && shiftInfo.willNextStickBeWakeUp;
  const showRedZoneStrip =
    !showWakeStrip &&
    (appData.phase === "quit" || prepMeta.hasFirstStick) &&
    redZone.hasZone &&
    redZone.isActiveNow;

  if (dom.redZoneBanner && dom.redZoneText) {
    dom.redZoneBanner.classList.toggle("hidden", !showRedZoneStrip);
    if (showRedZoneStrip) {
      const nextRedText = `Червона зона зривів (${redZone.windowLabel}) · Приберіть девайс`;
      if (dom.redZoneText.textContent !== nextRedText) {
        dom.redZoneText.textContent = nextRedText;
      }
    }
  }

  if (dom.wakeMorningBanner && dom.wakeSleepSummary && dom.wakeHoldSummary) {
    dom.wakeMorningBanner.classList.toggle("hidden", !showWakeStrip);
    if (showWakeStrip) {
      const sleepMins = Math.floor(bio.cleanMs / 60000);
      const sleepText = `Після сну: ${formatMinutesToReadable(sleepMins)} без стіків`;
      const holdMin = wakeSync.holdMin;
      const achieved = holdMin >= WAKE_BUFFER_TARGET_MIN;
      dom.wakeMorningBanner.classList.toggle("is-achieved", achieved);
      const holdText = achieved
        ? `Ранкова витримка +${holdMin} хв · Ціль +${WAKE_BUFFER_TARGET_MIN} хв виконано`
        : `Ранкова витримка: ${holdMin} хв із ${WAKE_BUFFER_TARGET_MIN} хв · Потягніть перед 1-м стіком`;
      if (dom.wakeSleepSummary.textContent !== sleepText) {
        dom.wakeSleepSummary.textContent = sleepText;
      }
      if (dom.wakeHoldSummary.textContent !== holdText) {
        dom.wakeHoldSummary.textContent = holdText;
      }
      if (dom.wakeStatsSummary) {
        const statsMeta = summarizeAllTimeWakeDelays(appData.wakeDelayHistory);
        if (dom.wakeStatsSummary.textContent !== statsMeta.text) {
          dom.wakeStatsSummary.textContent = statsMeta.text;
        }
      }
    }
  }

  if (appData.phase === "quit") {
    dom.timer.textContent = formatFreedomClockMs(bio.cleanMs);
    dom.timer.classList.remove("is-locked", "is-open");
    dom.timer.classList.add("is-freedom");
    const normPct = Math.min(100, Math.floor((bio.cleanMs / RECEPTOR_NORM_MS) * 100));
    if (dom.chronoCaptionLabel) dom.chronoCaptionLabel.textContent = "ЧАС БЕЗ НІКОТИНУ";
    dom.statusMessage.textContent =
      normPct >= 100 ? "Рецептори в нормі" : `Нейроадаптація: ${normPct}%`;
  } else if (!prepMeta.hasFirstStick) {
    dom.timer.textContent = "00:00";
    dom.timer.classList.remove("is-locked", "is-freedom");
    dom.timer.classList.add("is-open");
    if (dom.chronoCaptionLabel) dom.chronoCaptionLabel.textContent = "ОЧІКУВАННЯ СТАРТУ";
    dom.statusMessage.textContent = `ЦІЛЬ: ${prepMeta.intervalMinutes} хв`;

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
      if (dom.chronoCaptionLabel) dom.chronoCaptionLabel.textContent = "ЗАЛИШОК ПАУЗИ";
      dom.statusMessage.textContent = `ЦІЛЬ: ${prepMeta.intervalMinutes} хв`;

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
        if (dom.chronoCaptionLabel) dom.chronoCaptionLabel.textContent = "ПІСЛЯ СНУ";
        dom.statusMessage.textContent = `Нова зміна · ціль ${prepMeta.intervalMinutes} хв`;
        dom.smokeButtonLabel.textContent = "Перший стік за сьогодні";
      } else {
        if (dom.chronoCaptionLabel) dom.chronoCaptionLabel.textContent = "ПАУЗУ ВИТРИМАНО";
        dom.statusMessage.textContent = `Ціль ${prepMeta.intervalMinutes} хв · час іде в плюс`;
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
  dom.smokeFreeStreak.textContent = formatStreakCardValue(
    cleanOrigin,
    streakMinutes,
    appData.phase
  );
  dom.longestSmokeFreeStreak.textContent = formatHoursToReadable(appData.longestSmokeFreeStreakHours);

  // KPI Card 2: Live Plasma Clearance in Phase 2, or Waking Pause Rhythm in Phase 1
  if (appData.phase === "quit") {
    const receptorPct = Math.min(100, Math.floor((bio.cleanMs / RECEPTOR_NORM_MS) * 100));
    dom.rhythmCardLabel.textContent = "Нікотин із плазми";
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
      prepMeta.intervalMinutes,
      now
    );
    dom.rhythmCardLabel.textContent = "Середня пауза";

    if (rhythm.shiftAvgMin !== null) {
      dom.rhythmCardValue.textContent = `${rhythm.shiftAvgMin} хв`;
      const isGrowingOrHolding =
        rhythm.shiftAvgMin >= prepMeta.intervalMinutes ||
        rhythm.wakingAllTimeAvgMin === null ||
        rhythm.shiftAvgMin >= rhythm.wakingAllTimeAvgMin;
      dom.rhythmCardValue.classList.remove("val-cyan");
      dom.rhythmCardValue.classList.toggle("val-good", isGrowingOrHolding);
      dom.rhythmCardValue.classList.toggle("val-warn", !isGrowingOrHolding);
    } else {
      dom.rhythmCardValue.textContent = `Ціль ${prepMeta.intervalMinutes} хв`;
      dom.rhythmCardValue.classList.remove("val-good", "val-warn");
      dom.rhythmCardValue.classList.add("val-cyan");
    }

    dom.rhythmCardSub.textContent =
      rhythm.allTimeAvgMin !== null
        ? `Весь час: ${formatAllTimePauseValue(rhythm.allTimeAvgMin)}`
        : "Весь час: —";

    if (dom.rhythmTrendBadge) {
      if (rhythm.deltaMin !== null) {
        const badgeText = formatPauseDeltaBadge(rhythm.deltaMin);
        if (rhythm.deltaMin > 0) {
          dom.rhythmTrendBadge.textContent = badgeText;
          dom.rhythmTrendBadge.className = "kpi-trend is-up";
        } else if (rhythm.deltaMin < 0) {
          dom.rhythmTrendBadge.textContent = badgeText;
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

    if (dom.avgPausePeriod) {
      const dTick = new Date(now);
      let liveCutoff = 0;
      if (currentChartPeriod === "week") {
        liveCutoff = new Date(dTick.getFullYear(), dTick.getMonth(), dTick.getDate() - 6).getTime();
      } else if (currentChartPeriod !== "day") {
        const cutoff6m = new Date(dTick.getFullYear(), dTick.getMonth() - 5, 1).getTime();
        const isAllWithin6m =
          appData.smokeHistory.length === 0 || appData.smokeHistory[0].timestamp >= cutoff6m;
        liveCutoff = isAllWithin6m ? 0 : cutoff6m;
      }
      const livePauseAvg =
        liveCutoff === 0
          ? rhythm.allTimeAvgMin
          : computePeriodPauseAvgMin(
              rhythm.allIntervals,
              appData.smokeHistory,
              now,
              liveCutoff,
              prepMeta.intervalMinutes
            );
      const nextAvgText = livePauseAvg !== null ? formatAllTimePauseValue(livePauseAvg) : "—";
      if (dom.avgPausePeriod.textContent !== nextAvgText) {
        dom.avgPausePeriod.textContent = nextAvgText;
      }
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
      appData.phase === "quit" ? "Повна відмова" : `Чисто ${streakMinutes} хв`;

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

  syncDetoxLongStagesVisibility(bio.cleanMs);
  const activeRulerWidth = getActiveChronoSvgWidth();
  renderChronographScaleTicks(appData.phase === "quit", prepMeta.intervalMinutes, activeRulerWidth);

  const ringState = computeLiveRingState(appData, prepMeta, bio, remainingMs, elapsedMs);
  if (
    ringState.ringPct !== lastRenderedArcPct ||
    ringState.ringTone !== lastRenderedRingTone ||
    activeRulerWidth !== lastRenderedChronoWidth
  ) {
    lastRenderedArcPct = ringState.ringPct;
    lastRenderedRingTone = ringState.ringTone;
    lastRenderedChronoWidth = activeRulerWidth;

    const xPos = Math.round((ringState.ringPct / 100) * activeRulerWidth * 10) / 10;
    const isCompleteTone = ringState.ringTone === "emerald";

    if (dom.chronoRulerFill) {
      dom.chronoRulerFill.setAttribute("width", String(xPos));
      dom.chronoRulerFill.classList.toggle("is-emerald", isCompleteTone);
    }
    if (dom.chronoNeedleGroup) {
      dom.chronoNeedleGroup.setAttribute("transform", `translate(${xPos}, 0)`);
    }
    if (dom.chronoPctBadge) {
      dom.chronoPctBadge.textContent = `${Math.round(ringState.ringPct)}%`;
      dom.chronoPctBadge.classList.toggle("is-complete", isCompleteTone);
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
  const isPageVisible = typeof document !== "undefined" ? !document.hidden : true;
  const gateSync = syncSleepGate(
    appData,
    now,
    isPageVisible,
    resolveSleepGateIntervalMin(appData, now)
  );
  if (gateSync.changed) {
    saveToAllVaults(appData, false);
  }
  const prepMeta = getPrepStepMeta(appData, now);
  const isQuit = appData.phase === "quit";
  const shiftInfo = prepMeta.shiftInfo;
  if (typeof document !== "undefined" && document.body) {
    document.body.classList.toggle("is-step-frozen", Boolean(!isQuit && prepMeta.isFrozenNow));
  }

  dom.prepSmokeRow.classList.toggle("hidden", isQuit);
  dom.quitSlipRow.classList.toggle("hidden", !isQuit);
  if (dom.bottomQuitFooter) dom.bottomQuitFooter.classList.toggle("hidden", isQuit);
  dom.launchQuitCta.classList.toggle("hidden", isQuit);
  dom.switchPhaseLinkBtn.classList.toggle("hidden", !isQuit);

  renderStepLadderSegments(isQuit, prepMeta);

  if (isQuit) {
    dom.stepTitleText.textContent = "Повна відмова · 0 стіків";
    dom.stepSubText.textContent = "Рецептори · 6–12 тиж";
    dom.stepSubText.classList.remove("hidden");
    if (dom.stepProtectionBanner) dom.stepProtectionBanner.classList.add("hidden");
  } else {
    dom.stepTitleText.textContent = prepMeta.stepTitle;
    dom.stepSubText.textContent = prepMeta.stepSub;
    dom.stepSubText.classList.toggle("hidden", !prepMeta.stepSub);
    const quitLabelText = prepMeta.readyForQuit ? "Перейти на 0 стіків →" : "Перейти на 0 стіків";
    if (dom.launchQuitCtaLabel) {
      dom.launchQuitCtaLabel.textContent = quitLabelText;
    } else {
      dom.launchQuitCta.textContent = quitLabelText;
    }
    dom.launchQuitCta.classList.toggle("is-pulsing", prepMeta.readyForQuit);

    const currentShiftAdh = computeCurrentShiftAdherence(appData, prepMeta);
    const showProtection = shouldShowStepFreezeControl(appData, prepMeta, currentShiftAdh);
    if (dom.stepProtectionBanner && dom.stepFreezeToggleBtn && dom.stepProtectionText) {
      dom.stepProtectionBanner.classList.toggle("hidden", !showProtection);
      if (showProtection) {
        const copyMeta = buildStepProtectionCopy(prepMeta, currentShiftAdh);
        dom.stepProtectionBanner.classList.toggle("is-frozen", copyMeta.tone === "is-frozen");
        dom.stepProtectionText.textContent = copyMeta.text;
        dom.stepFreezeToggleBtn.textContent = copyMeta.btnLabel;
      }
    }
  }

  tickRealtimeUI();

  const effectiveDailyLimit = isQuit ? 0 : prepMeta.dailyLimit;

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
    dom.smokedTodayValue.classList.remove("val-cyan", "val-warn");
    dom.smokedTodayValue.classList.toggle("val-good", slipsInSession === 0);
    dom.smokedTodayValue.classList.toggle("val-bad", slipsInSession > 0);
    dom.smokedTodayPlanned.textContent =
      slipsInSession === 0 ? "За сесію: 0 стіків" : `Осічок за сесію: ${slipsInSession}`;
  } else {
    const adherence = computeCurrentShiftAdherence(appData, prepMeta);
    dom.smokedTodayLabel.textContent = "Вчасно за зміну";
    dom.smokedTodayValue.textContent = adherence.valueText;
    dom.smokedTodayValue.classList.remove("val-good", "val-warn", "val-bad", "val-cyan");
    dom.smokedTodayValue.classList.add(adherence.tone);
    dom.smokedTodayPlanned.textContent = adherence.subText;
    if (dom.shiftAdherenceFill) {
      dom.shiftAdherenceFill.style.width = `${adherence.fillPct}%`;
      dom.shiftAdherenceFill.classList.toggle(
        "is-pass",
        adherence.hasEvaluated && adherence.passed
      );
      dom.shiftAdherenceFill.classList.toggle(
        "is-warn",
        adherence.hasEvaluated && !adherence.passed
      );
    }
  }

  renderShiftQuotaSegments(isQuit, shiftInfo, effectiveDailyLimit, now);

  const rhythm = analyzeRhythmMetrics(
    appData.smokeHistory,
    shiftInfo,
    appData.settings.oldHabit,
    prepMeta.intervalMinutes,
    now
  );

  const processOrigin = shiftInfo.processStartTs || appData.quitStartTime || now;
  const dNow = new Date(now);
  let periodCutoff = 0;
  let periodTag = "Стіків";

  if (currentChartPeriod === "day") {
    periodCutoff = 0;
    periodTag = "Стіків";
  } else if (currentChartPeriod === "week") {
    periodCutoff = new Date(dNow.getFullYear(), dNow.getMonth(), dNow.getDate() - 6).getTime();
    periodTag = "Стіків (7 дн)";
  } else {
    const cutoff6m = new Date(dNow.getFullYear(), dNow.getMonth() - 5, 1).getTime();
    const isAllWithin6m =
      appData.smokeHistory.length === 0 || appData.smokeHistory[0].timestamp >= cutoff6m;
    periodCutoff = isAllWithin6m ? 0 : cutoff6m;
    periodTag = isAllWithin6m ? "Стіків" : "Стіків (6 міс)";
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

  const periodPauseAvg =
    periodCutoff === 0
      ? rhythm.allTimeAvgMin
      : computePeriodPauseAvgMin(
          rhythm.allIntervals,
          appData.smokeHistory,
          now,
          periodCutoff,
          prepMeta.intervalMinutes
        );
  const periodOnSchedulePct =
    periodEvaluated > 0 ? Math.round((periodRegular / periodEvaluated) * 100) : null;

  if (dom.statsPeriodTag) dom.statsPeriodTag.textContent = periodTag;
  dom.totalSmokesAllTime.textContent = String(periodSticks);
  if (dom.avgPausePeriod) {
    dom.avgPausePeriod.textContent =
      periodPauseAvg !== null ? formatAllTimePauseValue(periodPauseAvg) : "—";
  }
  dom.onScheduleRateVal.textContent =
    periodOnSchedulePct !== null ? `${periodOnSchedulePct}%` : "—";

  const weeklyLimits = [];
  const weeklyTargetIntervals = [];
  if (!isQuit && currentChartPeriod === "week") {
    const annotatedSessions = Array.isArray(shiftInfo.sessions) ? shiftInfo.sessions : [];
    for (let i = 6; i >= 0; i--) {
      const dayStart = new Date(dNow.getFullYear(), dNow.getMonth(), dNow.getDate() - i).getTime();
      const dayEnd = new Date(dNow.getFullYear(), dNow.getMonth(), dNow.getDate() - i + 1).getTime();
      if (dayEnd <= processOrigin) {
        weeklyLimits.push(null);
        weeklyTargetIntervals.push(null);
      } else {
        let matchedSess = null;
        for (let sIdx = annotatedSessions.length - 1; sIdx >= 0; sIdx--) {
          const sess = annotatedSessions[sIdx];
          if (sess.startTs < dayEnd && sess.endTs >= dayStart) {
            matchedSess = sess;
            break;
          }
          if (sess.startTs < dayEnd && !matchedSess) {
            matchedSess = sess;
          }
        }
        if (matchedSess && matchedSess.dailyLimit && matchedSess.targetInterval) {
          weeklyLimits.push(matchedSess.dailyLimit);
          weeklyTargetIntervals.push(matchedSess.targetInterval);
        } else {
          weeklyLimits.push(prepMeta.dailyLimit);
          weeklyTargetIntervals.push(prepMeta.intervalMinutes);
        }
      }
    }
  }

  const chartSeries = renderSmokeChart(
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
  renderInsightsAndTriggers(now, shiftInfo, chartSeries);
}

export const HEATMAP_PALETTE = [
  "#1e6b4b", // 0: 0 стіків у активному вікні — глибокий смарагд
  "#2fb878", // 1: мінімум — чистий смарагдовий (спокійна зона)
  "#5ec962", // 2: дуже низька — свіжий зелений
  "#98d448", // 3: низька — лаймовий
  "#d4d938", // 4: нижче середньої — жовто-лаймовий
  "#f2be24", // 5: помірна — теплий жовто-бурштиновий
  "#f7901e", // 6: підвищена — бурштиново-помаранчевий
  "#f45d22", // 7: висока — червоно-помаранчевий
  "#eb342e", // 8: проблемна зона — сигнальний червоний
  "#ff1f3d", // 9: пік зривів — яскравий кримсон
];

export function computeHeatmapSlotLevels(
  regularCounts = [],
  emergencyCounts = [],
  activeSlotFlags = []
) {
  const len = regularCounts.length;
  if (len === 0) return [];

  const regs = Array.from({ length: len }, (_, i) => Math.max(0, Number(regularCounts[i]) || 0));
  const emgs = Array.from({ length: len }, (_, i) => Math.max(0, Number(emergencyCounts[i]) || 0));
  const totals = regs.map((r, i) => r + emgs[i]);
  const actives = Array.from({ length: len }, (_, i) =>
    activeSlotFlags.length === len ? Boolean(activeSlotFlags[i]) : true
  );

  const hasAnyData = totals.some((t, i) => actives[i] && t > 0);
  if (!hasAnyData) {
    return totals.map((_, i) => (actives[i] ? -1 : -2));
  }

  // Early slips weigh ~3.85x on-schedule sticks so problem hours/days stand out visually
  const scores = regs.map((r, i) => r * 0.35 + emgs[i] * 1.35);
  const activePositiveScores = scores.filter((_, i) => actives[i] && totals[i] > 0);
  const hasZeroActive = totals.some((t, i) => actives[i] && t === 0);
  const minScore = hasZeroActive ? 0 : Math.min(...activePositiveScores);
  const maxScore = Math.max(...activePositiveScores);
  const maxEmergency = Math.max(...emgs.filter((_, i) => actives[i]), 0);
  const maxTotal = Math.max(...totals.filter((_, i) => actives[i]), 0);

  let ceilingLevel = 9;
  if (maxEmergency === 0) {
    ceilingLevel = 5;
  } else if (maxTotal <= 2) {
    ceilingLevel = 7;
  }

  return totals.map((tot, i) => {
    if (!actives[i]) return -2;
    if (tot === 0) return 0;
    if (maxScore <= minScore + 1e-9) {
      if (emgs[i] === 0) return 2;
      return emgs[i] / tot >= 0.4 ? 7 : 4;
    }
    const norm = Math.max(0, Math.min(1, (scores[i] - minScore) / (maxScore - minScore)));
    return Math.min(ceilingLevel, Math.max(1, Math.round(1 + norm * (ceilingLevel - 1))));
  });
}

function renderInsightsAndTriggers(now, shiftInfo, chartSeries = null) {
  let buckets = [];
  let axisLabels = [];
  let fullAxisLabels = [];
  let activeSlotFlags = [];
  let peakText = "Збираємо дані";

  const events = appData.smokeHistory;
  const dNow = new Date(now);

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
  let periodEventsCount = 0;

  for (const ev of events) {
    if (ev.timestamp >= triggerCutoff) {
      periodEventsCount++;
      const k = normalizeTriggerKey(ev.trigger);
      if (k === NO_TRIGGER_KEY) continue;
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
    const displayItems = sorted.map(([k, v]) => ({
      key: k,
      label: getTriggerLabel(k),
      count: v,
    }));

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
      } else if (entry.key === "stress" || entry.key === "habit") {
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
    emptySpan.textContent =
      periodEventsCount > 0 ? "Причини не вказувались" : "З'явиться після записів";
    dom.topTriggerValue.replaceChildren(emptySpan);
  }

  let regBuckets = [];
  let emgBuckets = [];
  if (chartSeries && Array.isArray(chartSeries.regularCounts)) {
    regBuckets = chartSeries.regularCounts.map((r) => Math.max(0, Number(r) || 0));
    emgBuckets = regBuckets.map((_, idx) =>
      Math.max(0, Number(chartSeries.emergencyCounts && chartSeries.emergencyCounts[idx]) || 0)
    );
    buckets = regBuckets.map((r, idx) => r + emgBuckets[idx]);
    axisLabels = chartSeries.labels || [];
    fullAxisLabels = chartSeries.fullLabels || axisLabels;
    activeSlotFlags =
      Array.isArray(chartSeries.activeSlotFlags) && chartSeries.activeSlotFlags.length === buckets.length
        ? chartSeries.activeSlotFlags
        : buckets.map(() => true);
  } else {
    regBuckets = new Array(24).fill(0);
    emgBuckets = new Array(24).fill(0);
    axisLabels = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, "0"));
    fullAxisLabels = axisLabels;
    for (const ev of events) {
      const h = new Date(ev.timestamp).getHours();
      if (ev.type === "emergency") emgBuckets[h]++;
      else regBuckets[h]++;
    }
    buckets = regBuckets.map((r, idx) => r + emgBuckets[idx]);
    activeSlotFlags = buckets.map(() => events.length > 0);
  }

  let hasPeak = false;
  if (currentChartPeriod === "day") {
    dom.insightsTitle.textContent = "Добовий ритм";
    const { bestHour, maxSum } = findCircularPeakThreeHourWindow(buckets);
    if (maxSum > 0 && bestHour >= 0) {
      hasPeak = true;
      peakText = formatCircularThreeHourWindow(bestHour);
    }
  } else if (currentChartPeriod === "week") {
    dom.insightsTitle.textContent = "Ритм за 7 днів";
    const activeCount = activeSlotFlags.filter(Boolean).length;
    const maxVal = Math.max(...buckets, 0);
    if (maxVal > 0 && activeCount >= 2) {
      const bestIdx = buckets.indexOf(maxVal);
      hasPeak = true;
      peakText = `${axisLabels[bestIdx]} (${maxVal} шт)`;
    } else if (maxVal > 0) {
      peakText = "1-й день обліку";
    }
  } else {
    dom.insightsTitle.textContent = "Динаміка за 6 міс";
    const activeCount = activeSlotFlags.filter(Boolean).length;
    const maxVal = Math.max(...buckets, 0);
    if (maxVal > 0 && activeCount >= 2) {
      const bestIdx = buckets.indexOf(maxVal);
      hasPeak = true;
      peakText = `${axisLabels[bestIdx]} (${maxVal} шт)`;
    } else if (maxVal > 0) {
      const onlyIdx = activeSlotFlags.lastIndexOf(true);
      peakText = onlyIdx >= 0 ? `${axisLabels[onlyIdx]} · 1-й місяць` : "Збираємо дані";
    }
  }

  if (dom.peakPrefix) {
    dom.peakPrefix.classList.toggle("hidden", !hasPeak);
  }
  dom.peakHourValue.textContent = peakText;
  dom.peakHourValue.classList.toggle("is-empty", !hasPeak);

  if (dom.openHistoryLogBtnLabel) {
    const totalCount = appData.smokeHistory.length;
    dom.openHistoryLogBtnLabel.textContent =
      totalCount > 0 ? `Відкрити журнал стіків (${totalCount})` : "Відкрити журнал стіків";
  }

  const slotLevels = computeHeatmapSlotLevels(regBuckets, emgBuckets, activeSlotFlags);
  const frag = document.createDocumentFragment();
  for (let i = 0; i < buckets.length; i++) {
    const val = buckets[i];
    const level = slotLevels[i];
    const slotLabel = fullAxisLabels[i] || axisLabels[i] || i;
    const cell = document.createElement("div");
    cell.className = "heatmap-cell";
    if (level === -2) {
      cell.classList.add("is-empty-slot");
      cell.style.backgroundColor = "#0d0e10";
      cell.title = `${slotLabel}: даних ще не було`;
    } else if (level === -1) {
      cell.classList.add("is-empty-slot");
      cell.style.backgroundColor = "#0d0e10";
      cell.title = `${slotLabel}: 0 шт`;
    } else if (level === 0) {
      cell.style.backgroundColor = HEATMAP_PALETTE[0];
      cell.title = `${slotLabel}: 0 шт`;
    } else {
      cell.style.backgroundColor = HEATMAP_PALETTE[level];
      cell.title = `${slotLabel}: ${val} шт (вчасно ${regBuckets[i]} · достроково ${emgBuckets[i]})`;
    }
    frag.appendChild(cell);
  }
  dom.activityHeatmap.replaceChildren(frag);
  dom.activityHeatmap.classList.toggle("is-wide-slots", buckets.length <= 12);

  const rhythmBlock = dom.activityHeatmap.closest(".insights-rhythm-block");
  if (rhythmBlock) {
    rhythmBlock.classList.add("is-fused-hourly");
  }
  renderHeatpaqInsightSummary(now);
}

let heatpaqDraftAnswers = new Array(13).fill(null);

function renderHeatpaqInsightSummary(now = getWorldNowMs()) {
  if (!dom.heatpaqSummaryBox || !dom.openHeatpaqBtn) return;
  const hist = Array.isArray(appData.heatpaqHistory) ? appData.heatpaqHistory : [];
  if (hist.length === 0) {
    dom.openHeatpaqBtn.textContent = "Пройти тест";
    const empty = document.createElement("span");
    empty.className = "trigger-stat-empty";
    empty.textContent = "Клінічна шкала для IQOS/HTP (2025) · 13 питань на 30 секунд";
    dom.heatpaqSummaryBox.replaceChildren(empty);
    return;
  }

  dom.openHeatpaqBtn.textContent = "Оновити бал";
  const latest = hist[hist.length - 1];
  const first = hist[0];
  const prof = analyzeHeatpaqProfile(latest.answers);
  const pct = Math.max(3, Math.round((prof.score / 52) * 100));

  const frag = document.createDocumentFragment();

  const scoreRow = document.createElement("div");
  scoreRow.className = "heatpaq-score-row";

  const mainSpan = document.createElement("span");
  mainSpan.className = "heatpaq-score-main";
  let deltaStr = "";
  if (hist.length >= 2) {
    const diff = prof.score - first.score;
    if (diff < 0) deltaStr = ` · ↓ −${Math.abs(diff)} до старту`;
    else if (diff > 0) deltaStr = ` · ↑ +${diff} до старту`;
    else deltaStr = " · без змін до старту";
  }
  mainSpan.textContent = `${prof.score} / 52${deltaStr}`;

  const bandSpan = document.createElement("span");
  bandSpan.className = `heatpaq-score-band ${prof.bandClass}`;
  bandSpan.textContent = prof.bandLabel;

  scoreRow.append(mainSpan, bandSpan);

  const track = document.createElement("div");
  track.className = "trigger-meter-track";
  const fill = document.createElement("div");
  const toneCls =
    prof.score <= 24 ? "is-scheduled" : prof.score <= 36 ? "is-routine" : "is-impulsive";
  fill.className = `trigger-meter-fill ${toneCls}`;
  fill.style.width = `${pct}%`;
  track.appendChild(fill);

  const note = document.createElement("span");
  note.className = "heatpaq-profile-note";
  note.textContent = `${prof.profileNote} · замір ${formatRecentStickTimeLabel(latest.timestamp, now)}`;

  frag.append(scoreRow, track, note);
  dom.heatpaqSummaryBox.replaceChildren(frag);
}

function updateHeatpaqModalFooterUI() {
  if (!dom.heatpaqProgressText || !dom.heatpaqLiveScoreText || !dom.saveHeatpaqBtn) return;
  let answered = 0;
  let sum = 0;
  for (const v of heatpaqDraftAnswers) {
    if (v !== null && Number.isFinite(v)) {
      answered++;
      sum += v;
    }
  }
  dom.heatpaqProgressText.textContent = `Відповідей: ${answered} із 13`;
  dom.heatpaqLiveScoreText.textContent = `Сума: ${sum} / 52`;
  dom.saveHeatpaqBtn.disabled = answered < 13;
}

function renderHeatpaqModalQuestions() {
  if (!dom.heatpaqQuestionsList) return;
  const frag = document.createDocumentFragment();
  for (let qIdx = 0; qIdx < HEATPAQ_ITEMS.length; qIdx++) {
    const row = document.createElement("div");
    row.className = "heatpaq-q-item";

    const qText = document.createElement("span");
    qText.className = "heatpaq-q-text";
    qText.textContent = `${qIdx + 1}. ${HEATPAQ_ITEMS[qIdx]}`;

    const scaleRow = document.createElement("div");
    scaleRow.className = "heatpaq-scale-row";

    for (let val = 0; val <= 4; val++) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "heatpaq-opt-btn";
      if (heatpaqDraftAnswers[qIdx] === val) btn.classList.add("active");
      btn.textContent = String(val);
      btn.addEventListener("click", () => {
        heatpaqDraftAnswers[qIdx] = val;
        for (const sib of scaleRow.children) {
          sib.classList.toggle("active", sib === btn);
        }
        updateHeatpaqModalFooterUI();
      });
      scaleRow.appendChild(btn);
    }

    row.append(qText, scaleRow);
    frag.appendChild(row);
  }
  dom.heatpaqQuestionsList.replaceChildren(frag);
  updateHeatpaqModalFooterUI();
}

function renderHeatpaqModalHistory() {
  if (!dom.heatpaqHistoryWrap || !dom.heatpaqHistoryList) return;
  const hist = Array.isArray(appData.heatpaqHistory) ? appData.heatpaqHistory : [];
  dom.heatpaqHistoryWrap.classList.toggle("hidden", hist.length === 0);
  if (hist.length === 0) return;

  const now = getWorldNowMs();
  const frag = document.createDocumentFragment();
  for (let i = hist.length - 1; i >= 0; i--) {
    const entry = hist[i];
    const prof = analyzeHeatpaqProfile(entry.answers);
    const row = document.createElement("div");
    row.className = "heatpaq-hist-row";

    const main = document.createElement("div");
    main.className = "heatpaq-hist-info";

    const scoreEl = document.createElement("span");
    scoreEl.className = "heatpaq-hist-score";
    scoreEl.textContent = `${prof.score} / 52 · ${prof.bandLabel}`;

    const sub = document.createElement("span");
    sub.className = "heatpaq-hist-date";
    sub.textContent = formatRecentStickTimeLabel(entry.timestamp, now);
    main.append(scoreEl, sub);

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "heatpaq-hist-del";
    delBtn.textContent = "✕";
    delBtn.setAttribute("aria-label", "Видалити замір");
    delBtn.addEventListener("click", () => {
      appData.heatpaqHistory.splice(i, 1);
      persistState(appData, true);
      renderHeatpaqModalHistory();
      renderHeatpaqInsightSummary();
    });

    row.append(main, delBtn);
    frag.appendChild(row);
  }
  dom.heatpaqHistoryList.replaceChildren(frag);
}

function openHeatpaqModal() {
  if (!dom.heatpaqModal) return;
  const hist = Array.isArray(appData.heatpaqHistory) ? appData.heatpaqHistory : [];
  if (hist.length > 0) {
    heatpaqDraftAnswers = [...hist[hist.length - 1].answers];
  } else {
    heatpaqDraftAnswers = new Array(13).fill(null);
  }
  renderHeatpaqModalQuestions();
  renderHeatpaqModalHistory();
  dom.heatpaqModal.showModal();
}

function handleSaveHeatpaqAssessment() {
  if (heatpaqDraftAnswers.some((v) => v === null || !Number.isFinite(v))) return;
  const prof = analyzeHeatpaqProfile(heatpaqDraftAnswers);
  let now = Math.floor(getWorldNowMs() / 1000) * 1000;
  if (!Array.isArray(appData.heatpaqHistory)) appData.heatpaqHistory = [];
  const last = appData.heatpaqHistory[appData.heatpaqHistory.length - 1];
  if (last && now <= last.timestamp) now = last.timestamp + 1000;

  appData.heatpaqHistory.push({
    timestamp: now,
    score: prof.score,
    answers: prof.answers,
  });

  persistState(appData, true);
  if (dom.heatpaqModal && dom.heatpaqModal.open) dom.heatpaqModal.close();
  renderFullDashboard();
  showStatusToast(
    `Індекс HeaTPAQ: ${prof.score} із 52`,
    `${prof.bandLabel} · медіана курців IQOS: 24/52`
  );
}

function handleToggleStepFreeze() {
  if (appData.phase !== "prep" || !appData.settings.autoStepProtocol) return;
  let now = Math.floor(getWorldNowMs() / 1000) * 1000;
  if (
    appData.lastSmokeTime &&
    now <= appData.lastSmokeTime &&
    appData.lastSmokeTime - now <= 2000
  ) {
    now = appData.lastSmokeTime + 1000;
  }
  if (!Array.isArray(appData.stepControlEvents)) appData.stepControlEvents = [];
  const lastEv = appData.stepControlEvents[appData.stepControlEvents.length - 1];
  if (lastEv && now <= lastEv.timestamp) {
    now = lastEv.timestamp + 1000;
  }

  const prepMeta = getPrepStepMeta(appData, Math.max(now, getWorldNowMs()));
  if (!prepMeta.hasFirstStick || prepMeta.readyForQuit) return;

  const nextAction = prepMeta.isFrozenNow ? "unfreeze" : "freeze";
  appData.stepControlEvents.push({ timestamp: now, action: nextAction });

  persistState(appData, true);
  renderFullDashboard();

  if (nextAction === "freeze") {
    showStatusToast(
      `Мінімум ${prepMeta.intervalMinutes} хв утримується`,
      "Пауза не знизиться при зривах · при ≥60% вчасно росте далі"
    );
  } else {
    showStatusToast(
      `Утримання знято · День-шанс`,
      `Паузу ${prepMeta.intervalMinutes} хв збережено сьогодні й на наступну зміну`
    );
  }
}

// --- Linear Chronograph SVG Scale Renderer & 3-Tab Switcher ---
let lastRenderedChronoScaleKey = "";
let lastRenderedChronoWidth = 0;

function getActiveChronoSvgWidth() {
  if (dom.chronoRulerSvg) {
    const rectW = Math.round(dom.chronoRulerSvg.getBoundingClientRect().width);
    if (rectW >= 200) return rectW;
  }
  return CHRONO_SVG_WIDTH;
}

function renderChronographScaleTicks(isQuit, targetIntervalMin, svgWidth = CHRONO_SVG_WIDTH) {
  if (!dom.chronoRulerTicks || !dom.chronoRulerLabels) return;
  const spec = buildChronographScaleSpec(targetIntervalMin, isQuit, svgWidth);
  const cacheKey = `${spec.key}@${spec.width}`;
  if (cacheKey === lastRenderedChronoScaleKey) return;
  lastRenderedChronoScaleKey = cacheKey;

  if (dom.chronoRulerSvg) {
    dom.chronoRulerSvg.setAttribute("viewBox", `0 0 ${spec.width} 48`);
  }
  if (dom.chronoRulerWell) {
    dom.chronoRulerWell.setAttribute("width", String(spec.width));
  }

  const svgNs = "http://www.w3.org/2000/svg";
  const tickFrag = document.createDocumentFragment();
  for (const t of spec.ticks) {
    const line = document.createElementNS(svgNs, "line");
    line.setAttribute("x1", String(t.x));
    line.setAttribute("x2", String(t.x));
    line.setAttribute("y1", t.isMajor ? "6" : "9");
    line.setAttribute("y2", "12");
    tickFrag.appendChild(line);
  }
  dom.chronoRulerTicks.replaceChildren(tickFrag);

  const lblFrag = document.createDocumentFragment();
  for (const l of spec.labels) {
    const txt = document.createElementNS(svgNs, "text");
    txt.setAttribute("x", String(l.x));
    txt.setAttribute("y", "43");
    txt.setAttribute("text-anchor", l.anchor);
    if (l.isGoal) txt.setAttribute("class", "is-goal-tick");
    txt.textContent = l.text;
    lblFrag.appendChild(txt);
  }
  dom.chronoRulerLabels.replaceChildren(lblFrag);
}

function setActiveTab(tabName = "today") {
  const cleanTab = ["today", "body", "rhythm"].includes(tabName) ? tabName : "today";
  if (dom.appShell) {
    dom.appShell.dataset.activeTab = cleanTab;
  }
  if (dom.tabPanels) {
    dom.tabPanels.forEach((panel) => {
      panel.classList.toggle("is-active", panel.dataset.tabPanel === cleanTab);
    });
  }
  if (dom.tabBtns) {
    dom.tabBtns.forEach((btn) => {
      const active = btn.dataset.tabTarget === cleanTab;
      btn.classList.toggle("is-active", active);
      if (active) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    });
  }
  if (typeof window !== "undefined" && window.innerWidth < 1024) {
    window.scrollTo({ top: 0, behavior: "instant" });
  }
  if (cleanTab === "rhythm") {
    requestAnimationFrame(() => renderFullDashboard());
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

let lastUndoSleepGateSnapshot = null;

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
  syncSleepGate(appData, now, true, resolveSleepGateIntervalMin(appData, now));
  lastUndoSleepGateSnapshot = appData.sleepGate ? { ...appData.sleepGate } : null;

  const prepMetaBefore = getPrepStepMeta(appData, now);
  const prevLastSmokeTime = appData.lastSmokeTime;
  const isFirstEverStick = appData.smokeHistory.length === 0;
  const isWakeUpStick = !isFirstEverStick && prepMetaBefore.shiftInfo.willNextStickBeWakeUp;
  const { wakeShiftMs } = getSleepThresholdsMs(prepMetaBefore.intervalMinutes);
  const isAwakeLongDayPause =
    !isFirstEverStick &&
    !isWakeUpStick &&
    Boolean(prevLastSmokeTime) &&
    now - prevLastSmokeTime >= wakeShiftMs;

  let wakeDelayMin = 0;
  if (isWakeUpStick && prevLastSmokeTime) {
    wakeDelayMin = consumeWakeDelayOnStick(appData, prevLastSmokeTime, now).delayMin;
  }

  appData.onboarded = true;
  if (isFirstEverStick) {
    appData.prepStartDate = now;
    appData.appStartDate = now;
  }
  appData.lastSmokeTime = now;
  const newStickEntry = {
    timestamp: now,
    type,
    trigger: NO_TRIGGER_KEY,
  };
  if (isAwakeLongDayPause) {
    newStickEntry.awake = true;
  }
  appData.smokeHistory.push(newStickEntry);
  appData.sleepGate = {
    forLastSmokeTs: now,
    lastVisibleTs: now,
    maxHiddenGapMs: 0,
    sleepConfirmed: false,
  };
  recalculateAllStickTypes(appData);
  const actualType =
    appData.smokeHistory.length > 0
      ? appData.smokeHistory[appData.smokeHistory.length - 1].type
      : type;

  lastRenderedHealth = -1;
  lastRenderedStage = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  renderFullDashboard();

  let toastTitle = "Стік за графіком записано";
  if (isFirstEverStick) {
    toastTitle = "Відлік запущено · 1-й стік";
  } else if (isWakeUpStick) {
    toastTitle =
      wakeDelayMin >= 2
        ? `З пробудженням · Витримка +${wakeDelayMin} хв`
        : "З пробудженням · Нова зміна";
  } else if (actualType === "emergency") {
    toastTitle = "Достроковий стік записано";
  } else if (actualType === "slip") {
    toastTitle = "Осічку зафіксовано";
  }
  showUndoAndTriggerToast(toastTitle, actualType);
}

function showUndoAndTriggerToast(titleText, stickType = "regular") {
  clearTimeout(undoTimeoutId);
  clearInterval(undoIntervalId);

  const allowedSet = new Set(getAllowedTriggersForType(stickType));
  dom.toastTriggerBtns.forEach((btn) => {
    btn.classList.remove("active");
    btn.classList.toggle("hidden", !allowedSet.has(btn.dataset.trigger));
  });

  let secondsLeft = 25;
  dom.undoToastTitle.textContent = titleText;
  dom.undoTimerText.textContent = `Оберіть причину в 1 дотик · закриється через ${secondsLeft} с`;
  if (dom.undoNotification && !dom.undoNotification.open) {
    dom.undoNotification.showModal();
  }

  undoIntervalId = setInterval(() => {
    secondsLeft--;
    if (secondsLeft <= 0) {
      hideUndoToast();
    } else {
      dom.undoTimerText.textContent = `Оберіть причину в 1 дотик · закриється через ${secondsLeft} с`;
    }
  }, 1000);

  undoTimeoutId = setTimeout(hideUndoToast, 25000);
}

function updateLastEventTrigger(newTrigger) {
  if (!VALID_TRIGGERS.includes(newTrigger)) return;
  if (appData.smokeHistory.length === 0) return;
  const lastStick = appData.smokeHistory[appData.smokeHistory.length - 1];
  if (!isTriggerAllowedForType(newTrigger, lastStick.type)) return;

  lastStick.trigger = newTrigger;
  persistState(appData, true);
  hideUndoToast();
  renderFullDashboard();
  showStatusToast("Причину збережено", getTriggerLabel(newTrigger), "", null, 1800);
}

function handleSaveTriggerModal() {
  if (!dom.undoNotification || !dom.undoNotification.open) return;
  hideUndoToast();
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
  const removed = appData.smokeHistory.pop();
  if (
    removed &&
    Array.isArray(appData.wakeDelayHistory) &&
    appData.wakeDelayHistory.length > 0 &&
    appData.wakeDelayHistory[appData.wakeDelayHistory.length - 1].timestamp === removed.timestamp
  ) {
    appData.wakeDelayHistory.pop();
  }
  appData.deletedSticksCount = (appData.deletedSticksCount || 0) + 1;
  appData.lastSmokeTime =
    appData.smokeHistory.length > 0
      ? appData.smokeHistory[appData.smokeHistory.length - 1].timestamp
      : null;
  if (
    lastUndoSleepGateSnapshot &&
    appData.lastSmokeTime &&
    lastUndoSleepGateSnapshot.forLastSmokeTs === appData.lastSmokeTime
  ) {
    appData.sleepGate = {
      ...lastUndoSleepGateSnapshot,
      lastVisibleTs: Math.max(lastUndoSleepGateSnapshot.lastVisibleTs, getWorldNowMs()),
    };
  } else {
    appData.sleepGate = null;
  }
  lastUndoSleepGateSnapshot = null;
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
  dom.onboardingModal.showModal();
}

function completeOnboarding() {
  const now = getWorldNowMs();
  const oldHabit = Math.max(1, Math.round(Number(dom.onboardOldHabit.value) || 20));
  const packPrice = Math.max(0, Number(dom.onboardPackPrice.value) || 135);
  const currency = ["UAH", "USD", "EUR"].includes(dom.onboardCurrency.value)
    ? dom.onboardCurrency.value
    : "UAH";

  appData.onboarded = true;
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
  recalculateAllStickTypes(appData);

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
  dom.slipShieldStreakText.textContent =
    mins > 0
      ? `Позаду вже ${formatMinutesToReadable(mins)} чистого часу. Гостра біохімічна хвиля тяги спадає сама за 60–90 секунд, якщо не підкидати нікотин.`
      : "Гостра біохімічна хвиля тяги спадає сама за 60–90 секунд, якщо не підкидати нікотин.";
  dom.slipShieldModal.showModal();
}

// --- Clean Progress Recovery Code Modal ---
function isRunningStandalonePwa() {
  return (
    (window.matchMedia &&
      (window.matchMedia("(display-mode: standalone)").matches ||
        window.matchMedia("(display-mode: fullscreen)").matches ||
        window.matchMedia("(display-mode: minimal-ui)").matches)) ||
    window.navigator.standalone === true
  );
}

const APP_BUILD_VERSION = "v7.0.3";

function updateVaultSyncMetaUI() {
  if (dom.vaultSticksCountMeta) {
    const count = Array.isArray(appData.smokeHistory) ? appData.smokeHistory.length : 0;
    dom.vaultSticksCountMeta.textContent = `У пам'яті: ${count} ${getStickPluralForm(count)}`;
  }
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

  updateVaultSyncMetaUI();
  dom.pasteRecoveryInput.value = "";
  dom.vaultModal.showModal();
}

// --- Day-Grouped Sticks Timeline Journal & Backdate Log Modal ---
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

export function formatCompactPauseMin(mins) {
  const m = Math.max(1, Math.round(Number(mins) || 0));
  if (m < 60) return `${m} хв`;
  if (m < 1440) {
    const h = Math.floor(m / 60);
    const rem = m % 60;
    return rem === 0 ? `${h} год` : `${h}г ${String(rem).padStart(2, "0")}хв`;
  }
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  return h === 0 ? `${d} дн` : `${d}д ${h}г`;
}

function formatJournalDayHeading(dateObj, nowMs) {
  const now = new Date(nowMs);
  const sameDay =
    dateObj.getFullYear() === now.getFullYear() &&
    dateObj.getMonth() === now.getMonth() &&
    dateObj.getDate() === now.getDate();
  const shortDate = dateObj
    .toLocaleDateString("uk-UA", { day: "numeric", month: "short" })
    .replace(".", "");
  if (sameDay) return `Сьогодні, ${shortDate}`;

  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const isYest =
    dateObj.getFullYear() === yest.getFullYear() &&
    dateObj.getMonth() === yest.getMonth() &&
    dateObj.getDate() === yest.getDate();
  if (isYest) return `Вчора, ${shortDate}`;

  const wd = dateObj.toLocaleDateString("uk-UA", { weekday: "short" });
  const wdCap = wd.charAt(0).toUpperCase() + wd.slice(1);
  return `${wdCap}, ${shortDate}`;
}

export function buildJournalTimelineEntries(state, filterMode = "all", nowMs = getWorldNowMs()) {
  const history = state && Array.isArray(state.smokeHistory) ? state.smokeHistory : [];
  const totalCount = history.length;
  if (totalCount === 0) {
    return {
      totalCount: 0,
      earlyCount: 0,
      untaggedCount: 0,
      filteredEntries: [],
    };
  }

  const prepMeta = getPrepStepMeta(state, nowMs);
  const { wakeShiftMs } = getSleepThresholdsMs(prepMeta.intervalMinutes);
  const sessions = (prepMeta.shiftInfo && prepMeta.shiftInfo.sessions) || [];
  const sessionStartSet = new Set();
  for (const sess of sessions) {
    if (sess && Array.isArray(sess.sticks) && sess.sticks.length > 0) {
      sessionStartSet.add(sess.sticks[0].timestamp);
    }
  }

  let earlyCount = 0;
  let untaggedCount = 0;
  const dayStatsMap = new Map();
  const pad2 = (v) => String(v).padStart(2, "0");

  for (let i = 0; i < totalCount; i++) {
    const item = history[i];
    const isEarly = item.type === "emergency" || item.type === "slip";
    const normTrig = normalizeTriggerKey(item.trigger);
    const isUntagged = normTrig === NO_TRIGGER_KEY;
    if (isEarly) earlyCount++;
    if (isUntagged) untaggedCount++;

    const d = new Date(item.timestamp);
    const dayKey = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    let dStat = dayStatsMap.get(dayKey);
    if (!dStat) {
      dStat = {
        total: 0,
        evaluated: 0,
        regular: 0,
        heading: formatJournalDayHeading(d, nowMs),
      };
      dayStatsMap.set(dayKey, dStat);
    }
    dStat.total++;
    const gapFromPrevMs = i > 0 ? item.timestamp - history[i - 1].timestamp : 0;
    const isWakeStart =
      i === 0 ||
      (!item.awake && (sessionStartSet.has(item.timestamp) || gapFromPrevMs >= wakeShiftMs));
    if (!isWakeStart) {
      dStat.evaluated++;
      if (!isEarly) dStat.regular++;
    }
  }

  const filteredEntries = [];
  for (let idx = totalCount - 1; idx >= 0; idx--) {
    const item = history[idx];
    const isEarly = item.type === "emergency" || item.type === "slip";
    const normTrig = normalizeTriggerKey(item.trigger);
    const isUntagged = normTrig === NO_TRIGGER_KEY;

    if (filterMode === "early" && !isEarly) continue;
    if (filterMode === "untagged" && !isUntagged) continue;

    const d = new Date(item.timestamp);
    const dayKey = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const dStat = dayStatsMap.get(dayKey);
    const timeHHMM = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

    let dotTone = "is-ok";
    let pauseTone = "is-ok";
    let pauseText = "";

    if (idx === 0) {
      dotTone = "is-wake";
      pauseTone = "is-wake";
      pauseText = "1-й запис";
    } else {
      const gapMs = item.timestamp - history[idx - 1].timestamp;
      const gapMin = Math.max(1, Math.round(gapMs / 60000));
      const isWakeStart =
        !item.awake &&
        (sessionStartSet.has(item.timestamp) || gapMs >= wakeShiftMs) &&
        gapMin >= 240;
      if (isWakeStart) {
        dotTone = "is-wake";
        pauseTone = "is-wake";
        pauseText = `після сну ${formatCompactPauseMin(gapMin)}`;
      } else if (isEarly) {
        dotTone = "is-early";
        pauseTone = "is-early";
        pauseText = `+${formatCompactPauseMin(gapMin)}`;
      } else {
        dotTone = "is-ok";
        pauseTone = "is-ok";
        pauseText = `+${formatCompactPauseMin(gapMin)}`;
      }
    }

    let daySummary = `${dStat.total} шт`;
    if (state.phase !== "quit" && dStat.evaluated > 0) {
      const pct = Math.round((dStat.regular / dStat.evaluated) * 100);
      daySummary = `${dStat.total} шт · вчасно ${pct}%`;
    }

    filteredEntries.push({
      origIdx: idx,
      timestamp: item.timestamp,
      type: item.type,
      trigger: normTrig,
      isUntagged,
      timeHHMM,
      dayKey,
      dayHeading: dStat.heading,
      daySummary,
      dotTone,
      pauseTone,
      pauseText,
    });
  }

  return {
    totalCount,
    earlyCount,
    untaggedCount,
    filteredEntries,
  };
}

export function applyJournalMutationRecalc(state, _affectedIndices = [], nowMs = getWorldNowMs()) {
  recalculateAllStickTypes(state);
  const len = state.smokeHistory.length;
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

function syncAddStickTriggerOptions() {
  if (!dom.addStickTriggerSelect || !dom.addStickTimeInput) return;
  const now = getWorldNowMs();
  const parsedTs = new Date(dom.addStickTimeInput.value).getTime();
  const candidateTs = Number.isFinite(parsedTs) && parsedTs > 0 ? Math.min(parsedTs, now) : now;
  const predictedType = predictStickTypeAtTimestamp(appData, candidateTs, -1);
  const allowed = getAllowedTriggersForType(predictedType);
  const prevVal = normalizeTriggerKey(dom.addStickTriggerSelect.value);

  const frag = document.createDocumentFragment();
  const noneOpt = document.createElement("option");
  noneOpt.value = NO_TRIGGER_KEY;
  noneOpt.textContent = "Без причини";
  frag.appendChild(noneOpt);

  for (const key of allowed) {
    const opt = document.createElement("option");
    opt.value = key;
    opt.textContent = TRIGGER_LABELS[key];
    frag.appendChild(opt);
  }

  dom.addStickTriggerSelect.replaceChildren(frag);
  dom.addStickTriggerSelect.value = isTriggerAllowedForType(prevVal, predictedType)
    ? prevVal
    : NO_TRIGGER_KEY;
}

function setAddStickPanelOpen(open) {
  if (!dom.addStickPanel || !dom.toggleAddStickPanelBtn || !dom.toggleAddStickLabel) return;
  dom.addStickPanel.classList.toggle("hidden", !open);
  dom.toggleAddStickPanelBtn.classList.toggle("is-open", open);
  dom.toggleAddStickPanelBtn.setAttribute("aria-expanded", open ? "true" : "false");
  dom.toggleAddStickLabel.textContent = open
    ? "Сховати додавання стіка"
    : "+ Додати пропущений стік";
  if (open && dom.addStickTimeInput) {
    const now = getWorldNowMs();
    dom.addStickTimeInput.max = toLocalDateTimeInputValue(now);
    dom.addStickTimeInput.value = toLocalDateTimeInputValue(now - 15 * 60000);
    syncAddStickTriggerOptions();
  }
}

function renderRecentSticksList() {
  const now = getWorldNowMs();
  const journal = buildJournalTimelineEntries(appData, currentJournalFilter, now);

  if (dom.historyLogCountMeta) {
    dom.historyLogCountMeta.textContent =
      journal.totalCount > 0 ? `${journal.totalCount} ${getStickPluralForm(journal.totalCount)}` : "";
  }

  if (dom.journalFilterBtns) {
    dom.journalFilterBtns.forEach((btn) => {
      const f = btn.dataset.jfilter || "all";
      btn.classList.toggle("active", f === currentJournalFilter);
      if (f === "all") {
        btn.textContent = journal.totalCount > 0 ? `Усі (${journal.totalCount})` : "Усі";
      } else if (f === "early") {
        btn.textContent = journal.earlyCount > 0 ? `Дострокові (${journal.earlyCount})` : "Дострокові";
      } else if (f === "untagged") {
        btn.textContent =
          journal.untaggedCount > 0 ? `Без причини (${journal.untaggedCount})` : "Без причини";
      }
    });
  }

  const matches = journal.filteredEntries;
  if (matches.length === 0) {
    const empty = document.createElement("span");
    empty.className = "trigger-stat-empty";
    if (journal.totalCount === 0) {
      empty.textContent = "Записів ще немає";
    } else if (currentJournalFilter === "early") {
      empty.textContent = "Дострокових стіків немає — ідеальна витримка";
    } else if (currentJournalFilter === "untagged") {
      empty.textContent = "Усі записи вже мають вказану причину";
    } else {
      empty.textContent = "Записів немає";
    }
    dom.recentSticksList.replaceChildren(empty);
    if (dom.loadMoreHistoryBtn) dom.loadMoreHistoryBtn.classList.add("hidden");
    return;
  }

  const visibleEntries = matches.slice(0, historyVisibleLimit);
  const remainingCount = Math.max(0, matches.length - visibleEntries.length);
  if (dom.loadMoreHistoryBtn) {
    dom.loadMoreHistoryBtn.classList.toggle("hidden", remainingCount <= 0);
    if (remainingCount > 0) {
      dom.loadMoreHistoryBtn.textContent = `Показати ще (${remainingCount} старіших)`;
    }
  }

  const frag = document.createDocumentFragment();
  let currentGroupKey = "";
  let currentGroupEl = null;

  for (const entry of visibleEntries) {
    if (entry.dayKey !== currentGroupKey) {
      currentGroupKey = entry.dayKey;
      currentGroupEl = document.createElement("div");
      currentGroupEl.className = "journal-day-group";

      const head = document.createElement("div");
      head.className = "journal-day-head";

      const titleSpan = document.createElement("span");
      titleSpan.className = "journal-day-title";
      titleSpan.textContent = entry.dayHeading;

      const metaSpan = document.createElement("span");
      metaSpan.className = "journal-day-meta";
      metaSpan.textContent = entry.daySummary;

      head.append(titleSpan, metaSpan);
      currentGroupEl.appendChild(head);
      frag.appendChild(currentGroupEl);
    }

    const origItem = appData.smokeHistory[entry.origIdx];
    const isExpanded = expandedJournalTs === entry.timestamp;

    const entryWrap = document.createElement("div");
    entryWrap.className = `journal-entry${isExpanded ? " is-editing" : ""}`;

    const rowBtn = document.createElement("button");
    rowBtn.type = "button";
    rowBtn.className = "journal-row-btn";
    rowBtn.setAttribute("aria-expanded", isExpanded ? "true" : "false");

    const left = document.createElement("div");
    left.className = "journal-row-left";

    const dot = document.createElement("span");
    dot.className = `journal-dot ${entry.dotTone}`;
    dot.setAttribute("aria-hidden", "true");

    const timeSpan = document.createElement("span");
    timeSpan.className = "journal-time";
    timeSpan.textContent = entry.timeHHMM;

    const motiveSpan = document.createElement("span");
    motiveSpan.className = `journal-motive${entry.isUntagged ? " is-untagged" : ""}`;
    motiveSpan.textContent = entry.isUntagged ? "Без причини" : getTriggerLabel(entry.trigger);

    left.append(dot, timeSpan, motiveSpan);

    const right = document.createElement("div");
    right.className = "journal-row-right";

    const pauseSpan = document.createElement("span");
    pauseSpan.className = `journal-pause ${entry.pauseTone}`;
    pauseSpan.textContent = entry.pauseText;

    const chevron = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    chevron.setAttribute("class", "journal-chevron");
    chevron.setAttribute("width", "14");
    chevron.setAttribute("height", "14");
    chevron.setAttribute("viewBox", "0 0 24 24");
    chevron.setAttribute("fill", "none");
    chevron.setAttribute("stroke", "currentColor");
    chevron.setAttribute("stroke-width", "2.2");
    chevron.setAttribute("stroke-linecap", "round");
    chevron.setAttribute("stroke-linejoin", "round");
    chevron.setAttribute("aria-hidden", "true");
    const poly = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    poly.setAttribute("points", "6 9 12 15 18 9");
    chevron.appendChild(poly);

    right.append(pauseSpan, chevron);
    rowBtn.append(left, right);

    const editor = document.createElement("div");
    editor.className = `journal-inline-editor${isExpanded ? "" : " hidden"}`;

    let currentEditorType = entry.type;
    let selectedTrig = isTriggerAllowedForType(entry.trigger, currentEditorType)
      ? entry.trigger
      : NO_TRIGGER_KEY;
    const chipGrid = document.createElement("div");
    chipGrid.className = "journal-chip-grid";

    const rebuildInlineChips = (forType) => {
      if (!isTriggerAllowedForType(selectedTrig, forType)) {
        selectedTrig = NO_TRIGGER_KEY;
      }
      const opts = [
        ...getAllowedTriggersForType(forType).map((k) => [k, TRIGGER_LABELS[k]]),
        [NO_TRIGGER_KEY, "Без причини"],
      ];
      const chipsFrag = document.createDocumentFragment();
      for (const [tKey, tLabel] of opts) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = `journal-motive-chip${selectedTrig === tKey ? " active" : ""}`;
        chip.textContent = tLabel;
        chip.addEventListener("click", () => {
          selectedTrig = tKey;
          for (const c of chipGrid.children) {
            c.classList.toggle("active", c === chip);
          }
        });
        chipsFrag.appendChild(chip);
      }
      chipGrid.replaceChildren(chipsFrag);
    };
    rebuildInlineChips(currentEditorType);

    const controls = document.createElement("div");
    controls.className = "journal-edit-controls";

    const dtInput = document.createElement("input");
    dtInput.type = "datetime-local";
    dtInput.className = "reason-text-input history-dt-input";
    dtInput.value = toLocalDateTimeInputValue(entry.timestamp);
    dtInput.max = toLocalDateTimeInputValue(getWorldNowMs());
    dtInput.setAttribute("aria-label", "Час запису");

    const syncChipsForEditedTime = () => {
      const curIdx = appData.smokeHistory.indexOf(origItem);
      if (curIdx < 0) return;
      const parsedTs = new Date(dtInput.value).getTime();
      if (!Number.isFinite(parsedTs) || parsedTs <= 0) return;
      const prevMin = Math.floor(origItem.timestamp / 60000) * 60000;
      const nextMin = Math.floor(parsedTs / 60000) * 60000;
      const nextType =
        nextMin === prevMin
          ? origItem.type
          : predictStickTypeAtTimestamp(appData, Math.min(parsedTs, getWorldNowMs()), curIdx);
      if (nextType !== currentEditorType) {
        currentEditorType = nextType;
        rebuildInlineChips(currentEditorType);
      }
    };
    dtInput.addEventListener("input", syncChipsForEditedTime);
    dtInput.addEventListener("change", syncChipsForEditedTime);

    const saveEditBtn = document.createElement("button");
    saveEditBtn.type = "button";
    saveEditBtn.className = "btn-journal-save";
    saveEditBtn.textContent = "Зберегти";

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn-journal-delete";
    delBtn.textContent = "Видалити";

    controls.append(dtInput, saveEditBtn, delBtn);
    editor.append(chipGrid, controls);

    rowBtn.addEventListener("click", () => {
      expandedJournalTs = expandedJournalTs === entry.timestamp ? null : entry.timestamp;
      renderRecentSticksList();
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

      const curIdx = appData.smokeHistory.indexOf(origItem);
      if (curIdx < 0) return;

      const prevMinuteTs = Math.floor(origItem.timestamp / 60000) * 60000;
      const newMinuteTs = Math.floor(parsedTs / 60000) * 60000;
      const timeChanged = newMinuteTs !== prevMinuteTs;

      if (timeChanged) {
        const oldTs = origItem.timestamp;
        let finalTs = Math.floor(parsedTs / 1000) * 1000;
        while (appData.smokeHistory.some((ev, i) => i !== curIdx && ev.timestamp === finalTs)) {
          finalTs += 1000;
        }
        origItem.timestamp = finalTs;
        if (Array.isArray(appData.wakeDelayHistory)) {
          for (const w of appData.wakeDelayHistory) {
            if (w.timestamp === oldTs) w.timestamp = finalTs;
          }
          appData.wakeDelayHistory.sort((a, b) => a.timestamp - b.timestamp);
        }
        applyJournalMutationRecalc(appData, [], getWorldNowMs());
      }
      origItem.trigger = isTriggerAllowedForType(selectedTrig, origItem.type)
        ? normalizeTriggerKey(selectedTrig)
        : NO_TRIGGER_KEY;
      lastRenderedStage = -1;
      lastRenderedHealth = -1;
      lastRenderedArcPct = -1;
      persistState(appData, true);
      renderFullDashboard();
      if (dom.addStickPanel && !dom.addStickPanel.classList.contains("hidden")) {
        syncAddStickTriggerOptions();
      }
      expandedJournalTs = null;
      renderRecentSticksList();
      showStatusToast("Запис оновлено", "Статистику та паузи перераховано");
    });

    delBtn.addEventListener("click", async () => {
      const ok = await askConfirm(
        "Видалити цей запис?",
        `Стік (${formatRecentStickTimeLabel(entry.timestamp, getWorldNowMs())}) буде видалено з журналу.`,
        "Видалити"
      );
      if (!ok) return;
      const curIdx = appData.smokeHistory.indexOf(origItem);
      if (curIdx < 0) return;
      const removedTs = origItem.timestamp;
      appData.smokeHistory.splice(curIdx, 1);
      if (Array.isArray(appData.wakeDelayHistory)) {
        appData.wakeDelayHistory = appData.wakeDelayHistory.filter((w) => w.timestamp !== removedTs);
      }
      appData.deletedSticksCount = (appData.deletedSticksCount || 0) + 1;
      expandedJournalTs = null;
      syncAfterHistoryMutation();
      if (dom.addStickPanel && !dom.addStickPanel.classList.contains("hidden")) {
        syncAddStickTriggerOptions();
      }
      renderRecentSticksList();
      showStatusToast("Запис видалено", "Таймер та графіки оновлено");
    });

    entryWrap.append(rowBtn, editor);
    currentGroupEl.appendChild(entryWrap);
  }

  dom.recentSticksList.replaceChildren(frag);
}

function openHistoryLogModal() {
  historyVisibleLimit = 20;
  currentJournalFilter = "all";
  expandedJournalTs = null;
  setAddStickPanelOpen(false);
  const now = getWorldNowMs();
  dom.addStickTimeInput.max = toLocalDateTimeInputValue(now);
  dom.addStickTimeInput.value = toLocalDateTimeInputValue(now - 15 * 60000);
  dom.addStickTriggerSelect.value = NO_TRIGGER_KEY;
  syncAddStickTriggerOptions();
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

  const rawTrig = normalizeTriggerKey(dom.addStickTriggerSelect.value);
  const newEntry = { timestamp: finalTs, type: "regular", trigger: rawTrig };

  appData.onboarded = true;
  appData.smokeHistory.push(newEntry);
  appData.smokeHistory.sort((a, b) => a.timestamp - b.timestamp);
  const newIdx = appData.smokeHistory.indexOf(newEntry);
  applyJournalMutationRecalc(appData, [newIdx, newIdx + 1], getWorldNowMs());
  if (!isTriggerAllowedForType(newEntry.trigger, newEntry.type)) {
    newEntry.trigger = NO_TRIGGER_KEY;
  }
  lastRenderedStage = -1;
  lastRenderedHealth = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  renderFullDashboard();
  currentJournalFilter = "all";
  expandedJournalTs = null;
  setAddStickPanelOpen(false);
  renderRecentSticksList();
  showStatusToast("Стік додано в журнал", "Таймер та паузи перераховано");
}

async function handleCopyRecoveryCode() {
  const code = await encodeRecoveryString(appData);
  appData.lastExternalBackupAt = getWorldNowMs();
  persistState(appData, false);

  try {
    await navigator.clipboard.writeText(code);
    showStatusToast("Код прогресу скопійовано", `${code.length} симв. · готово до пересилання`);
  } catch {
    dom.pasteRecoveryInput.value = code;
    dom.pasteRecoveryInput.select();
    showStatusToast("Скопіюйте код із поля", "Автокопіювання обмежене браузером");
  }
}

async function handleRestoreFromCode() {
  const raw = dom.pasteRecoveryInput.value.trim();
  if (!raw) {
    showStatusToast("Поле порожнє", "Вставте збережений код IQOS7:...");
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
  recalculateAllStickTypes(appData);
  appData.longestSmokeFreeStreakHours = computeHistoricalLongestStreakHours(
    appData,
    appData.settingsUpdatedAt
  );

  lastRenderedStage = -1;
  lastRenderedHealth = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  closeSettingsModal();
  renderFullDashboard();
  showStatusToast("Збережено", "Курс, стадію легень та інтервали адаптовано без втрати прогресу");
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

  if (dom.pwaInstallBtn) {
    dom.pwaInstallBtn.addEventListener("click", triggerPwaInstall);
  }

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
    dom.heatpaqModal,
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
  dom.onboardStartBtn.addEventListener("click", completeOnboarding);
  if (dom.onboardHaveCodeBtn) {
    dom.onboardHaveCodeBtn.addEventListener("click", () => {
      if (dom.onboardingModal && dom.onboardingModal.open) {
        dom.onboardingModal.close();
      }
      openVaultModal();
      if (dom.pasteRecoveryInput) {
        setTimeout(() => dom.pasteRecoveryInput.focus(), 40);
      }
    });
  }
  if (dom.tabBtns) {
    dom.tabBtns.forEach((btn) => {
      btn.addEventListener("click", () => setActiveTab(btn.dataset.tabTarget));
    });
  }

  dom.launchQuitCta.addEventListener("click", openQuitLaunchModal);
  if (dom.stepFreezeToggleBtn) {
    dom.stepFreezeToggleBtn.addEventListener("click", handleToggleStepFreeze);
  }
  if (dom.openHeatpaqBtn) {
    dom.openHeatpaqBtn.addEventListener("click", openHeatpaqModal);
  }
  if (dom.closeHeatpaqModalBtn) {
    dom.closeHeatpaqModalBtn.addEventListener("click", () => dom.heatpaqModal.close());
  }
  if (dom.heatpaqModal) {
    dom.heatpaqModal.addEventListener("click", (e) => {
      if (e.target === dom.heatpaqModal) dom.heatpaqModal.close();
    });
  }
  if (dom.saveHeatpaqBtn) {
    dom.saveHeatpaqBtn.addEventListener("click", handleSaveHeatpaqAssessment);
  }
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
  if (dom.toggleAddStickPanelBtn) {
    dom.toggleAddStickPanelBtn.addEventListener("click", () => {
      const willOpen = dom.addStickPanel.classList.contains("hidden");
      setAddStickPanelOpen(willOpen);
    });
  }
  if (dom.journalFilterBtns) {
    dom.journalFilterBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        currentJournalFilter = btn.dataset.jfilter || "all";
        historyVisibleLimit = 20;
        expandedJournalTs = null;
        renderRecentSticksList();
      });
    });
  }
  dom.historyPresetBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const offsetMin = Number(btn.dataset.offsetMin) || 15;
      const nowMs = getWorldNowMs();
      const targetTs = nowMs - offsetMin * 60000;
      dom.addStickTimeInput.max = toLocalDateTimeInputValue(nowMs);
      dom.addStickTimeInput.value = toLocalDateTimeInputValue(targetTs);
      syncAddStickTriggerOptions();
    });
  });
  if (dom.addStickTimeInput) {
    dom.addStickTimeInput.addEventListener("input", syncAddStickTriggerOptions);
    dom.addStickTimeInput.addEventListener("change", syncAddStickTriggerOptions);
  }
  dom.addBackdatedStickBtn.addEventListener("click", handleAddBackdatedStick);
  if (dom.loadMoreHistoryBtn) {
    dom.loadMoreHistoryBtn.addEventListener("click", () => {
      historyVisibleLimit += 25;
      renderRecentSticksList();
    });
  }
  dom.copyRecoveryCodeBtn.addEventListener("click", handleCopyRecoveryCode);
  dom.restoreFromCodeBtn.addEventListener("click", handleRestoreFromCode);

  dom.openSettingsButton.addEventListener("click", openSettingsModal);
  dom.closeSettingsButton.addEventListener("click", closeSettingsModal);
  dom.settingsModal.addEventListener("close", () => {
    document.body.style.overflow = "";
  });
  dom.settingsModal.addEventListener("click", (e) => {
    if (e.target === dom.settingsModal) closeSettingsModal();
  });

  dom.saveSettingsButton.addEventListener("click", handleSaveSettings);
  dom.currencySelect.addEventListener("change", updateSettingsMoneyPreviews);
  dom.packPrice.addEventListener("input", updateSettingsMoneyPreviews);
  dom.packSize.addEventListener("input", updateSettingsMoneyPreviews);
  dom.oldHabit.addEventListener("input", updateSettingsMoneyPreviews);
  dom.autoStepProtocolToggle.addEventListener("change", updateSettingsMoneyPreviews);
  dom.desiredDailySticks.addEventListener("input", updateSettingsMoneyPreviews);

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

  if (dom.detoxLongStagesToggle) {
    dom.detoxLongStagesToggle.addEventListener("click", () => {
      detoxLongExpandedManual = !detoxLongExpandedManual;
      const nowToggle = getWorldNowMs();
      const originToggle = getCleanOriginTime(appData);
      const cleanMsToggle = originToggle ? Math.max(0, nowToggle - originToggle) : 0;
      syncDetoxLongStagesVisibility(cleanMsToggle);
    });
  }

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

  const persistVisiblePresenceOnHide = () => {
    const nowHide = getWorldNowMs();
    if (
      appData &&
      appData.sleepGate &&
      Array.isArray(appData.smokeHistory) &&
      appData.smokeHistory.length > 0 &&
      appData.sleepGate.forLastSmokeTs ===
        appData.smokeHistory[appData.smokeHistory.length - 1].timestamp
    ) {
      if (nowHide > appData.sleepGate.lastVisibleTs) {
        appData.sleepGate.lastVisibleTs = nowHide;
      }
      saveToAllVaults(appData, false);
    }
  };

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      persistVisiblePresenceOnHide();
      document.body.classList.add("is-bg-paused");
      stopRealtimeTicker();
    } else {
      wakeRealtimeDashboard();
    }
  });
  window.addEventListener("pagehide", persistVisiblePresenceOnHide);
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
