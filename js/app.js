import {
  getStickPluralForm,
  getTriggerLabel,
  formatHoursToReadable,
  formatMinutesToReadable,
  formatCountdownMs,
  formatFreedomClockMs,
  formatMoney,
} from "./utils.js";
import { renderSmokeChart } from "./charts.js?v=14";
import {
  loadFastSyncState,
  reconcileAsyncVaults,
  saveToAllVaults,
  wipeAllVaults,
  requestPersistentStorageProtection,
  encodeRecoveryString,
  decodeRecoveryInput,
} from "./storage.js?v=14";

// --- Bio-Core 5.1 Evidence-Based Clinical Constants ---
// Grounded in SGR (Cinciripini), ACT (Bricker JAMA Intern Med), HRV 0.1Hz (Lehrer), SPECT nAChR (Cosgrove)
const REGEN_PER_HOUR = 6;
const DAMAGE_REGULAR = 6;
const DAMAGE_EMERGENCY = 12;
const DAMAGE_SLIP = 28;
const URGE_HP_BONUS = 4;
const URGE_BONUS_COOLDOWN_MS = 15 * 60 * 1000;

const PREP_DAYS_TOTAL = 5;
const RECEPTOR_NORM_DAYS = 42; // 6 weeks SPECT/PET beta2*-nAChR normalization onset (Cosgrove et al.)
const RECEPTOR_NORM_MS = RECEPTOR_NORM_DAYS * 86400000;
const ARC_CIRCUMFERENCE = 2 * Math.PI * 102;

export const DETOX_STAGES = [
  { id: "20m", ms: 20 * 60 * 1000 },
  { id: "8h", ms: 8 * 60 * 60 * 1000 },
  { id: "72h", ms: 72 * 60 * 60 * 1000 },
  { id: "5d", ms: 5 * 24 * 60 * 60 * 1000 },
  { id: "21d", ms: 21 * 24 * 60 * 60 * 1000 },
  { id: "42d", ms: 42 * 24 * 60 * 60 * 1000 },
];

const VALID_TRIGGERS = ["stress", "work", "coffee", "meal", "habit"];
const DEFAULT_REASON = "Чиста голова, здорові судини і свобода від девайса";

function detectSmartDefaultTrigger() {
  const h = new Date().getHours();
  if (h >= 6 && h < 10) return "coffee";
  if (h >= 10 && h < 18) return "work";
  if (h >= 22 || h < 6) return "stress";
  return "habit";
}

function getDefaultAppData() {
  const now = Date.now();
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  return {
    onboarded: false,
    phase: "prep",
    prepStartDate: startOfToday.getTime(),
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
      smokeIntervalMinutes: 90,
      desiredDailySticks: 12,
      autoStepProtocol: true,
      liveNotificationWidget: false,
    },
    longestSmokeFreeStreakHours: 0,
    lastExternalBackupAt: 0,
    appStartDate: startOfToday.getTime(),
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
    Number.isFinite(Number(rawSettings.oldHabit)) && Number(rawSettings.oldHabit) >= 0
      ? Math.round(Number(rawSettings.oldHabit))
      : defaults.settings.oldHabit;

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

  const earliestSmoke = history.length > 0 ? history[0].timestamp : null;
  let appStartDate = Number(raw.appStartDate);
  if (!Number.isFinite(appStartDate) || appStartDate <= 0) {
    appStartDate = earliestSmoke || defaults.appStartDate;
  } else if (earliestSmoke && earliestSmoke < appStartDate) {
    appStartDate = earliestSmoke;
  }

  const phase = raw.phase === "quit" ? "quit" : "prep";
  const prepStartDate =
    Number.isFinite(Number(raw.prepStartDate)) && Number(raw.prepStartDate) > 0
      ? Number(raw.prepStartDate)
      : appStartDate;

  const historyLastSmoke = history.length > 0 ? history[history.length - 1].timestamp : null;
  const rawLastSmoke = Number(raw.lastSmokeTime);
  const lastSmokeTime =
    Number.isFinite(rawLastSmoke) && rawLastSmoke > 0
      ? Math.max(rawLastSmoke, historyLastSmoke || 0)
      : historyLastSmoke;

  let quitStartTime = Number(raw.quitStartTime);
  if (phase === "quit") {
    if (!Number.isFinite(quitStartTime) || quitStartTime <= 0) {
      quitStartTime = lastSmokeTime || Date.now();
    }
  } else {
    quitStartTime = Number.isFinite(quitStartTime) && quitStartTime > 0 ? quitStartTime : null;
  }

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

// --- SGR 5-Day Step-Down Schedule (Cinciripini Protocol) ---
function getPrepStepMeta(state, now) {
  const prepDay = Math.max(1, Math.floor(Math.max(0, now - state.prepStartDate) / 86400000) + 1);
  const oldH = Math.max(4, state.settings.oldHabit || 20);

  if (!state.settings.autoStepProtocol) {
    return {
      prepDay,
      intervalMinutes: state.settings.smokeIntervalMinutes,
      dailyLimit: state.settings.desiredDailySticks,
      stepTitle: `Крок 1 з 2 · Ручний таймер (${state.settings.smokeIntervalMinutes} хв)`,
      stepSub: "Куріть лише за таймером і поза робочим столом",
      readyForQuit: prepDay > PREP_DAYS_TOTAL,
    };
  }

  if (prepDay <= 2) {
    return {
      prepDay,
      intervalMinutes: 90,
      dailyLimit: Math.max(4, Math.ceil(oldH * 0.6)),
      stepTitle: `Крок 1 з 2 · День ${prepDay}/5 (пауза 90 хв)`,
      stepSub: "Заборона на IQOS у ліжку й за комп'ютером — тільки за таймером",
      readyForQuit: false,
    };
  }
  if (prepDay <= 4) {
    return {
      prepDay,
      intervalMinutes: 120,
      dailyLimit: Math.max(3, Math.ceil(oldH * 0.4)),
      stepTitle: `Крок 1 з 2 · День ${prepDay}/5 (пауза 120 хв)`,
      stepSub: "Відриваємо стік від кави, їжі та робочих перерв",
      readyForQuit: false,
    };
  }
  return {
    prepDay,
    intervalMinutes: 180,
    dailyLimit: Math.max(2, Math.ceil(oldH * 0.25)),
    stepTitle:
      prepDay === 5
        ? "Крок 1 з 2 · День 5/5 (фінальна пауза 180 хв)"
        : "Підготовку завершено · Час прибрати девайс",
    stepSub:
      prepDay === 5
        ? "Сьогодні останній день зі стіками — завтра повний стоп"
        : "Натисніть «До 0 стіків», щоб запустити повне відновлення",
    readyForQuit: prepDay > PREP_DAYS_TOTAL,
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

// --- Bio-Core 5.1 Health & 42-Day Neuro-Evolution ---
function calculateBioCore(state, now) {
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
  let cursorTs = events.length > 0 ? events[0].ts : now;

  for (const ev of events) {
    const dtHours = Math.max(0, (ev.ts - cursorTs) / 3600000);
    if (dtHours > 0) {
      health = Math.min(100, health + dtHours * REGEN_PER_HOUR);
    }
    if (ev.kind === "smoke") {
      const dmg =
        ev.sub === "slip" ? DAMAGE_SLIP : ev.sub === "emergency" ? DAMAGE_EMERGENCY : DAMAGE_REGULAR;
      health = Math.max(5, health - dmg);
    } else if (ev.kind === "urge") {
      health = Math.min(100, health + URGE_HP_BONUS);
    }
    cursorTs = ev.ts;
  }

  const tailHours = Math.max(0, (now - cursorTs) / 3600000);
  if (tailHours > 0) {
    health = Math.min(100, health + tailHours * REGEN_PER_HOUR);
  }

  const cleanOrigin = getCleanOriginTime(state);
  const cleanMs = cleanOrigin ? Math.max(0, now - cleanOrigin) : 0;

  if (state.phase === "prep") {
    const prepScoreHours = cleanMs / 3600000 + Math.min(12, state.urgeHistory.length * 1.5);
    if (prepScoreHours >= 12) {
      const pct = Math.min(100, Math.round(((prepScoreHours - 12) / 24) * 100));
      return {
        health: Math.round(health),
        stage: 2,
        title: "Саджанець",
        arcPct: pct,
        nextMilestoneText: "Стадії 3–5 відкриються після переходу на 0 стіків",
        cleanMs,
      };
    }
    const pct = Math.min(100, Math.round((prepScoreHours / 12) * 100));
    return {
      health: Math.round(health),
      stage: 1,
      title: "Паросток",
      arcPct: pct,
      nextMilestoneText: "Дотримуйтесь таймера пауз і тренуйте SOS",
      cleanMs,
    };
  }

  // Phase 2: Scientifically aligned 5 stages across 0 -> 3d -> 7d -> 21d -> 42d (6 weeks SPECT receptor recovery)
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
      nextMilestoneText: `Кров чиста від нікотину · Проходимо тижневий пік рецепторів (${formatHoursToReadable(Math.ceil(h7d - cleanHours))})`,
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

// --- Runtime State ---
const initialLoad = loadFastSyncState(sanitizeAppData);
let appData = initialLoad.state;
let isStoragePersisted = false;

let currentChartPeriod = "day";
let currentChartMode = "sticks";
let breatheDurationSec = 60;
let onboardingSelectedMode = "prep";

let tickIntervalId = null;
let undoTimeoutId = null;
let undoIntervalId = null;
let toastTimeoutId = null;
let breatheRafId = null;
let breatheStartMs = 0;
let lastBreathPhase = "";
let lastUndoKind = null; // "smoke" | "urge"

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
    const bio = calculateBioCore(state, now);
    const prepMeta = getPrepStepMeta(state, now);
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const todayTs = startOfToday.getTime();

    let smokedToday = 0;
    for (let i = state.smokeHistory.length - 1; i >= 0; i--) {
      if (state.smokeHistory[i].timestamp >= todayTs) smokedToday++;
      else break;
    }

    const { currency, packPrice, packSize, oldHabit } = state.settings;
    const pricePerStick = packSize > 0 ? packPrice / packSize : 0;
    const daysActive = Math.max(1, (now - state.appStartDate) / 86400000);
    const savedTotal = Math.max(0, (daysActive * oldHabit - state.smokeHistory.length) * pricePerStick);
    const cleanReadable = formatMinutesToReadable(Math.floor(bio.cleanMs / 60000));

    const title =
      state.phase === "quit"
        ? `Без IQOS: ${cleanReadable} · Стадія ${bio.stage}/5`
        : `Сьогодні: ${smokedToday}/${prepMeta.dailyLimit} · Пауза ${prepMeta.intervalMinutes} хв`;
    const body = `Здоров'я ${bio.health}% · Відбито накатів: ${state.urgeHistory.length} · Збережено ${formatMoney(savedTotal, currency, true)}`;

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

  // Clean Step Guide Bar
  dom.stepTitleText = document.getElementById("stepTitleText");
  dom.stepSubText = document.getElementById("stepSubText");
  dom.launchQuitCta = document.getElementById("launchQuitCta");
  dom.switchPhaseLinkBtn = document.getElementById("switchPhaseLinkBtn");

  // Tree & Hero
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

  // Actions
  dom.sosButton = document.getElementById("sosButton");
  dom.urgeWinButton = document.getElementById("urgeWinButton");
  dom.prepSmokeRow = document.getElementById("prepSmokeRow");
  dom.quitSlipRow = document.getElementById("quitSlipRow");
  dom.smokeButton = document.getElementById("smokeButton");
  dom.smokeButtonLabel = document.getElementById("smokeButtonLabel");
  dom.emergencySmokeButton = document.getElementById("emergencySmokeButton");
  dom.quitSlipButton = document.getElementById("quitSlipButton");

  // KPI Grid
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

  // Detox
  dom.detoxOriginBadge = document.getElementById("detoxOriginBadge");
  dom.detoxEls = DETOX_STAGES.map((stage) => ({
    ...stage,
    valEl: document.getElementById(`detoxVal-${stage.id}`),
    barEl: document.getElementById(`detoxBar-${stage.id}`),
  }));

  // Analytics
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

  // Onboarding Wizard Modal
  dom.onboardingModal = document.getElementById("onboardingModal");
  dom.onboardModePrep = document.getElementById("onboardModePrep");
  dom.onboardModeQuit = document.getElementById("onboardModeQuit");
  dom.onboardOldHabit = document.getElementById("onboardOldHabit");
  dom.onboardPackPrice = document.getElementById("onboardPackPrice");
  dom.onboardCurrency = document.getElementById("onboardCurrency");
  dom.onboardReasonInput = document.getElementById("onboardReasonInput");
  dom.reasonPresets = document.querySelectorAll(".reason-preset");
  dom.onboardStartBtn = document.getElementById("onboardStartBtn");

  // Quit Phase Launch Modal
  dom.quitLaunchModal = document.getElementById("quitLaunchModal");
  dom.quitKeepStreakBtn = document.getElementById("quitKeepStreakBtn");
  dom.quitKeepStreakSub = document.getElementById("quitKeepStreakSub");
  dom.quitFreshNowBtn = document.getElementById("quitFreshNowBtn");
  dom.quitCancelBtn = document.getElementById("quitCancelBtn");

  // Slip Friction Shield Modal (ACT + AVE Protection)
  dom.slipShieldModal = document.getElementById("slipShieldModal");
  dom.slipAnchorQuote = document.getElementById("slipAnchorQuote");
  dom.slipShieldStreakText = document.getElementById("slipShieldStreakText");
  dom.slipRescueSosBtn = document.getElementById("slipRescueSosBtn");
  dom.slipConfirmBtn = document.getElementById("slipConfirmBtn");
  dom.slipCancelBtn = document.getElementById("slipCancelBtn");

  // Data Vault & Android Screen Modal
  dom.vaultModal = document.getElementById("vaultModal");
  dom.closeVaultModalBtn = document.getElementById("closeVaultModalBtn");
  dom.persistProtectionBadge = document.getElementById("persistProtectionBadge");
  dom.shareCloudBackupBtn = document.getElementById("shareCloudBackupBtn");
  dom.copyRecoveryCodeBtn = document.getElementById("copyRecoveryCodeBtn");
  dom.pasteRecoveryInput = document.getElementById("pasteRecoveryInput");
  dom.restoreFromCodeBtn = document.getElementById("restoreFromCodeBtn");
  dom.installPwaFromVaultBtn = document.getElementById("installPwaFromVaultBtn");
  dom.liveNotifToggleBtn = document.getElementById("liveNotifToggleBtn");

  // Settings Modal
  dom.settingsModal = document.getElementById("settingsModal");
  dom.closeSettingsButton = document.getElementById("closeSettingsButton");
  dom.saveSettingsButton = document.getElementById("saveSettingsButton");
  dom.personalReasonSetting = document.getElementById("personalReasonSetting");
  dom.currencySelect = document.getElementById("currencySelect");
  dom.packPrice = document.getElementById("packPrice");
  dom.packSize = document.getElementById("packSize");
  dom.oldHabit = document.getElementById("oldHabit");
  dom.oldHabitMoney = document.getElementById("oldHabitMoney");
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

  // Confirm Dialog
  dom.confirmModal = document.getElementById("confirmModal");
  dom.confirmTitle = document.getElementById("confirmTitle");
  dom.modalText = document.getElementById("modalText");
  dom.confirmNo = document.getElementById("confirmNo");
  dom.confirmYes = document.getElementById("confirmYes");

  // SOS Breathing Dialog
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

  // Undo + Optional Quick Trigger Tag Toast
  dom.undoNotification = document.getElementById("undoNotification");
  dom.undoToastTitle = document.getElementById("undoToastTitle");
  dom.undoTimerText = document.getElementById("undoTimerText");
  dom.toastTriggerBtns = document.querySelectorAll(".toast-trig-btn");
  dom.undoActionBtn = document.getElementById("undoActionBtn");

  // Banners & Status Toast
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
  const bio = calculateBioCore(appData, now);
  const prepMeta = getPrepStepMeta(appData, now);
  const cleanOrigin = getCleanOriginTime(appData);

  if (appData.phase === "quit") {
    dom.timer.textContent = formatFreedomClockMs(bio.cleanMs);
    dom.timer.classList.remove("is-locked", "is-open");
    dom.timer.classList.add("is-freedom");
    const normPct = Math.min(100, Math.floor((bio.cleanMs / RECEPTOR_NORM_MS) * 100));
    dom.statusMessage.textContent =
      normPct >= 100
        ? "Рецептори відновлено до рівня некурця"
        : `Чистий час без нікотину · Нейроадаптація: ${normPct}%`;
  } else {
    dom.timer.classList.remove("is-freedom");
    const intervalMs = prepMeta.intervalMinutes * 60 * 1000;
    const elapsedSinceLast = appData.lastSmokeTime ? Math.max(0, now - appData.lastSmokeTime) : intervalMs;
    const remainingMs = intervalMs - elapsedSinceLast;

    if (remainingMs > 0) {
      const formatted = formatCountdownMs(remainingMs);
      dom.timer.textContent = formatted;
      dom.timer.classList.add("is-locked");
      dom.timer.classList.remove("is-open");
      dom.statusMessage.textContent = `Пауза за планом (${prepMeta.intervalMinutes} хв) · Вікно закрите`;
      dom.smokeButton.disabled = true;
      dom.smokeButtonLabel.textContent = `Пауза ще ${formatted}`;
    } else {
      const pauseDuration = appData.lastSmokeTime ? now - appData.lastSmokeTime : 0;
      dom.timer.textContent = pauseDuration > 0 ? formatCountdownMs(pauseDuration) : "00:00";
      dom.timer.classList.remove("is-locked");
      dom.timer.classList.add("is-open");
      dom.statusMessage.textContent =
        pauseDuration > 0
          ? "Пауза витримана · Спробуйте SOS замість стіка"
          : "Готово до старту · Дійте за планом";
      dom.smokeButton.disabled = false;
      dom.smokeButtonLabel.textContent = "Стік за таймером";
    }
  }

  const streakMinutes = Math.floor(bio.cleanMs / 60000);
  const streakHours = Math.floor(streakMinutes / 60);

  if (cleanOrigin && streakHours > appData.longestSmokeFreeStreakHours) {
    appData.longestSmokeFreeStreakHours = streakHours;
    persistState(appData, false);
  }

  dom.smokeFreeStreak.textContent = cleanOrigin ? formatMinutesToReadable(streakMinutes) : "Старт попереду";
  dom.longestSmokeFreeStreak.textContent = formatHoursToReadable(appData.longestSmokeFreeStreakHours);

  if (!cleanOrigin) {
    dom.detoxOriginBadge.textContent = "Очікує відліку";
    for (const item of dom.detoxEls) {
      if (item.valEl.textContent !== "0%") {
        item.valEl.textContent = "0%";
        item.barEl.style.width = "0%";
        item.valEl.classList.remove("is-complete");
        item.barEl.classList.remove("is-complete");
      }
    }
  } else {
    dom.detoxOriginBadge.textContent = appData.phase === "quit" ? "Повна відмова" : "Від останнього стіка";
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

  // Clean Step Guide Bar
  dom.prepSmokeRow.classList.toggle("hidden", isQuit);
  dom.quitSlipRow.classList.toggle("hidden", !isQuit);
  dom.launchQuitCta.classList.toggle("hidden", isQuit);
  dom.switchPhaseLinkBtn.classList.toggle("hidden", !isQuit);

  if (isQuit) {
    dom.stepTitleText.textContent = "Крок 2 з 2 · Повна відмова (0 стіків)";
    dom.stepSubText.textContent = `Ваш якір: «${appData.personalReason}»`;
  } else {
    dom.stepTitleText.textContent = prepMeta.stepTitle;
    dom.stepSubText.textContent = prepMeta.stepSub;
    dom.launchQuitCta.classList.toggle("is-pulsing", prepMeta.readyForQuit);
  }

  tickRealtimeUI();

  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const todayTs = startOfToday.getTime();

  const { currency, packPrice, packSize, oldHabit } = appData.settings;
  const pricePerStick = packSize > 0 ? packPrice / packSize : 0;
  const effectiveDailyLimit = isQuit ? 0 : prepMeta.dailyLimit;

  let smokedTodayCount = 0;
  for (let i = appData.smokeHistory.length - 1; i >= 0; i--) {
    if (appData.smokeHistory[i].timestamp >= todayTs) smokedTodayCount++;
    else break;
  }

  let urgesTodayCount = 0;
  for (let i = appData.urgeHistory.length - 1; i >= 0; i--) {
    if (appData.urgeHistory[i].timestamp >= todayTs) urgesTodayCount++;
    else break;
  }

  const totalUrges = appData.urgeHistory.length;
  const totalSmokes = appData.smokeHistory.length;
  const todayDecisions = smokedTodayCount + urgesTodayCount;
  const todayResiliencePct =
    todayDecisions > 0 ? Math.round((urgesTodayCount / todayDecisions) * 100) : isQuit ? 100 : 0;

  dom.urgesDefeatedValue.textContent = `${urgesTodayCount} сьогодні · ${totalUrges} всього`;
  dom.resilienceSub.textContent =
    todayDecisions > 0
      ? `Стійкість сьогодні: ${todayResiliencePct}%`
      : "Натискайте SOS при кожній хвилі тяги";

  // AVE Protection: in Quit mode, also show % of completely smoke-free days!
  const totalDaysTracked = Math.max(1, Math.ceil((now - appData.appStartDate) / 86400000));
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
    dom.smokedTodayValue.classList.toggle("val-good", smokedTodayCount === 0);
    dom.smokedTodayValue.classList.toggle("val-bad", smokedTodayCount > 0);
    dom.smokedTodayPlanned.textContent =
      smokedTodayCount === 0 ? "Сьогодні: 0 стіків" : `Осічок сьогодні: ${smokedTodayCount}`;
  } else {
    dom.smokedTodayLabel.textContent = "Сьогодні стіків";
    dom.smokedTodayValue.textContent = `${smokedTodayCount} ${getStickPluralForm(smokedTodayCount)}`;
    dom.smokedTodayValue.classList.toggle("val-bad", smokedTodayCount > effectiveDailyLimit);
    dom.smokedTodayValue.classList.toggle("val-good", smokedTodayCount <= effectiveDailyLimit);
    dom.smokedTodayPlanned.textContent = `План на день: до ${effectiveDailyLimit} шт`;
  }

  const savedTodayVsOld = (oldHabit - smokedTodayCount) * pricePerStick;
  const daysActive = Math.max(1, (now - appData.appStartDate) / 86400000);
  const expectedOldHabitSticks = daysActive * oldHabit;
  const savedTotalMoney = (expectedOldHabitSticks - totalSmokes) * pricePerStick;

  dom.financialBalanceLabel.textContent = savedTodayVsOld >= 0 ? "Збережено сьогодні" : "Перевитрата сьогодні";
  dom.financialBalanceValue.textContent = formatMoney(savedTodayVsOld, currency, true);
  dom.financialBalanceValue.classList.toggle("val-good", savedTodayVsOld >= 0);
  dom.financialBalanceValue.classList.toggle("val-bad", savedTodayVsOld < 0);
  dom.allTimeSavingsSub.textContent = `За весь час: ${formatMoney(savedTotalMoney, currency, true)}`;

  dom.totalSmokesAllTime.textContent = String(totalSmokes);
  dom.totalUrgesAllTime.textContent = String(totalUrges);
  dom.avgSmokesPerDay.textContent = (totalSmokes / Math.max(1, totalDaysTracked)).toFixed(1);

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
    appData.appStartDate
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
    let topKey = "habit";
    let topVal = 0;
    for (const [k, v] of Object.entries(triggerCounts)) {
      if (v > topVal) {
        topVal = v;
        topKey = k;
      }
    }
    const pct = Math.round((topVal / triggerTotal) * 100);
    dom.topTriggerValue.textContent = `${getTriggerLabel(topKey)} (${pct}%)`;
  } else {
    dom.topTriggerValue.textContent = "Збираємо дані";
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
  const autoTrigger = detectSmartDefaultTrigger();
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
  showUndoAndTriggerToast("urge", "Накат відбито (+1)", autoTrigger);
}

function handleSmoke(type = "regular") {
  if (navigator.vibrate) {
    navigator.vibrate(type === "regular" ? 35 : [45, 40, 45]);
  }

  const isHeavy = type === "emergency" || type === "slip";
  const shakeClass = isHeavy ? "tree-shake-heavy" : "tree-shake-light";
  dom.treeContainer.classList.add(shakeClass);
  dom.toxicCloud.classList.add("active");
  triggerLeafFall(isHeavy ? 10 : 4, isHeavy ? "var(--crimson)" : "var(--amber)");

  setTimeout(() => {
    dom.treeContainer.classList.remove(shakeClass);
    dom.toxicCloud.classList.remove("active");
  }, 900);

  const now = Date.now();
  const autoTrigger = detectSmartDefaultTrigger();
  appData.onboarded = true;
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
  showUndoAndTriggerToast(
    "smoke",
    type === "slip" ? "Осічку записано · Не беріть другий стік!" : "Стік зафіксовано",
    autoTrigger
  );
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
  dom.undoTimerText.textContent = `Вкажіть тригер або скасуйте (${secondsLeft} с)`;
  dom.undoNotification.classList.add("is-visible");

  undoIntervalId = setInterval(() => {
    secondsLeft--;
    if (secondsLeft <= 0) {
      hideUndoToast();
    } else {
      dom.undoTimerText.textContent = `Вкажіть тригер або скасуйте (${secondsLeft} с)`;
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
      : appData.phase === "quit"
        ? appData.quitStartTime
        : null;

  hideUndoToast();
  lastRenderedStage = -1;
  lastRenderedHealth = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  renderFullDashboard();
  showStatusToast("Останній запис скасовано", "Прогрес та здоров'я відновлено");
}

// --- Onboarding Wizard ---
function openOnboardingWizard() {
  onboardingSelectedMode = appData.phase === "quit" ? "quit" : "prep";
  dom.onboardModePrep.classList.toggle("active", onboardingSelectedMode === "prep");
  dom.onboardModeQuit.classList.toggle("active", onboardingSelectedMode === "quit");
  dom.onboardOldHabit.value = appData.settings.oldHabit || 20;
  dom.onboardPackPrice.value = appData.settings.packPrice || 135;
  dom.onboardCurrency.value = appData.settings.currency || "UAH";
  dom.onboardReasonInput.value = appData.personalReason || DEFAULT_REASON;
  dom.onboardingModal.showModal();
}

function completeOnboarding() {
  const now = Date.now();
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);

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

  if (onboardingSelectedMode === "quit") {
    appData.phase = "quit";
    if (!appData.quitStartTime) {
      appData.quitStartTime = appData.lastSmokeTime || now;
    }
    if (!appData.lastSmokeTime) {
      appData.lastSmokeTime = now;
    }
  } else {
    appData.phase = "prep";
    if (appData.smokeHistory.length === 0) {
      appData.prepStartDate = startOfToday.getTime();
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
  showStatusToast(
    onboardingSelectedMode === "quit" ? "Режим 0 стіків запущено" : "5-денний план стартував",
    "Прогрес автоматично захищено у потрійному сейфі"
  );
}

// --- Phase Transition & ACT Friction Shield ---
function openQuitLaunchModal() {
  if (appData.phase === "quit") return;

  const now = Date.now();
  if (appData.lastSmokeTime && now - appData.lastSmokeTime > 60000) {
    const mins = Math.floor((now - appData.lastSmokeTime) / 60000);
    dom.quitKeepStreakBtn.classList.remove("hidden");
    dom.quitKeepStreakSub.textContent = `Зберегти вже витримані ${formatMinutesToReadable(mins)}`;
  } else {
    dom.quitKeepStreakBtn.classList.add("hidden");
  }

  dom.quitLaunchModal.showModal();
}

function activateQuitPhase(mode = "fresh") {
  const now = Date.now();
  appData.onboarded = true;
  appData.phase = "quit";

  if (mode === "keep" && appData.lastSmokeTime) {
    appData.quitStartTime = appData.lastSmokeTime;
  } else {
    appData.quitStartTime = now;
    appData.lastSmokeTime = now;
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
    "Повернутися до Крок 1 (Таймер)?",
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
      ? `Позаду вже ${formatMinutesToReadable(mins)} чистого часу. Пік нікотинового імпульсу спадає за 60–90 секунд — спостерігайте хвилю і дайте їй пройти.`
      : "Гостра хвиля тяги триває 60–90 секунд. Ввімкніть дихання і дайте імпульсу згаснути.";
  dom.slipShieldModal.showModal();
}

// --- HRV 0.1Hz Resonance Breathing (5s Inhale / 5s Exhale) ---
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
}

function populateSettingsForm() {
  const s = appData.settings;
  dom.personalReasonSetting.value = appData.personalReason || DEFAULT_REASON;
  dom.currencySelect.value = s.currency || "UAH";
  dom.packPrice.value = s.packPrice;
  dom.packSize.value = s.packSize;
  dom.oldHabit.value = s.oldHabit;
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
  appData.onboarded = true;
  appData.personalReason = dom.personalReasonSetting.value.trim().slice(0, 90) || DEFAULT_REASON;
  appData.settings = {
    ...appData.settings,
    currency: ["UAH", "USD", "EUR"].includes(dom.currencySelect.value) ? dom.currencySelect.value : "UAH",
    packPrice: Math.max(0, Number(dom.packPrice.value) || 0),
    packSize: Math.max(1, Math.round(Number(dom.packSize.value) || 20)),
    oldHabit: Math.max(0, Math.round(Number(dom.oldHabit.value) || 0)),
    autoStepProtocol: Boolean(dom.autoStepProtocolToggle.checked),
    desiredDailySticks: Math.max(0, Math.round(Number(dom.desiredDailySticks.value) || 0)),
    smokeIntervalMinutes: Math.max(5, Math.round(Number(dom.smokeIntervalMinutes.value) || 90)),
  };
  appData.settingsUpdatedAt = Date.now();

  persistState(appData, true);
  closeSettingsModal();
  renderFullDashboard();
  showStatusToast("Збережено", "Налаштування плану та якір оновлено");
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
      showStatusToast("Пауза ще триває", "Ввімкніть SOS 60с або зачекайте відкриття вікна");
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
  });
  dom.onboardModeQuit.addEventListener("click", () => {
    onboardingSelectedMode = "quit";
    dom.onboardModeQuit.classList.add("active");
    dom.onboardModePrep.classList.remove("active");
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

  // Reconcile IndexedDB + Cache Storage vaults & request Persistent Storage protection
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
