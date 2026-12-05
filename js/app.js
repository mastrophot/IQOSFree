import {
  getStickPluralForm,
  getUrgePluralForm,
  getTriggerLabel,
  formatHoursToReadable,
  formatMinutesToReadable,
  formatCountdownMs,
  formatFreedomClockMs,
  formatMoney,
} from "./utils.js";
import { renderSmokeChart } from "./charts.js?v=12";

// --- Bio-Core 5.0 Clinical Constants ---
const REGEN_PER_HOUR = 6;
const DAMAGE_REGULAR = 6;
const DAMAGE_EMERGENCY = 12;
const DAMAGE_SLIP = 30;
const URGE_HP_BONUS = 4;
const URGE_BONUS_COOLDOWN_MS = 15 * 60 * 1000;

const PREP_DAYS_TOTAL = 5;
const QUIT_GOAL_DAYS = 14;
const QUIT_GOAL_MS = QUIT_GOAL_DAYS * 86400000;
const ARC_CIRCUMFERENCE = 2 * Math.PI * 102; // r=102 on 220x220 viewBox

const STORAGE_KEY = "iqosfree_data_v5";
const BACKUP_KEY = "iqosfree_data_v5_backup";
const LEGACY_V4_KEY = "iqosfree_data_v4";
const LEGACY_V4_BACKUP = "iqosfree_data_v4_backup";
const LEGACY_KEYS = [
  "iqosfree_data_1:53877466841:web:cde808b8a76596b19740c8",
  "iqosfree_data_quit-smoking-app-default",
];

export const DETOX_STAGES = [
  { id: "20m", ms: 20 * 60 * 1000 },
  { id: "8h", ms: 8 * 60 * 60 * 1000 },
  { id: "24h", ms: 24 * 60 * 60 * 1000 },
  { id: "72h", ms: 72 * 60 * 60 * 1000 },
  { id: "7d", ms: 7 * 24 * 60 * 60 * 1000 },
  { id: "14d", ms: 14 * 24 * 60 * 60 * 1000 },
];

const VALID_TRIGGERS = ["stress", "work", "coffee", "meal", "habit"];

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
    phase: "prep",
    prepStartDate: startOfToday.getTime(),
    quitStartTime: null,
    lastSmokeTime: null,
    smokeHistory: [],
    urgeHistory: [],
    settings: {
      currency: "UAH",
      packPrice: 135,
      packSize: 20,
      oldHabit: 20,
      smokeIntervalMinutes: 90,
      desiredDailySticks: 10,
      autoStepProtocol: true,
      liveNotificationWidget: false,
    },
    longestSmokeFreeStreakHours: 0,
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
    const source = item && ["sos60", "sos180", "manual", "widget"].includes(item.source) ? item.source : "manual";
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

  const longestSmokeFreeStreakHours = Math.max(0, Math.floor(Number(raw.longestSmokeFreeStreakHours) || 0));

  return {
    phase,
    prepStartDate,
    quitStartTime,
    lastSmokeTime,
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
    appStartDate,
    settingsUpdatedAt: Number(raw.settingsUpdatedAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
  };
}

function readJsonKey(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function loadInitialState() {
  const current = readJsonKey(STORAGE_KEY);
  if (current) return sanitizeAppData(current);

  const v4 = readJsonKey(LEGACY_V4_KEY) || readJsonKey(LEGACY_V4_BACKUP);
  if (v4) {
    const migrated = sanitizeAppData(v4);
    persistState(migrated);
    return migrated;
  }

  for (const legacyKey of LEGACY_KEYS) {
    const legacy = readJsonKey(legacyKey) || readJsonKey(`${legacyKey}_backup`);
    if (legacy) {
      const migrated = sanitizeAppData(legacy);
      persistState(migrated);
      return migrated;
    }
  }

  const backup = readJsonKey(BACKUP_KEY);
  if (backup) return sanitizeAppData(backup);

  return getDefaultAppData();
}

function persistState(state, bumpTimestamp = true) {
  if (!state) return;
  if (bumpTimestamp) state.updatedAt = Date.now();
  try {
    const serialized = JSON.stringify(state);
    localStorage.setItem(STORAGE_KEY, serialized);
    if (state.smokeHistory.length > 0 || state.urgeHistory.length > 0 || state.phase === "quit") {
      localStorage.setItem(BACKUP_KEY, serialized);
    }
  } catch (err) {
    console.error("[Storage] Save failed:", err);
  }
  syncNativeAndroidWidget(state);
  maybeUpdateLiveNotificationWidget(state);
}

// --- Protocol Schedule Helpers (5-Day Step-Down + 14-Day Quit) ---
function getPrepStepMeta(state, now) {
  const prepDay = Math.max(1, Math.floor(Math.max(0, now - state.prepStartDate) / 86400000) + 1);
  const oldH = Math.max(4, state.settings.oldHabit || 20);

  if (!state.settings.autoStepProtocol) {
    return {
      prepDay,
      intervalMinutes: state.settings.smokeIntervalMinutes,
      dailyLimit: state.settings.desiredDailySticks,
      ruleHint: `Ручний інтервал ${state.settings.smokeIntervalMinutes} хв · Тільки поза робочим місцем`,
      readyForQuit: prepDay > PREP_DAYS_TOTAL,
    };
  }

  if (prepDay <= 2) {
    return {
      prepDay,
      intervalMinutes: 90,
      dailyLimit: Math.max(4, Math.ceil(oldH * 0.6)),
      ruleHint: "Дні 1–2 · Пауза 90 хв · Жодного стіка в ліжку й за ноутбуком",
      readyForQuit: false,
    };
  }
  if (prepDay <= 4) {
    return {
      prepDay,
      intervalMinutes: 120,
      dailyLimit: Math.max(3, Math.ceil(oldH * 0.4)),
      ruleHint: "Дні 3–4 · Пауза 120 хв · Відриваємо стік від кави та робочих пауз",
      readyForQuit: false,
    };
  }
  return {
    prepDay,
    intervalMinutes: 180,
    dailyLimit: Math.max(2, Math.ceil(oldH * 0.25)),
    ruleHint:
      prepDay === 5
        ? "День 5/5 · Фінальна пауза 180 хв · Завтра перехід у 0 стіків"
        : "Підготовку завершено · Час увімкнути Фазу 2 (Повна відмова)",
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

// --- Bio-Core 5.0 Health & Tree Evolution ---
function calculateBioCore(state, now) {
  const windowCutoff = now - 7 * 86400000;
  let events = [];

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
    // In Phase 1, tree grows up to Stage 2 based on clean intervals & defeated urges in last 72h
    const prepScoreHours = cleanMs / 3600000 + Math.min(12, state.urgeHistory.length * 1.5);
    if (prepScoreHours >= 12) {
      const pct = Math.min(100, Math.round(((prepScoreHours - 12) / 24) * 100));
      return {
        health: Math.round(health),
        stage: 2,
        title: "Саджанець (макс. Фази 1)",
        arcPct: pct,
        nextMilestoneText: "Увімкніть Фазу 2 для Стадій 3–5",
        cleanMs,
      };
    }
    const pct = Math.min(100, Math.round((prepScoreHours / 12) * 100));
    return {
      health: Math.round(health),
      stage: 1,
      title: "Паросток · Злам рефлексів",
      arcPct: pct,
      nextMilestoneText: "Витримуйте паузи до Саджанця",
      cleanMs,
    };
  }

  // Phase 2: Full Quit — direct biological progression over 14 days (336h)
  const cleanHours = cleanMs / 3600000;
  if (cleanHours >= 336) {
    return {
      health: Math.round(health),
      stage: 5,
      title: "Міфічний дуб · Свобода",
      arcPct: 100,
      nextMilestoneText: "Рецептори відновлено до норми некурця",
      cleanMs,
    };
  }
  if (cleanHours >= 168) {
    const pct = Math.min(99, Math.floor(((cleanHours - 168) / 168) * 100));
    return {
      health: Math.round(health),
      stage: 4,
      title: "Могутнє дерево",
      arcPct: pct,
      nextMilestoneText: `До Міфічного дуба: ${formatHoursToReadable(Math.ceil(336 - cleanHours))}`,
      cleanMs,
    };
  }
  if (cleanHours >= 72) {
    const pct = Math.min(99, Math.floor(((cleanHours - 72) / 96) * 100));
    return {
      health: Math.round(health),
      stage: 3,
      title: "Молоде дерево",
      arcPct: pct,
      nextMilestoneText: `Пік ломки позаду · До Стадії 4: ${formatHoursToReadable(Math.ceil(168 - cleanHours))}`,
      cleanMs,
    };
  }
  if (cleanHours >= 24) {
    const pct = Math.min(99, Math.floor(((cleanHours - 24) / 48) * 100));
    return {
      health: Math.round(health),
      stage: 2,
      title: "Саджанець · Вивід нікотину",
      arcPct: pct,
      nextMilestoneText: `До кінця фіз. піку (72 год): ${formatHoursToReadable(Math.ceil(72 - cleanHours))}`,
      cleanMs,
    };
  }

  const pct = Math.min(99, Math.floor((cleanHours / 24) * 100));
  return {
    health: Math.round(health),
    stage: 1,
    title: "Паросток · Перша доба",
    arcPct: pct,
    nextMilestoneText: `До Саджанця (24 год): ${formatHoursToReadable(Math.max(1, Math.ceil(24 - cleanHours)))}`,
    cleanMs,
  };
}

// --- Native Android APK Bridge + Live Notification Widget ---
function buildWidgetSummary(state, now = Date.now()) {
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

  let urgesToday = 0;
  for (let i = state.urgeHistory.length - 1; i >= 0; i--) {
    if (state.urgeHistory[i].timestamp >= todayTs) urgesToday++;
    else break;
  }

  const { currency, packPrice, packSize, oldHabit } = state.settings;
  const pricePerStick = packSize > 0 ? packPrice / packSize : 0;
  const daysActive = Math.max(1, (now - state.appStartDate) / 86400000);
  const savedTotal = Math.max(0, (daysActive * oldHabit - state.smokeHistory.length) * pricePerStick);

  const cleanOrigin = getCleanOriginTime(state);
  const intervalMinutes = state.phase === "quit" ? 0 : prepMeta.intervalMinutes;
  const nextWindowTs =
    state.phase === "prep" && state.lastSmokeTime
      ? state.lastSmokeTime + intervalMinutes * 60000
      : 0;

  return {
    phase: state.phase,
    cleanOriginTs: cleanOrigin || now,
    nextWindowTs,
    stage: bio.stage,
    stageTitle: bio.title,
    health: bio.health,
    arcPct: bio.arcPct,
    smokedToday,
    dailyLimit: state.phase === "quit" ? 0 : prepMeta.dailyLimit,
    urgesToday,
    urgesTotal: state.urgeHistory.length,
    savedFormatted: formatMoney(savedTotal, currency, true),
    cleanReadable: formatMinutesToReadable(Math.floor(bio.cleanMs / 60000)),
    updatedAt: now,
  };
}

function syncNativeAndroidWidget(state) {
  try {
    if (window.AndroidWidgetBridge && typeof window.AndroidWidgetBridge.syncState === "function") {
      const payload = buildWidgetSummary(state, Date.now());
      window.AndroidWidgetBridge.syncState(JSON.stringify(payload));
    }
  } catch (err) {
    console.warn("[AndroidBridge] Sync skipped:", err);
  }
}

let lastNotificationPushTs = 0;

async function maybeUpdateLiveNotificationWidget(state, force = false) {
  if (!state.settings.liveNotificationWidget) return;
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  if (!("serviceWorker" in navigator)) return;

  const now = Date.now();
  if (!force && now - lastNotificationPushTs < 45000) return;
  lastNotificationPushTs = now;

  try {
    const reg = await navigator.serviceWorker.ready;
    const summary = buildWidgetSummary(state, now);
    const title =
      summary.phase === "quit"
        ? `Без IQOS: ${summary.cleanReadable} · Стадія ${summary.stage}/5`
        : `Фаза 1 · Сьогодні: ${summary.smokedToday}/${summary.dailyLimit} · Відбито: ${summary.urgesToday}`;
    const body = `Здоров'я ${summary.health}% · Відбито атак: ${summary.urgesTotal} · Збережено ${summary.savedFormatted}`;

    await reg.showNotification(title, {
      body,
      tag: "iqosfree-live-widget",
      renotify: false,
      silent: true,
      icon: "./assets/icons/icon-192.png",
      badge: "./assets/icons/icon-192.png",
      data: { url: "./" },
    });
  } catch (err) {
    console.warn("[LiveWidget] Notification skipped:", err);
  }
}

async function closeLiveNotificationWidget() {
  if (!("serviceWorker" in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.ready;
    const list = await reg.getNotifications({ tag: "iqosfree-live-widget" });
    for (const n of list) n.close();
  } catch {}
}

// --- Runtime State ---
let appData = loadInitialState();
let selectedTrigger = detectSmartDefaultTrigger();
let currentChartPeriod = "day";
let currentChartMode = "sticks";
let breatheDurationSec = 60;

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

const dom = {};

function cacheDom() {
  dom.storageStatusText = document.getElementById("storageStatusText");
  dom.openWidgetModalBtn = document.getElementById("openWidgetModalBtn");
  dom.openSettingsButton = document.getElementById("openSettingsButton");
  dom.closeSettingsButton = document.getElementById("closeSettingsButton");
  dom.saveSettingsButton = document.getElementById("saveSettingsButton");
  dom.settingsModal = document.getElementById("settingsModal");

  // Phase bar
  dom.phasePrepBtn = document.getElementById("phasePrepBtn");
  dom.phaseQuitBtn = document.getElementById("phaseQuitBtn");
  dom.protocolBannerText = document.getElementById("protocolBannerText");
  dom.launchQuitCta = document.getElementById("launchQuitCta");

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

  // Trigger selector & Action deck
  dom.triggerChips = document.querySelectorAll(".trigger-chip");
  dom.sosButton = document.getElementById("sosButton");
  dom.urgeWinButton = document.getElementById("urgeWinButton");
  dom.prepSmokeRow = document.getElementById("prepSmokeRow");
  dom.quitSlipRow = document.getElementById("quitSlipRow");
  dom.smokeButton = document.getElementById("smokeButton");
  dom.smokeButtonLabel = document.getElementById("smokeButtonLabel");
  dom.smokeButtonSub = document.getElementById("smokeButtonSub");
  dom.emergencySmokeButton = document.getElementById("emergencySmokeButton");
  dom.quitSlipButton = document.getElementById("quitSlipButton");

  // KPI Grid
  dom.smokeFreeStreak = document.getElementById("smokeFreeStreak");
  dom.longestSmokeFreeStreak = document.getElementById("longestSmokeFreeStreak");
  dom.urgesDefeatedValue = document.getElementById("urgesDefeatedValue");
  dom.resilienceSub = document.getElementById("resilienceSub");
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

  // Settings inputs
  dom.currencySelect = document.getElementById("currencySelect");
  dom.packPrice = document.getElementById("packPrice");
  dom.packSize = document.getElementById("packSize");
  dom.oldHabit = document.getElementById("oldHabit");
  dom.oldHabitMoney = document.getElementById("oldHabitMoney");
  dom.autoStepProtocolToggle = document.getElementById("autoStepProtocolToggle");
  dom.desiredDailySticks = document.getElementById("desiredDailySticks");
  dom.desiredDailySticksMoney = document.getElementById("desiredDailySticksMoney");
  dom.smokeIntervalMinutes = document.getElementById("smokeIntervalMinutes");

  dom.exportBackupButton = document.getElementById("exportBackupButton");
  dom.importBackupButton = document.getElementById("importBackupButton");
  dom.importBackupInput = document.getElementById("importBackupInput");
  dom.hardRefreshButton = document.getElementById("hardRefreshButton");
  dom.resetDataButton = document.getElementById("resetDataButton");

  // Quit Phase Launch Modal
  dom.quitLaunchModal = document.getElementById("quitLaunchModal");
  dom.quitKeepStreakBtn = document.getElementById("quitKeepStreakBtn");
  dom.quitKeepStreakSub = document.getElementById("quitKeepStreakSub");
  dom.quitFreshNowBtn = document.getElementById("quitFreshNowBtn");
  dom.quitCancelBtn = document.getElementById("quitCancelBtn");

  // Slip Friction Shield Modal
  dom.slipShieldModal = document.getElementById("slipShieldModal");
  dom.slipShieldStreakText = document.getElementById("slipShieldStreakText");
  dom.slipRescueSosBtn = document.getElementById("slipRescueSosBtn");
  dom.slipConfirmBtn = document.getElementById("slipConfirmBtn");
  dom.slipCancelBtn = document.getElementById("slipCancelBtn");

  // Android Widget Hub Modal
  dom.widgetModal = document.getElementById("widgetModal");
  dom.closeWidgetModalBtn = document.getElementById("closeWidgetModalBtn");
  dom.nativeBridgeStatusBadge = document.getElementById("nativeBridgeStatusBadge");
  dom.downloadApkLink = document.getElementById("downloadApkLink");
  dom.liveNotifToggleBtn = document.getElementById("liveNotifToggleBtn");
  dom.installPwaFromHubBtn = document.getElementById("installPwaFromHubBtn");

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
  dom.breatheCircle = document.getElementById("breatheCircle");
  dom.breatheText = document.getElementById("breatheText");
  dom.breatheTimer = document.getElementById("breatheTimer");
  dom.groundingChips = document.querySelectorAll(".grounding-chip");
  dom.finishBreatheWinBtn = document.getElementById("finishBreatheWinBtn");
  dom.closeBreatheBtn = document.getElementById("closeBreatheBtn");

  // Toasts
  dom.undoNotification = document.getElementById("undoNotification");
  dom.undoToastTitle = document.getElementById("undoToastTitle");
  dom.undoTimerText = document.getElementById("undoTimerText");
  dom.undoActionBtn = document.getElementById("undoActionBtn");

  dom.pwaInstallBanner = document.getElementById("pwaInstallBanner");
  dom.pwaInstallBtn = document.getElementById("pwaInstallBtn");
  dom.pwaDismissBtn = document.getElementById("pwaDismissBtn");

  dom.statusToast = document.getElementById("statusToast");
  dom.statusToastTitle = document.getElementById("statusToastTitle");
  dom.statusToastSub = document.getElementById("statusToastSub");
  dom.statusToastAction = document.getElementById("statusToastAction");
}

// --- Lightweight 1 Hz Realtime Tick ---
function tickRealtimeUI() {
  const now = Date.now();
  const bio = calculateBioCore(appData, now);
  const prepMeta = getPrepStepMeta(appData, now);
  const cleanOrigin = getCleanOriginTime(appData);

  if (appData.phase === "quit") {
    dom.timer.textContent = formatFreedomClockMs(bio.cleanMs);
    dom.timer.classList.remove("is-locked", "is-open");
    dom.timer.classList.add("is-freedom");
    const goalPct = Math.min(100, Math.floor((bio.cleanMs / QUIT_GOAL_MS) * 100));
    dom.statusMessage.textContent =
      goalPct >= 100
        ? "14-денну нейроадаптацію рецепторів завершено"
        : `Чистий час без нікотину · Прогрес 14 діб: ${goalPct}%`;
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
      dom.statusMessage.textContent = `Пауза Фази 1 (${prepMeta.intervalMinutes} хв) · Вікно закрите`;
      dom.smokeButton.disabled = true;
      dom.smokeButtonLabel.textContent = `Закрито · ${formatted}`;
    } else {
      const pauseDuration = appData.lastSmokeTime ? now - appData.lastSmokeTime : 0;
      dom.timer.textContent = pauseDuration > 0 ? formatCountdownMs(pauseDuration) : "00:00";
      dom.timer.classList.remove("is-locked");
      dom.timer.classList.add("is-open");
      dom.statusMessage.textContent =
        pauseDuration > 0
          ? "Інтервал витримано · Спробуйте SOS замість стіка"
          : "Зафіксуйте стік або почніть Повну відмову";
      dom.smokeButton.disabled = false;
      dom.smokeButtonLabel.textContent = "Зафіксувати за графіком";
    }
  }

  // Streak & Record
  const streakMinutes = Math.floor(bio.cleanMs / 60000);
  const streakHours = Math.floor(streakMinutes / 60);

  if (cleanOrigin && streakHours > appData.longestSmokeFreeStreakHours) {
    appData.longestSmokeFreeStreakHours = streakHours;
    persistState(appData, false);
  }

  dom.smokeFreeStreak.textContent = cleanOrigin ? formatMinutesToReadable(streakMinutes) : "Очікує старту";
  dom.longestSmokeFreeStreak.textContent = formatHoursToReadable(appData.longestSmokeFreeStreakHours);

  // 6 Clinical Detox Progress Bars (Honest 0% when not started yet)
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
    dom.detoxOriginBadge.textContent = appData.phase === "quit" ? "Фаза 2 · Активно" : "Від останнього стіка";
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

  // Tree Image, Stage & Circular Progress Ring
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

  // Phase Switcher UI
  dom.phasePrepBtn.classList.toggle("active", !isQuit);
  dom.phaseQuitBtn.classList.toggle("active", isQuit);
  dom.prepSmokeRow.classList.toggle("hidden", isQuit);
  dom.quitSlipRow.classList.toggle("hidden", !isQuit);
  dom.launchQuitCta.classList.toggle("hidden", isQuit);

  if (isQuit) {
    dom.protocolBannerText.textContent =
      "Режим 0 стіків активний · Кожен імпульс перехоплюйте кнопкою SOS або «Відбив накат»";
  } else {
    dom.protocolBannerText.textContent = prepMeta.ruleHint;
    dom.launchQuitCta.classList.toggle("is-pulsing", prepMeta.readyForQuit);
  }

  // Trigger chips state
  dom.triggerChips.forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.trigger === selectedTrigger);
  });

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

  // KPI 2: Defeated Urges & Resilience %
  const totalUrges = appData.urgeHistory.length;
  const totalSmokes = appData.smokeHistory.length;
  const todayDecisions = smokedTodayCount + urgesTodayCount;
  const todayResiliencePct =
    todayDecisions > 0 ? Math.round((urgesTodayCount / todayDecisions) * 100) : isQuit ? 100 : 0;

  dom.urgesDefeatedValue.textContent = `${urgesTodayCount} сьогодні · ${totalUrges} всього`;
  dom.resilienceSub.textContent =
    todayDecisions > 0
      ? `Індекс стійкості сьогодні: ${todayResiliencePct}%`
      : "Тисніть SOS або «Відбив накат» при тязі";

  // KPI 3: Today Sticks vs Limit
  dom.smokedTodayValue.textContent = `${smokedTodayCount} ${getStickPluralForm(smokedTodayCount)}`;
  dom.smokedTodayValue.classList.toggle("val-bad", smokedTodayCount > effectiveDailyLimit);
  dom.smokedTodayValue.classList.toggle("val-good", smokedTodayCount <= effectiveDailyLimit);
  dom.smokedTodayPlanned.textContent = isQuit
    ? "Ціль Фази 2: 0 стіків на добу"
    : `Ліміт дня ${Math.min(prepMeta.prepDay, PREP_DAYS_TOTAL)}/${PREP_DAYS_TOTAL}: ${effectiveDailyLimit} шт`;

  // KPI 4: Savings & Daily Financial Effect
  const savedTodayVsOld = (oldHabit - smokedTodayCount) * pricePerStick;
  const daysActive = Math.max(1, (now - appData.appStartDate) / 86400000);
  const expectedOldHabitSticks = daysActive * oldHabit;
  const savedTotalMoney = (expectedOldHabitSticks - totalSmokes) * pricePerStick;

  dom.financialBalanceLabel.textContent = savedTodayVsOld >= 0 ? "Збережено сьогодні" : "Перевитрата сьогодні";
  dom.financialBalanceValue.textContent = formatMoney(savedTodayVsOld, currency, true);
  dom.financialBalanceValue.classList.toggle("val-good", savedTodayVsOld >= 0);
  dom.financialBalanceValue.classList.toggle("val-bad", savedTodayVsOld < 0);
  dom.allTimeSavingsSub.textContent = `Усього збережено: ${formatMoney(savedTotalMoney, currency, true)}`;

  // Global Analytics Summary
  dom.totalSmokesAllTime.textContent = String(totalSmokes);
  dom.totalUrgesAllTime.textContent = String(totalUrges);
  dom.avgSmokesPerDay.textContent = (totalSmokes / daysActive).toFixed(1);

  const isNativeApk = Boolean(window.AndroidWidgetBridge);
  dom.storageStatusText.textContent = isNativeApk
    ? "Android APK · Віджет синхронізовано"
    : appData.settings.liveNotificationWidget
      ? "PWA офлайн · Живий статус активний"
      : "Автономне сховище · 100% офлайн";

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
  let peakText = "Немає даних";

  const combinedEvents = [
    ...appData.smokeHistory.map((s) => ({ timestamp: s.timestamp, trigger: s.trigger })),
    ...appData.urgeHistory.map((u) => ({ timestamp: u.timestamp, trigger: u.trigger })),
  ];

  // Top Trigger Calculation (last 30 days)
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
    dom.topTriggerValue.textContent = "Визначається...";
  }

  if (currentChartPeriod === "day") {
    dom.insightsTitle.textContent = "Пікове вікно тяги (30 дн)";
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
    dom.insightsTitle.textContent = "Піковий день тижня";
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

// --- Actions: Defeat Urge, Smoke, Phase Transition & Friction Shield ---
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
  appData.urgeHistory.push({
    timestamp: now,
    source,
    trigger: selectedTrigger,
  });

  lastRenderedHealth = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  renderFullDashboard();
  showUndoToast("urge", "Накат відбито · Перемогу записано");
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
  appData.lastSmokeTime = now;
  if (appData.phase === "quit") {
    appData.quitStartTime = now;
  }
  appData.smokeHistory.push({
    timestamp: now,
    type,
    trigger: selectedTrigger,
  });

  lastRenderedHealth = -1;
  lastRenderedStage = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  renderFullDashboard();
  showUndoToast("smoke", type === "slip" ? "Зрив зафіксовано · Відлік перезапущено" : "Стік зафіксовано");
}

function showUndoToast(kind, titleText) {
  clearTimeout(undoTimeoutId);
  clearInterval(undoIntervalId);
  lastUndoKind = kind;

  let secondsLeft = 60;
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

  undoTimeoutId = setTimeout(hideUndoToast, 60000);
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
    showStatusToast("Запис скасовано", "Останню відмітку накату прибрано");
    return;
  }

  if (appData.smokeHistory.length === 0) return;
  appData.smokeHistory.pop();
  appData.lastSmokeTime =
    appData.smokeHistory.length > 0
      ? appData.smokeHistory[appData.smokeHistory.length - 1].timestamp
      : null;
  if (appData.phase === "quit" && appData.lastSmokeTime) {
    appData.quitStartTime = appData.lastSmokeTime;
  }

  hideUndoToast();
  lastRenderedStage = -1;
  lastRenderedHealth = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  renderFullDashboard();
  showStatusToast("Останній стік скасовано", "Історію та стан дерева відновлено");
}

// --- Phase Switching & Friction Shield Modals ---
function openQuitLaunchModal() {
  if (appData.phase === "quit") return;

  const now = Date.now();
  if (appData.lastSmokeTime && now - appData.lastSmokeTime > 60000) {
    const mins = Math.floor((now - appData.lastSmokeTime) / 60000);
    dom.quitKeepStreakBtn.classList.remove("hidden");
    dom.quitKeepStreakSub.textContent = `Зберегти поточні ${formatMinutesToReadable(mins)} чистоти`;
  } else {
    dom.quitKeepStreakBtn.classList.add("hidden");
  }

  dom.quitLaunchModal.showModal();
}

function activateQuitPhase(mode = "fresh") {
  const now = Date.now();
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
  showStatusToast(
    "Фазу 2 (Повна відмова) активовано",
    "Ціль — 0 стіків та 14 діб відновлення рецепторів"
  );
}

function switchBackToPrepPhase() {
  if (appData.phase === "prep") return;
  appData.phase = "prep";
  lastRenderedStage = -1;
  lastRenderedArcPct = -1;
  persistState(appData, true);
  renderFullDashboard();
  showStatusToast("Увімкнено Фазу 1", "Режим підготовки за таймером інтервалів");
}

function openSlipShieldModal() {
  const now = Date.now();
  const cleanOrigin = getCleanOriginTime(appData);
  const mins = cleanOrigin ? Math.floor(Math.max(0, now - cleanOrigin) / 60000) : 0;
  dom.slipShieldStreakText.textContent =
    mins > 0
      ? `Ви вже витримали ${formatMinutesToReadable(mins)} без нікотину. Біохімічний пік накату спадає за 60–180 секунд.`
      : "Гостра хвиля тяги триває лише 60–180 секунд. Спробуйте перехопити її диханням.";
  dom.slipShieldModal.showModal();
}

// --- Phase-Locked Urge Surfing Breathing (60s / 180s + Haptics) ---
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

// --- Android Widget Hub Modal ---
function openWidgetHubModal() {
  const isNativeApk = Boolean(window.AndroidWidgetBridge);
  if (isNativeApk) {
    dom.nativeBridgeStatusBadge.textContent = "APK встановлено · Віджет 4×2 готовий";
    dom.nativeBridgeStatusBadge.className = "meta-pill hp-good";
    dom.downloadApkLink.textContent = "Оновити APK з GitHub Releases";
  } else {
    dom.nativeBridgeStatusBadge.textContent = "Ви у браузері / PWA";
    dom.nativeBridgeStatusBadge.className = "meta-pill";
  }

  updateLiveNotifButtonUI();
  dom.widgetModal.showModal();
}

function updateLiveNotifButtonUI() {
  const enabled = Boolean(appData.settings.liveNotificationWidget);
  dom.liveNotifToggleBtn.textContent = enabled
    ? "Живий статус у шторці: УВІМКНЕНО"
    : "Увімкнути живий статус у шторці Android";
  dom.liveNotifToggleBtn.classList.toggle("is-active", enabled);
}

async function handleToggleLiveNotificationWidget() {
  if (appData.settings.liveNotificationWidget) {
    appData.settings.liveNotificationWidget = false;
    await closeLiveNotificationWidget();
    persistState(appData, true);
    updateLiveNotifButtonUI();
    renderFullDashboard();
    showStatusToast("Живий статус вимкнено", "Сповіщення у шторці прибрано");
    return;
  }

  if (!("Notification" in window)) {
    showStatusToast("Браузер не підтримує сповіщення", "Скористайтесь APK-віджетом для робочого столу");
    return;
  }

  const perm = await Notification.requestPermission();
  if (perm !== "granted") {
    showStatusToast("Дозвіл на сповіщення відхилено", "Дозвольте сповіщення у налаштуваннях браузера");
    return;
  }

  appData.settings.liveNotificationWidget = true;
  persistState(appData, true);
  await maybeUpdateLiveNotificationWidget(appData, true);
  updateLiveNotifButtonUI();
  renderFullDashboard();
  showStatusToast("Живий віджет у шторці активний", "Статус відображається на екрані блокування Android");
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

// --- Settings & Backup Management ---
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
  showStatusToast("Параметри збережено", "Клінічний протокол та фінанси оновлено");
}

function handleExportBackup() {
  const payload = {
    schema: "iqosfree-v5",
    exportedAt: new Date().toISOString(),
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
  showStatusToast("Резервну копію збережено", `Файл iqosfree-backup-${dateTag}.json завантажено`);
}

async function handleImportFile(event) {
  const file = event.target.files && event.target.files[0];
  event.target.value = "";
  if (!file) return;

  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const candidate = parsed && parsed.data && typeof parsed.data === "object" ? parsed.data : parsed;
    if (!candidate || (!Array.isArray(candidate.smokeHistory) && !candidate.settings)) {
      showStatusToast("Некоректний файл", "JSON не містить структури IQOSFree");
      return;
    }

    const sanitized = sanitizeAppData(candidate);
    const ok = await askConfirm(
      "Відновити резервну копію?",
      `Знайдено стіків: ${sanitized.smokeHistory.length}, відбитих атак: ${sanitized.urgeHistory.length}. Поточні дані буде замінено.`,
      "Відновити"
    );
    if (!ok) return;

    appData = sanitized;
    lastRenderedStage = -1;
    lastRenderedHealth = -1;
    lastRenderedArcPct = -1;
    persistState(appData, true);
    closeSettingsModal();
    renderFullDashboard();
    showStatusToast("Дані відновлено", `Стіків: ${appData.smokeHistory.length} · Відбито: ${appData.urgeHistory.length}`);
  } catch {
    showStatusToast("Помилка читання JSON", "Перевірте цілісність файлу резервної копії");
  }
}

async function handleHardRefresh() {
  const ok = await askConfirm(
    "Оновити кеш застосунку?",
    "Історія, рекорди та фаза збережуться, оновиться лише офлайн-кеш файлів.",
    "Оновити кеш"
  );
  if (!ok) return;

  if ("serviceWorker" in navigator) {
    const regs = await navigator.serviceWorker.getRegistrations();
    for (const reg of regs) await reg.unregister();
  }
  if ("caches" in window) {
    const keys = await caches.keys();
    for (const key of keys) await caches.delete(key);
  }
  window.location.reload();
}

async function handleResetData() {
  const ok = await askConfirm(
    "Скинути всю історію?",
    "Усі записи стіків, відбитих накатів та рекорди буде видалено з цього пристрою.",
    "Видалити все"
  );
  if (!ok) return;

  localStorage.removeItem(BACKUP_KEY);
  localStorage.removeItem(LEGACY_V4_KEY);
  localStorage.removeItem(LEGACY_V4_BACKUP);
  for (const legacyKey of LEGACY_KEYS) {
    localStorage.removeItem(legacyKey);
    localStorage.removeItem(`${legacyKey}_backup`);
  }

  appData = getDefaultAppData();
  lastRenderedStage = -1;
  lastRenderedHealth = -1;
  lastRenderedArcPct = -1;
  hideUndoToast();
  persistState(appData, true);
  closeSettingsModal();
  renderFullDashboard();
  showStatusToast("Історію очищено", "Протокол розпочато з чистого аркуша");
}

// --- Timer Lifecycle (0% CPU in Hidden Tabs) ---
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
const PWA_DISMISSED_KEY = "iqosfree_pwa_dismissed_v2";
let deferredInstallPrompt = null;

function setupPwaAndServiceWorker() {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (localStorage.getItem(PWA_DISMISSED_KEY) !== "1") {
      dom.pwaInstallBanner.classList.add("is-visible");
    }
  });

  const triggerPwaInstall = async () => {
    if (!deferredInstallPrompt) {
      showStatusToast(
        "Як додати на екран Android",
        "Відкрийте меню Chrome (⋮) → «Додати на головний екран» / «Встановити додаток»"
      );
      return;
    }
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    dom.pwaInstallBanner.classList.remove("is-visible");
  };

  dom.pwaInstallBtn.addEventListener("click", triggerPwaInstall);
  if (dom.installPwaFromHubBtn) {
    dom.installPwaFromHubBtn.addEventListener("click", triggerPwaInstall);
  }

  if (dom.pwaDismissBtn) {
    dom.pwaDismissBtn.addEventListener("click", () => {
      dom.pwaInstallBanner.classList.remove("is-visible");
      try {
        localStorage.setItem(PWA_DISMISSED_KEY, "1");
      } catch {}
    });
  }

  // Skip Service Worker inside Android WebView AssetLoader if not needed, or register safely on https
  if (!("serviceWorker" in navigator)) return;
  if (window.location.hostname === "appassets.androidplatform.net") return;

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
                "Доступне оновлення IQOSFree v5",
                "Натисніть, щоб оновити протокол та віджети",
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

// --- Consume Pending Actions from Native Android Home Screen Widget ---
window.consumeNativeWidgetActions = function (pendingUrgeWins = 0, launchAction = "") {
  const count = Math.max(0, Math.floor(Number(pendingUrgeWins) || 0));
  if (count > 0) {
    const now = Date.now();
    for (let i = 0; i < count; i++) {
      appData.urgeHistory.push({
        timestamp: now - (count - 1 - i) * 1000,
        source: "widget",
        trigger: detectSmartDefaultTrigger(),
      });
    }
    lastRenderedHealth = -1;
    persistState(appData, true);
    renderFullDashboard();
    showStatusToast("Синхронізовано з віджетом", `Зараховано відбитих накатів: +${count}`);
  }

  if (launchAction === "sos") {
    startBreathing();
  } else if (launchAction === "urge_win" && count === 0) {
    handleUrgeDefeated("widget");
  }
};

function ingestNativeWidgetPendingOnBoot() {
  try {
    if (window.AndroidWidgetBridge && typeof window.AndroidWidgetBridge.consumePendingUrges === "function") {
      const pending = Number(window.AndroidWidgetBridge.consumePendingUrges()) || 0;
      if (pending > 0) {
        window.consumeNativeWidgetActions(pending, "");
      }
    }
  } catch (err) {
    console.warn("[AndroidBridge] Boot ingest skipped:", err);
  }
}

// --- Handle Manifest Shortcut & Widget Deep Links ---
function handleShortcutDeepLink() {
  const params = new URLSearchParams(window.location.search);
  const action = params.get("action");
  if (!action) return;

  window.history.replaceState({}, document.title, window.location.pathname);
  if (action === "sos") {
    startBreathing();
  } else if (action === "urge_win") {
    handleUrgeDefeated("widget");
  } else if (action === "quit_now") {
    if (appData.phase !== "quit") openQuitLaunchModal();
  } else if (action === "smoke") {
    if (appData.phase === "quit") {
      openSlipShieldModal();
    } else if (!dom.smokeButton.disabled) {
      handleSmoke("regular");
    } else {
      showStatusToast("Вікно за графіком закрите", "Скористайтесь SOS 60с або кнопкою поза графіком");
    }
  }
}

// --- Bootstrap ---
document.addEventListener("DOMContentLoaded", () => {
  cacheDom();

  // Phase controls
  dom.phasePrepBtn.addEventListener("click", () => {
    if (appData.phase === "quit") switchBackToPrepPhase();
  });
  dom.phaseQuitBtn.addEventListener("click", () => {
    if (appData.phase !== "quit") openQuitLaunchModal();
  });
  dom.launchQuitCta.addEventListener("click", openQuitLaunchModal);

  dom.quitKeepStreakBtn.addEventListener("click", () => activateQuitPhase("keep"));
  dom.quitFreshNowBtn.addEventListener("click", () => activateQuitPhase("fresh"));
  dom.quitCancelBtn.addEventListener("click", () => dom.quitLaunchModal.close());

  // Trigger chips
  dom.triggerChips.forEach((chip) => {
    chip.addEventListener("click", () => {
      const trig = chip.dataset.trigger;
      if (VALID_TRIGGERS.includes(trig)) {
        selectedTrigger = trig;
        dom.triggerChips.forEach((c) => c.classList.toggle("active", c === chip));
      }
    });
  });

  // Primary Actions
  dom.sosButton.addEventListener("click", startBreathing);
  dom.urgeWinButton.addEventListener("click", () => handleUrgeDefeated("manual"));
  dom.smokeButton.addEventListener("click", () => handleSmoke("regular"));
  dom.emergencySmokeButton.addEventListener("click", () => handleSmoke("emergency"));
  dom.quitSlipButton.addEventListener("click", openSlipShieldModal);
  dom.undoActionBtn.addEventListener("click", handleUndoAction);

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

  // Breathing Dialog Controls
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

  // Widget Hub Modal
  dom.openWidgetModalBtn.addEventListener("click", openWidgetHubModal);
  dom.closeWidgetModalBtn.addEventListener("click", () => dom.widgetModal.close());
  dom.widgetModal.addEventListener("click", (e) => {
    if (e.target === dom.widgetModal) dom.widgetModal.close();
  });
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
      ingestNativeWidgetPendingOnBoot();
      renderFullDashboard();
      startRealtimeTicker();
    }
  });

  ingestNativeWidgetPendingOnBoot();
  renderFullDashboard();
  startRealtimeTicker();
  syncNativeAndroidWidget(appData);
  setupPwaAndServiceWorker();
  handleShortcutDeepLink();
});
