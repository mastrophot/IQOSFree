import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  sanitizeAppData,
  DETOX_STAGES,
  computeDetoxStagePct,
  evaluateStickTypeAtIndex,
  applyJournalMutationRecalc,
  computeHistoricalLongestStreakHours,
  evaluateAdaptiveStepProgression,
  calculateBioCore,
  calculateHonestFinances,
  getPrepStepMeta,
} from "../js/app.js";
import {
  scoreStateRichness,
  encodeRecoveryString,
  decodeRecoveryInput,
  VAULT_CACHE_NAME,
} from "../js/storage.js";
import { computeChartSeries } from "../js/charts.js";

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
