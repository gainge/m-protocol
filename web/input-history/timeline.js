"use strict";

// Vertical scrolling Canvas2D renderer. Reads from window.AppState every rAF
// tick: AppState.baseline (initial state), AppState.cumulative (sorted by f),
// AppState.events. Ported from btt-input-history/web/static/timeline.js.

const Timeline = (function () {
  const ROW_HEIGHT   = 14;
  const CANVAS_WIDTH = 676;

  const LANES = [
    { x:   0, w:  55, kind: "frame",   label: "frame" },
    { x:  55, w:  20, kind: "button",  label: "A",  bit: 0x100,  color: "#57c987" },
    { x:  75, w:  20, kind: "button",  label: "B",  bit: 0x200,  color: "#d96868" },
    { x:  95, w:  20, kind: "button",  label: "X",  bit: 0x400,  color: "#a3c5fb" },
    { x: 115, w:  20, kind: "button",  label: "Y",  bit: 0x800,  color: "#a3c5fb" },
    { x: 135, w:  20, kind: "button",  label: "Z",  bit: 0x010,  color: "#9c8fff" },
    { x: 155, w:  20, kind: "button",  label: "L",  bit: 0x040,  color: "#cccccc" },
    { x: 175, w:  20, kind: "button",  label: "R",  bit: 0x020,  color: "#cccccc" },
    { x: 195, w:  20, kind: "button",  label: "St", bit: 0x1000, color: "#dddddd" },
    { x: 223, w:  60, kind: "stick",   label: "Stick X", key: "jx" },
    { x: 287, w:  60, kind: "stick",   label: "Stick Y", key: "jy" },
    { x: 351, w:  22, kind: "vec",     label: "vec" },
    { x: 377, w:  36, kind: "trigger", label: "L",       key: "l"  },
    { x: 417, w:  36, kind: "trigger", label: "R",       key: "r"  },
    { x: 457, w: 100, kind: "action",  label: "action" },
    { x: 557, w: 119, kind: "event",   label: "events" },
  ];

  let canvas, ctx;

  function resize() {
    if (!canvas) return;
    const wrap = canvas.parentElement;
    const w = Math.min(CANVAS_WIDTH, wrap.clientWidth || CANVAS_WIDTH);
    const h = Math.max(120, wrap.clientHeight || 480);
    if (canvas.width  !== w) canvas.width  = w;
    if (canvas.height !== h) canvas.height = h;
    ctx.textBaseline = "middle";
  }

  function init(canvasEl) {
    canvas = canvasEl;
    ctx = canvas.getContext("2d");
    resize();
    window.addEventListener("resize", resize);

    canvas.addEventListener("wheel", (e) => {
      if (!canScrub()) return;
      e.preventDefault();
      const STEP = 6;
      const s = window.AppState;
      const delta = e.deltaY < 0 ? STEP : -STEP;
      const anchor = anchorFrame();
      const numRows = s._lastNumRows || 1;
      const max = (anchor !== null) ? maxScrubOffset(anchor, numRows) : 0;
      s.scrubOffset = Math.min(max, Math.max(0, (s.scrubOffset || 0) + delta));
    }, { passive: false });

    requestAnimationFrame(loop);
  }

  function loop() {
    render();
    requestAnimationFrame(loop);
  }

  // Largest cumulative entry with f <= target, or null if none.
  function findCumulativeAt(target, cumulative) {
    if (cumulative.length === 0) return null;
    if (cumulative[0].f > target) return null;
    let lo = 0, hi = cumulative.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (cumulative[mid].f <= target) lo = mid;
      else hi = mid - 1;
    }
    return cumulative[lo];
  }

  function baselineState(state) {
    return {
      b:  state.baseline.buttons,
      jx: state.baseline.joystick.x,
      jy: state.baseline.joystick.y,
      l:  state.baseline.analog.l,
      r:  state.baseline.analog.r,
      a:  state.baseline.actionState || 0,
    };
  }

  function stateAt(f) {
    const s = window.AppState;
    if (!s || !s.baseline) return null;
    const cum = findCumulativeAt(f, s.cumulative);
    return cum || baselineState(s);
  }

  // Unscrolled bottom-of-canvas frame (i.e. bottomFrame with scrubOffset = 0).
  function anchorFrame() {
    const s = window.AppState;
    if (!s) return null;
    if ((s.mode === "replay" || s.mode === "ended") && s.endFrame !== null && s.endFrame !== undefined) {
      return s.endFrame;
    }
    if (!s.frameAnchor) return null;
    if (s.mode === "paused" || (s.values && s.values["match.paused"] === true)) {
      return s.frameAnchor.f;
    }
    const elapsedSec = (performance.now() - s.frameAnchor.t) / 1000;
    return Math.floor(s.frameAnchor.f + elapsedSec * FRAME_RATE);
  }

  function startFrame() {
    const s = window.AppState;
    return (s && s.baseline) ? s.baseline.frame : null;
  }

  function maxScrubOffset(anchorF, numRows) {
    const start = startFrame();
    if (start === null) return 0;
    return Math.max(0, anchorF - start - (numRows - 1));
  }

  function canScrub() {
    const s = window.AppState;
    if (!s) return false;
    if (s.mode === "replay" || s.mode === "ended" || s.mode === "paused") return true;
    if (s.values && s.values["match.paused"] === true) return true;
    return false;
  }

  function render() {
    const w = canvas.width, h = canvas.height;
    ctx.fillStyle = "#0e1116";
    ctx.fillRect(0, 0, w, h);

    const s = window.AppState;
    if (!s || !s.baseline || s.mode === "idle") {
      ctx.fillStyle = "#3a4555";
      ctx.font = "12px ui-monospace, monospace";
      ctx.textAlign = "left";
      ctx.fillText(s && s.connected ? "waiting for run…" : "connecting…", 14, 24);
      return;
    }

    const numRows = Math.floor(h / ROW_HEIGHT);
    s._lastNumRows = numRows;

    const anchor = anchorFrame();
    if (anchor === null) return;
    const max = maxScrubOffset(anchor, numRows);
    s.scrubOffset = Math.min(max, Math.max(0, s.scrubOffset || 0));

    const bot = anchor - s.scrubOffset;
    const top = bot - numRows + 1;

    for (let i = 0; i < numRows; i++) {
      const f = top + i;
      drawRow(i * ROW_HEIGHT, f);
    }

    // Highlight the bottom row (current frame).
    ctx.strokeStyle = "#2c3849";
    ctx.beginPath();
    ctx.moveTo(0, (numRows - 1) * ROW_HEIGHT + 0.5);
    ctx.lineTo(w, (numRows - 1) * ROW_HEIGHT + 0.5);
    ctx.stroke();
  }

  function drawRow(y, f) {
    const state = stateAt(f);

    // Workaround: highlight the GO! frame even if the event isn't broadcast.
    if (f === -40) {
      ctx.fillStyle = "#1f2a3a";
      ctx.fillRect(0, y, canvas.width, ROW_HEIGHT);
    }

    ctx.fillStyle = "#3a4555";
    ctx.font = "11px ui-monospace, monospace";
    ctx.textAlign = "right";
    ctx.fillText(String(f), 50, y + ROW_HEIGHT / 2);

    if (!state) return;

    for (const lane of LANES) {
      if      (lane.kind === "button")  drawButton(lane, y, state);
      else if (lane.kind === "stick")   drawStick(lane, y, state[lane.key]);
      else if (lane.kind === "vec")     drawStickVector(lane, y, state.jx, state.jy);
      else if (lane.kind === "trigger") drawTrigger(lane, y, state[lane.key]);
      else if (lane.kind === "action")  drawActionState(lane, y, f, state);
      else if (lane.kind === "event")   drawEvents(lane, y, f);
    }
  }

  function drawActionState(lane, y, f, state) {
    const id   = state.a;
    const prev = stateAt(f - 1);
    const prevA = prev ? prev.a : undefined;
    // Only draw on transition rows so the column reads as a list of state
    // changes instead of a wall of repeats.
    if (prevA === id) return;

    const isNull = id == null;
    ctx.fillStyle = isNull ? "#6a7280" : "#9fd6ff";
    ctx.font = "11px ui-monospace, monospace";
    ctx.textAlign = "left";
    const label = isNull ? "?" : Lookups.actionStateName(id);
    const maxChars = Math.floor((lane.w - 6) / 6.6);
    const text = label.length > maxChars ? label.slice(0, Math.max(0, maxChars - 1)) + "…" : label;
    ctx.fillText(text, lane.x + 4, y + ROW_HEIGHT / 2);
  }

  function drawStickVector(lane, y, jx, jy) {
    const cx = lane.x + lane.w / 2;
    const cy = y + ROW_HEIGHT / 2;
    const r  = 5;

    ctx.strokeStyle = "#23303f";
    ctx.beginPath();
    ctx.arc(cx + 0.5, cy + 0.5, r, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = "#1a2029";
    ctx.beginPath();
    ctx.moveTo(cx - r + 1, cy + 0.5);
    ctx.lineTo(cx + r,     cy + 0.5);
    ctx.moveTo(cx + 0.5,   cy - r + 1);
    ctx.lineTo(cx + 0.5,   cy + r);
    ctx.stroke();

    const tipX = cx + clamp(jx || 0, -1, 1) * r;
    const tipY = cy - clamp(jy || 0, -1, 1) * r;
    ctx.fillStyle = "#9fd6ff";
    ctx.beginPath();
    ctx.arc(tipX, tipY, 1.6, 0, Math.PI * 2);
    ctx.fill();
  }

  function drawButton(lane, y, state) {
    const pressed = (state.b & lane.bit) !== 0;
    if (pressed) {
      ctx.fillStyle = lane.color;
      ctx.fillRect(lane.x + 1, y + 1, lane.w - 2, ROW_HEIGHT - 2);
      ctx.fillStyle = "#0e1116";
      ctx.font = "9px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.fillText(lane.label, lane.x + lane.w / 2, y + ROW_HEIGHT / 2 + 1);
    } else {
      ctx.strokeStyle = "#1a2029";
      ctx.strokeRect(lane.x + 0.5, y + 1.5, lane.w - 1, ROW_HEIGHT - 2);
    }
  }

  function drawStick(lane, y, value) {
    const v = clamp(value || 0, -1, 1);
    const cx = lane.x + lane.w / 2;
    const halfW = (lane.w - 4) / 2;

    ctx.strokeStyle = "#1a2029";
    ctx.strokeRect(lane.x + 0.5, y + 1.5, lane.w - 1, ROW_HEIGHT - 2);

    ctx.fillStyle = "#23303f";
    ctx.fillRect(cx, y + 2, 1, ROW_HEIGHT - 4);

    if (v !== 0) {
      const fillW = Math.abs(v) * halfW;
      ctx.fillStyle = v >= 0 ? "#5fa9eb" : "#eb845f";
      if (v >= 0) ctx.fillRect(cx, y + 2, fillW, ROW_HEIGHT - 4);
      else        ctx.fillRect(cx - fillW, y + 2, fillW, ROW_HEIGHT - 4);
    }
  }

  function drawTrigger(lane, y, value) {
    const v = clamp(value || 0, 0, 1);
    ctx.strokeStyle = "#1a2029";
    ctx.strokeRect(lane.x + 0.5, y + 1.5, lane.w - 1, ROW_HEIGHT - 2);

    if (v > 0) {
      ctx.fillStyle = v >= 0.3 ? "#f6c177" : "#7c6a44";
      ctx.fillRect(lane.x + 1, y + 2, (lane.w - 2) * v, ROW_HEIGHT - 4);
    }
  }

  function drawEvents(lane, y, f) {
    let events = (window.AppState.events || []).filter((e) => e.f === f);
    if (f === -39 && !events.some((e) => e.type === "go")) {
      events = events.concat([{ type: "go" }]);
    }
    if (events.length === 0) return;
    const labels = events.map(formatEvent).join(" ");
    ctx.fillStyle = "#f6c177";
    ctx.font = "10px ui-monospace, monospace";
    ctx.textAlign = "left";
    ctx.fillText(labels, lane.x + 4, y + ROW_HEIGHT / 2);
  }

  function formatEvent(e) {
    if (e.type === "target_hit") return "T" + (e.remaining != null ? (10 - e.remaining) : "?");
    if (e.type === "match_start") return "start";
    if (e.type === "go")          return "GO!";
    if (e.type === "result")      return "→" + (e.name || e.code || "");
    return e.type;
  }

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function drawLaneHeader(elem) {
    elem.innerHTML = "";
    for (const lane of LANES) {
      const span = document.createElement("span");
      span.style.left = lane.x + "px";
      span.style.width = lane.w + "px";
      span.textContent = lane.label;
      elem.appendChild(span);
    }
  }

  return { init, drawLaneHeader };
})();
