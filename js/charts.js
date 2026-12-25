import {
  formatAxisMoneyTick,
  formatMoney,
  getStickPluralForm,
  getWakeShiftMinutes,
  getWorldNowMs,
} from "./utils.js?v=28";

let chartState = null;
let resizeObserver = null;
let activeCanvas = null;

function addDayWindowHours(dayStartDate, clipStartMs, clipEndMs, acc) {
  if (clipEndMs <= clipStartMs) return;
  const y = dayStartDate.getFullYear();
  const m = dayStartDate.getMonth();
  const d = dayStartDate.getDate();
  for (let h = 0; h < 24; h++) {
    const slotStart = new Date(y, m, d, h, 0, 0, 0).getTime();
    const slotEnd = new Date(y, m, d, h + 1, 0, 0, 0).getTime();
    const span = Math.max(1, slotEnd - slotStart);
    const overlap = Math.max(0, Math.min(clipEndMs, slotEnd) - Math.max(clipStartMs, slotStart));
    if (overlap > 0) {
      acc[h] += overlap / span;
    }
  }
}

export function computeElapsedHoursBySlot(originMs, nowMs) {
  const acc = new Array(24).fill(0);
  if (!Number.isFinite(originMs) || !Number.isFinite(nowMs) || nowMs <= originMs) {
    return acc;
  }

  const startDay = new Date(originMs);
  startDay.setHours(0, 0, 0, 0);
  const endDay = new Date(nowMs);
  endDay.setHours(0, 0, 0, 0);

  if (startDay.getTime() === endDay.getTime()) {
    addDayWindowHours(startDay, originMs, nowMs, acc);
    return acc;
  }

  const nextDayAfterStart = new Date(
    startDay.getFullYear(),
    startDay.getMonth(),
    startDay.getDate() + 1,
    0,
    0,
    0,
    0
  );
  addDayWindowHours(startDay, originMs, nextDayAfterStart.getTime(), acc);

  const fullMiddleDays = Math.max(
    0,
    Math.round((endDay.getTime() - nextDayAfterStart.getTime()) / 86400000)
  );
  if (fullMiddleDays > 0) {
    for (let h = 0; h < 24; h++) {
      acc[h] += fullMiddleDays;
    }
  }

  addDayWindowHours(endDay, endDay.getTime(), nowMs, acc);
  return acc;
}

function buildBuckets(
  smokeHistory,
  period,
  appStartDate,
  targetIntervalMin = 60,
  shiftInfo = null,
  mode = "sticks",
  weeklyTargetIntervals = null,
  nowOverrideMs = null
) {
  const nowMs = Number.isFinite(nowOverrideMs) ? nowOverrideMs : getWorldNowMs();
  const now = new Date(nowMs);
  const labels = [];
  const fullLabels = [];
  const regularCounts = [];
  const emergencyCounts = [];
  const avgIntervalsMin = [];
  const slotTargetIntervals = [];
  const activeSlotFlags = [];
  const slotWindows = [];

  // Map every stick timestamp to its historical session target pause
  const sessions = shiftInfo && Array.isArray(shiftInfo.sessions) ? shiftInfo.sessions : [];
  const stickTargetMap = new Map();
  for (const sess of sessions) {
    const sessTarget = Number(sess.targetInterval) || Number(targetIntervalMin) || 60;
    for (const st of sess.sticks) {
      stickTargetMap.set(st.timestamp, sessTarget);
    }
  }

  const intervalEvents = [];
  for (let i = 1; i < smokeHistory.length; i++) {
    const curTs = smokeHistory[i].timestamp;
    const prevTs = smokeHistory[i - 1].timestamp;
    const ivTarget = stickTargetMap.get(curTs) ?? (Number(targetIntervalMin) || 60);
    const sleepCutoffMin = getWakeShiftMinutes(ivTarget);
    const gapMin = (curTs - prevTs) / 60000;
    if (gapMin > 0 && gapMin < sleepCutoffMin) {
      intervalEvents.push({
        startTs: prevTs,
        timestamp: curTs,
        gapMin,
        targetMin: ivTarget,
      });
    }
  }

  if (period === "day") {
    const elapsedByHour = computeElapsedHoursBySlot(appStartDate || nowMs, nowMs);
    const slotGaps = Array.from({ length: 24 }, () => []);
    const slotTargets = Array.from({ length: 24 }, () => []);
    for (let i = 0; i < 24; i++) {
      const hh = String(i).padStart(2, "0");
      const endHh = i === 23 ? "24:00" : `${String(i + 1).padStart(2, "0")}:00`;
      labels.push(hh);
      fullLabels.push(`${hh}:00–${endHh}`);
      regularCounts.push(0);
      emergencyCounts.push(0);
      activeSlotFlags.push(elapsedByHour[i] > 0);
      slotWindows.push({ elapsedHours: elapsedByHour[i] });
    }

    for (const s of smokeHistory) {
      const idx = Math.min(23, Math.max(0, new Date(s.timestamp).getHours()));
      if (s.type === "emergency" || s.type === "slip") emergencyCounts[idx]++;
      else regularCounts[idx]++;
    }

    for (const iv of intervalEvents) {
      const idx = Math.min(23, Math.max(0, new Date(iv.timestamp).getHours()));
      slotGaps[idx].push(iv.gapMin);
      slotTargets[idx].push(iv.targetMin);
    }

    for (let i = 0; i < 24; i++) {
      const arr = slotGaps[i];
      const tArr = slotTargets[i];
      avgIntervalsMin.push(arr.length > 0 ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0);
      slotTargetIntervals.push(
        tArr.length > 0 ? Math.round(tArr.reduce((a, b) => a + b, 0) / tArr.length) : null
      );
    }
  } else if (period === "week") {
    for (let i = 6; i >= 0; i--) {
      const slotIdx = 6 - i;
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const nextD = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i + 1);
      const weekday = d.toLocaleDateString("uk-UA", { weekday: "short" });
      const shortDate = d.toLocaleDateString("uk-UA", { day: "numeric", month: "short" });
      labels.push(weekday.charAt(0).toUpperCase() + weekday.slice(1));
      fullLabels.push(i === 0 ? `Сьогодні (${shortDate})` : `${labels[labels.length - 1]}, ${shortDate}`);

      const startOfDay = d.getTime();
      const endOfDay = nextD.getTime();
      let reg = 0;
      let em = 0;
      const dayGaps = [];
      const dayTargets = [];

      for (const s of smokeHistory) {
        if (s.timestamp >= startOfDay && s.timestamp < endOfDay) {
          if (s.type === "emergency" || s.type === "slip") em++;
          else reg++;
        }
      }
      for (const iv of intervalEvents) {
        if (iv.timestamp >= startOfDay && iv.timestamp < endOfDay) {
          dayGaps.push(iv.gapMin);
          dayTargets.push(iv.targetMin);
        }
      }

      regularCounts.push(reg);
      emergencyCounts.push(em);
      avgIntervalsMin.push(dayGaps.length > 0 ? Math.round(dayGaps.reduce((a, b) => a + b, 0) / dayGaps.length) : 0);
      const fallbackDayTarget =
        Array.isArray(weeklyTargetIntervals) && weeklyTargetIntervals[slotIdx] != null
          ? weeklyTargetIntervals[slotIdx]
          : endOfDay > (appStartDate || 0)
            ? targetIntervalMin
            : null;
      slotTargetIntervals.push(
        dayTargets.length > 0
          ? Math.round(dayTargets.reduce((a, b) => a + b, 0) / dayTargets.length)
          : fallbackDayTarget
      );
      activeSlotFlags.push(endOfDay > (appStartDate || 0) && startOfDay < nowMs);
      slotWindows.push({ startMs: startOfDay, endMs: endOfDay });
    }
  } else {
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const shortMonth = d.toLocaleDateString("uk-UA", { month: "short" }).replace(".", "");
      const fullMonth = d.toLocaleDateString("uk-UA", { month: "long", year: "numeric" });
      labels.push(shortMonth.charAt(0).toUpperCase() + shortMonth.slice(1));
      fullLabels.push(fullMonth.charAt(0).toUpperCase() + fullMonth.slice(1));

      const startOfMonth = d.getTime();
      const endOfMonth = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
      let reg = 0;
      let em = 0;
      const mGaps = [];
      const mTargets = [];

      for (const s of smokeHistory) {
        if (s.timestamp >= startOfMonth && s.timestamp < endOfMonth) {
          if (s.type === "emergency" || s.type === "slip") em++;
          else reg++;
        }
      }
      for (const iv of intervalEvents) {
        if (iv.timestamp >= startOfMonth && iv.timestamp < endOfMonth) {
          mGaps.push(iv.gapMin);
          mTargets.push(iv.targetMin);
        }
      }

      regularCounts.push(reg);
      emergencyCounts.push(em);
      avgIntervalsMin.push(mGaps.length > 0 ? Math.round(mGaps.reduce((a, b) => a + b, 0) / mGaps.length) : 0);
      slotTargetIntervals.push(
        mTargets.length > 0
          ? Math.round(mTargets.reduce((a, b) => a + b, 0) / mTargets.length)
          : i === 0 && endOfMonth > (appStartDate || 0)
            ? targetIntervalMin
            : null
      );
      activeSlotFlags.push(endOfMonth > (appStartDate || 0) && startOfMonth < nowMs);
      slotWindows.push({ startMs: startOfMonth, endMs: endOfMonth });
    }
  }

  return {
    labels,
    fullLabels,
    regularCounts,
    emergencyCounts,
    avgIntervalsMin,
    slotTargetIntervals,
    activeSlotFlags,
    slotWindows,
  };
}

export function computeChartSeries(
  smokeHistory,
  period = "day",
  mode = "sticks",
  settings = {},
  phase = "prep",
  effectiveDailyLimit = 10,
  targetIntervalMin = 60,
  appStartDate = 0,
  shiftInfo = null,
  weeklyLimits = null,
  weeklyTargetIntervals = null,
  nowOverrideMs = null
) {
  const nowMs = Number.isFinite(nowOverrideMs) ? nowOverrideMs : getWorldNowMs();
  const {
    labels,
    fullLabels,
    regularCounts,
    emergencyCounts,
    avgIntervalsMin,
    slotTargetIntervals,
    activeSlotFlags,
    slotWindows,
  } = buildBuckets(
    smokeHistory || [],
    period,
    appStartDate,
    targetIntervalMin,
    shiftInfo,
    mode,
    weeklyTargetIntervals,
    nowMs
  );

  const packSize = Number(settings.packSize) > 0 ? Number(settings.packSize) : 20;
  const packPrice = Number(settings.packPrice) >= 0 ? Number(settings.packPrice) : 135;
  const oldHabit = Number(settings.oldHabit) >= 1 ? Number(settings.oldHabit) : 20;
  const currency = settings.currency || "UAH";
  const pricePerStick = packPrice / packSize;

  const originMs = appStartDate > 0 ? appStartDate : nowMs;
  const isSavingsMoneyMode = mode === "money" && phase === "quit";
  const moneyVals = regularCounts.map((reg, idx) => {
    const smoked = reg + emergencyCounts[idx];
    if (!isSavingsMoneyMode) {
      return smoked * pricePerStick;
    }
    if (!activeSlotFlags[idx]) return 0;

    const win = slotWindows[idx];
    let baselineSticks = 0;
    if (period === "day") {
      const elapsedHours = win && Number.isFinite(win.elapsedHours) ? win.elapsedHours : 0;
      baselineSticks = (oldHabit / 24) * elapsedHours;
    } else if (period === "week") {
      const effStart = Math.max(win.startMs, originMs);
      const effEnd = Math.min(nowMs, win.endMs);
      const daySpan = Math.max(1, win.endMs - win.startMs);
      const dayFraction = Math.max(0, (effEnd - effStart) / daySpan);
      baselineSticks = oldHabit * dayFraction;
    } else {
      const effStart = Math.max(win.startMs, originMs);
      const effEnd = Math.min(nowMs, win.endMs);
      const activeDays = Math.max(0, (effEnd - effStart) / 86400000);
      baselineSticks = oldHabit * activeDays;
    }
    return Math.max(0, (baselineSticks - smoked) * pricePerStick);
  });

  const plannedMoneyVals = regularCounts.map((reg, idx) =>
    isSavingsMoneyMode ? moneyVals[idx] : reg * pricePerStick
  );

  const limitValue = mode === "money" ? effectiveDailyLimit * pricePerStick : effectiveDailyLimit;
  const limitValues =
    Array.isArray(weeklyLimits) && weeklyLimits.length > 0
      ? weeklyLimits.map((v) => (v == null ? null : mode === "money" ? v * pricePerStick : v))
      : null;

  return {
    labels,
    fullLabels,
    regularCounts,
    emergencyCounts,
    avgIntervalsMin,
    slotTargetIntervals,
    activeSlotFlags,
    moneyVals,
    plannedMoneyVals,
    isSavingsMoneyMode,
    period,
    mode,
    limitValue,
    limitValues,
    targetIntervalMin,
    currency,
    pricePerStick,
  };
}

function niceCeiling(maxVal, mode = "sticks") {
  const safeMax = Math.max(
    Number(maxVal) || 0,
    mode === "intervals" ? 60 : mode === "money" ? 0.8 : 4
  );
  const rawStep = safeMax / 4;

  if (mode === "sticks" && rawStep <= 1) {
    return 4;
  }

  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const candidates =
    mode === "money"
      ? [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]
      : [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];

  for (const c of candidates) {
    const step = c * magnitude;
    if (mode !== "money" && !Number.isInteger(step)) continue;
    if (step + 1e-9 >= rawStep) {
      return step * 4;
    }
  }
  return Math.ceil(rawStep) * 4;
}

function drawRoundedRect(ctx, x, y, w, h, radii) {
  if (h <= 0 || w <= 0) return;
  const r = Math.min(radii, w / 2, h / 2);
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(x, y, w, h, r);
  } else {
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }
  ctx.fill();
}

function traceRoundedStepPath(ctx, pts, radius = 3, moveFirst = true) {
  if (!pts || pts.length === 0) return;
  const clean = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const prev = clean[clean.length - 1];
    if (Math.abs(pts[i].x - prev.x) > 0.05 || Math.abs(pts[i].y - prev.y) > 0.05) {
      clean.push(pts[i]);
    }
  }
  if (moveFirst) ctx.moveTo(clean[0].x, clean[0].y);
  else ctx.lineTo(clean[0].x, clean[0].y);

  for (let i = 1; i < clean.length - 1; i++) {
    const p0 = clean[i - 1];
    const p1 = clean[i];
    const p2 = clean[i + 1];
    const d1 = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    const d2 = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const r = Math.min(radius, d1 / 2, d2 / 2);
    if (r > 0.3) {
      ctx.arcTo(p1.x, p1.y, p2.x, p2.y, r);
    } else {
      ctx.lineTo(p1.x, p1.y);
    }
  }
  if (clean.length > 1) {
    const last = clean[clean.length - 1];
    ctx.lineTo(last.x, last.y);
  }
}

function drawStackedStepArea(ctx, slots, baseY, padTop, hoverIndex) {
  if (!slots || slots.length === 0) return;
  const stepRadius = 3;

  const greenPts = [{ x: slots[0].x1, y: baseY }];
  for (const s of slots) {
    greenPts.push({ x: s.x1, y: s.yPrimary }, { x: s.x2, y: s.yPrimary });
  }
  greenPts.push({ x: slots[slots.length - 1].x2, y: baseY });

  ctx.beginPath();
  traceRoundedStepPath(ctx, greenPts, stepRadius, true);
  ctx.closePath();

  const gradGreen = ctx.createLinearGradient(0, padTop, 0, baseY);
  gradGreen.addColorStop(0, "rgba(16, 185, 129, 0.34)");
  gradGreen.addColorStop(1, "rgba(16, 185, 129, 0.05)");
  ctx.fillStyle = gradGreen;
  ctx.fill();

  const hasAnyAlert = slots.some((s) => s.yTop < s.yPrimary - 0.1);
  if (hasAnyAlert) {
    const redTopPts = [];
    for (const s of slots) {
      redTopPts.push({ x: s.x1, y: s.yTop }, { x: s.x2, y: s.yTop });
    }
    const redBotPts = [];
    for (let i = slots.length - 1; i >= 0; i--) {
      redBotPts.push({ x: slots[i].x2, y: slots[i].yPrimary }, { x: slots[i].x1, y: slots[i].yPrimary });
    }

    ctx.beginPath();
    traceRoundedStepPath(ctx, redTopPts, stepRadius, true);
    traceRoundedStepPath(ctx, redBotPts, stepRadius, false);
    ctx.closePath();

    const gradRed = ctx.createLinearGradient(0, padTop, 0, baseY);
    gradRed.addColorStop(0, "rgba(239, 68, 68, 0.42)");
    gradRed.addColorStop(1, "rgba(239, 68, 68, 0.14)");
    ctx.fillStyle = gradRed;
    ctx.fill();
  }

  ctx.lineWidth = 1.8;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  let seg = [];
  const flushGreen = () => {
    if (seg.length < 2) {
      seg = [];
      return;
    }
    ctx.beginPath();
    traceRoundedStepPath(ctx, seg, stepRadius, true);
    ctx.strokeStyle = "#34d399";
    ctx.stroke();
    seg = [];
  };
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    if (s.yPrimary < baseY - 0.1) {
      if (seg.length === 0) seg.push({ x: s.x1, y: baseY });
      seg.push({ x: s.x1, y: s.yPrimary }, { x: s.x2, y: s.yPrimary });
    } else if (seg.length > 0) {
      seg.push({ x: s.x1, y: baseY });
      flushGreen();
    }
  }
  if (seg.length > 0) {
    seg.push({ x: slots[slots.length - 1].x2, y: baseY });
    flushGreen();
  }

  if (hasAnyAlert) {
    let rSeg = [];
    const flushRed = () => {
      if (rSeg.length < 2) {
        rSeg = [];
        return;
      }
      ctx.beginPath();
      traceRoundedStepPath(ctx, rSeg, stepRadius, true);
      ctx.strokeStyle = "#f87171";
      ctx.stroke();
      rSeg = [];
    };
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (s.yTop < s.yPrimary - 0.1) {
        if (rSeg.length === 0) rSeg.push({ x: s.x1, y: s.yPrimary });
        rSeg.push({ x: s.x1, y: s.yTop }, { x: s.x2, y: s.yTop });
      } else if (rSeg.length > 0) {
        rSeg.push({ x: s.x1, y: slots[i - 1].yPrimary });
        flushRed();
      }
    }
    if (rSeg.length > 0) {
      rSeg.push({ x: slots[slots.length - 1].x2, y: slots[slots.length - 1].yPrimary });
      flushRed();
    }
  }

  if (hoverIndex !== null && hoverIndex >= 0) {
    const active = slots.find((s) => s.idx === hoverIndex);
    if (active && active.yTop < baseY - 0.1) {
      ctx.strokeStyle = active.yTop < active.yPrimary - 0.1 ? "#fca5a5" : "#6ee7b7";
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.moveTo(active.x1 + 1.5, active.yTop);
      ctx.lineTo(active.x2 - 1.5, active.yTop);
      ctx.stroke();
    }
  }
}

function paintChart() {
  if (!chartState || !activeCanvas) return;

  const parent = activeCanvas.parentElement;
  if (!parent) return;

  const rect = parent.getBoundingClientRect();
  const width = Math.max(220, Math.floor(rect.width));
  const height = Math.max(115, Math.floor(rect.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 3);

  if (activeCanvas.width !== Math.round(width * dpr) || activeCanvas.height !== Math.round(height * dpr)) {
    activeCanvas.width = Math.round(width * dpr);
    activeCanvas.height = Math.round(height * dpr);
  }

  const ctx = activeCanvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const {
    labels,
    fullLabels,
    regularCounts,
    emergencyCounts,
    avgIntervalsMin,
    slotTargetIntervals,
    moneyVals,
    plannedMoneyVals,
    isSavingsMoneyMode,
    period,
    mode,
    limitValue,
    limitValues,
    targetIntervalMin,
    currency,
    pricePerStick,
    hoverIndex,
  } = chartState;

  const maxWeeklyLimit =
    Array.isArray(limitValues) && limitValues.length > 0
      ? Math.max(0, ...limitValues.filter((v) => Number.isFinite(v) && v > 0))
      : limitValue || 0;

  const maxTargetInterval =
    Array.isArray(slotTargetIntervals) && slotTargetIntervals.length > 0
      ? Math.max(
          0,
          ...slotTargetIntervals.filter((v) => Number.isFinite(v) && v > 0),
          targetIntervalMin || 0
        )
      : targetIntervalMin || 0;

  const smokeTotals = regularCounts.map((v, i) => v + emergencyCounts[i]);
  let dataMax = 0;
  if (mode === "money") {
    dataMax = Math.max(
      0,
      ...moneyVals.map((v) => Math.max(0, v)),
      !isSavingsMoneyMode && period === "week" ? maxWeeklyLimit : 0
    );
  } else if (mode === "intervals") {
    dataMax = Math.max(0, ...avgIntervalsMin, maxTargetInterval);
  } else {
    dataMax = Math.max(0, ...smokeTotals, period === "week" ? maxWeeklyLimit : 0);
  }
  let yMax;
  let steps = 4;
  if (mode === "sticks" && period === "day") {
    const ceilMax = Math.max(1, Math.ceil(dataMax));
    if (ceilMax <= 4) {
      yMax = ceilMax;
      steps = ceilMax;
    } else {
      yMax = Math.ceil(ceilMax / 4) * 4;
      steps = 4;
    }
  } else {
    yMax = niceCeiling(dataMax * 1.045, mode);
  }

  const isWide = width >= 520;
  const axisFontSize = isWide ? 12.5 : 11.5;
  ctx.font = `500 ${axisFontSize}px Inter, system-ui, sans-serif`;
  ctx.textBaseline = "middle";

  const formatYTick = (val) => {
    if (mode === "money") {
      return formatAxisMoneyTick(val, yMax, currency);
    }
    if (mode === "intervals") {
      return `${Math.round(val)}хв`;
    }
    return `${Math.round(val)}`;
  };

  const tickLabels = [];
  let maxTickW = 0;
  for (let s = 0; s <= steps; s++) {
    const lbl = formatYTick(yMax * (1 - s / steps));
    tickLabels.push(lbl);
    const w = ctx.measureText(lbl).width;
    if (w > maxTickW) maxTickW = w;
  }

  const labelGap = isWide ? 8 : 5;
  const padLeft = Math.max(isWide ? 24 : 18, Math.ceil(maxTickW) + labelGap + 2);
  const padRight = isWide ? 4 : 2;
  const statsCard = activeCanvas.closest("#statisticsSection");
  if (statsCard) {
    statsCard.style.setProperty("--chart-pad-left", `${padLeft}px`);
    statsCard.style.setProperty("--chart-pad-right", `${padRight}px`);
  }
  const padTop = isWide ? 18 : 16;
  const padBottom = isWide ? 32 : 28;
  const plotW = Math.max(40, width - padLeft - padRight);
  const plotH = Math.max(40, height - padTop - padBottom);

  for (let s = 0; s <= steps; s++) {
    const ratio = s / steps;
    const y = padTop + ratio * plotH;

    ctx.strokeStyle = "rgba(255, 255, 255, 0.065)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padLeft, Math.round(y) + 0.5);
    ctx.lineTo(padLeft + plotW, Math.round(y) + 0.5);
    ctx.stroke();

    ctx.fillStyle = "#848e9e";
    ctx.textAlign = "right";
    ctx.fillText(tickLabels[s], padLeft - labelGap, y);
  }

  const count = labels.length;
  const isHourly = count > 12;
  const slotW = plotW / count;
  chartState.geometry = { padLeft, padTop, plotW, plotH, slotW };

  if (hoverIndex !== null && hoverIndex >= 0 && hoverIndex < count) {
    const colX = padLeft + hoverIndex * slotW;
    const hPad = isHourly ? 1 : 3;
    ctx.fillStyle = "rgba(255, 255, 255, 0.055)";
    drawRoundedRect(ctx, colX + hPad, padTop, Math.max(4, slotW - hPad * 2), plotH, isHourly ? 5 : 7);
  }

  let hasAnyData = false;
  const baseY = padTop + plotH;
  const stepSlots = [];

  for (let i = 0; i < count; i++) {
    const x1 = padLeft + i * slotW;
    const x2 = x1 + slotW;
    const centerX = x1 + slotW / 2;

    const xTickFont = isHourly
      ? Math.min(isWide ? 11 : 9, Math.max(7.2, slotW * 0.64))
      : axisFontSize;
    ctx.fillStyle = hoverIndex === i ? "#f4f5f7" : "#848e9e";
    ctx.font =
      hoverIndex === i
        ? `700 ${xTickFont}px Inter, system-ui, sans-serif`
        : `500 ${xTickFont}px Inter, system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.fillText(labels[i], centerX, padTop + plotH + (isWide ? 18 : 13));

    const slotLimit =
      Array.isArray(limitValues) && limitValues[i] != null ? limitValues[i] : limitValue;

    let primaryVal = 0;
    let totalVal = 0;

    if (mode === "money") {
      const val = Math.max(0, moneyVals[i]);
      totalVal = val;
      primaryVal = isSavingsMoneyMode
        ? val
        : Math.min(val, Math.max(0, (plannedMoneyVals && plannedMoneyVals[i]) || 0));
    } else if (mode === "intervals") {
      const ivVal = avgIntervalsMin[i];
      totalVal = ivVal;
      const slotTarget =
        Array.isArray(slotTargetIntervals) && slotTargetIntervals[i] != null
          ? slotTargetIntervals[i]
          : targetIntervalMin || 45;
      const missed = ivVal > 0 && ivVal < slotTarget;
      primaryVal = missed ? 0 : ivVal;
    } else {
      const regV = regularCounts[i];
      const emV = emergencyCounts[i];
      primaryVal = regV;
      totalVal = regV + emV;
    }

    if (totalVal > 0) hasAnyData = true;

    const yPrimary = baseY - (Math.min(yMax, primaryVal) / yMax) * plotH;
    const yTop = baseY - (Math.min(yMax, totalVal) / yMax) * plotH;
    stepSlots.push({ x1, x2, yPrimary, yTop, idx: i });
  }

  if (hasAnyData) {
    drawStackedStepArea(ctx, stepSlots, baseY, padTop, hoverIndex);
  }

  if (mode === "intervals" && maxTargetInterval > 0 && maxTargetInterval <= yMax) {
    const hasTargetSeries =
      Array.isArray(slotTargetIntervals) &&
      slotTargetIntervals.length === count &&
      slotTargetIntervals.some((v) => Number.isFinite(v) && v > 0);

    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = "rgba(52, 211, 153, 0.76)";
    ctx.lineWidth = 1.25;
    ctx.beginPath();

    let lastTargetY = null;
    let lastTargetVal = targetIntervalMin;
    let sumTargetVal = 0;
    let countTargetVal = 0;

    if (hasTargetSeries) {
      let prevValid = false;
      for (let i = 0; i < count; i++) {
        const v = slotTargetIntervals[i];
        if (!Number.isFinite(v) || v <= 0) {
          prevValid = false;
          continue;
        }
        const y = Math.round(padTop + plotH - (v / yMax) * plotH) + 0.5;
        const x1 = padLeft + i * slotW;
        const x2 = x1 + slotW;
        if (!prevValid) {
          ctx.moveTo(x1, y);
          prevValid = true;
        } else {
          ctx.lineTo(x1, y);
        }
        ctx.lineTo(x2, y);
        lastTargetY = y;
        lastTargetVal = v;
        sumTargetVal += v;
        countTargetVal++;
      }
    } else if (targetIntervalMin > 0) {
      const y = Math.round(padTop + plotH - (targetIntervalMin / yMax) * plotH) + 0.5;
      ctx.moveTo(padLeft, y);
      ctx.lineTo(padLeft + plotW, y);
      lastTargetY = y;
      lastTargetVal = targetIntervalMin;
      sumTargetVal = targetIntervalMin;
      countTargetVal = 1;
    }

    ctx.stroke();
    ctx.restore();

    if (lastTargetY !== null && lastTargetVal > 0) {
      const avgTargetVal =
        countTargetVal > 0 ? Math.round(sumTargetVal / countTargetVal) : lastTargetVal;
      const lbl =
        period === "week" ? `Ціль ${lastTargetVal} хв` : `Сер. ціль ${avgTargetVal} хв`;
      const limFont = isWide ? 11 : 10.5;
      ctx.font = `600 ${limFont}px Inter, system-ui, sans-serif`;
      const textW = ctx.measureText(lbl).width + (isWide ? 12 : 8);
      const pillH = isWide ? 18 : 16;
      const pillX = padLeft + plotW - textW - 2;
      const pillY = Math.max(padTop + 1, lastTargetY - pillH - 2);
      ctx.fillStyle = "rgba(9, 12, 18, 0.92)";
      drawRoundedRect(ctx, pillX, pillY, textW, pillH, 5);
      ctx.fillStyle = "#6ee7b7";
      ctx.textAlign = "left";
      ctx.fillText(lbl, pillX + (isWide ? 6 : 4), pillY + pillH / 2);
    }
  } else if (period === "week" && !isSavingsMoneyMode && mode !== "intervals" && maxWeeklyLimit > 0 && maxWeeklyLimit <= yMax) {
    const hasStepSeries = Array.isArray(limitValues) && limitValues.length === count;
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = "rgba(245, 158, 11, 0.72)";
    ctx.lineWidth = 1.25;
    ctx.beginPath();

    let lastLimY = null;
    let lastLimVal = limitValue;
    if (hasStepSeries) {
      let started = false;
      for (let i = 0; i < count; i++) {
        const v = limitValues[i];
        if (!Number.isFinite(v) || v <= 0) continue;
        const y = Math.round(padTop + plotH - (v / yMax) * plotH) + 0.5;
        const x1 = padLeft + i * slotW;
        const x2 = x1 + slotW;
        if (!started) {
          ctx.moveTo(x1, y);
          started = true;
        } else {
          ctx.lineTo(x1, y);
        }
        ctx.lineTo(x2, y);
        lastLimY = y;
        lastLimVal = v;
      }
    } else if (limitValue > 0) {
      const y = Math.round(padTop + plotH - (limitValue / yMax) * plotH) + 0.5;
      ctx.moveTo(padLeft, y);
      ctx.lineTo(padLeft + plotW, y);
      lastLimY = y;
      lastLimVal = limitValue;
    }
    ctx.stroke();
    ctx.restore();

    if (lastLimY !== null && lastLimVal > 0) {
      const cleanMoneyLim = formatMoney(lastLimVal, currency).replace(/\.00(?=\s|$)/, "");
      const limitLabel =
        mode === "money" ? `Ліміт ${cleanMoneyLim}` : `Ліміт ${lastLimVal}`;
      const limFont = isWide ? 11 : 10.5;
      ctx.font = `600 ${limFont}px Inter, system-ui, sans-serif`;
      const textW = ctx.measureText(limitLabel).width + (isWide ? 12 : 8);
      const pillH = isWide ? 18 : 16;
      const pillX = padLeft + plotW - textW - 2;
      const pillY = Math.max(padTop + 1, lastLimY - pillH - 2);
      ctx.fillStyle = "rgba(9, 12, 18, 0.92)";
      drawRoundedRect(ctx, pillX, pillY, textW, pillH, 5);
      ctx.fillStyle = "#fcd34d";
      ctx.textAlign = "left";
      ctx.fillText(limitLabel, pillX + (isWide ? 6 : 4), pillY + pillH / 2);
    }
  }

  if (!hasAnyData) {
    ctx.fillStyle = "#848e9e";
    ctx.font = isWide
      ? "500 14px Inter, system-ui, sans-serif"
      : "500 13px Inter, system-ui, sans-serif";
    ctx.textAlign = "center";
    const emptyMsg =
      mode === "intervals"
        ? "Середні паузи з'являться після 2+ записаних стіків"
        : "Записів за обраний період немає";
    ctx.fillText(emptyMsg, padLeft + plotW / 2, padTop + plotH / 2);
  }

  if (hoverIndex !== null && hoverIndex >= 0 && hoverIndex < count) {
    const regSticks = regularCounts[hoverIndex];
    const emSticks = emergencyCounts[hoverIndex];
    const sumSticks = regSticks + emSticks;
    const avgIv = avgIntervalsMin[hoverIndex];

    const titleLine = fullLabels[hoverIndex];
    let detailLine = "";
    if (mode === "money" && isSavingsMoneyMode) {
      detailLine = `Збережено: ${formatMoney(Math.max(0, moneyVals[hoverIndex]), currency, true)}`;
    } else if (mode === "money") {
      detailLine = `Витрачено: ${formatMoney(Math.max(0, moneyVals[hoverIndex]), currency)} · ${sumSticks} ${getStickPluralForm(sumSticks)}`;
    } else if (mode === "intervals") {
      const hovTarget =
        Array.isArray(slotTargetIntervals) && slotTargetIntervals[hoverIndex] != null
          ? slotTargetIntervals[hoverIndex]
          : targetIntervalMin;
      detailLine =
        avgIv > 0
          ? `Середня пауза: ${avgIv} хв${hovTarget ? ` · Ціль ${hovTarget} хв` : ""}`
          : "Недостатньо пар стіків";
    } else {
      detailLine = `${sumSticks} ${getStickPluralForm(sumSticks)} · ${formatMoney(sumSticks * pricePerStick, currency)}`;
    }

    const subLine =
      sumSticks > 0
        ? emSticks > 0
          ? mode === "money" && !isSavingsMoneyMode
            ? `За планом: ${formatMoney(regSticks * pricePerStick, currency)} · Достроково: ${formatMoney(emSticks * pricePerStick, currency)}`
            : `Вчасно: ${regSticks} · Достроково: ${emSticks}${avgIv > 0 ? ` · Сер. пауза ${avgIv} хв` : ""}`
          : `Усі за графіком (${regSticks})${avgIv > 0 ? ` · Сер. пауза ${avgIv} хв` : ""}`
        : "0 викурених стіків";

    const fTitle = isWide ? 11.5 : 11;
    const fDetail = isWide ? 13 : 12;
    const fSub = isWide ? 11 : 10.5;

    ctx.font = `600 ${fTitle}px Inter, system-ui, sans-serif`;
    const w1 = ctx.measureText(titleLine).width;
    ctx.font = `700 ${fDetail}px Inter, system-ui, sans-serif`;
    const w2 = ctx.measureText(detailLine).width;
    ctx.font = `500 ${fSub}px Inter, system-ui, sans-serif`;
    const w3 = ctx.measureText(subLine).width;

    const padX = isWide ? 12 : 10;
    const boxW = Math.ceil(Math.max(w1, w2, w3)) + padX * 2;
    const boxH = isWide ? 62 : 54;
    const anchorX = padLeft + hoverIndex * slotW + slotW / 2;
    const boxX = Math.max(padLeft + 2, Math.min(width - padRight - boxW - 2, anchorX - boxW / 2));
    const boxY = padTop + 4;

    ctx.fillStyle = "rgba(10, 13, 19, 0.96)";
    drawRoundedRect(ctx, boxX, boxY, boxW, boxH, 9);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.textAlign = "left";
    ctx.fillStyle = "#a1a1aa";
    ctx.font = `600 ${fTitle}px Inter, system-ui, sans-serif`;
    ctx.fillText(titleLine, boxX + padX, boxY + (isWide ? 15 : 13));

    ctx.fillStyle = "#f4f4f6";
    ctx.font = `700 ${fDetail}px Inter, system-ui, sans-serif`;
    ctx.fillText(detailLine, boxX + padX, boxY + (isWide ? 32.5 : 28.5));

    ctx.fillStyle = emSticks > 0 ? "#fca5a5" : "#6ee7b7";
    ctx.font = `500 ${fSub}px Inter, system-ui, sans-serif`;
    ctx.fillText(subLine, boxX + padX, boxY + (isWide ? 49.5 : 43));
  }
}

function handlePointer(e) {
  if (!chartState || !chartState.geometry || !activeCanvas) return;
  const rect = activeCanvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const { padLeft, plotW, slotW } = chartState.geometry;

  if (x < padLeft || x > padLeft + plotW) {
    if (chartState.hoverIndex !== null) {
      chartState.hoverIndex = null;
      paintChart();
    }
    return;
  }

  const idx = Math.min(chartState.labels.length - 1, Math.max(0, Math.floor((x - padLeft) / slotW)));
  if (chartState.hoverIndex !== idx) {
    chartState.hoverIndex = idx;
    paintChart();
  }
}

function handlePointerLeave() {
  if (chartState && chartState.hoverIndex !== null) {
    chartState.hoverIndex = null;
    paintChart();
  }
}

function bindCanvasEvents(canvasEl) {
  if (activeCanvas === canvasEl) return;
  destroyChart();
  activeCanvas = canvasEl;

  activeCanvas.addEventListener("pointermove", handlePointer);
  activeCanvas.addEventListener("pointerdown", handlePointer);
  activeCanvas.addEventListener("pointerleave", handlePointerLeave);

  if (typeof ResizeObserver !== "undefined" && activeCanvas.parentElement) {
    resizeObserver = new ResizeObserver(() => paintChart());
    resizeObserver.observe(activeCanvas.parentElement);
  }
}

export function renderSmokeChart(
  canvasEl,
  smokeHistory,
  period = "day",
  mode = "sticks",
  settings = {},
  phase = "prep",
  effectiveDailyLimit = 10,
  targetIntervalMin = 60,
  appStartDate = 0,
  shiftInfo = null,
  weeklyLimits = null,
  weeklyTargetIntervals = null
) {
  if (!canvasEl) return;
  bindCanvasEvents(canvasEl);

  const series = computeChartSeries(
    smokeHistory,
    period,
    mode,
    settings,
    phase,
    effectiveDailyLimit,
    targetIntervalMin,
    appStartDate,
    shiftInfo,
    weeklyLimits,
    weeklyTargetIntervals
  );

  chartState = {
    ...series,
    hoverIndex: null,
    geometry: null,
  };

  paintChart();
  return series;
}

export function destroyChart() {
  if (resizeObserver) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }
  if (activeCanvas) {
    activeCanvas.removeEventListener("pointermove", handlePointer);
    activeCanvas.removeEventListener("pointerdown", handlePointer);
    activeCanvas.removeEventListener("pointerleave", handlePointerLeave);
    activeCanvas = null;
  }
  chartState = null;
}
