// Animated dual-theme Spark Effort Slider (inspired by agy-capsule, MIT).
// Features: continuous braking physics, draggable capsule thumb with center notch,
// switchable Claude warm-orange / Codex light-blue palettes, drifting four-point star/ember
// spark canvas, text flip rise, max-tier halo bloom, and per-model dynamic reasoning levels.

const TRACK_HEIGHT = 28;
const KNOB_RADIUS = 14;
const SWEEP_MS = 680;

const MOTION_FAST = Object.freeze({
  maxSpeed: 8.5,
  accel: 95,
  decel: 75,
  snapEps: 0.002,
  velEps: 0.04,
});

const MOTION_REDUCED = Object.freeze({
  maxSpeed: 1e6,
  accel: 1e9,
  decel: 1e9,
  snapEps: 1e-4,
  velEps: 1e6,
});

const THEMES = Object.freeze({
  claude: Object.freeze({
    stops: ['#3a1d10', '#843b1c', '#bc5a2e', '#e07b53'],
    accent: '#e07b53',
    accentLow: '#b59385',
    accentMax: '#f4a37f',
    accentLowLight: '#8c6252',
    accentMaxLight: '#c84b1d',
    core: [224, 123, 83],
    glow: [255, 226, 206],
    speedMul: 1.0,
  }),
  codex: Object.freeze({
    stops: ['#0c354d', '#0369a1', '#0ea5e9', '#38bdf8'],
    accent: '#38bdf8',
    accentLow: '#7fa8be',
    accentMax: '#7dd3fc',
    accentLowLight: '#54788c',
    accentMaxLight: '#0369a1',
    core: [56, 189, 248],
    glow: [204, 240, 255],
    speedMul: 1.0,
  }),
});

// Official Codex Desktop / Extension tier accents:
// - Ultra: blue (#0285ff) -> purple (--color-chart-purple: #924ff7 light / #ad7bf9 dark)
// - Persistent: deep purple (#4b1dbc / #4525a0) -> lavender (#b48bff / #b28cff)
const CODEX_TIER_PALETTES = Object.freeze({
  ultra: Object.freeze({
    stops: ['#0c3a6e', '#0285ff', '#7c4dff', '#ad7bf9'],
    accent: '#924ff7',
    accentTextDark: '#ad7bf9',
    accentTextLight: '#924ff7',
    core: [146, 79, 247],
    glow: [224, 204, 255],
    speedMul: 1.22,
  }),
  persistent: Object.freeze({
    stops: ['#2e1875', '#4525a0', '#7c55d6', '#b28cff'],
    accent: '#8b5cf6',
    accentTextDark: '#b28cff',
    accentTextLight: '#4b1dbc',
    core: [139, 92, 246],
    glow: [232, 220, 255],
    speedMul: 1.3,
  }),
});

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 1) return 1;
  return n;
}

function clampAbs(v, limit) {
  if (v > limit) return limit;
  if (v < -limit) return -limit;
  return v;
}

function parseHexRgb(hex) {
  const clean = String(hex || '').replace(/^#/, '');
  const num = parseInt(clean, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function mixHex(hexA, hexB, t) {
  const r = clamp01(t);
  const a = parseHexRgb(hexA);
  const b = parseHexRgb(hexB);
  const R = Math.round(a[0] + (b[0] - a[0]) * r);
  const G = Math.round(a[1] + (b[1] - a[1]) * r);
  const B = Math.round(a[2] + (b[2] - a[2]) * r);
  return '#' + ((1 << 24) | (R << 16) | (G << 8) | B).toString(16).slice(1);
}

function hash2(a, b, s) {
  const v = Math.sin(a * 127.1 + b * 311.7 + (s || 0) * 74.7) * 43758.5453123;
  return v - Math.floor(v);
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r || 0, Math.abs(w) * 0.5, Math.abs(h) * 0.5));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function drawFourPointStar(ctx, cx, cy, r, rot) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(rot);
  ctx.beginPath();
  const inner = r * 0.28;
  for (let i = 0; i < 8; i++) {
    const ang = (i * Math.PI) / 4;
    const rad = i % 2 === 0 ? r : inner;
    const px = Math.cos(ang) * rad;
    const py = Math.sin(ang) * rad;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function fillBaseGradient(ctx, w, h, stops, flow, shift) {
  const g = ctx.createLinearGradient(0, 0, Math.max(1, w), 0);
  const n = stops.length;
  for (let i = 0; i < n; i++) {
    const basePos = i / (n - 1);
    const wobble = i > 0 && i < n - 1 && shift ? Math.sin(flow * 0.9 + i * 2.1) * shift : 0;
    g.addColorStop(clamp01(basePos + wobble), stops[i]);
  }
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
}

function drawGlassSheen(ctx, w, h, coreRgb, strength = 0.56) {
  const topArc = ctx.createLinearGradient(0, 1, 0, h * 0.42);
  topArc.addColorStop(0, `rgba(255,255,255,${(0.18 * strength).toFixed(3)})`);
  topArc.addColorStop(0.35, `rgba(255,255,255,${(0.05 * strength).toFixed(3)})`);
  topArc.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = topArc;
  ctx.fillRect(0, 1, w, h * 0.42);

  const bot = ctx.createLinearGradient(0, h, 0, h * 0.68);
  bot.addColorStop(0, `rgba(${coreRgb[0]},${coreRgb[1]},${coreRgb[2]},${(0.16 * strength).toFixed(3)})`);
  bot.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = bot;
  ctx.fillRect(0, h * 0.68, w, h * 0.32);
}

function paintSpark(ctx, w, h, progress, flow, clock, energy, pal) {
  const e = clamp01(energy);
  ctx.clearRect(0, 0, w, h);
  if (e <= 0 || w <= 0) return;

  ctx.globalAlpha = 0.35 + 0.65 * progress;
  fillBaseGradient(ctx, w, h, pal.stops, flow * 0.5, 0.02);

  ctx.save();
  ctx.globalCompositeOperation = 'screen';
  const gr = pal.glow[0], gg = pal.glow[1], gb = pal.glow[2];
  const cr = pal.core[0], cg = pal.core[1], cb = pal.core[2];

  const mx = ((flow * 48) % (w + 90)) - 45;
  const mg = ctx.createRadialGradient(mx, h * 0.5, 0, mx, h * 0.5, h * 1.45);
  mg.addColorStop(0, `rgba(${cr},${cg},${cb},${(0.18 + 0.18 * e).toFixed(3)})`);
  mg.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = mg;
  ctx.fillRect(0, 0, w, h);

  const visS = 6 + e * 12;
  for (let si = 0; si < 18; si++) {
    const vis = clamp01(visS - si);
    if (vis <= 0.01) continue;
    const spd = 24 + hash2(si, 2, 11) * 34;
    const px = w - (((flow * spd + hash2(si, 3, 19) * (w + 26)) % (w + 26)) - 13);
    const py = h * (0.2 + 0.6 * hash2(si, 4, 29)) + Math.sin(clock * 2.2 + si) * 1.4;
    ctx.fillStyle = `rgba(${gr},${gg},${gb},${((0.30 + 0.46 * e) * vis).toFixed(3)})`;
    if (si % 3 === 0) {
      const sr = 2.3 + hash2(si, 5, 37) * 1.8 * (0.65 + 0.4 * e);
      drawFourPointStar(ctx, px, py, sr, clock * (si % 2 ? 0.75 : -0.75) + si);
    } else {
      const sq = 1.5 + hash2(si, 6, 41) * 1.3;
      roundRectPath(ctx, px - sq * 0.5, py - sq * 0.5, sq, sq, 0.65);
      ctx.fill();
    }
  }
  ctx.restore();
  drawGlassSheen(ctx, w, h, pal.core, 0.56);
  ctx.globalAlpha = 1;
}

// Official Codex Desktop Persistent nebula + drifting circular starfield (full pill width, no seam).
function paintPersistentCosmos(ctx, w, h, progress, flow, clock, light) {
  ctx.clearRect(0, 0, w, h);
  if (w <= 0 || h <= 0) return;

  ctx.save();
  ctx.globalAlpha = 0.4 + 0.6 * progress;

  // Deep cosmic purple base gradient (darker indigo edges, luminous violet-lavender center glow)
  const baseGrad = ctx.createLinearGradient(0, 0, w, 0);
  if (light) {
    baseGrad.addColorStop(0, '#3e1a9e');
    baseGrad.addColorStop(0.26, '#5627c9');
    baseGrad.addColorStop(0.55, '#7c4ee0');
    baseGrad.addColorStop(0.82, '#5c2cc7');
    baseGrad.addColorStop(1, '#461db0');
  } else {
    baseGrad.addColorStop(0, '#2a166b');
    baseGrad.addColorStop(0.24, '#3e218e');
    baseGrad.addColorStop(0.54, '#6b42c4');
    baseGrad.addColorStop(0.82, '#47249b');
    baseGrad.addColorStop(1, '#311a7a');
  }
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, 0, w, h);

  // Drifting radial nebula bloom (mirrors Codex Gradient-XYvFYG[data-persistent=true]:after)
  ctx.globalCompositeOperation = 'screen';
  const shift = ((flow * 36) % (w + 120)) - 60;
  for (let k = 0; k < 2; k++) {
    const cx = k === 0 ? shift : shift - (w + 120);
    const rg = ctx.createRadialGradient(cx + w * 0.5, h * 0.85, 2, cx + w * 0.5, h * 0.5, w * 0.52);
    rg.addColorStop(0, light ? 'rgba(180, 139, 255, 0.55)' : 'rgba(178, 140, 255, 0.44)');
    rg.addColorStop(0.55, light ? 'rgba(139, 92, 246, 0.24)' : 'rgba(124, 77, 255, 0.18)');
    rg.addColorStop(1, 'rgba(69, 37, 160, 0)');
    ctx.fillStyle = rg;
    ctx.fillRect(0, 0, w, h);
  }

  // Soft circular drifting starfield (mirrors Codex Orbit-SYetsL circular specks, zero square artifacts)
  const starCount = 34;
  for (let i = 0; i < starCount; i++) {
    const speed = 7 + hash2(i, 1, 13) * 14;
    const baseX = hash2(i, 2, 23) * (w + 24);
    const px = ((baseX - flow * speed) % (w + 24) + (w + 24)) % (w + 24) - 12;
    const py =
      h * (0.16 + 0.68 * hash2(i, 3, 31)) +
      Math.sin(clock * (0.9 + hash2(i, 4, 43) * 1.1) + i * 1.7) * 2.1;
    const r = 0.58 + hash2(i, 5, 53) * 1.15;
    const twinkle = 0.52 + 0.48 * Math.sin(clock * (1.4 + hash2(i, 6, 67)) + i * 2.3);
    const alpha = (0.34 + 0.56 * twinkle).toFixed(3);

    ctx.fillStyle = `rgba(244, 238, 255, ${alpha})`;
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fill();

    if (r > 1.2) {
      ctx.fillStyle = `rgba(218, 198, 255, ${(0.18 * twinkle).toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(px, py, r * 2.1, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  ctx.restore();
  drawGlassSheen(ctx, w, h, [146, 98, 248], 0.34);
  ctx.globalAlpha = 1;
}

function prefersReducedMotion() {
  try {
    return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  } catch {
    return false;
  }
}

function replayAnim(el, classNames, animNames) {
  const already = el.classList.contains(classNames[0]);
  el.classList.add(...classNames);
  if (!already) return;
  const anims = el.getAnimations?.({ subtree: true }) ?? [];
  for (const a of anims) {
    if (animNames.includes(a.animationName)) {
      a.currentTime = 0;
      a.play();
    }
  }
}

function motionStep(m, dtSec, cfg) {
  const dt = Math.min(0.05, Math.max(0, dtSec));
  if (dt <= 0) return;
  const target = clamp01(m.target);
  const x = clamp01(m.x);
  const v = m.v || 0;
  const diff = target - x;
  const dist = Math.abs(diff);

  if (dist <= cfg.snapEps && Math.abs(v) <= cfg.velEps) {
    m.x = target;
    m.v = 0;
    return;
  }
  const dir = diff >= 0 ? 1 : -1;
  const movingTowards = v * dir >= 0;
  const stopDist = (v * v) / (2 * cfg.decel);
  const a = !movingTowards ? dir * cfg.accel : stopDist >= dist ? -dir * cfg.decel : dir * cfg.accel;

  const nextV = clampAbs(v + a * dt, cfg.maxSpeed);
  const nextX = x + nextV * dt;

  if ((target - x) * (target - nextX) <= 0) {
    m.x = target;
    m.v = 0;
    return;
  }
  m.x = clamp01(nextX);
  m.v = nextX <= 0 ? Math.max(0, nextV) : nextX >= 1 ? Math.min(0, nextV) : nextV;
}

export function createEffortSlider({
  rowEl,
  containerEl,
  valueEl,
  levels,
  theme = 'claude',
  onSelect,
  onDragEnd,
  onOverrideClick,
}) {
  let levelsArr = Array.isArray(levels) ? levels.filter((l) => l && l.id).slice() : [];
  let count = levelsArr.length;
  let themeKey = theme === 'codex' ? 'codex' : 'claude';
  let palette = THEMES[themeKey] || THEMES.claude;
  const pctFor = (idx) => (count <= 1 ? 0 : Math.max(0, Math.min(count - 1, idx)) / (count - 1));
  const idxForPct = (pct) => (count <= 1 ? 0 : Math.max(0, Math.min(count - 1, Math.round(clamp01(pct) * (count - 1)))));
  const offsetCssFor = (pct) => `calc(${KNOB_RADIUS}px + (100% - ${KNOB_RADIUS * 2}px) * ${clamp01(pct)})`;

  containerEl.innerHTML = '';
  const rootEl = document.createElement('div');
  rootEl.className = 'ces-root';
  rootEl.setAttribute('role', 'slider');
  rootEl.setAttribute('aria-label', '推理强度');
  rootEl.setAttribute('tabindex', '0');
  rootEl.setAttribute('aria-valuemin', '0');
  rootEl.setAttribute('aria-valuemax', String(Math.max(0, count - 1)));

  const trackEl = document.createElement('div');
  trackEl.className = 'ces-track';

  const fillEl = document.createElement('div');
  fillEl.className = 'ces-fill';
  trackEl.appendChild(fillEl);

  const canvasEl = document.createElement('canvas');
  canvasEl.className = 'ces-spark-canvas';
  canvasEl.width = 280;
  canvasEl.height = TRACK_HEIGHT;
  trackEl.appendChild(canvasEl);

  const ticksEl = document.createElement('div');
  ticksEl.className = 'ces-ticks';
  const tickNodes = [];
  function rebuildTicks() {
    ticksEl.innerHTML = '';
    tickNodes.length = 0;
    for (let i = 0; i < count; i++) {
      const t = document.createElement('span');
      t.className = 'ces-tick';
      const tp = pctFor(i);
      t.style.left = offsetCssFor(tp);
      ticksEl.appendChild(t);
      tickNodes.push({ el: t, pct: tp });
    }
    rootEl.setAttribute('aria-valuemax', String(Math.max(0, count - 1)));
  }
  rebuildTicks();
  trackEl.appendChild(ticksEl);

  const knobEl = document.createElement('div');
  knobEl.className = 'ces-knob';
  const notchEl = document.createElement('div');
  notchEl.className = 'ces-knob-notch';
  knobEl.appendChild(notchEl);
  const infinityEl = document.createElement('span');
  infinityEl.className = 'ces-knob-infinity';
  infinityEl.setAttribute('aria-hidden', 'true');
  infinityEl.innerHTML =
    '<svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5.7 6.1a2.9 2.9 0 1 0 0 5.8c1.7 0 2.7-1.45 3.3-2.9.6-1.45 1.6-2.9 3.3-2.9a2.9 2.9 0 1 1 0 5.8c-1.7 0-2.7-1.45-3.3-2.9-.6-1.45-1.6-2.9-3.3-2.9z"/></svg>';
  knobEl.appendChild(infinityEl);
  knobEl.addEventListener('pointerdown', (e) => {
    if (!isOverrideActive()) return;
    e.stopPropagation();
    e.preventDefault();
    onOverrideClick?.(overrideState);
  });
  trackEl.appendChild(knobEl);

  rootEl.appendChild(trackEl);
  containerEl.appendChild(rootEl);

  let officialIdx = Math.max(0, count - 2);
  let draftIdx = null;
  let snapIdx = null;
  let dragging = false;
  let activePointerId = null;
  let hasDragged = false;
  let downClientX = NaN;
  let draftPct = null;
  let visible = false;
  let lastShownMax = null;
  let overrideState = null; // e.g. { id: 'persistent', label: 'Persistent' } when off-slider mode is active

  const motion = { x: pctFor(officialIdx), v: 0, target: pctFor(officialIdx) };
  let motionRaf = null;
  let lastMotionTs = 0;

  let canvasRaf = null;
  let canvasStartTs = 0;
  let canvasLastTs = 0;
  let flowTime = 0;
  let clockTime = 0;
  let currentPct = motion.x;
  let currentEnergy = 0;
  let trackWidth = 280;
  let trackHeight = TRACK_HEIGHT;
  const ctx2d = canvasEl.getContext?.('2d') ?? null;

  const ro =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver((entries) => {
          const r = entries[0]?.contentRect;
          if (r && r.width > 0 && r.height > 0) {
            trackWidth = r.width;
            trackHeight = Math.round(r.height);
            if (visible && currentEnergy > 0) startCanvas();
          }
        })
      : null;
  ro?.observe(trackEl);

  function shownIdx() {
    if (dragging && draftIdx !== null) return draftIdx;
    if (snapIdx !== null) return snapIdx;
    return officialIdx;
  }

  function isOverrideActive() {
    return !dragging && Boolean(overrideState);
  }

  function activePaletteFor(idx) {
    if (themeKey !== 'codex') return palette;
    if (isOverrideActive() && CODEX_TIER_PALETTES[overrideState.id]) {
      return CODEX_TIER_PALETTES[overrideState.id];
    }
    const id = levelsArr[Math.max(0, Math.min(count - 1, idx))]?.id;
    return (id && CODEX_TIER_PALETTES[id]) || palette;
  }

  function fillBgFor(p, pal = palette) {
    const [r, g, b] = pal.core;
    if (p <= 0.05) return `rgba(${r}, ${g}, ${b}, 0.22)`;
    const cMid = pal.accent;
    const cEnd = pal.stops[2];
    const endHex = p <= 0.5 ? mixHex('#71717a', cMid, p / 0.5) : mixHex(cMid, cEnd, (p - 0.5) / 0.5);
    return `linear-gradient(90deg, rgba(${r}, ${g}, ${b}, 0.28) 0%, ${endHex} 100%)`;
  }

  function isLightTheme() {
    return document.documentElement.dataset.theme === 'light';
  }

  function valueColorFor(idx, explicitId = null) {
    const safe = Math.max(0, Math.min(count - 1, idx));
    const light = isLightTheme();
    if (themeKey === 'codex') {
      const targetId = explicitId || (isOverrideActive() ? overrideState.id : levelsArr[safe]?.id);
      const tierPal = targetId ? CODEX_TIER_PALETTES[targetId] : null;
      if (tierPal) return light ? tierPal.accentTextLight : tierPal.accentTextDark;
    }
    const low = light ? palette.accentLowLight : palette.accentLow;
    const max = light ? palette.accentMaxLight : palette.accentMax;
    if (safe >= count - 1) return max;
    if (safe <= 0) return low;
    return mixHex(low, max, safe / Math.max(1, count - 1));
  }

  function triggerMaxBloom(pal = activePaletteFor(shownIdx())) {
    if (prefersReducedMotion() || !valueEl) return;
    const [r, g, b] = pal.core;
    valueEl.style.setProperty('--ces-glow-color', `rgba(${r}, ${g}, ${b}, 0.92)`);
    replayAnim(valueEl, ['is-glowing'], ['ces-text-bloom', 'ces-glow-flash']);
    clearTimeout(valueEl._glowTimer);
    valueEl._glowTimer = setTimeout(() => {
      valueEl.classList.remove('is-glowing');
    }, 340);
  }

  function syncHeader(idx) {
    const safe = Math.max(0, Math.min(count - 1, idx));
    const override = isOverrideActive() ? overrideState : null;
    const item = override || levelsArr[safe];
    const pal = activePaletteFor(safe);
    const isSpecialTier = themeKey === 'codex' && Boolean(CODEX_TIER_PALETTES[item?.id]);
    const isMax = Boolean(override) || safe === count - 1 || isSpecialTier;
    const accentRgb = pal.core.join(', ');

    if (lastShownMax !== null && (isMax !== lastShownMax || isSpecialTier)) {
      if (isMax) triggerMaxBloom(pal);
      else valueEl?.classList.remove('is-glowing');
    }
    lastShownMax = isMax;

    if (rowEl) {
      rowEl.style.setProperty('--ces-accent-rgb', accentRgb);
      if (isMax) rowEl.setAttribute('data-ces-max', 'true');
      else rowEl.removeAttribute('data-ces-max');
    }

    if (valueEl && item) {
      if (valueEl.textContent !== item.label) {
        valueEl.textContent = item.label;
        if (!prefersReducedMotion()) {
          clearTimeout(valueEl._riseTimer);
          replayAnim(valueEl, ['ces-text-rise'], ['ces-text-rise-anim']);
          valueEl._riseTimer = setTimeout(() => {
            valueEl.classList.remove('ces-text-rise');
          }, 260);
        }
      }
      valueEl.style.color = valueColorFor(safe, override?.id || null);
    }

    rootEl.setAttribute('aria-valuenow', String(safe));
    if (item) rootEl.setAttribute('aria-valuetext', item.label);
  }

  function stopCanvas() {
    if (canvasRaf !== null) {
      cancelAnimationFrame(canvasRaf);
      canvasRaf = null;
    }
  }

  function stepCanvas(ts) {
    canvasRaf = null;
    if (!visible || currentEnergy <= 0 || !ctx2d) return;
    const now = typeof ts === 'number' && ts > 0 ? ts : performance.now();
    const elapsed = Math.max(0, now - canvasStartTs);
    const reduced = prefersReducedMotion();
    const progress = reduced ? 1 : Math.min(1, elapsed / SWEEP_MS);
    const dt = canvasLastTs > 0 ? Math.min(0.05, Math.max(0, (now - canvasLastTs) / 1000)) : 0;
    canvasLastTs = now;

    const pal = activePaletteFor(shownIdx());
    const speedNorm = Math.max(0.28, Math.min(1, currentEnergy));
    clockTime += dt * 1.2;
    flowTime += dt * speedNorm * pal.speedMul * 1.25;

    if (!ro) {
      const rect = trackEl.getBoundingClientRect();
      if (rect.width > 0) {
        trackWidth = rect.width;
        trackHeight = Math.round(rect.height) || TRACK_HEIGHT;
      }
    }

    const override = isOverrideActive() ? overrideState : null;
    const tw = override
      ? Math.max(1, Math.round(trackWidth))
      : Math.max(1, Math.round(KNOB_RADIUS + (trackWidth - KNOB_RADIUS * 2) * currentPct));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pxW = Math.max(1, Math.round(tw * dpr));
    const pxH = Math.max(1, Math.round(trackHeight * dpr));
    if (canvasEl.width !== pxW) canvasEl.width = pxW;
    if (canvasEl.height !== pxH) canvasEl.height = pxH;
    ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (override && override.id === 'persistent') {
      paintPersistentCosmos(ctx2d, tw, trackHeight, progress, flowTime * 0.65, clockTime, isLightTheme());
    } else {
      paintSpark(ctx2d, tw, trackHeight, progress, flowTime * 0.72, clockTime, currentEnergy, pal);
    }

    if (!reduced && visible && currentEnergy > 0) {
      canvasRaf = requestAnimationFrame(stepCanvas);
    }
  }

  function startCanvas(resetSweep = false) {
    if (!visible || currentEnergy <= 0) return;
    if (resetSweep) {
      canvasStartTs = performance.now();
      canvasLastTs = 0;
    }
    if (canvasRaf === null) {
      canvasRaf = requestAnimationFrame(stepCanvas);
    }
  }

  function applyVisual(pct, idx) {
    const override = isOverrideActive() ? overrideState : null;
    const p = override ? 1 : clamp01(pct);
    currentPct = p;
    const offset = offsetCssFor(p);
    const pal = activePaletteFor(idx);
    const accentRgb = pal.core.join(', ');

    if (override) rootEl.setAttribute('data-override', override.id);
    else rootEl.removeAttribute('data-override');
    rootEl.style.setProperty('--ces-accent-rgb', accentRgb);
    trackEl.style.setProperty('--ces-fill', override ? '100%' : offset);
    fillEl.style.width = override ? '100%' : offset;
    canvasEl.style.width = override ? '100%' : '';
    fillEl.style.background =
      override && override.id === 'persistent'
        ? isLightTheme()
          ? 'linear-gradient(90deg, #3e1a9e 0%, #5627c9 26%, #7c4ee0 55%, #5c2cc7 82%, #461db0 100%)'
          : 'linear-gradient(90deg, #2a166b 0%, #3e218e 24%, #6b42c4 54%, #47249b 82%, #311a7a 100%)'
        : fillBgFor(p, pal);
    knobEl.style.left = override ? `calc(100% - ${KNOB_RADIUS}px)` : offset;

    currentEnergy = p;
    const energyOn = currentEnergy > 0 ? '1' : '0';
    rootEl.setAttribute('data-energy', energyOn);
    rootEl.style.setProperty('--ces-energy', String(Math.round(p * 1000) / 1000));

    if (currentEnergy > 0) {
      const wasHidden = canvasEl.style.display !== 'block';
      canvasEl.style.display = 'block';
      if (visible) startCanvas(wasHidden);
    } else {
      canvasEl.style.display = 'none';
      stopCanvas();
    }

    for (const tn of tickNodes) {
      tn.el.classList.toggle('is-on', p + 1e-4 >= tn.pct);
    }

    syncHeader(idx);
  }

  function stopMotion() {
    if (motionRaf !== null) {
      cancelAnimationFrame(motionRaf);
      motionRaf = null;
    }
    lastMotionTs = 0;
  }

  function stepMotion(ts) {
    motionRaf = null;
    const cfg = prefersReducedMotion() ? MOTION_REDUCED : MOTION_FAST;
    const now = typeof ts === 'number' && ts > 0 ? ts : performance.now();
    const dt = lastMotionTs > 0 ? (now - lastMotionTs) / 1000 : 1 / 60;
    lastMotionTs = now;

    motionStep(motion, dt, cfg);
    applyVisual(motion.x, shownIdx());

    const settled = Math.abs(motion.target - motion.x) <= cfg.snapEps && Math.abs(motion.v) <= cfg.velEps;
    if (!settled) {
      motionRaf = requestAnimationFrame(stepMotion);
    } else {
      motion.x = motion.target;
      motion.v = 0;
      if (!dragging) snapIdx = null;
      applyVisual(motion.x, shownIdx());
    }
  }

  function startMotion() {
    if (motionRaf === null) {
      motionRaf = requestAnimationFrame(stepMotion);
    }
  }

  function pctAtClientX(clientX) {
    const rect = trackEl.getBoundingClientRect();
    if (!rect || rect.width <= 0) return null;
    const usable = Math.max(1, rect.width - KNOB_RADIUS * 2);
    return clamp01((clientX - rect.left - KNOB_RADIUS) / usable);
  }

  function movePointer(clientX, isDown) {
    let p = pctAtClientX(clientX);
    if (p === null) p = pctFor(officialIdx);
    const idx = idxForPct(p);
    draftPct = p;
    draftIdx = idx;

    if (isDown && !prefersReducedMotion()) {
      motion.target = pctFor(idx);
      applyVisual(motion.x, idx);
      startMotion();
    } else {
      motion.x = p;
      motion.target = p;
      motion.v = 0;
      stopMotion();
      applyVisual(p, idx);
    }
  }

  function releaseCapture() {
    if (activePointerId === null) return;
    const pid = activePointerId;
    activePointerId = null;
    try {
      if (trackEl.hasPointerCapture?.(pid)) {
        trackEl.releasePointerCapture?.(pid);
      }
    } catch {}
  }

  function finishDrag(clientX, cancelled = false, { notify = true } = {}) {
    if (!dragging) return;
    let p = draftPct !== null ? draftPct : pctFor(officialIdx);
    if (typeof clientX === 'number') {
      const next = pctAtClientX(clientX);
      if (next !== null) p = next;
    }
    const finalIdx = cancelled ? officialIdx : idxForPct(p);
    const wasDragged = hasDragged;

    dragging = false;
    hasDragged = false;
    draftPct = null;
    draftIdx = null;
    snapIdx = finalIdx;
    knobEl.classList.remove('is-dragging');
    releaseCapture();

    if (!cancelled && (finalIdx !== officialIdx || overrideState)) {
      overrideState = null;
      officialIdx = finalIdx;
      onSelect?.(levelsArr[finalIdx], finalIdx);
    }

    motion.target = pctFor(finalIdx);
    if (!visible || prefersReducedMotion()) {
      motion.x = motion.target;
      motion.v = 0;
      snapIdx = null;
      stopMotion();
      applyVisual(motion.x, finalIdx);
    } else {
      if (wasDragged) {
        motion.x = p;
        motion.v = 0;
      }
      applyVisual(motion.x, finalIdx);
      startMotion();
    }
    if (notify) onDragEnd?.();
  }

  const sliderAbort = new AbortController();

  trackEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    dragging = true;
    activePointerId = e.pointerId;
    hasDragged = false;
    downClientX = e.clientX;
    snapIdx = null;
    knobEl.classList.add('is-dragging');
    try {
      trackEl.setPointerCapture?.(e.pointerId);
    } catch {}
    movePointer(e.clientX, true);
  });

  trackEl.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    if (activePointerId !== null && e.pointerId !== activePointerId) return;
    // Safety net: if the mouse button was released without a delivered pointerup,
    // immediately cancel the stale drag instead of hijacking hover movement.
    if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
      finishDrag(undefined, true, { notify: false });
      return;
    }
    e.stopPropagation();
    if (!hasDragged && Math.abs(e.clientX - downClientX) >= 2) {
      hasDragged = true;
    }
    movePointer(e.clientX, false);
  });

  trackEl.addEventListener('pointerup', (e) => {
    if (!dragging) return;
    if (activePointerId !== null && e.pointerId !== activePointerId) return;
    e.stopPropagation();
    finishDrag(e.clientX, false);
  });

  trackEl.addEventListener('pointercancel', (e) => {
    if (!dragging) return;
    if (activePointerId !== null && e.pointerId !== activePointerId) return;
    e.stopPropagation();
    finishDrag(undefined, true);
  });

  trackEl.addEventListener('lostpointercapture', (e) => {
    if (!dragging) return;
    if (activePointerId !== null && e.pointerId !== activePointerId) return;
    finishDrag(undefined, true, { notify: false });
  });

  window.addEventListener(
    'pointerup',
    (e) => {
      if (!dragging) return;
      if (activePointerId !== null && e.pointerId !== activePointerId) return;
      finishDrag(e.clientX, false);
    },
    { signal: sliderAbort.signal }
  );

  window.addEventListener(
    'pointercancel',
    () => {
      if (dragging) finishDrag(undefined, true, { notify: false });
    },
    { signal: sliderAbort.signal }
  );

  window.addEventListener(
    'blur',
    () => {
      if (dragging) finishDrag(undefined, true, { notify: false });
    },
    { signal: sliderAbort.signal }
  );

  trackEl.addEventListener('click', (e) => e.stopPropagation());

  rootEl.addEventListener('keydown', (e) => {
    const cur = shownIdx();
    let next = null;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = Math.max(0, cur - 1);
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = Math.min(count - 1, cur + 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = count - 1;
    else return;

    e.preventDefault();
    e.stopPropagation();
    if (next === officialIdx && !overrideState) return;
    overrideState = null;
    officialIdx = next;
    snapIdx = next;
    onSelect?.(levelsArr[next], next);
    motion.target = pctFor(next);
    if (prefersReducedMotion()) {
      motion.x = motion.target;
      motion.v = 0;
      snapIdx = null;
      applyVisual(motion.x, next);
    } else {
      applyVisual(motion.x, next);
      startMotion();
    }
  });

  applyVisual(motion.x, officialIdx);

  return {
    update({ effortId }) {
      const nextIdx = levelsArr.findIndex((l) => l.id === effortId);
      if (nextIdx !== -1 && !dragging) {
        const changed = nextIdx !== officialIdx;
        officialIdx = nextIdx;
        motion.target = pctFor(nextIdx);
        if (!visible || prefersReducedMotion()) {
          motion.x = motion.target;
          motion.v = 0;
          snapIdx = null;
          stopMotion();
          applyVisual(motion.x, nextIdx);
        } else if (changed) {
          applyVisual(motion.x, nextIdx);
          startMotion();
        } else {
          applyVisual(motion.x, nextIdx);
        }
      } else {
        applyVisual(motion.x, shownIdx());
      }
    },
    // Swap the spark palette when the active engine changes. Repaints immediately so the
    // canvas fill and glow match the new engine before the user reopens the popover.
    setTheme(nextTheme) {
      themeKey = nextTheme === 'codex' ? 'codex' : 'claude';
      palette = THEMES[themeKey] || THEMES.claude;
      applyVisual(motion.x, shownIdx());
    },
    setOverride(nextOverride) {
      overrideState =
        nextOverride && nextOverride.id
          ? { id: String(nextOverride.id), label: String(nextOverride.label || nextOverride.id) }
          : null;
      if (!dragging) {
        applyVisual(motion.x, shownIdx());
      }
    },
    refreshColors() {
      syncHeader(shownIdx());
    },
    getColor(effortId) {
      if (themeKey === 'codex' && effortId && CODEX_TIER_PALETTES[effortId]) {
        return valueColorFor(officialIdx, effortId);
      }
      const idx = effortId ? levelsArr.findIndex((l) => l.id === effortId) : officialIdx;
      return valueColorFor(idx === -1 ? officialIdx : idx, effortId || null);
    },
    // Rebuild the tick marks when the selected model exposes a different set of
    // supported reasoning levels. Returns the effort actually selected: if the
    // current one is unsupported, it falls back to the model's suggested level
    // (or the first valid level) so the caller can persist it.
    setLevels(newLevels, effortId, suggestedEffort) {
      const clean = Array.isArray(newLevels)
        ? newLevels.filter((l) => l && l.id).map((l) => ({ id: l.id, label: l.label || l.id }))
        : [];
      if (clean.length === 0) return effortId;

      const resolveIdx = (list) => {
        let idx = list.findIndex((l) => l.id === effortId);
        if (idx !== -1) return idx;
        if (suggestedEffort) {
          idx = list.findIndex((l) => l.id === suggestedEffort);
          if (idx !== -1) return idx;
        }
        return 0;
      };

      const idx = resolveIdx(clean);
      const same =
        clean.length === count &&
        clean.every((l, i) => l.id === levelsArr[i]?.id && l.label === levelsArr[i]?.label);
      const resolvedId = clean[idx]?.id ?? effortId;

      if (!same) {
        levelsArr = clean;
        count = levelsArr.length;
        rebuildTicks();
        lastShownMax = null;
      }

      if (!dragging) {
        officialIdx = idx;
        snapIdx = null;
        draftIdx = null;
        draftPct = null;
        motion.target = pctFor(idx);
        motion.x = motion.target;
        motion.v = 0;
        stopMotion();
        applyVisual(motion.x, idx);
      } else {
        applyVisual(motion.x, shownIdx());
      }
      return resolvedId;
    },
    setVisible(isOpen) {
      visible = Boolean(isOpen);
      if (visible) {
        if (dragging) finishDrag(undefined, true, { notify: false });
        const rect = trackEl.getBoundingClientRect();
        if (rect.width > 0) {
          trackWidth = rect.width;
          trackHeight = Math.round(rect.height) || TRACK_HEIGHT;
        }
        applyVisual(motion.x, shownIdx());
        if (currentEnergy > 0) startCanvas(true);
      } else {
        if (dragging) finishDrag(undefined, true, { notify: false });
        stopCanvas();
      }
    },
    destroy() {
      visible = false;
      if (dragging) finishDrag(undefined, true, { notify: false });
      sliderAbort.abort();
      stopCanvas();
      stopMotion();
      ro?.disconnect();
    },
  };
}
