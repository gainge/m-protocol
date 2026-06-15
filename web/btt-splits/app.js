"use strict";

const WS_ENDPOINT = "ws://127.0.0.1:43501/ws";
const LOOKUPS_ENDPOINT = "http://127.0.0.1:43501/lookups.json";
const SUBSCRIBE = [
  "frame",
  "match.*",
  "stage.*",
  "menu.major",
  "menu.minor",
  "menu.player_one_port",
  "player.1.*",
  "player.2.*",
  "player.3.*",
  "player.4.*",
];

const $ = (id) => document.getElementById(id);

// Show/hide the hover tooltip over the (disabled) profile dropdown.
function setProfileTooltip(text) {
  const ctl = $("profile-ctl");
  if (text) ctl.setAttribute("data-tooltip", text);
  else ctl.removeAttribute("data-tooltip");
}

const state = {
  connected: false,
  attached: false,
  process: null,
  pid: null,
  meta: { game: "?", mapVersion: "?", lookupsVersion: "?" },
  stats: { snapshots: 0, deltas: 0, lagged: 0 },
};

const engine = new Engine_.Engine();
// Assigned in connect(); the shared MProtocol client owns the socket and the
// /lookups.json fetch. Label helpers read client.lookups directly so a late
// daemon start (lib retries lookups on each welcome) lights up names without a
// page refresh.
let client = null;
let profiles = [];
let activeProfile = null;

// Track the last character we resolved a profile for so we don't fight the
// user's manual profile choice mid-session.
let lastResolvedCharacterId = undefined; // undefined = never resolved

// When set, the panel renders this past run (read-only) instead of live engine
// state. Cleared to return to live (explicitly, or automatically when a fresh
// run starts so the OBS capture never sticks on stale history).
let viewedRun = null;

// ---- lookups + profiles ----
async function bootstrap() {
  try {
    profiles = await Profiles.loadProfiles();
  } catch (e) {
    console.error("profile load failed", e);
    profiles = [];
  }
  rebuildProfileSelector();
  // Resolve a default profile up front (the wildcard, for a null character) so
  // the panel shows its rows immediately — before any daemon traffic arrives,
  // matching the reference's pre-run state.
  reconcileProfileForCharacter();
}

// ---- WS lifecycle (shared MProtocol client) ----
// The lib owns the socket, reconnect/backoff, the connect watchdog, and
// visibility-wake. Raw frames feed the existing handle() switch; connection
// -state events drive the status pill. The lib also fetches /lookups.json
// (used here only for dev-strip labels via client.lookups).
function connect() {
  client = new MProtocol({ url: WS_ENDPOINT, lookupsUrl: LOOKUPS_ENDPOINT, subscribe: SUBSCRIBE });

  ["welcome", "attach", "detach", "snapshot", "delta", "lagged"].forEach((t) =>
    client.on(t, handle)
  );

  client.on("connecting", () => {
    state.connected = false;
    setStatus("connecting…", "s-connecting");
  });
  client.on("reconnect", (e) => {
    state.connected = false;
    state.attached = false;
    setStatus(`reconnecting… (#${e.attempt})`, "s-connecting");
  });
  client.on("welcome", () => {
    state.connected = true;
    setStatus("connected", "s-open");
  });
  client.on("error", (e) => {
    setStatus(`disconnected (${e.code})`, "s-closed");
  });

  client.connect();
}

function handle(msg) {
  switch (msg.type) {
    case "welcome":
      state.meta.game = msg.game;
      state.meta.mapVersion = msg.mapVersion;
      state.meta.lookupsVersion = msg.lookupsVersion || "?";
      break;
    case "attach":
      state.attached = true;
      state.process = msg.process;
      state.pid = msg.pid;
      break;
    case "detach":
      state.attached = false;
      state.process = null;
      state.pid = null;
      engine.reset({});
      break;
    case "snapshot":
      engine.reset(msg.values || {});
      state.stats.snapshots++;
      break;
    case "delta":
      engine.applyValues(msg.values || {});
      state.stats.deltas++;
      break;
    case "lagged":
      state.stats.lagged += msg.dropped || 0;
      flashLagged();
      break;
  }
  // After any message: see if the active character changed → maybe reselect profile.
  // (Render itself is driven by the rAF loop; no need to render here.)
  reconcileProfileForCharacter();
}

// ---- profile reconciliation ----

function reconcileProfileForCharacter() {
  const snap = engine.snapshot();
  const charId = snap.characterId;

  // Only auto-switch when the character actually changes. Once auto-selected,
  // the user's manual choice (via the dropdown) wins until the character
  // changes again.
  if (charId === lastResolvedCharacterId) return;
  lastResolvedCharacterId = charId;

  if (profiles.length === 0) return;
  const resolved = Profiles.resolveActiveProfile(profiles, charId);
  if (resolved && (!activeProfile || activeProfile.id !== resolved.id)) {
    setActiveProfile(resolved, { persist: false });
  }
  rebuildProfileSelector();
  // History is per (profile, character); a character change means a different
  // log, so drop any active view and repopulate.
  viewedRun = null;
  rebuildHistorySelector();
}

function setActiveProfile(profile, { persist }) {
  activeProfile = profile;
  engine.setProfile(profile);
  if (persist && profile) {
    const charId = engine.snapshot().characterId;
    Storage_.setActiveProfileId(charId, profile.id);
  }
}

function rebuildProfileSelector() {
  const sel = $("profile-select");
  sel.innerHTML = "";
  const charId = engine.snapshot().characterId;
  const candidates = profiles.length ? Profiles.profilesForCharacter(profiles, charId) : [];
  for (const p of candidates) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.name + (p.character_id == null ? "  (any)" : "");
    sel.appendChild(opt);
  }
  if (activeProfile) sel.value = activeProfile.id;

  const running = engine.snapshot().state === "RUNNING";
  sel.disabled = candidates.length === 0 || running;
  setProfileTooltip(running ? "locked while a run is in progress" : null);
}

$("profile-select").addEventListener("change", (e) => {
  const id = e.target.value;
  const p = profiles.find((x) => x.id === id);
  if (p) {
    setActiveProfile(p, { persist: true });
    viewedRun = null;
    rebuildHistorySelector();
    render();
  }
});

// ---- history browser ----

// Compact month/day from an ISO timestamp for option labels (e.g. "Jun 14").
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function shortDate(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return MONTHS[d.getMonth()] + " " + d.getDate();
}

let historyRuns = [];
function rebuildHistorySelector() {
  const sel = $("history-select");
  historyRuns = activeProfile
    ? Storage_.getHistory(activeProfile.id, engine.snapshot().characterId)
    : [];

  sel.innerHTML = "";
  const liveOpt = document.createElement("option");
  liveOpt.value = "live";
  liveOpt.textContent = "● Live";
  sel.appendChild(liveOpt);

  historyRuns.forEach((run, i) => {
    const opt = document.createElement("option");
    opt.value = String(i);
    const outcome = RESULT_TEXT[run.outcome] || "FINISHED";
    opt.textContent = `#${run.attempt} · ${outcome} · ${formatMeleeTime(run.total)} · ${shortDate(run.completedAt)}`;
    sel.appendChild(opt);
  });

  // Keep the dropdown in sync with the active view (selection survives a rebuild
  // when the same run is still present at the same index).
  sel.value = viewedRun ? String(historyRuns.indexOf(viewedRun)) : "live";
  if (sel.value === "-1") sel.value = "live";
  sel.disabled = historyRuns.length === 0;
}

$("history-select").addEventListener("change", (e) => {
  const v = e.target.value;
  viewedRun = v === "live" ? null : historyRuns[Number(v)] || null;
  render();
});

$("btn-live").addEventListener("click", () => {
  viewedRun = null;
  $("history-select").value = "live";
  render();
});

// ---- footer buttons ----

$("btn-clear-pbs").addEventListener("click", () => {
  if (!activeProfile) return;
  const charId = engine.snapshot().characterId;
  const charLabel = charId == null ? "(no character)" : characterName(charId);
  if (!confirm(`Clear PBs and history for "${activeProfile.name}" on ${charLabel}?`)) return;
  Storage_.clearPB(activeProfile.id, charId);
  Storage_.clearHistory(activeProfile.id, charId);
  viewedRun = null;
  rebuildHistorySelector();
});

// ---- control strip hide/show (keeps the overlay clean for capture) ----

$("strip-toggle").addEventListener("click", () => {
  $("control-strip").classList.add("hidden");
  $("strip-show").hidden = false;
});
$("strip-show").addEventListener("click", () => {
  $("control-strip").classList.remove("hidden");
  $("strip-show").hidden = true;
});

// ---- engine → renderer ----

// Side-effects (PB recording) still fire on engine change so we capture the
// exact transition into FINISHED. The DOM render itself is driven by a
// requestAnimationFrame loop below — that decouples display latency from
// message arrival timing and keeps the timer visibly smooth at 60Hz.
let lastAttemptRunId = -1;
engine.setOnChange(() => {
  const snap = engine.snapshot();
  // Count a new attempt as a fresh run begins. runId is bumped when we enter
  // the live ARMED/RUNNING window (or attach mid-run), so it's the natural
  // once-per-run trigger. The reference's "#NNNN" is exactly this counter.
  if (
    snap.runId !== lastAttemptRunId &&
    (snap.state === "ARMED" || snap.state === "RUNNING") &&
    activeProfile
  ) {
    lastAttemptRunId = snap.runId;
    Storage_.bumpAttempts(activeProfile.id, snap.characterId);
    // A fresh attempt begins — drop any history view so the overlay goes live.
    if (viewedRun) {
      viewedRun = null;
      rebuildHistorySelector();
    }
  }
  if (snap.state === "FINISHED" && activeProfile) {
    recordResults(snap);
  }
});

let lastRecordedRunKey = null;
function recordResults(snap) {
  const charId = snap.characterId;
  // Use a key so we only record once per finished run. runId is bumped on each
  // fresh-run start, so back-to-back runs (which the self-anchored frame clock
  // would otherwise give identical keys) stay distinct.
  const key = activeProfile.id + ":" + charId + ":" + snap.runId + ":" + snap.outcome;
  if (key === lastRecordedRunKey) return;
  lastRecordedRunKey = key;

  // The per-split map stores only splits that fired; the renderer tolerates
  // missing entries. Shared by both the history record and the PB record below
  // so the PB run is identifiable in history (matched on total + completedAt).
  const splitsMap = {};
  for (const s of activeProfile.splits) {
    if (snap.splitsFired[s.id] != null) splitsMap[s.id] = snap.splitsFired[s.id];
  }
  const completedAt = new Date().toISOString();
  const total = snap.elapsedFrames;

  // Log every finished run (any outcome) to browsable history.
  Storage_.appendRun(activeProfile.id, charId, {
    total,
    splits: splitsMap,
    outcome: snap.outcome,
    characterId: charId,
    skinId: snap.skinId,
    stageId: snap.stageId,
    attempt: Storage_.getAttempts(activeProfile.id, charId),
    completedAt,
  });
  rebuildHistorySelector();

  // Full-run PB only on a complete clear. `outcome === "complete"` already means
  // every target was broken (the engine sets it when btargets hits 0), so the
  // run total (snap.elapsedFrames) is valid regardless of which per-split splits
  // happened to fire. Don't gate on all splits having fired: a single hit that
  // breaks two targets at once skips an intermediate btargets count, so that
  // split's exact-`eq` condition never matches — extremely common in real BTT,
  // and it must not block recording the PB.
  if (snap.outcome !== "complete") return;
  const pb = Storage_.getPB(activeProfile.id, charId);
  if (!pb || total < pb.total) {
    Storage_.setPB(activeProfile.id, charId, {
      total,
      splits: splitsMap,
      completedAt,
    });
  }
}

// ---- rendering ----

function setStatus(text, cls) {
  const el = $("conn");
  el.textContent = text;
  el.className = cls;
}

function characterName(id) {
  if (id == null) return "—";
  const lk = client && client.lookups;
  if (lk && lk.tables && lk.tables.characters_external) {
    const row = lk.tables.characters_external[String(id)];
    if (row && row.name) return row.name;
  }
  return `id ${id}`;
}

function stageName(id) {
  if (id == null) return "—";
  const lk = client && client.lookups;
  if (lk && lk.tables && lk.tables.stages) {
    const row = lk.tables.stages[String(id)];
    if (row && row.name) return row.name;
  }
  return `id ${id}`;
}

// Convert a Melee game-frame count to Melee's in-game timestamp value.
// 60 frames = 1 whole second; the fractional part uses a 99-step scale
// (matching what the player sees on-screen), NOT a simple frames/60 division.
function getMeleeTimestamp(frame) {
  const sign = frame < 0 ? -1 : 1;
  const f = Math.abs(frame);
  const whole = Math.floor(f / 60);
  const decimal = Math.floor(((f % 60) * 99) / 59) / 100;
  return sign * (whole + decimal);
}

// Format a frame count as a Melee timestamp string with always-2-decimal display.
// e.g. 60 frames → "1.00", 61 frames → "1.01", 120 frames → "2.00"
function formatMeleeTime(frames) {
  if (frames == null) return "—";
  const ts = getMeleeTimestamp(frames);
  const abs = Math.abs(ts);
  const whole = Math.floor(abs);
  const frac = Math.round((abs - whole) * 100);
  const sign = ts < 0 ? "-" : "";
  return sign + whole + "." + String(frac).padStart(2, "0");
}

function formatDelta(frames) {
  if (frames == null) return "";
  const sign = frames < 0 ? "-" : "+";
  return sign + formatMeleeTime(Math.abs(frames));
}

// Run outcome → footer result text, mirroring RESULT_TEXT in
// ../m-target-bkacjios/source/targets.lua:44-50.
const RESULT_TEXT = {
  complete: "COMPLETE",
  failed: "FAILURE",
  quit: "QUIT",
  reset: "RESET",
  none: "NO RESULT",
  finished: "FINISHED",
};

const RETICLE_SRC = "assets/target.png";

// Set an <img> src only when it actually changes — avoids reloading the sprite
// (and the flicker that causes) on every rAF tick.
function setImg(el, src) {
  if (el.getAttribute("src") !== src) el.setAttribute("src", src);
}

// Shape a stored RunRecord into the read-only snapshot render()/renderSplits()
// expect. state FINISHED means renderSplits treats it as a completed run (no
// live current-row timer); runId -1 marks it as synthetic.
function viewedSnapshot() {
  return {
    state: "FINISHED",
    outcome: viewedRun.outcome,
    elapsedFrames: viewedRun.total,
    splitsFired: viewedRun.splits || {},
    characterId: viewedRun.characterId == null ? null : viewedRun.characterId,
    skinId: viewedRun.skinId,
    stageId: viewedRun.stageId,
    activePort: 1,
    runId: -1,
  };
}

function render() {
  // Control strip reflects the real daemon link; the panel reflects the viewed
  // run when one is selected, else live engine state.
  const liveSnap = engine.snapshot();
  const snap = viewedRun ? viewedSnapshot() : liveSnap;

  // ---- control strip (dev chrome) ----
  const parts = [];
  parts.push(`game: ${state.meta.game}`);
  parts.push(`map: ${state.meta.mapVersion}`);
  if (state.attached) parts.push(`pid ${state.pid} (${state.process})`);
  else parts.push("waiting for Dolphin");
  $("meta").textContent = parts.join(" · ");

  $("cnt-snapshots").textContent = state.stats.snapshots;
  $("cnt-deltas").textContent = state.stats.deltas;
  $("cnt-lagged").textContent = state.stats.lagged;

  const stateEl = $("state");
  stateEl.textContent =
    liveSnap.state === "FINISHED"
      ? `finished — ${liveSnap.outcome || ""}`
      : liveSnap.state.toLowerCase();
  stateEl.className =
    "state-pill s-" +
    liveSnap.state.toLowerCase() +
    (liveSnap.state === "FINISHED" && liveSnap.outcome && liveSnap.outcome !== "complete"
      ? " fail"
      : "");

  $("character").textContent =
    liveSnap.characterId == null
      ? "—"
      : `${characterName(liveSnap.characterId)} (P${liveSnap.activePort})`;
  $("stage").textContent = stageName(liveSnap.stageId);

  $("viewing-badge").hidden = !viewedRun;

  const sel = $("profile-select");
  const running = liveSnap.state === "RUNNING";
  if (sel.disabled !== (running || sel.options.length === 0)) {
    sel.disabled = running || sel.options.length === 0;
    setProfileTooltip(running ? "locked while a run is in progress" : null);
  }
  if (activeProfile && sel.value !== activeProfile.id) sel.value = activeProfile.id;

  // ---- overlay panel header ----
  $("frame").textContent = snap.elapsedFrames;
  $("timer").textContent = formatMeleeTime(snap.elapsedFrames);

  const charForArt = snap.characterId == null ? Melee_.WIREFRAME : snap.characterId;
  setImg($("watermark"), Melee_.seriesSprite(charForArt));
  setImg($("stock"), Melee_.stockSprite(charForArt, snap.skinId == null ? 0 : snap.skinId));

  const attempts = viewedRun
    ? viewedRun.attempt
    : activeProfile
      ? Storage_.getAttempts(activeProfile.id, snap.characterId)
      : 0;
  $("attempts").textContent = "#" + attempts;

  // ---- splits + footer ----
  renderSplits(snap);

  const resultText =
    snap.state === "FINISHED" ? RESULT_TEXT[snap.outcome] || "FINISHED" : "NO RESULT";
  $("result").textContent = "Result: " + resultText;

  const pb = activeProfile ? Storage_.getPB(activeProfile.id, snap.characterId) : null;
  $("pb").textContent = "Personal Best: " + (pb ? formatMeleeTime(pb.total) : "0.00");
}

function renderSplits(snap) {
  const body = $("splits-body");

  if (!activeProfile) {
    body.innerHTML = "";
    const div = document.createElement("div");
    div.className = "empty";
    div.textContent = profiles.length === 0 ? "No profiles loaded." : "No profile selected.";
    body.appendChild(div);
    return;
  }

  const pb = Storage_.getPB(activeProfile.id, snap.characterId);

  // "current" split = first unfired, highlighted while live.
  let currentIdx = -1;
  for (let i = 0; i < activeProfile.splits.length; i++) {
    if (snap.splitsFired[activeProfile.splits[i].id] == null) {
      currentIdx = i;
      break;
    }
  }
  const live = snap.state === "RUNNING" || snap.state === "ARMED";

  body.innerHTML = "";
  let prevFired = 0;
  activeProfile.splits.forEach((split, i) => {
    const row = document.createElement("div");
    const fired = snap.splitsFired[split.id];
    const hasFired = fired != null;
    const isCurrent = i === currentIdx && live;
    row.className = "row " + (isCurrent ? "current" : i % 2 === 0 ? "odd" : "even");

    // index
    const idx = document.createElement("span");
    idx.className = "idx";
    idx.textContent = i + 1;
    row.appendChild(idx);

    // reticle (red once fired, grey while pending)
    const ret = document.createElement("img");
    ret.className = "reticle" + (hasFired ? "" : " pending");
    ret.src = RETICLE_SRC;
    ret.alt = "";
    row.appendChild(ret);

    // description
    const label = document.createElement("span");
    label.className = "label";
    label.textContent = split.description;
    row.appendChild(label);

    // The active (current, live) row shows a running timer that "snapshots"
    // when the split fires — mirrors the reference's getTimerFrame() on the
    // current row (targets.lua:376-380). `val` is the fired time once recorded,
    // else the live elapsed time on the active row, else null (future rows).
    const showLive = !hasFired && isCurrent;
    const val = hasFired ? fired : showLive ? snap.elapsedFrames : null;

    // delta (±PB; segment-window coloring folded in when defined)
    const delta = document.createElement("span");
    delta.className = "delta";
    const pbFrames = pb && pb.splits ? pb.splits[split.id] : null;
    if (val != null) {
      const seg = val - prevFired;
      const lo = split.frame_offset_min,
        hi = split.frame_offset_max;
      if (lo != null && hi != null) {
        // Profile defines a target frame window → color by it (early/ok/late),
        // mirroring the reference. The window itself is expressed in raw frames,
        // so the segment is shown as its absolute frame count (not a translated
        // timestamp or ±PB delta) — that's the directly comparable, useful value
        // for tuning relative timing.
        delta.textContent = String(seg);
        delta.classList.add(seg < lo ? "early" : seg > hi ? "late" : "ok");
      } else if (pbFrames != null) {
        const d = val - pbFrames;
        delta.textContent = formatDelta(d);
        delta.classList.add(d < 0 ? "ahead" : "behind");
      } else {
        delta.textContent = "";
        delta.classList.add("neutral");
      }
    }
    row.appendChild(delta);

    // cumulative time (live on the active row until the split fires)
    const time = document.createElement("span");
    time.className = "time" + (showLive ? " live" : "");
    time.textContent = val != null ? formatMeleeTime(val) : "";
    row.appendChild(time);

    if (hasFired) prevFired = fired;
    body.appendChild(row);
  });
}

let laggedTimer = null;
function flashLagged() {
  const el = $("cnt-lagged");
  el.classList.add("flash");
  if (laggedTimer) clearTimeout(laggedTimer);
  laggedTimer = setTimeout(() => el.classList.remove("flash"), 400);
}

// ---- boot ----
function renderLoop() {
  render();
  requestAnimationFrame(renderLoop);
}

bootstrap().then(() => {
  connect();
  requestAnimationFrame(renderLoop);
});
