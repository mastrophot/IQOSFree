import {
  formatMoney,
  getCurrencySymbol,
  getStickPluralForm,
  getUrgePluralForm,
} from "./utils.js";

let chartState = null;
let resizeObserver = null;
let activeCanvas = null;

function buildBuckets(smokeHistory, urgeHistory, period, appStartDate) {
  const now = new Date();
  const labels = [];
  const fullLabels = [];
  const regularCounts = [];
  const emergencyCounts = [];
  const urgeCounts = [];
  const activeSlotFlags = [];

  if (period === "day") {
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const ranges = ["00–03", "03–06", "06–09", "09–12", "12–15", "15–18", "18–21", "21–24"];
    const currentSlot = Math.min(7, Math.floor(now.getHours() / 3));

    for (let i = 0; i < 8; i++) {
      labels.push(ranges[i]);
      fullLabels.push(`${ranges[i]} год`);
      regularCounts.push(0);
      emergencyCounts.push(0);
      urgeCounts.push(0);
      activeSlotFlags.push(i <= currentSlot);
    }

    for (const s of smokeHistory) {
      if (s.timestamp >= todayStart) {
        const hour = new Date(s.timestamp).getHours();
        const idx = Math.min(7, Math.max(0, Math.floor(hour / 3)));
        if (s.type === "emergency" || s.type === "slip") emergencyCounts[idx]++;
        else regularCounts[idx]++;
      }
    }

    for (const u of urgeHistory) {
      if (u.timestamp >= todayStart) {
        const hour = new Date(u.timestamp).getHours();
        const idx = Math.min(7, Math.max(0, Math.floor(hour / 3)));
        urgeCounts[idx]++;
      }
    }
  } else if (period === "week") {
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const weekday = d.toLocaleDateString("uk-UA", { weekday: "short" });
      const shortDate = d.toLocaleDateString("uk-UA", { day: "numeric", month: "short" });
      labels.push(weekday.charAt(0).toUpperCase() + weekday.slice(1));
      fullLabels.push(i === 0 ? `Сьогодні (${shortDate})` : `${labels[labels.length - 1]}, ${shortDate}`);

      const startOfDay = d.getTime();
      const endOfDay = startOfDay + 86400000;
      let reg = 0;
      let em = 0;
      let urg = 0;

      for (const s of smokeHistory) {
        if (s.timestamp >= startOfDay && s.timestamp < endOfDay) {
          if (s.type === "emergency" || s.type === "slip") em++;
          else reg++;
        }
      }
      for (const u of urgeHistory) {
        if (u.timestamp >= startOfDay && u.timestamp < endOfDay) {
          urg++;
        }
      }

      regularCounts.push(reg);
      emergencyCounts.push(em);
      urgeCounts.push(urg);
      activeSlotFlags.push(endOfDay > (appStartDate || 0));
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
      let urg = 0;

      for (const s of smokeHistory) {
        if (s.timestamp >= startOfMonth && s.timestamp < endOfMonth) {
          if (s.type === "emergency" || s.type === "slip") em++;
          else reg++;
        }
      }
      for (const u of urgeHistory) {
        if (u.timestamp >= startOfMonth && u.timestamp < endOfMonth) {
          urg++;
        }
      }

      regularCounts.push(reg);
      emergencyCounts.push(em);
      urgeCounts.push(urg);
      activeSlotFlags.push(endOfMonth > (appStartDate || 0));
    }
  }

  return { labels, fullLabels, regularCounts, emergencyCounts, urgeCounts, activeSlotFlags };
}

function niceCeiling(maxVal, mode = "sticks") {
  const safeMax = Math.max(Number(maxVal) || 0, mode === "money" ? 10 : 4);
  const rawStep = safeMax / 4;

  if (mode !== "money" && rawStep <= 1) {
    return 4;
  }

  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const candidates = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];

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

function paintChart() {
  if (!chartState || !activeCanvas) return;

  const parent = activeCanvas.parentElement;
  if (!parent) return;

  const rect = parent.getBoundingClientRect();
  const width = Math.max(220, Math.floor(rect.width));
  const height = Math.max(165, Math.floor(rect.height));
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
    urgeCounts,
    moneyVals,
    isSavingsMoneyMode,
    period,
    mode,
    limitValue,
    currency,
    pricePerStick,
    hoverIndex,
  } = chartState;

  const smokeTotals = regularCounts.map((v, i) => v + emergencyCounts[i]);
  let rawMax = 1;
  if (mode === "money") {
    rawMax = Math.max(...moneyVals.map((v) => Math.max(0, v)), !isSavingsMoneyMode && period === "week" ? limitValue || 0 : 0, 10);
  } else if (mode === "urges") {
    rawMax = Math.max(...urgeCounts, 4);
  } else {
    rawMax = Math.max(...smokeTotals, ...urgeCounts, period === "week" ? limitValue || 0 : 0, 4);
  }
  const yMax = niceCeiling(rawMax * 1.12, mode);

  const isWide = width >= 520;
  const axisFontSize = isWide ? 12 : 10.5;
  const padLeft = mode === "money" ? (isWide ? 52 : 44) : (isWide ? 36 : 30);
  const padRight = isWide ? 14 : 10;
  const padTop = isWide ? 18 : 16;
  const padBottom = isWide ? 32 : 26;
  const plotW = Math.max(40, width - padLeft - padRight);
  const plotH = Math.max(40, height - padTop - padBottom);

  ctx.font = `500 ${axisFontSize}px Inter, system-ui, sans-serif`;
  ctx.textBaseline = "middle";

  const steps = 4;
  for (let s = 0; s <= steps; s++) {
    const ratio = s / steps;
    const val = yMax * (1 - ratio);
    const y = padTop + ratio * plotH;

    ctx.strokeStyle = "rgba(255, 255, 255, 0.065)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padLeft, Math.round(y) + 0.5);
    ctx.lineTo(padLeft + plotW, Math.round(y) + 0.5);
    ctx.stroke();

    ctx.fillStyle = "#82828c";
    ctx.textAlign = "right";
    const tickLabel =
      mode === "money"
        ? val >= 100
          ? `${Math.round(val)}`
          : `${Number(val.toFixed(val % 1 === 0 ? 0 : 1))}`
        : `${Math.round(val)}`;
    ctx.fillText(tickLabel, padLeft - (isWide ? 8 : 6), y);
  }

  const count = labels.length;
  const slotW = plotW / count;
  const barW = Math.min(isWide ? 34 : 24, Math.max(10, Math.floor(slotW * 0.5)));
  chartState.geometry = { padLeft, padTop, plotW, plotH, slotW };

  if (hoverIndex !== null && hoverIndex >= 0 && hoverIndex < count) {
    const colX = padLeft + hoverIndex * slotW;
    ctx.fillStyle = "rgba(255, 255, 255, 0.045)";
    drawRoundedRect(ctx, colX + 3, padTop, slotW - 6, plotH, 7);
  }

  let hasAnyData = false;

  for (let i = 0; i < count; i++) {
    const centerX = padLeft + i * slotW + slotW / 2;

    ctx.fillStyle = hoverIndex === i ? "#f4f4f6" : "#82828c";
    ctx.font = hoverIndex === i
      ? `600 ${axisFontSize}px Inter, system-ui, sans-serif`
      : `500 ${axisFontSize}px Inter, system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.fillText(labels[i], centerX, padTop + plotH + (isWide ? 18 : 14));

    if (mode === "money") {
      const val = Math.max(0, moneyVals[i]);
      if (val <= 0) continue;
      hasAnyData = true;
      const h = Math.max(2, (val / yMax) * plotH);
      const y = padTop + plotH - h;
      const x = Math.round(centerX - barW / 2);

      if (isSavingsMoneyMode) {
        ctx.fillStyle = "#10b981";
      } else {
        const over = period === "week" && limitValue > 0 && val > limitValue + 1e-6;
        ctx.fillStyle = over ? "#ef4444" : "#f59e0b";
      }
      drawRoundedRect(ctx, x, y, barW, h, 5);
    } else if (mode === "urges") {
      const uVal = urgeCounts[i];
      if (uVal <= 0) continue;
      hasAnyData = true;
      const h = Math.max(2, (uVal / yMax) * plotH);
      const y = padTop + plotH - h;
      const x = Math.round(centerX - barW / 2);
      ctx.fillStyle = "#06b6d4";
      drawRoundedRect(ctx, x, y, barW, h, 5);
    } else {
      // Paired sticks + defeated urges view
      const regV = regularCounts[i];
      const emV = emergencyCounts[i];
      const totalSmoke = regV + emV;
      const uVal = urgeCounts[i];

      if (totalSmoke <= 0 && uVal <= 0) continue;
      hasAnyData = true;

      const bothPresent = totalSmoke > 0 && uVal > 0;
      const subBarW = bothPresent ? Math.max(6, Math.floor((barW - 3) / 2)) : Math.max(10, Math.floor(barW * 0.78));

      if (totalSmoke > 0) {
        const smokeX = bothPresent ? Math.round(centerX - subBarW - 1.5) : Math.round(centerX - subBarW / 2);
        const regH = Math.max(0, (regV / yMax) * plotH);
        const emH = Math.max(0, (emV / yMax) * plotH);
        const overLimit = period === "week" && limitValue > 0 && totalSmoke > limitValue + 1e-6;

        if (regH > 0) {
          ctx.fillStyle = overLimit ? "#f59e0b" : "#a1a1aa";
          drawRoundedRect(ctx, smokeX, padTop + plotH - regH, subBarW, regH, emH > 0 ? 3 : 5);
        }
        if (emH > 0) {
          ctx.fillStyle = "#ef4444";
          drawRoundedRect(ctx, smokeX, padTop + plotH - regH - emH, subBarW, Math.max(2, emH), 5);
        }
      }

      if (uVal > 0) {
        const urgeX = bothPresent ? Math.round(centerX + 1.5) : Math.round(centerX - subBarW / 2);
        const uH = Math.max(3, (uVal / yMax) * plotH);
        ctx.fillStyle = "#06b6d4";
        drawRoundedRect(ctx, urgeX, padTop + plotH - uH, subBarW, uH, 5);
      }
    }
  }

  // Daily Goal dashed line on week view in prep phase
  if (period === "week" && !isSavingsMoneyMode && mode !== "urges" && limitValue > 0 && limitValue <= yMax) {
    const limitY = Math.round(padTop + plotH - (limitValue / yMax) * plotH) + 0.5;
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = "rgba(245, 158, 11, 0.65)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padLeft, limitY);
    ctx.lineTo(padLeft + plotW, limitY);
    ctx.stroke();
    ctx.restore();

    const limitLabel =
      mode === "money"
        ? `Ліміт ${Number(limitValue.toFixed(0))} ${getCurrencySymbol(currency)}`
        : `Ліміт ${limitValue}`;
    const limFont = isWide ? 11 : 9.5;
    ctx.font = `600 ${limFont}px Inter, system-ui, sans-serif`;
    const textW = ctx.measureText(limitLabel).width + (isWide ? 12 : 8);
    const pillH = isWide ? 18 : 14;
    const pillX = padLeft + plotW - textW - 2;
    const pillY = Math.max(padTop + 1, limitY - pillH - 2);
    ctx.fillStyle = "rgba(9, 12, 18, 0.92)";
    drawRoundedRect(ctx, pillX, pillY, textW, pillH, 5);
    ctx.fillStyle = "#fcd34d";
    ctx.textAlign = "left";
    ctx.fillText(limitLabel, pillX + (isWide ? 6 : 4), pillY + pillH / 2);
  }

  if (!hasAnyData) {
    ctx.fillStyle = "#71717a";
    ctx.font = isWide
      ? "500 13.5px Inter, system-ui, sans-serif"
      : "500 11.5px Inter, system-ui, sans-serif";
    ctx.textAlign = "center";
    const emptyMsg =
      mode === "urges"
        ? "Натискайте SOS або «Відбив накат», щоб фіксувати перемоги"
        : "Чистий графік · 0 викурених стіків за період";
    ctx.fillText(emptyMsg, padLeft + plotW / 2, padTop + plotH / 2);
  }

  if (hoverIndex !== null && hoverIndex >= 0 && hoverIndex < count) {
    const regSticks = regularCounts[hoverIndex];
    const emSticks = emergencyCounts[hoverIndex];
    const sumSticks = regSticks + emSticks;
    const uWins = urgeCounts[hoverIndex];
    const totalEvents = sumSticks + uWins;
    const resistPct = totalEvents > 0 ? Math.round((uWins / totalEvents) * 100) : 100;

    const titleLine = fullLabels[hoverIndex];
    let detailLine = "";
    if (mode === "money" && isSavingsMoneyMode) {
      detailLine = `Збережено: ${formatMoney(Math.max(0, moneyVals[hoverIndex]), currency, true)}`;
    } else {
      detailLine = `${sumSticks} ${getStickPluralForm(sumSticks)} · Відбито: ${uWins} ${getUrgePluralForm(uWins)}`;
    }
    const subLine =
      totalEvents > 0
        ? `Стійкість: ${resistPct}% · Витрати: ${formatMoney(sumSticks * pricePerStick, currency)}`
        : "Чисте вікно · жодного зриву";

    const fTitle = isWide ? 11.5 : 10;
    const fDetail = isWide ? 13 : 11;
    const fSub = isWide ? 11 : 9.5;

    ctx.font = `600 ${fTitle}px Inter, system-ui, sans-serif`;
    const w1 = ctx.measureText(titleLine).width;
    ctx.font = `700 ${fDetail}px Inter, system-ui, sans-serif`;
    const w2 = ctx.measureText(detailLine).width;
    ctx.font = `500 ${fSub}px Inter, system-ui, sans-serif`;
    const w3 = ctx.measureText(subLine).width;

    const padX = isWide ? 12 : 9;
    const boxW = Math.ceil(Math.max(w1, w2, w3)) + padX * 2;
    const boxH = isWide ? 62 : 50;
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
    ctx.fillText(titleLine, boxX + padX, boxY + (isWide ? 15 : 12));

    ctx.fillStyle = "#f4f4f6";
    ctx.font = `700 ${fDetail}px Inter, system-ui, sans-serif`;
    ctx.fillText(detailLine, boxX + padX, boxY + (isWide ? 32.5 : 26.5));

    ctx.fillStyle = emSticks > 0 ? "#fca5a5" : "#67e8f9";
    ctx.font = `500 ${fSub}px Inter, system-ui, sans-serif`;
    ctx.fillText(subLine, boxX + padX, boxY + (isWide ? 49.5 : 40));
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
  urgeHistory,
  period = "day",
  mode = "sticks",
  settings = {},
  phase = "prep",
  effectiveDailyLimit = 10,
  appStartDate = 0
) {
  if (!canvasEl) return;
  bindCanvasEvents(canvasEl);

  const { labels, fullLabels, regularCounts, emergencyCounts, urgeCounts, activeSlotFlags } = buildBuckets(
    smokeHistory || [],
    urgeHistory || [],
    period,
    appStartDate
  );

  const packSize = Number(settings.packSize) > 0 ? Number(settings.packSize) : 20;
  const packPrice = Number(settings.packPrice) >= 0 ? Number(settings.packPrice) : 135;
  const oldHabit = Number(settings.oldHabit) >= 0 ? Number(settings.oldHabit) : 20;
  const currency = settings.currency || "UAH";
  const pricePerStick = packPrice / packSize;

  const nowMs = Date.now();
  const isSavingsMoneyMode = mode === "money" && phase === "quit";
  const moneyVals = regularCounts.map((reg, idx) => {
    const smoked = reg + emergencyCounts[idx];
    if (!isSavingsMoneyMode) {
      return smoked * pricePerStick;
    }
    if (!activeSlotFlags[idx]) return 0;
    let baselineSticks = oldHabit;
    if (period === "day") {
      baselineSticks = oldHabit / 8;
    } else if (period === "week" && idx === regularCounts.length - 1) {
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      const effectiveStart = Math.max(todayStart.getTime(), appStartDate || 0);
      const dayFraction = Math.max(0, Math.min(1, (nowMs - effectiveStart) / 86400000));
      baselineSticks = oldHabit * dayFraction;
    } else if (period === "all") {
      baselineSticks = oldHabit * 30;
    }
    return Math.max(0, (baselineSticks - smoked) * pricePerStick);
  });

  const limitValue = mode === "money" ? effectiveDailyLimit * pricePerStick : effectiveDailyLimit;

  chartState = {
    labels,
    fullLabels,
    regularCounts,
    emergencyCounts,
    urgeCounts,
    moneyVals,
    isSavingsMoneyMode,
    period,
    mode,
    limitValue,
    currency,
    pricePerStick,
    hoverIndex: null,
    geometry: null,
  };

  paintChart();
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
