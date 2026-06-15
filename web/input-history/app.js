"use strict";

const $ = (id) => document.getElementById(id);

// The active port is auto-detected from menu.player_one_port and can change
// mid-session, so we subscribe to all four ports' input paths up front (rather
// than re-subscribing on every port switch) and route reads to the detected
// port in Capture/Recorder. Mirrors web/btt-splits, which subscribes to all
// ports and resolves the controlling port from menu.player_one_port.
function buildSubscribe() {
  const paths = [
    "match.paused",
    "match.playing",
    "match.finished",
    "match.result",
    "stage.id",
    "stage.btargets.remaining",
    "menu.major",
    "menu.minor",
    "menu.player_one_port",

    "frame",
    "match.timer.frame",
  ];
  for (let p = 1; p <= 4; p++) {
    paths.push(
      `controller.${p}.buttons.pressed`,
      `controller.${p}.joystick.x`,
      `controller.${p}.joystick.y`,
      `controller.${p}.analog.l`,
      `controller.${p}.analog.r`,
      `player.${p}.movement`,
      `player.${p}.select.character`,
      `player.${p}.character`,
      `player.${p}.entity.action_state`
    );
  }
  return paths;
}

const AppState = {
  connected: false,
  attached: false,
  process: null,
  pid: null,
  meta: { game: "?", mapVersion: "?", lookupsVersion: "?" },

  values: {}, // path → latest value
  prevValues: {}, // previous-tick snapshot, populated by capture/recorder
  cumulative: [], // [{f,b,jx,jy,l,r,a}, ...]  (Phase 3 fills this)
  baseline: null, // Phase 4 fills this
  events: [],
  metadata: null,
  result: null,
  endFrame: null,
  runs: [], // sidebar entries (Phase 5)
  currentReplayId: null,

  // mode: idle | live | paused | ended | replay
  mode: "idle",
  scrubOffset: 0,
  frameAnchor: null,

  // Live config snapshot (mirrored from CONFIG, watchable by other modules)
  port: CONFIG.port,

  stats: { snapshots: 0, deltas: 0, lagged: 0, runs: 0 },
};
window.AppState = AppState;

// ---- WS lifecycle ---------------------------------------------------------

// The shared MProtocol client owns the socket, reconnect/backoff, the connect
// watchdog, and visibility-wake. Its raw frames feed the existing handle()
// switch unchanged; connection-state events drive the status dot. Lookups are
// served by this app's own Lookups module, so the lib's fetch is disabled.
let client = null;
function connect() {
  client = new MProtocol({ url: WS_ENDPOINT, subscribe: buildSubscribe(), lookupsUrl: null });

  ["welcome", "attach", "detach", "snapshot", "delta", "lagged"].forEach((t) =>
    client.on(t, handle)
  );

  client.on("connecting", () => {
    AppState.connected = false;
    setConn("connecting");
  });
  client.on("reconnect", () => {
    AppState.connected = false;
    AppState.attached = false;
    setConn("disconnected");
  });
  client.on("welcome", () => {
    AppState.connected = true;
    setConn("connected");
  });

  client.connect();
}

function handle(msg) {
  switch (msg.type) {
    case "welcome":
      AppState.meta.game = msg.game || "?";
      AppState.meta.mapVersion = msg.mapVersion || "?";
      AppState.meta.lookupsVersion = msg.lookupsVersion || "?";
      break;

    case "attach":
      AppState.attached = true;
      AppState.process = msg.process || null;
      AppState.pid = msg.pid || null;
      break;

    case "detach":
      AppState.attached = false;
      AppState.process = null;
      AppState.pid = null;
      AppState.values = {};
      Recorder.reset();
      Capture.reset();
      prevPaused = false;
      // Don't blow away a replay session on detach; only reset live state.
      if (AppState.mode !== "replay") {
        AppState.baseline = null;
        AppState.cumulative = [];
        AppState.events = [];
        AppState.mode = "idle";
        AppState.frameAnchor = null;
      }
      break;

    case "snapshot":
      AppState.stats.snapshots++;
      AppState.values = {};
      mergeValues(msg.values || {});
      reevaluatePort();
      Recorder.reset();
      Capture.reset();
      prevPaused = AppState.values["match.paused"] === true;
      break;

    case "delta":
      AppState.stats.deltas++;
      mergeValues(msg.values || {});
      reevaluatePort();
      const f = currentRelativeFrame();
      if (f !== null) {
        handlePauseTransition(f);
        Recorder.onTick(AppState.values, f);
        Capture.tick(AppState.values, f);
      }
      break;

    case "lagged":
      AppState.stats.lagged += msg.dropped || 0;
      flashLagged();
      break;
  }
}

// Auto-detect the controlling port from menu.player_one_port (0-indexed) and
// retarget the input-reading modules when it changes. Single-player Melee modes
// (the BTT use case this app targets) let the human sit on any port; this keeps
// the display following them without manual selection. Mirrors
// web/btt-splits/engine.js _reevaluatePort. Resetting Capture/Recorder on a
// switch drops any partial per-port state captured against the old port.
function reevaluatePort() {
  const raw = AppState.values["menu.player_one_port"];
  if (typeof raw !== "number") return;
  const port = raw + 1;
  if (port < 1 || port > 4 || port === AppState.port) return;
  AppState.port = port;
  CONFIG.port = port;
  Capture.setPort(port);
  Recorder.setPort(port);
  Recorder.reset();
}

function mergeValues(values) {
  // Daemon emits null inside snapshot/delta for pointer-invalidated paths.
  // We keep the null in the cache so consumers know "currently invalid"
  // (vs `undefined` which means "never seen").
  for (const k in values) AppState.values[k] = values[k];
}

function currentRelativeFrame() {
  const f = AppState.values["frame"];
  if (typeof f !== "number") return null;
  return f + TIMER_START_FRAME;
}

// Track pause transitions so we can flip live⇄paused mode and snap the
// frame anchor exactly to the pause/unpause moment (the timeline interpolates
// off frameAnchor between deltas, so post-resume scrolling needs a fresh
// anchor or it'll jump).
let prevPaused = false;
function handlePauseTransition(f) {
  const paused = AppState.values["match.paused"] === true;
  if (paused === prevPaused) return;
  prevPaused = paused;
  // Replay mode ignores live pause toggles.
  if (AppState.mode === "replay" || AppState.mode === "ended" || AppState.mode === "idle") return;
  AppState.mode = paused ? "paused" : "live";
  AppState.frameAnchor = { f, t: performance.now() };
  if (!paused) AppState.scrubOffset = 0;
}

// --- Recorder integration ---
// Cumulative reconstruction: walk samples forward from the baseline, filling
// in unchanged fields from the previous full state. Same logic as the
// original main.js applySample.
function applySample(sample) {
  const last =
    AppState.cumulative.length > 0
      ? AppState.cumulative[AppState.cumulative.length - 1]
      : AppState.baseline
        ? {
            b: AppState.baseline.buttons,
            jx: AppState.baseline.joystick.x,
            jy: AppState.baseline.joystick.y,
            l: AppState.baseline.analog.l,
            r: AppState.baseline.analog.r,
            a: AppState.baseline.actionState != null ? AppState.baseline.actionState : 0,
          }
        : { b: 0, jx: 0, jy: 0, l: 0, r: 0, a: 0 };

  AppState.cumulative.push({
    f: sample.f,
    b: sample.b !== undefined ? sample.b : last.b,
    jx: sample.jx !== undefined ? sample.jx : last.jx,
    jy: sample.jy !== undefined ? sample.jy : last.jy,
    l: sample.l !== undefined ? sample.l : last.l,
    r: sample.r !== undefined ? sample.r : last.r,
    a: sample.a !== undefined ? sample.a : last.a,
  });
}

function wireRecorder() {
  Recorder.setCallbacks({
    onRunStarted: (metadata, baseline) => {
      if (AppState.mode === "replay") return;
      AppState.metadata = metadata;
      AppState.baseline = baseline;
      AppState.cumulative = [];
      AppState.events = [];
      AppState.result = null;
      AppState.endFrame = null;
      AppState.mode = "live";
      AppState.scrubOffset = 0;
      AppState.frameAnchor = { f: baseline.frame, t: performance.now() };
    },
    onSample: (sample) => {
      if (AppState.mode === "replay") return;
      applySample(sample);
      AppState.frameAnchor = { f: sample.f, t: performance.now() };
    },
    onEvent: (entry) => {
      if (AppState.mode === "replay") return;
      AppState.events.push(entry);
    },
    onRunEnded: async (record) => {
      if (AppState.mode === "replay") return;
      AppState.result = record.result;
      AppState.endFrame = record.result.endFrame;
      AppState.mode = "ended";
      try {
        await Storage_.putRun(record);
        await Storage_.pruneToLimit(CONFIG.maxStoredRuns);
        AppState.stats.runs = await Storage_.count();
        refreshSidebar();
      } catch (e) {
        console.warn("storage failed:", e);
      }
    },
  });
}

// ---- Sidebar (saved-runs list) ------------------------------------------

function formatRunTime(iso) {
  if (!iso) return "—";
  // Pattern: 2026-05-08T14:32:11.000Z  →  14:32:11
  const m = String(iso).match(/T(\d{2}):(\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}:${m[3]}` : iso;
}

function formatElapsed(ms) {
  if (ms == null) return "";
  const totalSec = Math.floor(ms / 1000);
  const cs = Math.floor((ms % 1000) / 10);
  const sec = totalSec % 60;
  const min = Math.floor(totalSec / 60);
  return `${min}:${String(sec).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

async function refreshSidebar() {
  try {
    AppState.runs = await Storage_.listRuns({ limit: 200 });
    renderSidebar();
  } catch (e) {
    console.warn("listRuns failed:", e);
  }
}

function renderSidebar() {
  const ul = $("runList");
  ul.innerHTML = "";
  for (const run of AppState.runs) {
    const li = document.createElement("li");
    li.className = "run-item" + (AppState.currentReplayId === run.id ? " active" : "");
    li.dataset.id = String(run.id);

    const time = document.createElement("div");
    time.className = "run-time";
    time.textContent = formatRunTime(run.createdAt);

    const result = document.createElement("div");
    result.className = "run-result " + (run.resultName || "").toLowerCase();
    const elapsedTxt =
      run.elapsedFrames != null
        ? Recorder.formatMeleeTime(run.elapsedFrames)
        : run.elapsedMs != null
          ? formatElapsed(run.elapsedMs)
          : "";
    result.textContent = (run.resultName || "?") + (elapsedTxt ? "  " + elapsedTxt : "");

    const stage = document.createElement("div");
    stage.className = "run-stage";
    stage.textContent = run.stageName || Recorder.stageName(run.stageId);

    li.appendChild(time);
    li.appendChild(result);
    li.appendChild(stage);
    li.addEventListener("click", () => loadReplay(run.id));
    ul.appendChild(li);
  }
}

async function loadReplay(id) {
  try {
    const run = await Storage_.getRun(id);
    if (!run) return;
    applyReplay(run, id);
  } catch (e) {
    console.warn("loadReplay failed:", e);
  }
}

function applyReplay(run, id) {
  AppState.mode = "replay";
  AppState.currentReplayId = id;
  AppState.metadata = run.metadata || null;
  AppState.baseline = run.controllerBaseline || null;
  AppState.events = run.events || [];
  AppState.cumulative = [];
  for (const s of run.samples || []) applySample(s);
  AppState.result = run.result || null;
  AppState.endFrame =
    run.result && run.result.endFrame != null
      ? run.result.endFrame
      : AppState.cumulative.length > 0
        ? AppState.cumulative[AppState.cumulative.length - 1].f
        : AppState.baseline
          ? AppState.baseline.frame
          : null;
  // Park scrubOffset at 0 — anchorFrame() uses endFrame directly in replay.
  AppState.scrubOffset = 0;
  AppState.frameAnchor =
    AppState.endFrame != null ? { f: AppState.endFrame, t: performance.now() } : null;
  renderSidebar();
}

function returnToLive() {
  AppState.mode = "idle";
  AppState.currentReplayId = null;
  AppState.baseline = null;
  AppState.cumulative = [];
  AppState.events = [];
  AppState.metadata = null;
  AppState.result = null;
  AppState.endFrame = null;
  AppState.scrubOffset = 0;
  AppState.frameAnchor = null;
  renderSidebar();
}

// ---- UI: status + counters -----------------------------------------------

function setConn(state) {
  const dot = $("dot");
  const text = $("connText");
  if (state === "connected") {
    dot.className = "dot ok";
    text.textContent = "connected";
  } else if (state === "disconnected") {
    dot.className = "dot bad";
    text.textContent = "disconnected — retrying";
  } else {
    dot.className = "dot";
    text.textContent = "connecting…";
  }
}

let laggedTimer = null;
function flashLagged() {
  const el = $("cntLagged");
  if (!el) return;
  el.classList.add("flash");
  if (laggedTimer) clearTimeout(laggedTimer);
  laggedTimer = setTimeout(() => el.classList.remove("flash"), 400);
}

function updateModeBadge() {
  const el = $("modeBadge");
  if (!el) return;
  const m = AppState.mode;
  let text, cls;
  if (m === "replay") {
    text = "REPLAY";
    cls = "replay";
  } else if (m === "paused") {
    text = "PAUSED";
    cls = "paused";
  } else if (m === "ended") {
    text =
      "ENDED" + (AppState.result && AppState.result.name ? " (" + AppState.result.name + ")" : "");
    cls = "ended";
  } else if (m === "live") {
    text = "LIVE";
    cls = "live";
  } else {
    text = AppState.attached ? "IDLE" : "WAITING";
    cls = "idle";
  }
  el.textContent = text;
  el.className = "mode-badge " + cls;
}

function renderTopbar() {
  $("src").textContent = AppState.attached
    ? `${AppState.process || "?"} (pid ${AppState.pid})`
    : AppState.connected
      ? "no attach"
      : "—";
  $("frame").textContent =
    AppState.values["frame"] != null ? String(AppState.values["frame"]) : "—";
  $("stage").textContent = Lookups.stageName(AppState.values["stage.id"]);
  const charPath = `player.${AppState.port}.character`;
  const cardPath = `player.${AppState.port}.select.character`;
  const charId =
    AppState.values[charPath] != null ? AppState.values[charPath] : AppState.values[cardPath];
  $("character").textContent = Lookups.characterName(charId);
  $("port").textContent = AppState.attached ? "P" + AppState.port : "—";

  $("cntSnapshots").textContent = AppState.stats.snapshots;
  $("cntDeltas").textContent = AppState.stats.deltas;
  $("cntLagged").textContent = AppState.stats.lagged;
  $("cntRuns").textContent = AppState.stats.runs;

  // LIVE button is "active" whenever we're not in replay mode.
  const liveBtn = $("liveBtn");
  liveBtn.classList.toggle("active", AppState.mode !== "replay");
}

// ---- UI bindings ----------------------------------------------------------

$("liveBtn").addEventListener("click", returnToLive);
$("refreshBtn").addEventListener("click", refreshSidebar);
$("clearBtn").addEventListener("click", async () => {
  if (!confirm("Clear all stored runs? This cannot be undone.")) return;
  await Storage_.clearAll();
  AppState.stats.runs = 0;
  AppState.currentReplayId = null;
  if (AppState.mode === "replay") returnToLive();
  refreshSidebar();
});

// ---- render loop ----------------------------------------------------------

function renderLoop() {
  renderTopbar();
  updateModeBadge();
  requestAnimationFrame(renderLoop);
}

// ---- boot -----------------------------------------------------------------

(async function boot() {
  await Lookups.load();
  Capture.setPort(AppState.port);
  Recorder.setPort(AppState.port);
  wireRecorder();

  Timeline.init(document.getElementById("timeline"));
  Timeline.drawLaneHeader(document.getElementById("laneHeader"));

  try {
    AppState.stats.runs = await Storage_.count();
    await refreshSidebar();
  } catch (e) {
    console.warn("storage init failed:", e);
  }

  connect();
  requestAnimationFrame(renderLoop);
})();
