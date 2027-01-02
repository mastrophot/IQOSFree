import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  sanitizeAppData,
  DETOX_STAGES,
  HEATPAQ_ITEMS,
  analyzeHeatpaqProfile,
  computeDetoxStagePct,
  evaluateStickTypeAtIndex,
  recalculateAllStickTypes,
  predictStickTypeAtTimestamp,
  summarizeAllTimeWakeDelays,
  applyJournalMutationRecalc,
  computeHistoricalLongestStreakHours,
  evaluateAdaptiveStepProgression,
  computeAdaptiveRedZone,
  findCircularPeakThreeHourWindow,
  formatCircularThreeHourWindow,
  syncWakeOpenTracker,
  consumeWakeDelayOnStick,
  NIGHT_PEEK_RESET_MS,
  shouldShowStepFreezeControl,
  formatCompactPauseMin,
  buildJournalTimelineEntries,
  calculateBioCore,
  calculateHonestFinances,
  getPrepStepMeta,
  analyzeRhythmMetrics,
  computePeriodPauseAvgMin,
  formatStreakCardValue,
  syncSleepGate,
  buildStepProtectionCopy,
  computeLiveRingState,
  computeCurrentShiftAdherence,
  buildChronographScaleSpec,
  HEATMAP_PALETTE,
  computeHeatmapSlotLevels,
} from "../js/app.js";
import {
  scoreStateRichness,
  compareStateRichness,
  encodeRecoveryString,
  decodeRecoveryInput,
  VAULT_CACHE_NAME,
} from "../js/storage.js";
import { computeChartSeries } from "../js/charts.js";
import {
  TRIGGER_LABELS,
  VALID_TRIGGERS,
  NO_TRIGGER_KEY,
  REGULAR_TRIGGERS,
  SLIP_TRIGGERS,
  getAllowedTriggersForType,
  isTriggerAllowedForType,
  normalizeTriggerKey,
  formatAxisMoneyTick,
} from "../js/utils.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function buildThreeWeekPhoneFixture() {
  const startTs = Date.UTC(2026, 11, 1, 7, 0, 0); // 2026-12-01 07:00 UTC
  const smokeHistory = [];
  for (let day = 0; day < 14; day++) {
    const dayBase = startTs + day * 86400000;
    const sticksPerDay = Math.max(7, 15 - Math.floor(day / 2));
    const gapMin = 70 + day * 4;
    for (let s = 0; s < sticksPerDay; s++) {
      const ts = dayBase + s * gapMin * 60000;
      smokeHistory.push({
        timestamp: ts,
        type: s === 2 && day % 4 === 0 ? "emergency" : "regular",
        trigger: s === 0 ? "wake" : s % 3 === 0 ? "meal" : "craving",
      });
    }
  }
  const lastSmokeTime = smokeHistory[smokeHistory.length - 1].timestamp;
  const quitStartTime = lastSmokeTime + 3600000;
  return {
    onboarded: true,
    phase: "quit",
    prepStartDate: smokeHistory[0].timestamp,
    quitStartTime,
    lastSmokeTime,
    personalReason: "Чиста голова, здорові судини і свобода від девайса",
    smokeHistory,
    urgeHistory: [],
    settings: {
      currency: "UAH",
      packPrice: 140,
      packSize: 20,
      oldHabit: 20,
      prepDurationDays: 14,
      smokeIntervalMinutes: 90,
      desiredDailySticks: 10,
      autoStepProtocol: true,
      liveNotificationWidget: true,
    },
    longestSmokeFreeStreakHours: 120,
    lastExternalBackupAt: quitStartTime,
    triggerV6Migrated: true,
    appStartDate: smokeHistory[0].timestamp,
    settingsUpdatedAt: quitStartTime,
    updatedAt: quitStartTime + 5 * 86400000,
  };
}

test("Multi-week v6.6.27 phone state upgrades to v6.6.28 with zero data loss or mutation", () => {
  const rawV627 = buildThreeWeekPhoneFixture();
  const snapshotCopy = JSON.parse(JSON.stringify(rawV627));
  const upgraded = sanitizeAppData(rawV627);

  assert.equal(upgraded.onboarded, true);
  assert.equal(upgraded.phase, "quit");
  assert.equal(upgraded.smokeHistory.length, snapshotCopy.smokeHistory.length);
  assert.deepEqual(upgraded.smokeHistory, snapshotCopy.smokeHistory);
  assert.equal(upgraded.personalReason, snapshotCopy.personalReason);
  assert.equal(upgraded.quitStartTime, snapshotCopy.quitStartTime);
  assert.equal(upgraded.prepStartDate, snapshotCopy.prepStartDate);
  assert.equal(upgraded.settings.packPrice, 140);
  assert.equal(upgraded.settings.liveNotificationWidget, true);
  assert.ok(upgraded.longestSmokeFreeStreakHours >= 120);
});

test("scoreStateRichness never lets empty default state overwrite multi-week vault and prevents zombie deleted sticks", () => {
  const populated = sanitizeAppData(buildThreeWeekPhoneFixture());
  const emptyFreshBoot = sanitizeAppData(null);
  emptyFreshBoot.updatedAt = populated.updatedAt + 99999999;

  assert.equal(scoreStateRichness(emptyFreshBoot), 0);
  assert.ok(scoreStateRichness(populated) > scoreStateRichness(emptyFreshBoot));

  // Simulate deleting 1 stick: smokeHistory shrinks by 1, deletedSticksCount increments by 1, updatedAt advances
  const afterDelete = JSON.parse(JSON.stringify(populated));
  afterDelete.smokeHistory.pop();
  afterDelete.deletedSticksCount = (afterDelete.deletedSticksCount || 0) + 1;
  afterDelete.updatedAt = populated.updatedAt + 5000;

  assert.ok(
    scoreStateRichness(afterDelete) > scoreStateRichness(populated),
    "Intentional stick deletion with newer timestamp must beat stale async vault"
  );
});

test("IQOS7 binary recovery codec round-trips multi-week history + urgeHistory and stays compatible with v6.6.27", async () => {
  const state = sanitizeAppData(buildThreeWeekPhoneFixture());
  state.urgeHistory = [
    { timestamp: state.quitStartTime + 7200000, phase: "quit" },
    { timestamp: state.quitStartTime + 86400000, phase: "quit" },
  ];

  const code = await encodeRecoveryString(state);
  assert.ok(code.startsWith("IQOS7:") || code.startsWith("IQOS7R:"));

  const decodedPkg = await decodeRecoveryInput(code);
  const restored = sanitizeAppData(decodedPkg.data);

  assert.equal(restored.smokeHistory.length, state.smokeHistory.length);
  assert.deepEqual(restored.smokeHistory, state.smokeHistory);
  assert.equal(restored.quitStartTime, state.quitStartTime);
  assert.equal(restored.personalReason, state.personalReason);
  assert.equal(restored.urgeHistory.length, 2);
  assert.equal(restored.urgeHistory[0].phase, "quit");
});

test("Quit + Money chart pro-rates savings accurately in day, week, and 6-month views after Prep history", () => {
  const state = sanitizeAppData(buildThreeWeekPhoneFixture());
  // Current time: 7 full days after quitStartTime (21 days total since first stick)
  const nowMs = state.quitStartTime + 7 * 86400000;
  const prepMeta = getPrepStepMeta(state, nowMs);

  const daySeries = computeChartSeries(
    state.smokeHistory,
    "day",
    "money",
    state.settings,
    "quit",
    0,
    prepMeta.intervalMinutes,
    state.appStartDate,
    prepMeta.shiftInfo,
    null,
    null,
    nowMs
  );
  const totalDaySavings = daySeries.moneyVals.reduce((a, b) => a + b, 0);
  const honestFin = calculateHonestFinances(state, nowMs, prepMeta.shiftInfo);
  assert.ok(totalDaySavings > 500, `Expected substantial positive 24h cumulative savings, got ${totalDaySavings}`);
  assert.ok(honestFin.isGood);

  // Test 6-month view on the 2nd day of a month: must NOT credit 30 full days for a 2-day-old month
  const dec1 = new Date(2026, 11, 1, 8, 0, 0).getTime();
  const dec2 = new Date(2026, 11, 2, 8, 0, 0).getTime();
  const sixMonthSeries = computeChartSeries(
    [],
    "all",
    "money",
    { currency: "UAH", packPrice: 200, packSize: 20, oldHabit: 20 },
    "quit",
    0,
    90,
    dec1,
    null,
    null,
    null,
    dec2
  );
  const currentMonthSaved = sixMonthSeries.moneyVals[sixMonthSeries.moneyVals.length - 1];
  // Exactly 1.0 elapsed day * 20 sticks * 10 UAH = 200 UAH (previously buggy code returned 30 * 20 * 10 = 6000 UAH!)
  assert.ok(
    Math.abs(currentMonthSaved - 200) < 1,
    `Expected ~200 UAH for 1 elapsed day in month, got ${currentMonthSaved}`
  );
});

test("Journal mutations recalculate neighbor stick types and fix inflated streak records", () => {
  const t0 = Date.UTC(2026, 11, 10, 8, 0, 0);
  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [
      { timestamp: t0, type: "regular", trigger: "wake" },
      // Stick 2 was 70 min after t0 (target step 1 for oldHabit=20 is 60 min -> regular)
      { timestamp: t0 + 70 * 60000, type: "regular", trigger: "craving" },
    ],
    settings: { oldHabit: 20, prepDurationDays: 14, autoStepProtocol: true },
    longestSmokeFreeStreakHours: 48, // Falsely inflated before user added missed sticks
  });

  // User inserts a missed backdated stick at t0 + 40m -> gap to t0 is 40m (<60m => emergency),
  // and gap from t0+40m to t0+70m becomes 30m (<60m => Stick 2 must ALSO become emergency!)
  const inserted = { timestamp: t0 + 40 * 60000, type: "regular", trigger: "stress" };
  state.smokeHistory.push(inserted);
  state.smokeHistory.sort((a, b) => a.timestamp - b.timestamp);
  const idx = state.smokeHistory.indexOf(inserted);
  applyJournalMutationRecalc(state, [idx, idx + 1], t0 + 100 * 60000);

  assert.equal(state.smokeHistory[0].type, "regular");
  assert.equal(state.smokeHistory[1].type, "emergency");
  assert.equal(state.smokeHistory[2].type, "emergency");
  assert.equal(state.longestSmokeFreeStreakHours, 0);

  // Now user edits Stick 2 from t0+70m to t0+110m (70m gap after t0+40m >= 60m -> regular!)
  state.smokeHistory[2].timestamp = t0 + 110 * 60000;
  applyJournalMutationRecalc(state, [2], t0 + 120 * 60000);
  assert.equal(evaluateStickTypeAtIndex(state, 2), "regular");
  assert.equal(state.smokeHistory[2].type, "regular");
});

test("Service Worker precache manifest, asset versions, vault preservation, and DESIGN.md >=13px floor", () => {
  assert.equal(VAULT_CACHE_NAME, "iqosfree-user-vault-preserve");
  const swText = fs.readFileSync(path.join(ROOT, "sw.js"), "utf8");
  assert.ok(swText.includes('USER_VAULT_CACHE = "iqosfree-user-vault-preserve"'));
  assert.ok(swText.includes("name !== USER_VAULT_CACHE"));

  const arrayMatch = swText.match(/ASSETS_TO_CACHE\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(arrayMatch, "ASSETS_TO_CACHE array must exist in sw.js");
  const cachedAssets = [...arrayMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);

  for (const rel of cachedAssets) {
    if (rel === "./") continue;
    const cleanRel = rel.replace(/^\.\//, "").split("?")[0];
    const fullPath = path.join(ROOT, cleanRel);
    assert.ok(fs.existsSync(fullPath), `Precached asset missing on disk: ${rel}`);
  }

  // Every versioned reference in index.html and js/*.js must appear verbatim in ASSETS_TO_CACHE
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  for (const m of html.matchAll(/(?:href|src)="([^"]+\?v=\d+)"/g)) {
    const normalized = `./${m[1].replace(/^\.\//, "")}`;
    assert.ok(
      cachedAssets.includes(normalized),
      `index.html asset ${normalized} missing from sw.js ASSETS_TO_CACHE`
    );
  }

  for (const jsFile of ["app.js", "charts.js", "storage.js", "utils.js"]) {
    const code = fs.readFileSync(path.join(ROOT, "js", jsFile), "utf8");
    for (const m of code.matchAll(/from\s+"\.\/([^"]+\?v=\d+)"/g)) {
      const normalized = `./js/${m[1]}`;
      assert.ok(
        cachedAssets.includes(normalized),
        `js/${jsFile} import ${normalized} missing from sw.js ASSETS_TO_CACHE`
      );
    }
  }

  // Verify DESIGN.md >= 13px typography floor across style.css (except documented dense 12/24h heatmap axis labels)
  const css = fs.readFileSync(path.join(ROOT, "style.css"), "utf8");
  const strippedCss = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const ruleMatch of strippedCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = ruleMatch[1].trim();
    const body = ruleMatch[2];
    if (selector.includes(".is-dense-24") || selector.includes(".is-dense-12")) continue;
    for (const m of body.matchAll(/font-size\s*:\s*([^;]+);/g)) {
      const val = m[1].trim();
      const px = val.match(/^(\d+(?:\.\d+)?)px$/);
      const rem = val.match(/^(\d+(?:\.\d+)?)rem$/);
      if (px) assert.ok(Number(px[1]) >= 13, `CSS font-size below 13px floor in "${selector}": ${val}`);
      if (rem) assert.ok(Number(rem[1]) * 16 >= 13, `CSS font-size below 13px floor in "${selector}": ${val}`);
    }
  }

  // Verify Detox stage bars compute linear time percentages accurately (e.g., 8h47m / 72h === 12%, not 43%)
  const stage8h = DETOX_STAGES.find((s) => s.id === "8h");
  const stage72h = DETOX_STAGES.find((s) => s.id === "72h");
  const stage10d = DETOX_STAGES.find((s) => s.id === "10d");
  const ms8h47m = (8 * 60 + 47) * 60000;
  const ms2h39m = (2 * 60 + 39) * 60000;
  assert.equal(computeDetoxStagePct(stage72h, ms8h47m), 12);
  assert.equal(computeDetoxStagePct(stage10d, ms8h47m), 3);
  assert.equal(computeDetoxStagePct(stage8h, ms2h39m), 33);
});

test("Bidirectional IQOS7 codec compatibility: v6.6.28 codes with urgeHistory decode cleanly on legacy v6.6.27", async () => {
  // Verbatim v6.6.27 unpackStateBinary logic
  const CURRENCY_TABLE = ["UAH", "USD", "EUR"];
  const TYPE_TABLE = ["regular", "emergency", "slip"];
  const TRIGGER_TABLE = ["craving", "wake", "meal", "stress", "boredom", "focus", "reward", "bed", "habit"];

  function readVarintLegacy(bytes, cursor) {
    let result = 0;
    let multiplier = 1;
    while (cursor.offset < bytes.length) {
      const byte = bytes[cursor.offset++];
      result += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) return result;
      multiplier *= 128;
    }
    throw new Error("Truncated varint");
  }

  function unpackLegacyV627(bytes) {
    const cursor = { offset: 0 };
    const version = bytes[cursor.offset++];
    if (version !== 1 && version !== 2) throw new Error(`Unsupported version: ${version}`);
    const flags = bytes[cursor.offset++];
    const hasQuit = Boolean(flags & 8);
    const hasPrep = Boolean(flags & 16);
    const hasAppStart = Boolean(flags & 32);
    for (let k = 0; k < 7; k++) readVarintLegacy(bytes, cursor);
    const quitStartTime = hasQuit ? readVarintLegacy(bytes, cursor) * 60000 : null;
    if (hasPrep) readVarintLegacy(bytes, cursor);
    if (hasAppStart) readVarintLegacy(bytes, cursor);
    const reasonLen = readVarintLegacy(bytes, cursor);
    cursor.offset += reasonLen;
    const count = readVarintLegacy(bytes, cursor);
    const smokeHistory = [];
    if (count > 0) {
      let curMin = readVarintLegacy(bytes, cursor);
      const rawMins = [];
      for (let i = 0; i < count; i++) {
        if (i > 0) curMin += readVarintLegacy(bytes, cursor);
        const meta = bytes[cursor.offset++];
        rawMins.push(curMin);
        smokeHistory.push({
          timestamp: curMin * 60000,
          type: TYPE_TABLE[(meta >> 4) & 0x03] || "regular",
          trigger: TRIGGER_TABLE[meta & 0x0f] || "craving",
        });
      }
      const reservedQuitByte = version >= 2 && hasQuit ? 1 : 0;
      const availSecBytes = bytes.length - cursor.offset - reservedQuitByte;
      if (version >= 2 && availSecBytes >= count) {
        for (let i = 0; i < count; i++) {
          const sec = Math.min(59, bytes[cursor.offset++]);
          smokeHistory[i].timestamp = rawMins[i] * 60000 + sec * 1000;
        }
      }
    }
    let exactQuit = quitStartTime;
    if (version >= 2 && hasQuit && cursor.offset < bytes.length) {
      const qSec = Math.min(59, bytes[cursor.offset++]);
      exactQuit = quitStartTime + qSec * 1000;
    }
    return { smokeHistory, quitStartTime: exactQuit };
  }

  async function decodeWithLegacyV627(code) {
    const isCompressed = code.startsWith("IQOS7:");
    const b64url = isCompressed ? code.slice(6) : code.slice(7);
    let b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4 !== 0) b64 += "=";
    const raw = Uint8Array.from(Buffer.from(b64, "base64"));
    if (!isCompressed) return unpackLegacyV627(raw);
    const ds = new DecompressionStream("deflate-raw");
    const w = ds.writable.getWriter();
    w.write(raw);
    w.close();
    const out = new Uint8Array(await new Response(ds.readable).arrayBuffer());
    return unpackLegacyV627(out);
  }

  const stateWithUrges = sanitizeAppData(buildThreeWeekPhoneFixture());
  stateWithUrges.urgeHistory = [
    { timestamp: stateWithUrges.quitStartTime + 120000, phase: "quit" },
    { timestamp: stateWithUrges.quitStartTime + 900000, phase: "quit" },
  ];
  const code = await encodeRecoveryString(stateWithUrges);
  const legacyDecoded = await decodeWithLegacyV627(code);

  assert.equal(legacyDecoded.smokeHistory.length, stateWithUrges.smokeHistory.length);
  assert.deepEqual(legacyDecoded.smokeHistory, stateWithUrges.smokeHistory);
  assert.equal(legacyDecoded.quitStartTime, stateWithUrges.quitStartTime);
});

test("Daily pace (Темп) computes (totalSticks / elapsedHours) * 24 across all time", () => {
  const t0 = Date.UTC(2026, 11, 1, 8, 0, 0);
  const smokeHistory = [];
  for (let i = 0; i < 240; i++) {
    smokeHistory.push({ timestamp: t0 + i * 90 * 60000, type: "regular", trigger: "craving" });
  }
  // 240 sticks over exactly 15 days = 360 hours -> (240 / 360) * 24 = 16.0 sticks/day (-47% vs 30)
  const nowMs = t0 + 360 * 3600000;
  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory,
    settings: { oldHabit: 30, prepDurationDays: 14, autoStepProtocol: true },
  });
  const prepMeta = getPrepStepMeta(state, nowMs);
  const bio = calculateBioCore(state, nowMs, prepMeta);
  assert.ok(
    bio.bioStatusText.includes("Темп: 16 шт/добу проти старих 30 шт · −47%"),
    `Unexpected pace text: ${bio.bioStatusText}`
  );
});

test("Moving a stick backward in Journal recalculates its former right neighbor without mutating older sessions", () => {
  const t0 = Date.UTC(2026, 11, 10, 8, 0, 0);
  // Step 1 target for oldHabit=20 is 60 min:
  // A(0m)=reg, B(70m)=reg, C(140m)=reg, D(185m)=emergency (45m after C)
  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [
      { timestamp: t0, type: "regular", trigger: "wake" },
      { timestamp: t0 + 70 * 60000, type: "regular", trigger: "craving" },
      { timestamp: t0 + 140 * 60000, type: "regular", trigger: "craving" },
      { timestamp: t0 + 185 * 60000, type: "emergency", trigger: "habit" },
    ],
    settings: { oldHabit: 20, prepDurationDays: 14, autoStepProtocol: true },
  });

  // Move C (old idx=2) backward to t0 + 30m (new idx=1):
  // New order: A(0m), C(30m -> em), B(70m -> 40m gap -> em), D(185m -> 115m gap after B -> must become regular!)
  const movedItem = state.smokeHistory[2];
  const oldRightNeighbor = state.smokeHistory[3];
  movedItem.timestamp = t0 + 30 * 60000;
  state.smokeHistory.sort((a, b) => a.timestamp - b.timestamp);
  const newIdx = state.smokeHistory.indexOf(movedItem);
  const oldRightIdx = state.smokeHistory.indexOf(oldRightNeighbor);
  applyJournalMutationRecalc(state, [newIdx, newIdx + 1, oldRightIdx], t0 + 200 * 60000);

  assert.equal(state.smokeHistory[0].type, "regular");
  assert.equal(state.smokeHistory[1].type, "emergency");
  assert.equal(state.smokeHistory[2].type, "emergency");
  assert.equal(state.smokeHistory[3].type, "regular");
});

test("Direct 0-stick Quit mode starts plasma clearance at 0% instead of false 100% and follows half-life decay", () => {
  const quitTs = Date.UTC(2026, 11, 19, 10, 0, 0);
  const state = sanitizeAppData({
    onboarded: true,
    phase: "quit",
    quitStartTime: quitTs,
    smokeHistory: [],
    settings: { oldHabit: 20 },
  });

  const bioAt0 = calculateBioCore(state, quitTs, getPrepStepMeta(state, quitTs));
  assert.equal(bioAt0.plasmaClearPct, 0);
  assert.equal(bioAt0.nicotineLoadPct, 100);

  const bioAt2h = calculateBioCore(state, quitTs + 2 * 3600000, getPrepStepMeta(state, quitTs + 2 * 3600000));
  assert.equal(bioAt2h.plasmaClearPct, 50);

  const bioAt8h = calculateBioCore(state, quitTs + 8 * 3600000, getPrepStepMeta(state, quitTs + 8 * 3600000));
  assert.equal(bioAt8h.plasmaClearPct, 94);

  const bioAt72h = calculateBioCore(state, quitTs + 72 * 3600000, getPrepStepMeta(state, quitTs + 72 * 3600000));
  assert.equal(bioAt72h.plasmaClearPct, 100);
  assert.equal(bioAt72h.nicotineLoadPct, 0);
});

test("compareStateRichness preserves 1ms precision above 1500 records where float64 * 1e13 loses LSBs", () => {
  const t0 = Date.UTC(2026, 10, 1, 8, 0, 0);
  const bigHistory = Array.from({ length: 1500 }, (_, i) => ({
    timestamp: t0 + i * 60000,
    type: "regular",
    trigger: "craving",
  }));
  const older = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: bigHistory,
    updatedAt: 1797720077001,
  });
  const newer = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: bigHistory,
    updatedAt: 1797720077002,
  });

  assert.ok(compareStateRichness(newer, older) > 0);
  assert.ok(compareStateRichness(older, newer) < 0);
  assert.equal(compareStateRichness(newer, newer), 0);
});

test("4h wake-shift threshold ignores 3h40m daytime pause but preserves 4h+ biphasic sleep shifts", () => {
  const t0 = Date.UTC(2026, 11, 18, 8, 0, 0);
  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [
      { timestamp: t0, type: "regular", trigger: "wake" },
      { timestamp: t0 + 60 * 60000, type: "regular", trigger: "craving" },
      // 220 min (3h40m) daytime delay (< 240m) -> must stay in Session 1!
      { timestamp: t0 + 280 * 60000, type: "regular", trigger: "craving" },
      // 245 min (4h05m) biphasic sleep (>= 240m) -> opens Session 2 and advances to Step 2!
      { timestamp: t0 + 525 * 60000, type: "regular", trigger: "wake" },
    ],
    settings: { oldHabit: 30, prepDurationDays: 21, autoStepProtocol: true },
  });

  const meta = getPrepStepMeta(state, t0 + 540 * 60000);
  assert.equal(meta.shiftInfo.sessions.length, 2);
  assert.equal(meta.shiftInfo.smokedInCurrentShift, 1);
  assert.equal(meta.prepDay, 2);
});

test("Sleepless 24h+ marathon never splits into a fake new session without real 4h+ sleep", () => {
  const t0 = Date.UTC(2026, 11, 19, 12, 0, 0);
  const smokeHistory = [];
  // 25 sticks every 60 min across 24 hours without sleeping (no gap >= 240m)
  for (let i = 0; i < 25; i++) {
    smokeHistory.push({
      timestamp: t0 + i * 60 * 60000,
      type: "regular",
      trigger: "habit",
    });
  }
  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory,
    settings: { oldHabit: 30, prepDurationDays: 21, autoStepProtocol: true },
  });

  const meta = getPrepStepMeta(state, t0 + 24.5 * 3600000);
  assert.equal(meta.shiftInfo.sessions.length, 1);
  assert.equal(meta.shiftInfo.smokedInCurrentShift, 25);
});

test("6 motives + explicit none trigger round-trip in IQOS7 binary codec and map retired keys cleanly", async () => {
  assert.equal(VALID_TRIGGERS.length, 6);
  assert.equal(normalizeTriggerKey("none"), NO_TRIGGER_KEY);
  assert.equal(normalizeTriggerKey(undefined), NO_TRIGGER_KEY);
  assert.equal(normalizeTriggerKey("boredom"), "habit");
  assert.equal(normalizeTriggerKey("focus"), "habit");
  assert.equal(normalizeTriggerKey("reward"), "habit");
  assert.ok(TRIGGER_LABELS.stress.includes("Стрес"));

  const t0 = Date.UTC(2026, 11, 24, 18, 0, 0);
  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [
      { timestamp: t0, type: "regular", trigger: "wake" },
      { timestamp: t0 + 60 * 60000, type: "regular", trigger: "none" },
      { timestamp: t0 + 120 * 60000, type: "emergency", trigger: "meal" },
    ],
    settings: { currency: "USD", packPrice: 4, packSize: 20, oldHabit: 30, prepDurationDays: 21 },
  });

  const code = await encodeRecoveryString(state);
  const restored = sanitizeAppData((await decodeRecoveryInput(code)).data);
  assert.equal(restored.smokeHistory[0].trigger, "wake");
  assert.equal(restored.smokeHistory[1].trigger, "none");
  assert.equal(restored.smokeHistory[2].trigger, "meal");
});

test("Week chart buckets by true calendar day across midnight, splits Prep Money planned vs emergency, and grays inactive months", () => {
  const dec24_22 = new Date(2026, 11, 24, 22, 0, 0).getTime();
  const dec25_00 = new Date(2026, 11, 25, 0, 45, 0).getTime();
  const nowDec25 = new Date(2026, 11, 25, 1, 30, 0).getTime();

  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [
      { timestamp: dec24_22, type: "regular", trigger: "craving" },
      { timestamp: dec24_22 + 30 * 60000, type: "emergency", trigger: "habit" },
      { timestamp: dec25_00, type: "regular", trigger: "none" },
    ],
    settings: { currency: "USD", packPrice: 4, packSize: 20, oldHabit: 30, prepDurationDays: 21 },
  });
  const meta = getPrepStepMeta(state, nowDec25);

  const weekMoney = computeChartSeries(
    state.smokeHistory,
    "week",
    "money",
    state.settings,
    "prep",
    meta.dailyLimit,
    meta.intervalMinutes,
    state.appStartDate,
    meta.shiftInfo,
    null,
    null,
    nowDec25
  );
  // Dec 24 (index 5) has 2 sticks (1 reg = $0.20, 1 em = $0.20 -> total $0.40, planned $0.20)
  // Dec 25 Today (index 6) has 1 stick at 00:45 ($0.20) instead of 0!
  assert.equal(weekMoney.regularCounts[5] + weekMoney.emergencyCounts[5], 2);
  assert.equal(weekMoney.regularCounts[6] + weekMoney.emergencyCounts[6], 1);
  assert.ok(Math.abs(weekMoney.moneyVals[5] - 0.4) < 1e-6);
  assert.ok(Math.abs(weekMoney.plannedMoneyVals[5] - 0.2) < 1e-6);

  const sixMonth = computeChartSeries(
    state.smokeHistory,
    "all",
    "sticks",
    state.settings,
    "prep",
    meta.dailyLimit,
    meta.intervalMinutes,
    state.appStartDate,
    meta.shiftInfo,
    null,
    null,
    nowDec25
  );
  // Months Jul..Nov (0..4) were before appStartDate -> inactive (false), only Dec (5) is active (true)
  assert.deepEqual(sixMonth.activeSlotFlags, [false, false, false, false, false, true]);
  assert.equal(formatAxisMoneyTick(4.5, 6, "USD"), "$4.5");
  assert.equal(formatAxisMoneyTick(150, 200, "UAH"), "150₴");
});

test("Step Freeze blocks downward rollback while allowing >=60% step growth, and Unfreeze arms a 1-shift Grace Day before -1 rollback", () => {
  const t0 = Date.UTC(2026, 11, 1, 8, 0, 0);
  const mkSession = (dayIdx, pass) => {
    const base = t0 + dayIdx * 86400000;
    const gap = pass ? 75 : 20;
    return [
      { timestamp: base, type: "regular", trigger: "wake" },
      { timestamp: base + gap * 60000, type: pass ? "regular" : "emergency", trigger: "habit" },
      { timestamp: base + 2 * gap * 60000, type: pass ? "regular" : "emergency", trigger: "habit" },
    ];
  };

  // Day 0 & Day 1 pass -> user reaches Step 3 (advancedSteps = 2)
  const smokeHistory = [...mkSession(0, true), ...mkSession(1, true)];
  const freezeTs = t0 + 2 * 86400000 - 1800000; // Froze before Day 2
  const stepControlEvents = [{ timestamp: freezeTs, action: "freeze" }];

  // Day 2, Day 3, Day 4, Day 5 all fail (<60%) while frozen -> NO rollback, stays on Step 3!
  smokeHistory.push(
    ...mkSession(2, false),
    ...mkSession(3, false),
    ...mkSession(4, false),
    ...mkSession(5, false)
  );
  let state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory,
    stepControlEvents,
    settings: { oldHabit: 30, prepDurationDays: 21, autoStepProtocol: true },
  });
  let meta = getPrepStepMeta(state, t0 + 5 * 86400000 + 7 * 3600000);
  assert.equal(meta.prepDay, 3, "Frozen pause must never roll back even after 4 failed shifts");
  assert.equal(meta.isFrozenNow, true);

  // Day 6 passes (>=60%) while STILL frozen -> advances up to Step 4 once Day 6 shift finishes (>=4h sleep)!
  smokeHistory.push(...mkSession(6, true));
  state = sanitizeAppData({ ...state, smokeHistory });
  meta = getPrepStepMeta(state, t0 + 6 * 86400000 + 7 * 3600000);
  assert.equal(meta.prepDay, 4, "Frozen pause must still advance when a shift achieves >=60%");

  // User clicks Unfreeze mid-shift during Day 7 (which is a bad <60% day):
  // Day 7 itself must NOT drop the pause, and Day 8 must open as Grace Shift ("День-шанс") STILL on Step 4!
  const day7Sticks = mkSession(7, false);
  const unfreezeMidDay7 = day7Sticks[1].timestamp + 5 * 60000;
  smokeHistory.push(...day7Sticks);
  stepControlEvents.push({ timestamp: unfreezeMidDay7, action: "unfreeze" });

  state = sanitizeAppData({ ...state, smokeHistory, stepControlEvents });
  // Morning of Day 8 before 1st stick (wake-up state): must be Step 4 + isGraceShiftNow === true!
  const day8Morning = t0 + 8 * 86400000 - 600000;
  meta = getPrepStepMeta(state, day8Morning);
  assert.equal(meta.prepDay, 4, "Next shift after unfreeze must keep the exact same step/interval");
  assert.equal(meta.isGraceShiftNow, true);
  assert.ok(meta.stepTitle.includes("День-шанс"));

  // Branch A: Day 8 (Grace Shift) FAILS (<60%) -> Day 9 smoothly drops -1 step to Step 3!
  const failGraceState = sanitizeAppData({
    ...state,
    smokeHistory: [...smokeHistory, ...mkSession(8, false)],
  });
  const day9AfterFail = getPrepStepMeta(failGraceState, t0 + 9 * 86400000);
  assert.equal(day9AfterFail.prepDay, 3, "Failing the Grace Shift must step down -1 on the following shift");
  assert.equal(day9AfterFail.isRollbackToday, true);

  // Branch B: Day 8 (Grace Shift) PASSES (>=60%) -> Day 9 advances +1 step to Step 5!
  const passGraceState = sanitizeAppData({
    ...state,
    smokeHistory: [...smokeHistory, ...mkSession(8, true)],
  });
  const day9AfterPass = getPrepStepMeta(passGraceState, t0 + 9 * 86400000);
  assert.equal(day9AfterPass.prepDay, 5, "Passing the Grace Shift must advance to Step 5 with zero drop");
});

test("Wake-on-open tracker automatically resets 04:30 night peek after 60m closed-screen silence and records real morning buffer", () => {
  const lastEveningStick = Date.UTC(2026, 11, 24, 23, 0, 0);
  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [{ timestamp: lastEveningStick, type: "regular", trigger: "bed" }],
    settings: { oldHabit: 30, prepDurationDays: 21, autoStepProtocol: true },
  });

  // 04:30 UTC (5.5h later -> sleep detected): user peeks at Telegram & opens site, doesn't smoke, locks phone
  const nightPeekTs = lastEveningStick + 5.5 * 3600000;
  const metaAtPeek = getPrepStepMeta(state, nightPeekTs);
  assert.equal(metaAtPeek.shiftInfo.willNextStickBeWakeUp, true);
  syncWakeOpenTracker(state, metaAtPeek.shiftInfo, nightPeekTs, true);
  assert.equal(state.wakeTracker.wakeOpenTs, nightPeekTs);

  // User goes back to sleep for 3.5 hours (>= 60m NIGHT_PEEK_RESET_MS) and wakes up for real at 08:00 UTC
  const realMorningOpenTs = nightPeekTs + 3.5 * 3600000;
  assert.ok(realMorningOpenTs - nightPeekTs >= NIGHT_PEEK_RESET_MS);
  const metaAtMorning = getPrepStepMeta(state, realMorningOpenTs);
  const syncRes = syncWakeOpenTracker(state, metaAtMorning.shiftInfo, realMorningOpenTs, true);
  assert.equal(syncRes.wasNightPeekReset, true);
  assert.equal(state.wakeTracker.wakeOpenTs, realMorningOpenTs);
  assert.equal(syncRes.holdMin, 0);

  // User holds off 1st stick for 24 minutes after real morning wake-up (until 08:24 UTC), checking at 08:12
  syncWakeOpenTracker(state, metaAtMorning.shiftInfo, realMorningOpenTs + 12 * 60000, true);
  const firstMorningStickTs = realMorningOpenTs + 24 * 60000;
  const recorded = consumeWakeDelayOnStick(state, lastEveningStick, firstMorningStickTs);
  assert.equal(recorded.delayMin, 24, "Must record 24m real morning hold, not 234m from 04:30 night peek");
  assert.equal(recorded.sleepMin, Math.round((firstMorningStickTs - lastEveningStick) / 60000));
});

test("Adaptive Red Zone aggregates all-time slip clusters across midnight (23:00-02:00) without discarding history >14d and adapts when cumulative peak shifts", () => {
  const mkLocalTs = (dayOffset, hour) => new Date(2026, 11, 1 + dayOffset, hour, 15, 0).getTime();
  const history = [
    { timestamp: mkLocalTs(0, 23), type: "emergency", trigger: "habit" },
    { timestamp: mkLocalTs(1, 0), type: "emergency", trigger: "habit" },
    { timestamp: mkLocalTs(1, 1), type: "emergency", trigger: "habit" },
    { timestamp: mkLocalTs(2, 23), type: "emergency", trigger: "habit" },
    { timestamp: mkLocalTs(2, 0), type: "emergency", trigger: "habit" },
    { timestamp: mkLocalTs(2, 14), type: "emergency", trigger: "meal" },
  ];

  // Even 30 days later, the 5 night slips from days 0..2 are preserved in all-time stats (not dropped after 14d!)
  // Adding 4 afternoon slips (total 5 afternoon vs 5 night -> add 2 more afternoon = 7 afternoon > 5 night)
  const monthLaterNightStillWins = [
    ...history,
    { timestamp: mkLocalTs(25, 13), type: "emergency", trigger: "meal" },
    { timestamp: mkLocalTs(26, 14), type: "emergency", trigger: "habit" },
    { timestamp: mkLocalTs(27, 15), type: "emergency", trigger: "habit" },
  ];
  const futureNight = new Date(2027, 0, 5, 0, 30, 0).getTime();
  const rzAllTime = computeAdaptiveRedZone(monthLaterNightStillWins, futureNight);
  assert.equal(rzAllTime.hasZone, true);
  assert.equal(rzAllTime.windowLabel, "23:00–02:00", "Must use all-time slips, never forgetting pre-14d data");
  assert.equal(rzAllTime.isActiveNow, true);

  // Once cumulative all-time afternoon slips (13:00-16:00) surpass night slips (7 vs 5), Red Zone adapts to 13:00-16:00
  const cumulativeShifted = [
    ...monthLaterNightStillWins,
    { timestamp: mkLocalTs(28, 13), type: "emergency", trigger: "habit" },
    { timestamp: mkLocalTs(29, 14), type: "emergency", trigger: "habit" },
    { timestamp: mkLocalTs(30, 15), type: "emergency", trigger: "habit" },
  ];
  const futureAfternoon = new Date(2027, 0, 10, 14, 10, 0).getTime();
  const rzShifted = computeAdaptiveRedZone(cumulativeShifted, futureAfternoon);
  assert.equal(rzShifted.windowLabel, "13:00–16:00");
  assert.equal(rzShifted.isActiveNow, true);
  assert.equal(formatCircularThreeHourWindow(21), "21:00–24:00");
  assert.equal(findCircularPeakThreeHourWindow(new Array(24).fill(0)).maxSum, 0);
});

test("HeaTPAQ 13-item profile scoring and IQOS7 binary extension round-trip cleanly alongside freeze & wake extensions", async () => {
  assert.equal(HEATPAQ_ITEMS.length, 13);
  const maxAnswers = [4, 4, 2, 3, 3, 4, 4, 4, 4, 2, 3, 4, 4];
  const prof = analyzeHeatpaqProfile(maxAnswers);
  assert.equal(prof.score, 45);
  assert.equal(prof.bandClass, "band-high");
  assert.ok(prof.profileNote.includes("ритуал"));

  const base = sanitizeAppData(buildThreeWeekPhoneFixture());
  base.heatpaqHistory = [{ timestamp: Date.UTC(2026, 11, 25, 3, 0, 0), score: prof.score, answers: maxAnswers }];
  base.stepControlEvents = [
    { timestamp: Date.UTC(2026, 11, 20, 12, 0, 0), action: "freeze" },
    { timestamp: Date.UTC(2026, 11, 23, 12, 0, 0), action: "unfreeze" },
  ];
  base.wakeDelayHistory = [{ timestamp: Date.UTC(2026, 11, 24, 9, 0, 0), sleepMin: 460, delayMin: 22 }];

  const code = await encodeRecoveryString(base);
  const restored = sanitizeAppData((await decodeRecoveryInput(code)).data);

  assert.equal(restored.heatpaqHistory.length, 1);
  assert.equal(restored.heatpaqHistory[0].score, 45);
  assert.deepEqual(restored.heatpaqHistory[0].answers, maxAnswers);
  assert.deepEqual(restored.stepControlEvents, base.stepControlEvents);
  assert.deepEqual(restored.wakeDelayHistory, base.wakeDelayHistory);
});

test("shouldShowStepFreezeControl hides banner on 1st plateau and green shifts, and surfaces it only when a pause drop truly threatens next shift or hold is active", () => {
  const t0 = Date.UTC(2026, 11, 1, 8, 0, 0);
  // Day 1 passed (>=60%) -> climbs to Step 2 on Day 2 (prevStepInterval < intervalMinutes)
  let state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [
      { timestamp: t0, type: "regular", trigger: "wake" },
      { timestamp: t0 + 70 * 60000, type: "regular", trigger: "craving" },
      { timestamp: t0 + 140 * 60000, type: "regular", trigger: "craving" },
    ],
    settings: { oldHabit: 30, prepDurationDays: 21, autoStepProtocol: true },
  });
  let meta = getPrepStepMeta(state, t0 + 160 * 60000);
  assert.equal(shouldShowStepFreezeControl(state, meta), false, "Must stay hidden during clean shift");

  // Day 2 fails (<60%: 1 wake + 3 early) -> consecutiveFails will become 1 on Day 3 (1st Plateau: NO drop threat yet!)
  const day2Start = t0 + 86400000;
  state.smokeHistory.push(
    { timestamp: day2Start, type: "regular", trigger: "wake" },
    { timestamp: day2Start + 15 * 60000, type: "emergency", trigger: "habit" },
    { timestamp: day2Start + 30 * 60000, type: "emergency", trigger: "habit" },
    { timestamp: day2Start + 45 * 60000, type: "emergency", trigger: "habit" }
  );
  meta = getPrepStepMeta(state, day2Start + 50 * 60000);
  assert.equal(shouldShowStepFreezeControl(state, meta), false, "Must NOT scare user with drop banner when consecutiveFails < 2");

  // Day 3 opens on 1st Plateau (consecutiveFails === 1) -> STILL hidden (next shift cannot drop even if Day 3 fails)!
  const day3Start = t0 + 2 * 86400000;
  meta = getPrepStepMeta(state, day3Start);
  assert.equal(meta.isPlateauToday, true);
  assert.equal(meta.consecutiveFails, 1);
  assert.equal(shouldShowStepFreezeControl(state, meta), false, "Must stay hidden on 1st Plateau");

  // Day 3 also fails (<60%) -> Day 4 opens with consecutiveFails === 2 (REAL drop threat on 3rd shift!) -> visible at wake!
  state.smokeHistory.push(
    { timestamp: day3Start, type: "regular", trigger: "wake" },
    { timestamp: day3Start + 15 * 60000, type: "emergency", trigger: "habit" },
    { timestamp: day3Start + 30 * 60000, type: "emergency", trigger: "habit" }
  );
  const day4Start = t0 + 3 * 86400000;
  meta = getPrepStepMeta(state, day4Start);
  assert.equal(meta.consecutiveFails, 2);
  assert.equal(shouldShowStepFreezeControl(state, meta), true, "Must appear at wake-up of 3rd decisive shift");

  // User starts Day 4 green (1st stick on time = 100% >= 60%) -> hides while green!
  state.smokeHistory.push({ timestamp: day4Start, type: "regular", trigger: "wake" });
  meta = getPrepStepMeta(state, day4Start + 10 * 60000);
  assert.equal(shouldShowStepFreezeControl(state, meta), false, "Must hide while current shift is green >=60%");

  // User logs 1 early stick on Day 4 (now 1 з 2 = 50% < 60% with consecutiveFails === 2) -> immediately surfaces real drop warning!
  state.smokeHistory.push({ timestamp: day4Start + 15 * 60000, type: "emergency", trigger: "habit" });
  meta = getPrepStepMeta(state, day4Start + 20 * 60000);
  assert.equal(shouldShowStepFreezeControl(state, meta), true, "Must appear when 3rd shift drops <60%");

  // User enables Hold ("freeze") -> stays visible even when shift turns green so user can click "Зняти утримання"!
  state.stepControlEvents.push({ timestamp: day4Start + 21 * 60000, action: "freeze" });
  state.smokeHistory.push(
    { timestamp: day4Start + 90 * 60000, type: "regular", trigger: "craving" },
    { timestamp: day4Start + 170 * 60000, type: "regular", trigger: "craving" }
  );
  meta = getPrepStepMeta(state, day4Start + 180 * 60000);
  assert.equal(meta.isFrozenNow, true);
  assert.equal(shouldShowStepFreezeControl(state, meta), true, "Active Hold must remain visible to allow unfreezing");

  // Unfreezing before Day 5 arms Grace Shift -> visible at Day 5 wake-up, then vanishes once Day 5 is green!
  const day5Start = t0 + 4 * 86400000;
  state.stepControlEvents.push({ timestamp: day5Start - 60000, action: "unfreeze" });
  meta = getPrepStepMeta(state, day5Start);
  assert.equal(meta.isGraceShiftNow, true);
  assert.equal(shouldShowStepFreezeControl(state, meta), true, "Must appear at wake-up of Grace Shift");

  state.smokeHistory.push(
    { timestamp: day5Start, type: "regular", trigger: "wake" },
    { timestamp: day5Start + 90 * 60000, type: "regular", trigger: "craving" }
  );
  meta = getPrepStepMeta(state, day5Start + 100 * 60000);
  assert.equal(shouldShowStepFreezeControl(state, meta), false, "Must hide once Grace Shift is green >=60%");
});

test("Journal timeline computes real pause deltas (+XX хв, після сну), day summaries, and filters (all / early / untagged) preserving original indices", () => {
  const day1 = new Date(2026, 11, 24, 22, 0, 0).getTime();
  const day2Wake = new Date(2026, 11, 25, 6, 40, 0).getTime(); // 8h40m = 520m sleep!
  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [
      { timestamp: day1, type: "regular", trigger: "craving" },
      { timestamp: day1 + 18 * 60000, type: "emergency", trigger: "habit" },
      { timestamp: day1 + 88 * 60000, type: "regular", trigger: "none" },
      { timestamp: day2Wake, type: "regular", trigger: "wake" },
      { timestamp: day2Wake + 32 * 60000, type: "emergency", trigger: "none" },
    ],
    settings: { oldHabit: 30, prepDurationDays: 21, autoStepProtocol: true },
  });

  const now = day2Wake + 40 * 60000;
  const allRes = buildJournalTimelineEntries(state, "all", now);
  assert.equal(allRes.totalCount, 5);
  assert.equal(allRes.earlyCount, 2);
  assert.equal(allRes.untaggedCount, 2);
  assert.equal(allRes.filteredEntries.length, 5);

  // Newest stick (origIdx 4): +32 хв early
  assert.equal(allRes.filteredEntries[0].origIdx, 4);
  assert.equal(allRes.filteredEntries[0].pauseText, "+32 хв");
  assert.equal(allRes.filteredEntries[0].pauseTone, "is-early");

  // Wake stick (origIdx 3): 432m (7г 12хв) after stick 2 -> після сну 7г 12хв!
  assert.equal(allRes.filteredEntries[1].origIdx, 3);
  assert.equal(allRes.filteredEntries[1].pauseText, "після сну 7г 12хв");
  assert.equal(allRes.filteredEntries[1].pauseTone, "is-wake");

  // Regular stick (origIdx 2): 70m (1г 10хв) after stick 1 -> +1г 10хв!
  assert.equal(allRes.filteredEntries[2].origIdx, 2);
  assert.equal(allRes.filteredEntries[2].pauseText, "+1г 10хв");
  assert.equal(allRes.filteredEntries[2].pauseTone, "is-ok");

  // Filter "early" keeps exact origIdx 4 and 1!
  const earlyRes = buildJournalTimelineEntries(state, "early", now);
  assert.deepEqual(
    earlyRes.filteredEntries.map((e) => e.origIdx),
    [4, 1]
  );

  // Filter "untagged" keeps exact origIdx 4 and 2!
  const untaggedRes = buildJournalTimelineEntries(state, "untagged", now);
  assert.deepEqual(
    untaggedRes.filteredEntries.map((e) => e.origIdx),
    [4, 2]
  );

  assert.equal(formatCompactPauseMin(18), "18 хв");
  assert.equal(formatCompactPauseMin(60), "1 год");
  assert.equal(formatCompactPauseMin(70), "1г 10хв");
});

test("Wake strip never claims clean blood after sleep and plasma nicotine clearance tracks true half-life from last stick", () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const appSrc = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  const htmlSrc = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  assert.ok(!appSrc.includes("Кров чиста на"), "Wake banner must never claim clean blood while cotinine remains");
  assert.ok(!htmlSrc.includes("Кров чиста на"), "HTML must never claim clean blood");

  const t0 = Date.UTC(2026, 11, 25, 8, 0, 0);
  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [{ timestamp: t0, type: "regular", trigger: "wake" }],
    settings: { oldHabit: 30, prepDurationDays: 21, autoStepProtocol: true },
  });

  // Immediately after 1 stick (even with oldHabit=30), plasma clearance since last stick is 0%, not 84%!
  assert.equal(calculateBioCore(state, t0, getPrepStepMeta(state, t0)).plasmaClearPct, 0);
  assert.equal(
    calculateBioCore(state, t0 + 2 * 3600000, getPrepStepMeta(state, t0 + 2 * 3600000)).plasmaClearPct,
    50
  );
  assert.equal(
    calculateBioCore(state, t0 + 8 * 3600000, getPrepStepMeta(state, t0 + 8 * 3600000)).plasmaClearPct,
    94
  );
});

test("recalculateAllStickTypes cascades full history on Journal or Settings change and preserves wake status after isolated night stick", () => {
  const t0 = Date.UTC(2026, 11, 15, 8, 0, 0);
  // oldHabit=20, 7 steps -> step 1 = 60m, step 2 = 75m
  // Session 1: 4 sticks -> 1 reg (65m), 1 em (30m), 1 em (40m) => 1/3 = 33% (<60% -> Session 2 stays at 60m!)
  const s2Start = t0 + 12 * 3600000;
  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [
      { timestamp: t0, type: "regular", trigger: "wake" },
      { timestamp: t0 + 65 * 60000, type: "regular", trigger: "craving" },
      { timestamp: t0 + 95 * 60000, type: "emergency", trigger: "habit" },
      { timestamp: t0 + 135 * 60000, type: "emergency", trigger: "habit" },
      // Session 2: stick at +65m (regular under 60m plateau, BUT emergency if Session 1 passed and advanced to 75m!)
      { timestamp: s2Start, type: "regular", trigger: "wake" },
      { timestamp: s2Start + 65 * 60000, type: "regular", trigger: "craving" },
    ],
    settings: { oldHabit: 20, prepDurationDays: 7, autoStepProtocol: true },
  });

  // Delete the two emergency sticks in Session 1 -> Session 1 becomes 1/1 = 100% -> Session 2 advances to 75m -> +65m stick MUST cascade to "emergency"!
  state.smokeHistory.splice(2, 2);
  applyJournalMutationRecalc(state, [2], s2Start + 90 * 60000);
  assert.equal(state.smokeHistory[3].type, "emergency");

  // Isolated night stick (03:00 after 5h sleep, followed by 07:30 after 4.5h sleep): BOTH must show as wake sticks in Journal!
  const n0 = Date.UTC(2026, 11, 20, 22, 0, 0);
  const nightState = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [
      { timestamp: n0 - 3600000, type: "regular", trigger: "craving" },
      { timestamp: n0, type: "regular", trigger: "bed" },
      { timestamp: n0 + 5 * 3600000, type: "regular", trigger: "wake" },
      { timestamp: n0 + 9.5 * 3600000, type: "regular", trigger: "wake" },
      { timestamp: n0 + 10.7 * 3600000, type: "regular", trigger: "craving" },
    ],
    settings: { oldHabit: 20, prepDurationDays: 14, autoStepProtocol: true },
  });
  const jRes = buildJournalTimelineEntries(nightState, "all", n0 + 11 * 3600000);
  assert.equal(jRes.filteredEntries[1].pauseTone, "is-wake");
  assert.match(jRes.filteredEntries[1].pauseText, /^після сну/);
  assert.equal(jRes.filteredEntries[2].pauseTone, "is-wake");
});

test("IQOS7 codec preserves exact second-level timestamps for step freeze, urges, HeaTPAQ, and wake delays", async () => {
  const baseSecTs = Date.UTC(2026, 11, 20, 12, 34, 20); // 12:34:20
  const freezeAfterStickTs = baseSecTs + 25000; // 12:34:45 (same minute, 25s AFTER last stick!)
  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [
      { timestamp: baseSecTs - 3600000, type: "regular", trigger: "wake" },
      { timestamp: baseSecTs - 2400000, type: "emergency", trigger: "habit" },
      { timestamp: baseSecTs, type: "emergency", trigger: "habit" },
      { timestamp: baseSecTs + 8 * 3600000 + 17000, type: "regular", trigger: "wake" },
    ],
    urgeHistory: [{ timestamp: baseSecTs + 13000, phase: "prep" }],
    heatpaqHistory: [{ timestamp: baseSecTs + 39000, score: 26, answers: new Array(13).fill(2) }],
    stepControlEvents: [{ timestamp: freezeAfterStickTs, action: "freeze" }],
    wakeDelayHistory: [
      { timestamp: baseSecTs + 8 * 3600000 + 17000, sleepMin: 480, delayMin: 24 },
    ],
    settings: { oldHabit: 20, prepDurationDays: 14, autoStepProtocol: true },
  });

  const encoded = await encodeRecoveryString(state);
  const decoded = await decodeRecoveryInput(encoded);
  const restored = sanitizeAppData(decoded.data);

  assert.equal(restored.stepControlEvents[0].timestamp, freezeAfterStickTs);
  assert.equal(restored.urgeHistory[0].timestamp, baseSecTs + 13000);
  assert.equal(restored.heatpaqHistory[0].timestamp, baseSecTs + 39000);
  assert.equal(restored.wakeDelayHistory[0].timestamp, baseSecTs + 8 * 3600000 + 17000);
});

test("summarizeAllTimeWakeDelays formats all-time morning hold stats cleanly", () => {
  const empty = summarizeAllTimeWakeDelays([]);
  assert.equal(empty.count, 0);
  assert.match(empty.text, /Весь час:/);

  const populated = summarizeAllTimeWakeDelays([
    { timestamp: 1000, sleepMin: 450, delayMin: 10 },
    { timestamp: 2000, sleepMin: 480, delayMin: 22 },
    { timestamp: 3000, sleepMin: 500, delayMin: 28 },
  ]);
  assert.equal(populated.count, 3);
  assert.equal(populated.avgMin, 20);
  assert.equal(populated.maxMin, 28);
  assert.equal(populated.goalHits, 2);
  assert.equal(populated.text, "Весь час: сер. +20 хв · макс. +28 хв · 20+ хв: 2/3");
});

test("Context-aware trigger filtering splits 2x2 regular vs slip motives and predicts Journal timestamp stick types without mutating legacy history", () => {
  assert.deepEqual(REGULAR_TRIGGERS, ["craving", "wake", "meal", "bed"]);
  assert.deepEqual(SLIP_TRIGGERS, ["habit", "stress", "meal", "bed"]);

  assert.deepEqual(getAllowedTriggersForType("regular"), ["craving", "wake", "meal", "bed"]);
  assert.deepEqual(getAllowedTriggersForType("emergency"), ["habit", "stress", "meal", "bed"]);
  assert.deepEqual(getAllowedTriggersForType("slip"), ["habit", "stress", "meal", "bed"]);

  assert.equal(isTriggerAllowedForType("craving", "regular"), true);
  assert.equal(isTriggerAllowedForType("wake", "regular"), true);
  assert.equal(isTriggerAllowedForType("stress", "regular"), false);
  assert.equal(isTriggerAllowedForType("habit", "regular"), false);
  assert.equal(isTriggerAllowedForType("meal", "regular"), true);
  assert.equal(isTriggerAllowedForType("bed", "regular"), true);
  assert.equal(isTriggerAllowedForType("none", "regular"), true);

  assert.equal(isTriggerAllowedForType("habit", "emergency"), true);
  assert.equal(isTriggerAllowedForType("stress", "emergency"), true);
  assert.equal(isTriggerAllowedForType("craving", "emergency"), false);
  assert.equal(isTriggerAllowedForType("wake", "emergency"), false);
  assert.equal(isTriggerAllowedForType("meal", "emergency"), true);
  assert.equal(isTriggerAllowedForType("bed", "slip"), true);
  assert.equal(isTriggerAllowedForType("none", "slip"), true);

  const t0 = Date.UTC(2026, 11, 28, 8, 0, 0);
  // Step 1 for oldHabit=20 is 60 min pause. Include a legacy historical emergency stick with "craving" to verify non-mutation!
  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [
      { timestamp: t0, type: "regular", trigger: "wake" },
      { timestamp: t0 + 25 * 60000, type: "emergency", trigger: "craving" },
      { timestamp: t0 + 95 * 60000, type: "regular", trigger: "meal" },
    ],
    settings: { oldHabit: 20, prepDurationDays: 14, autoStepProtocol: true },
  });

  // Historical mismatched trigger on stick[1] must stay untouched on load and on recalculateAllStickTypes
  assert.equal(state.smokeHistory[1].trigger, "craving");
  recalculateAllStickTypes(state);
  assert.equal(state.smokeHistory[1].type, "emergency");
  assert.equal(state.smokeHistory[1].trigger, "craving");

  // Predicting a backdated stick 30m after stick[2] (<60m) -> "emergency", whereas 65m after stick[2] (>=60m) -> "regular"
  const snapshotBefore = JSON.stringify(state.smokeHistory);
  assert.equal(predictStickTypeAtTimestamp(state, t0 + 125 * 60000, -1), "emergency");
  assert.equal(predictStickTypeAtTimestamp(state, t0 + 160 * 60000, -1), "regular");
  assert.equal(JSON.stringify(state.smokeHistory), snapshotBefore, "predictStickTypeAtTimestamp must never mutate state");

  // Editing stick[2] (excludeIndex = 2): moving it to t0 + 50m (25m after stick[1]) -> "emergency"; moving to t0 + 90m (65m after stick[1]) -> "regular"
  assert.equal(predictStickTypeAtTimestamp(state, t0 + 50 * 60000, 2), "emergency");
  assert.equal(predictStickTypeAtTimestamp(state, t0 + 90 * 60000, 2), "regular");

  // Phase 2 Quit mode: any timestamp >= quitStartTime predicts "slip"
  const quitState = sanitizeAppData({
    ...state,
    phase: "quit",
    quitStartTime: t0 + 120 * 60000,
  });
  assert.equal(predictStickTypeAtTimestamp(quitState, t0 + 150 * 60000, -1), "slip");
});

test("analyzeRhythmMetrics includes full sleep gaps in all-time average pause, uses 24h pre-app baseline, and updates seamlessly during long open pauses without dipping on next stick", () => {
  const t0 = Date.UTC(2026, 11, 20, 8, 0, 0);
  // Day 1: 3 sticks with two 50m daytime pauses (08:00, 08:50, 09:40)
  // Sleep: 9h 20m = 560m gap until Day 2 morning stick at 19:00
  // Day 2: 1 more stick 60m later at 20:00
  // Closed intervals WITH sleep: [50, 50, 560, 60] => sum = 720m / 4 = 180m (whereas waking-only was (50+50+60)/3 = 53m)
  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [
      { timestamp: t0, type: "regular", trigger: "wake" },
      { timestamp: t0 + 50 * 60000, type: "regular", trigger: "craving" },
      { timestamp: t0 + 100 * 60000, type: "regular", trigger: "craving" },
      { timestamp: t0 + 660 * 60000, type: "regular", trigger: "wake" },
      { timestamp: t0 + 720 * 60000, type: "regular", trigger: "meal" },
    ],
    settings: { oldHabit: 30, prepDurationDays: 21, autoStepProtocol: true },
  });

  // 10 minutes after last stick (10m < 180m closed average): open tail must NOT drag down the 180m all-time average
  const nowSoon = t0 + 730 * 60000;
  const metaSoon = getPrepStepMeta(state, nowSoon);
  const rSoon = analyzeRhythmMetrics(
    state.smokeHistory,
    metaSoon.shiftInfo,
    state.settings.oldHabit,
    metaSoon.intervalMinutes,
    nowSoon
  );

  assert.equal(rSoon.allIntervals.length, 4);
  assert.equal(rSoon.wakingIntervals.length, 3);
  assert.equal(rSoon.wakingAllTimeAvgMin, 53);
  assert.equal(rSoon.shiftAvgMin, 60);
  assert.equal(rSoon.allTimeAvgMin, 180, "All-time average pause must include 560m sleep gap");
  assert.equal(rSoon.baselineAvgMin, 48, "24h baseline for 30 sticks/day is 1440 / 30 = 48m");
  assert.equal(rSoon.deltaMin, 132);
  assert.equal(rSoon.baselineLabel, "До старту: ~48 хв");

  // Next morning after 10 hours (600m > 180m) of sleep BEFORE logging the morning stick:
  // Live open gap (600m) already contributes: (720 + 600) / 5 = 264m!
  const nowWakeBeforeStick = t0 + (720 + 600) * 60000;
  const metaWake = getPrepStepMeta(state, nowWakeBeforeStick);
  const rWake = analyzeRhythmMetrics(
    state.smokeHistory,
    metaWake.shiftInfo,
    state.settings.oldHabit,
    metaWake.intervalMinutes,
    nowWakeBeforeStick
  );
  assert.equal(rWake.allTimeAvgMin, 264);

  // User logs the morning stick at that exact timestamp: closed average becomes (720 + 600) / 5 = 264m with zero jump!
  state.smokeHistory.push({ timestamp: nowWakeBeforeStick, type: "regular", trigger: "wake" });
  const metaAfterStick = getPrepStepMeta(state, nowWakeBeforeStick + 5000);
  const rAfterStick = analyzeRhythmMetrics(
    state.smokeHistory,
    metaAfterStick.shiftInfo,
    state.settings.oldHabit,
    metaAfterStick.intervalMinutes,
    nowWakeBeforeStick + 5000
  );
  assert.equal(rAfterStick.allTimeAvgMin, 264);
  assert.equal(
    computePeriodPauseAvgMin(
      rAfterStick.allIntervals,
      state.smokeHistory,
      nowWakeBeforeStick + 5000,
      0,
      metaAfterStick.intervalMinutes
    ),
    264
  );
});

test("formatStreakCardValue keeps prep streak strictly in minutes (e.g. 64 хв, 540 хв) and uses readable hours/days in full quit mode", () => {
  assert.equal(formatStreakCardValue(null, 0, "prep"), "Чекає 1-й стік");
  assert.equal(formatStreakCardValue(1798700000000, 0, "prep"), "0 хв");
  assert.equal(formatStreakCardValue(1798700000000, 64, "prep"), "64 хв");
  assert.equal(formatStreakCardValue(1798700000000, 540, "prep"), "540 хв");
  assert.equal(formatStreakCardValue(1798700000000, 1500, "prep"), "1500 хв");
  assert.equal(formatStreakCardValue(1798700000000, 64, "quit"), "1 година 4 хв");
  assert.equal(formatStreakCardValue(1798700000000, 1500, "quit"), "1 день 1 год");
});

test("Sleep mode never triggers while app screen stays unlocked or with <4h screen-closed gaps, removes 2h probable-sleep copy, and round-trips awake daytime 4h+ pauses via IQOS7", async () => {
  const appSrc = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  assert.ok(!appSrc.includes("імовірний сон"), "2h probable sleep text must be completely removed");
  assert.ok(!appSrc.includes("Режим сну"), "2h sleep mode badge text must be completely removed");

  const t0 = Date.UTC(2027, 0, 2, 9, 0, 0);
  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [{ timestamp: t0, type: "regular", trigger: "wake" }],
    settings: { oldHabit: 30, prepDurationDays: 21, autoStepProtocol: true },
  });

  // Scenario A: User stays in unlocked app / checks every 30m for 4.5 hours (270m >= 240m) -> NEVER triggers sleep!
  for (let m = 0; m <= 270; m += 30) {
    syncSleepGate(state, t0 + m * 60000, true, 65);
  }
  const metaAwake270 = getPrepStepMeta(state, t0 + 270 * 60000);
  assert.equal(metaAwake270.shiftInfo.isQuietSleepNow, false);
  assert.equal(metaAwake270.shiftInfo.willNextStickBeWakeUp, false, "Unlocked/active screen must never trigger sleep");
  assert.equal(metaAwake270.shiftInfo.smokedInCurrentShift, 1);

  // User smokes Stick #2 at +270m after staying awake -> marked awake:true, stays in Session #1 (2 sticks, NO session split!)
  const tStick2 = t0 + 270 * 60000;
  state.smokeHistory.push({ timestamp: tStick2, type: "regular", trigger: "craving", awake: true });
  state.lastSmokeTime = tStick2;
  syncSleepGate(state, tStick2, true, 65);

  const metaAfterStick2 = getPrepStepMeta(state, tStick2 + 5 * 60000);
  assert.equal(metaAfterStick2.shiftInfo.sessions.length, 1, "4.5h daytime pause without locked screen must NOT split session");
  assert.equal(metaAfterStick2.shiftInfo.smokedInCurrentShift, 2);

  // Journal shows +4г 30хв regular daytime pause, NOT "після сну"
  const jEntries = buildJournalTimelineEntries(state, "all", tStick2 + 5 * 60000);
  assert.equal(jEntries.filteredEntries[0].pauseText, "+4г 30хв");
  assert.equal(jEntries.filteredEntries[0].pauseTone, "is-ok");

  // IQOS7 round-trip preserves awake:true on Stick #2 without mutating Stick #1
  const code = await encodeRecoveryString(state);
  const restored = sanitizeAppData((await decodeRecoveryInput(code)).data);
  assert.equal(restored.smokeHistory[0].awake, undefined);
  assert.equal(restored.smokeHistory[1].awake, true);
  assert.equal(getPrepStepMeta(restored, tStick2 + 5 * 60000).shiftInfo.sessions.length, 1);

  // Scenario B: User stays in app for 1h after Stick #2, then locks screen continuously for 5h (>= 4h) -> REAL sleep confirmed!
  syncSleepGate(state, tStick2 + 60 * 60000, true, 65);
  syncSleepGate(state, tStick2 + 60 * 60000, false, 65); // screen locked at +60m
  const realWakeTs = tStick2 + 360 * 60000; // unlocked 5h later (+360m total, 300m continuous hidden gap >= 240m)
  const wakeGate = syncSleepGate(state, realWakeTs, true, 65);
  assert.equal(wakeGate.sleepConfirmed, true);
  const metaRealWake = getPrepStepMeta(state, realWakeTs);
  assert.equal(metaRealWake.shiftInfo.willNextStickBeWakeUp, true, "5h continuous locked screen must trigger sleep/wake");
});

test("Option A redesign: live pause progress ring, self-explanatory pause hold copy, and shift on-schedule adherence KPI card", () => {
  const t0 = Date.UTC(2027, 0, 2, 8, 0, 0);
  // Day 1 passes -> Step 2 (prevStepInterval < intervalMinutes)
  const day2 = t0 + 86400000;
  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [
      { timestamp: t0, type: "regular", trigger: "wake" },
      { timestamp: t0 + 70 * 60000, type: "regular", trigger: "craving" },
      { timestamp: t0 + 140 * 60000, type: "regular", trigger: "craving" },
      { timestamp: day2, type: "regular", trigger: "wake" },
    ],
    settings: { oldHabit: 30, prepDurationDays: 21, autoStepProtocol: true },
  });

  // 1st stick of Day 2 shift (after 24h sleep): counted immediately as 1 з 1 стіка = 100%!
  let meta = getPrepStepMeta(state, day2 + 20 * 60000);
  let adh = computeCurrentShiftAdherence(state, meta);
  assert.equal(adh.hasEvaluated, true);
  assert.equal(adh.pct, 100);
  assert.equal(adh.valueText, "100%");
  assert.equal(adh.tone, "val-good");
  assert.equal(adh.subText, "1 з 1 стіка · ≥60%");

  // Live pause ring halfway through target interval -> amber ~50%
  const halfMs = (meta.intervalMinutes * 60000) / 2;
  const ringHalf = computeLiveRingState(state, meta, { arcPct: 10 }, halfMs, halfMs);
  assert.equal(ringHalf.ringTone, "amber");
  assert.equal(ringHalf.ringPct, 50);

  // Once countdown finishes (remainingMs <= 0) -> emerald 100%
  const ringDone = computeLiveRingState(state, meta, { arcPct: 10 }, 0, meta.intervalMinutes * 60000);
  assert.equal(ringDone.ringTone, "emerald");
  assert.equal(ringDone.ringPct, 100);

  // Add 3 more sticks in Day 2 shift (total 4 sticks: 3 regular, 1 emergency) -> 3/4 = 75% ("3 з 4 стіків · ≥60%")
  state.smokeHistory.push(
    { timestamp: day2 + 35 * 60000, type: "emergency", trigger: "habit" },
    { timestamp: day2 + 110 * 60000, type: "regular", trigger: "craving" },
    { timestamp: day2 + 190 * 60000, type: "regular", trigger: "meal" }
  );
  meta = getPrepStepMeta(state, day2 + 195 * 60000);
  adh = computeCurrentShiftAdherence(state, meta);
  assert.equal(adh.hasEvaluated, true);
  assert.equal(adh.pct, 75);
  assert.equal(adh.passed, true);
  assert.equal(adh.tone, "val-good");
  assert.equal(adh.subText, "3 з 4 стіків · ≥60%");
  assert.equal(shouldShowStepFreezeControl(state, meta, adh), false, "No banner on green shift");

  // Fail Day 2 and Day 3 so Day 4 has consecutiveFails === 2, then drop <60% on Day 4 (1 wake + 2 early = 1/3 = 33%)
  state.smokeHistory.push(
    { timestamp: day2 + 205 * 60000, type: "emergency", trigger: "habit" },
    { timestamp: day2 + 215 * 60000, type: "emergency", trigger: "stress" },
    { timestamp: day2 + 225 * 60000, type: "emergency", trigger: "habit" },
    { timestamp: day2 + 235 * 60000, type: "emergency", trigger: "habit" }
  );
  const day3 = day2 + 86400000;
  state.smokeHistory.push(
    { timestamp: day3, type: "regular", trigger: "wake" },
    { timestamp: day3 + 15 * 60000, type: "emergency", trigger: "habit" },
    { timestamp: day3 + 30 * 60000, type: "emergency", trigger: "habit" }
  );
  const day4 = day3 + 86400000;
  state.smokeHistory.push(
    { timestamp: day4, type: "regular", trigger: "wake" },
    { timestamp: day4 + 15 * 60000, type: "emergency", trigger: "habit" },
    { timestamp: day4 + 30 * 60000, type: "emergency", trigger: "stress" }
  );
  meta = getPrepStepMeta(state, day4 + 35 * 60000);
  adh = computeCurrentShiftAdherence(state, meta);
  assert.equal(adh.pct, 33);
  assert.equal(adh.passed, false);
  assert.equal(adh.tone, "val-warn");
  assert.equal(adh.subText, "1 з 3 стіків · ≥60%");
  assert.equal(shouldShowStepFreezeControl(state, meta, adh), true);

  const warnCopy = buildStepProtectionCopy(meta, adh);
  assert.equal(warnCopy.tone, "is-warn");
  assert.match(warnCopy.text, /3-тя зміна <60%/);
  assert.doesNotMatch(warnCopy.text, /Важка зміна/);
  assert.equal(warnCopy.btnLabel, `Утримати ${meta.intervalMinutes} хв`);

  state.stepControlEvents.push({ timestamp: day4 + 36 * 60000, action: "freeze" });
  const frozenMeta = getPrepStepMeta(state, day4 + 40 * 60000);
  const frozenCopy = buildStepProtectionCopy(frozenMeta, adh);
  assert.equal(frozenCopy.tone, "is-frozen");
  assert.match(frozenCopy.text, /утримується/);
  assert.equal(frozenCopy.btnLabel, "Зняти утримання");
});

test("v7.0 Stealth Anodized Chronograph: linear chronograph scale ticks, plain-Ukrainian level header without jargon, and zero legacy lung assets", () => {
  const spec65 = buildChronographScaleSpec(65, false);
  assert.equal(spec65.key, "prep-65");
  assert.deepEqual(
    spec65.labels.map((l) => l.text),
    ["00", "10", "20", "30", "40", "50", "65"]
  );
  assert.equal(spec65.labels[spec65.labels.length - 1].isGoal, true);

  const spec70 = buildChronographScaleSpec(70, false);
  assert.deepEqual(
    spec70.labels.map((l) => l.text),
    ["00", "10", "20", "30", "40", "50", "60", "70"]
  );

  // Close target (e.g. 62m) suppresses cramped 60m label so 62 never overlaps
  const spec62 = buildChronographScaleSpec(62, false);
  assert.deepEqual(
    spec62.labels.map((l) => l.text),
    ["00", "10", "20", "30", "40", "50", "62"]
  );

  const spec140 = buildChronographScaleSpec(140, false);
  assert.deepEqual(
    spec140.labels.map((l) => l.text),
    ["00", "20", "40", "60", "80", "100", "120", "140"]
  );

  const specQuit = buildChronographScaleSpec(60, true);
  assert.equal(specQuit.key, "quit-56d");
  assert.deepEqual(
    specQuit.labels.map((l) => l.text),
    ["0д", "14д", "28д", "42д", "56д"]
  );

  // Verify human-readable level status replaces "Крок 1 / Сходинка / Плато"
  const t0 = Date.UTC(2027, 0, 1, 8, 0, 0);
  const state = sanitizeAppData({
    onboarded: true,
    phase: "prep",
    smokeHistory: [
      { timestamp: t0, type: "regular", trigger: "wake" },
      { timestamp: t0 + 20 * 60000, type: "emergency", trigger: "habit" },
      { timestamp: t0 + 40 * 60000, type: "emergency", trigger: "habit" },
      { timestamp: t0 + 86400000, type: "regular", trigger: "wake" },
    ],
    settings: { oldHabit: 30, prepDurationDays: 21, autoStepProtocol: true },
  });
  const meta = getPrepStepMeta(state, t0 + 86400000 + 10 * 60000);
  assert.equal(meta.stepTitle, "Рівень 1 із 21");
  assert.match(meta.stepSub, /^Закріплюємо паузу \d+ хв$/);

  // Ensure legacy lungs_1..5.webp references are completely removed from HTML, CSS, JS, and SW
  for (const rel of ["index.html", "style.css", "sw.js", "js/app.js"]) {
    const txt = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.ok(!txt.includes("lungs_"), `${rel} must not reference retired lungs_*.webp assets`);
  }
});

test("v7.0.1 Multi-color problem-zone heatmap spectrum and Today -> Rhythm -> Body tab priority", () => {
  assert.equal(HEATMAP_PALETTE.length, 10);
  // Multi-week 24h style distribution where every slot has >= 11 sticks:
  // Slot 0: calm morning (8 on-time, 6 early = 14)
  // Slot 1: disciplined high-volume evening (19 on-time, 6 early = 25)
  // Slot 2: moderate midday (10 on-time, 13 early = 23)
  // Slot 3: severe night breakdown zone (7 on-time, 22 early = 29)
  const levels = computeHeatmapSlotLevels([8, 19, 10, 7], [6, 6, 13, 22], [true, true, true, true]);
  assert.equal(levels[0], 1, "Calmest low-slip hour must map to emerald green level 1");
  assert.ok(levels[1] <= 4, `Mostly on-time hour (19 ok / 6 early) must stay green/lime, got ${levels[1]}`);
  assert.ok(levels[2] >= 5 && levels[2] <= 7, `Moderate slip hour must map to amber/orange, got ${levels[2]}`);
  assert.equal(levels[3], 9, "Peak slip problem zone must map to vivid crimson level 9");

  // 100% disciplined history with 0 early slips never false-alarms into red/crimson (>5)
  const cleanLevels = computeHeatmapSlotLevels([2, 6, 12], [0, 0, 0], [true, true, true]);
  assert.ok(Math.max(...cleanLevels) <= 5, "Zero-slip history must stay within green-to-amber range");

  // Verify tab & panel order in index.html is strictly Сьогодні -> Ритм -> Тіло
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const panelMatches = [...html.matchAll(/data-tab-panel="([a-z]+)"/g)].map((m) => m[1]);
  const tabBtnMatches = [...html.matchAll(/data-tab-target="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(panelMatches, ["today", "rhythm", "body"]);
  assert.deepEqual(tabBtnMatches, ["today", "rhythm", "body"]);

  // Verify v7.0.3 Pixel 6 Pro (484x1048 compact DPI) full-bleed shell, 1:1 pixel dynamic SVG ruler (zero card/SVG stretching), and manifest theme color
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  assert.equal(manifest.theme_color, "#111214");
  assert.equal(manifest.background_color, "#111214");
  const specWide = buildChronographScaleSpec(65, false, 414);
  assert.equal(specWide.width, 414);
  assert.equal(specWide.labels[specWide.labels.length - 1].x, 414);
  const css = fs.readFileSync(path.join(ROOT, "style.css"), "utf8");
  assert.doesNotMatch(css, /\.chrono-module\s*\{[^}]*flex:\s*1\.35/);
  assert.doesNotMatch(css, /\.hw-tabbar\s*\{[^}]*max-width:\s*460px/);
});
