"use strict";

// ControllerTile comes from controller.js loaded earlier.

// Raw per-port controllers are the default source. We also subscribe to each
// player entity's controller copy and to menu.major so the tiles can switch
// sources during Slippi replay playback (see ControllerTile.render).
const SUBSCRIBE = [
  "controller.*",
  "menu.major",
  "player.1.entity.controller.*",
  "player.2.entity.controller.*",
  "player.3.entity.controller.*",
  "player.4.entity.controller.*",
];

const state = {
  connected: false,
  attached: false,
  process: null,
  pid: null,
  values: Object.create(null),
  stats: { snapshots: 0, deltas: 0, lagged: 0 },
  meta: { game: "?", mapVersion: "?", tick: 0 },
};

const $ = (id) => document.getElementById(id);

// ---- build the 4 tiles ----
// Tints must be ready before any tile is constructed, since _makeButton reads
// the cached data URLs at DOM-creation time.
const tilesRoot = $("tiles");
const tiles = [];
preloadTintedMasks().then(() => {
  for (let port = 1; port <= 4; port++) {
    tiles.push(new ControllerTile(port, tilesRoot));
  }
});

// ---- WS lifecycle (shared MProtocol client) ----
// The lib owns the socket, reconnect/backoff, the connect watchdog, and
// visibility-wake. We feed its raw frames straight into the existing handle()
// switch and drive the status pill off its connection-state events. No lookups
// fetch — this view renders controllers, not decoded ids.
const client = new MProtocol({ subscribe: SUBSCRIBE, lookupsUrl: null });

["welcome", "attach", "detach", "snapshot", "delta", "lagged"].forEach((t) => client.on(t, handle));

client.on("connecting", () => {
  state.connected = false;
  setStatus("connecting…", "s-connecting");
});
client.on("reconnect", (e) => {
  state.connected = false;
  // A dropped socket yields no detach frame, so clear attach state here or the
  // meta line keeps showing a stale pid.
  state.attached = false;
  renderMeta();
  setStatus(`reconnecting… (#${e.attempt})`, "s-connecting");
});
client.on("welcome", () => {
  state.connected = true;
  setStatus("connected", "s-open");
});
client.on("error", (e) => {
  setStatus(`disconnected (${e.code})`, "s-closed");
});

function handle(msg) {
  switch (msg.type) {
    case "welcome":
      state.meta.game = msg.game;
      state.meta.mapVersion = msg.mapVersion;
      state.meta.tick = msg.tick || 0;
      renderMeta();
      break;
    case "attach":
      state.attached = true;
      state.process = msg.process;
      state.pid = msg.pid;
      renderMeta();
      break;
    case "detach":
      state.attached = false;
      state.process = null;
      state.pid = null;
      state.values = Object.create(null);
      renderMeta();
      break;
    case "snapshot":
      // Snapshot is authoritative for the visible subscription — drop any
      // stale paths from the previous session before merging.
      state.values = Object.create(null);
      mergeValues(msg.values);
      state.meta.tick = msg.tick || state.meta.tick;
      state.stats.snapshots++;
      break;
    case "delta":
      mergeValues(msg.values);
      state.meta.tick = msg.tick || state.meta.tick;
      state.stats.deltas++;
      break;
    case "lagged":
      state.stats.lagged += msg.dropped || 0;
      flashLagged();
      break;
  }
  renderCounters();
}

function mergeValues(values) {
  if (!values) return;
  for (const k in values) state.values[k] = values[k];
}

// ---- render loop ----
// In the Slippi replay scene every tile sources from the player entity, so the
// indicator is a single header badge rather than per-tile (avoids redundancy).
// SCENE_SLIPPI_REPLAY comes from controller.js, loaded earlier.
function renderAll() {
  $("replay-badge").hidden = state.values["menu.major"] !== SCENE_SLIPPI_REPLAY;
  for (const t of tiles) t.render(state);
  requestAnimationFrame(renderAll);
}

function setStatus(text, cls) {
  const el = $("conn");
  el.textContent = text;
  el.className = cls;
}

function renderMeta() {
  const parts = [];
  parts.push(`game: ${state.meta.game}`);
  parts.push(`map: ${state.meta.mapVersion}`);
  if (state.attached) parts.push(`pid ${state.pid} (${state.process})`);
  else parts.push("waiting for Dolphin");
  $("meta").textContent = parts.join(" · ");
}

function renderCounters() {
  $("cnt-snapshots").textContent = state.stats.snapshots;
  $("cnt-deltas").textContent = state.stats.deltas;
  $("cnt-lagged").textContent = state.stats.lagged;
}

let laggedTimer = null;
function flashLagged() {
  const el = $("cnt-lagged");
  el.classList.add("flash");
  if (laggedTimer) clearTimeout(laggedTimer);
  laggedTimer = setTimeout(() => el.classList.remove("flash"), 400);
}

renderMeta();
renderCounters();
requestAnimationFrame(renderAll);
client.connect();
