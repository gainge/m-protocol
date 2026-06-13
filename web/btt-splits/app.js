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

const state = {
  connected: false,
  attached: false,
  process: null,
  pid: null,
  meta: { game: "?", mapVersion: "?", lookupsVersion: "?" },
  stats: { snapshots: 0, deltas: 0, lagged: 0 },
};

const engine = new Engine_.Engine();
let lookups = null;
let profiles = [];
let activeProfile = null;

// Track the last character we resolved a profile for so we don't fight the
// user's manual profile choice mid-session.
let lastResolvedCharacterId = undefined; // undefined = never resolved

// ---- lookups + profiles ----
async function bootstrap() {
  try {
    const res = await fetch(LOOKUPS_ENDPOINT, { cache: "no-cache" });
    if (res.ok) lookups = await res.json();
  } catch (_) {
    /* daemon may not be up yet; we'll fall back to ids */
  }

  try {
    profiles = await Profiles.loadProfiles();
  } catch (e) {
    console.error("profile load failed", e);
    profiles = [];
  }
  rebuildProfileSelector();
}

// ---- WS lifecycle ----
let ws;
function connect() {
  setStatus("connecting…", "s-connecting");
  ws = new WebSocket(WS_ENDPOINT);
  ws.addEventListener("open", () => {
    state.connected = true;
    setStatus("connected", "s-open");
    ws.send(JSON.stringify({ type: "hello", protocol: "1", subscribe: SUBSCRIBE }));
  });
  ws.addEventListener("message", (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch (_) {
      return;
    }
    handle(msg);
  });
  ws.addEventListener("close", (e) => {
    state.connected = false;
    state.attached = false;
    setStatus(`disconnected (${e.code})`, "s-closed");
    setTimeout(connect, 1500);
  });
  ws.addEventListener("error", () => {});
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
  $("profile-note").textContent = running ? "(locked while a run is in progress)" : "";
}

$("profile-select").addEventListener("change", (e) => {
  const id = e.target.value;
  const p = profiles.find((x) => x.id === id);
  if (p) {
    setActiveProfile(p, { persist: true });
    render();
  }
});

// ---- footer buttons ----

$("btn-reset").addEventListener("click", () => {
  engine.reset_run();
  render();
});

$("btn-clear-pbs").addEventListener("click", () => {
  if (!activeProfile) return;
  const charId = engine.snapshot().characterId;
  const charLabel = charId == null ? "(no character)" : characterName(charId);
  if (!confirm(`Clear PBs for "${activeProfile.name}" on ${charLabel}?`)) return;
  Storage_.clearPB(activeProfile.id, charId);
});

// ---- engine → renderer ----

// Side-effects (PB recording) still fire on engine change so we capture the
// exact transition into FINISHED. The DOM render itself is driven by a
// requestAnimationFrame loop below — that decouples display latency from
// message arrival timing and keeps the timer visibly smooth at 60Hz.
engine.setOnChange(() => {
  const snap = engine.snapshot();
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

  // Always update golds from any completed/partial run.
  const golds = Storage_.getGolds(activeProfile.id, charId);
  let prev = 0;
  for (const split of activeProfile.splits) {
    const fired = snap.splitsFired[split.id];
    if (fired == null) {
      continue;
    }
    const segment = fired - prev;
    if (golds[split.id] == null || segment < golds[split.id]) {
      golds[split.id] = segment;
    }
    prev = fired;
  }
  Storage_.setGolds(activeProfile.id, charId, golds);

  // Full-run PB only on a complete clear.
  if (snap.outcome !== "complete") return;
  const allFired = activeProfile.splits.every((s) => snap.splitsFired[s.id] != null);
  if (!allFired) return;
  const total = snap.elapsedFrames;
  const pb = Storage_.getPB(activeProfile.id, charId);
  if (!pb || total < pb.total) {
    const splitsMap = {};
    for (const s of activeProfile.splits) splitsMap[s.id] = snap.splitsFired[s.id];
    Storage_.setPB(activeProfile.id, charId, {
      total,
      splits: splitsMap,
      completedAt: new Date().toISOString(),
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
  if (lookups && lookups.tables && lookups.tables.characters_external) {
    const row = lookups.tables.characters_external[String(id)];
    if (row && row.name) return row.name;
  }
  return `id ${id}`;
}

function stageName(id) {
  if (id == null) return "—";
  if (lookups && lookups.tables && lookups.tables.stages) {
    const row = lookups.tables.stages[String(id)];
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

function render() {
  const snap = engine.snapshot();

  // header meta
  const parts = [];
  parts.push(`game: ${state.meta.game}`);
  parts.push(`map: ${state.meta.mapVersion}`);
  if (state.attached) parts.push(`pid ${state.pid} (${state.process})`);
  else parts.push("waiting for Dolphin");
  $("meta").textContent = parts.join(" · ");

  $("cnt-snapshots").textContent = state.stats.snapshots;
  $("cnt-deltas").textContent = state.stats.deltas;
  $("cnt-lagged").textContent = state.stats.lagged;

  // state pill
  const stateEl = $("state");
  const stateText =
    snap.state === "FINISHED" ? `finished — ${snap.outcome || ""}` : snap.state.toLowerCase();
  stateEl.textContent = stateText;
  stateEl.className =
    "state-pill s-" +
    snap.state.toLowerCase() +
    (snap.state === "FINISHED" && snap.outcome && snap.outcome !== "complete" ? " fail" : "");

  // context
  $("character").textContent =
    snap.characterId == null ? "—" : `${characterName(snap.characterId)}  (P${snap.activePort})`;
  $("stage").textContent = stageName(snap.stageId);
  $("timer").innerHTML =
    formatMeleeTime(snap.elapsedFrames) + `<small id="timer-frames">${snap.elapsedFrames}f</small>`;

  // profile selector (state-dependent disable)
  const sel = $("profile-select");
  const running = snap.state === "RUNNING";
  if (sel.disabled !== (running || sel.options.length === 0)) {
    sel.disabled = running || sel.options.length === 0;
    $("profile-note").textContent = running ? "(locked while a run is in progress)" : "";
  }
  if (activeProfile && sel.value !== activeProfile.id) sel.value = activeProfile.id;

  // splits table
  renderSplits(snap);
}

function renderSplits(snap) {
  const body = $("splits-body");
  body.innerHTML = "";
  if (!activeProfile) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 6;
    td.style.textAlign = "center";
    td.style.color = "var(--muted)";
    td.style.padding = "1rem";
    td.textContent = profiles.length === 0 ? "No profiles loaded." : "No profile selected.";
    tr.appendChild(td);
    body.appendChild(tr);
    return;
  }

  const pb = Storage_.getPB(activeProfile.id, snap.characterId);

  // Determine "current" split (first unfired) for row highlighting.
  let currentIdx = -1;
  for (let i = 0; i < activeProfile.splits.length; i++) {
    if (snap.splitsFired[activeProfile.splits[i].id] == null) {
      currentIdx = i;
      break;
    }
  }

  let prevFired = 0;
  let prevPB = 0;
  activeProfile.splits.forEach((split, i) => {
    const tr = document.createElement("tr");
    const fired = snap.splitsFired[split.id];
    const hasFired = fired != null;
    if (hasFired) tr.classList.add("fired");
    if (i === currentIdx && snap.state === "RUNNING") tr.classList.add("current");

    const idxTd = document.createElement("td");
    idxTd.className = "idx";
    idxTd.textContent = i + 1;
    tr.appendChild(idxTd);

    const labelTd = document.createElement("td");
    labelTd.className = "label";
    labelTd.textContent = split.description;
    tr.appendChild(labelTd);

    const timeTd = document.createElement("td");
    timeTd.className = "time";
    timeTd.textContent = hasFired ? formatMeleeTime(fired) : "—";
    tr.appendChild(timeTd);

    const segTd = document.createElement("td");
    segTd.className = "segment";
    if (hasFired) {
      const seg = fired - prevFired;
      segTd.textContent = formatMeleeTime(seg);
      const lo = split.frame_offset_min,
        hi = split.frame_offset_max;
      if (lo != null && hi != null) {
        if (seg < lo) segTd.classList.add("early");
        else if (seg > hi) segTd.classList.add("late");
        else segTd.classList.add("ok");
      }
    } else {
      segTd.textContent = "—";
    }
    tr.appendChild(segTd);

    const pbTd = document.createElement("td");
    pbTd.className = "pb";
    const pbFrames = pb && pb.splits ? pb.splits[split.id] : null;
    pbTd.textContent = pbFrames != null ? formatMeleeTime(pbFrames) : "—";
    tr.appendChild(pbTd);

    const deltaTd = document.createElement("td");
    deltaTd.className = "delta";
    if (hasFired && pbFrames != null) {
      const d = fired - pbFrames;
      deltaTd.textContent = formatDelta(d);
      deltaTd.classList.add(d < 0 ? "ahead" : "behind");
    } else {
      deltaTd.textContent = "";
    }
    tr.appendChild(deltaTd);

    if (hasFired) prevFired = fired;
    if (pbFrames != null) prevPB = pbFrames;
    body.appendChild(tr);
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
