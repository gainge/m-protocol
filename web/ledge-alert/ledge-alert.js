"use strict";

// Ledge Grab Limit (LGL) tracker.
//
// Counts each player's entries into the CliffCatch action state and flags the
// first player to reach a configurable limit (the LGL "offender") with a
// highlight, emoji, confetti, an audio sting, and a spoken announcement.
//
// Player identity comes from Slippi when available (names, connect codes,
// local/remote roles); offline it falls back to dynamically-detected ports.

const CLIFF_CATCH = 252; // CliffCatch action-state id (maps/GALE01-02.lookups.yaml)
const LIMIT_DEFAULT = 60;
const PORTS = [1, 2, 3, 4];
const LS_KEY = "ledge-alert.limit";

// Per-port ledge-grab counts. Identity (name/role) is resolved at render time.
const counts = Object.create(null);
PORTS.forEach((p) => (counts[p] = 0));

// The first port to cross the limit this match. Latched until reset.
let alertedPort = null;

const client = new MProtocol({
  subscribe: [
    "slippi.*",
    "match.playing",
    ...PORTS.map((p) => `player.${p}.entity.action_state`),
    ...PORTS.map((p) => `player.${p}.character`),
  ],
});

function el(id) {
  return document.getElementById(id);
}

// ---- limit + persistence ------------------------------------------------

function getLimit() {
  const v = parseInt(el("limit-input").value, 10);
  return Number.isFinite(v) && v > 0 ? v : LIMIT_DEFAULT;
}

// ---- counting -----------------------------------------------------------

// One exact-path listener per port. Mid-string wildcards in onPath() patterns
// are treated as exact matches (same grammar as the daemon filter), so a single
// "player.*.entity.action_state" pattern would never fire — register per port.
PORTS.forEach((port) => {
  client.onPath(`player.${port}.entity.action_state`, (next, prev) => {
    // Count a genuine transition INTO CliffCatch only. Guard against null/
    // undefined prev (snapshot repopulation, or the entity pointer just
    // becoming valid while already on the ledge) so we don't over-count.
    if (next === CLIFF_CATCH && prev != null && prev !== CLIFF_CATCH) {
      counts[port]++;
      checkLimit(port);
    }
  });
});

function checkLimit(port) {
  if (alertedPort !== null) return; // latched for this match
  if (counts[port] >= getLimit()) {
    alertedPort = port;
    fireAlert(port);
    renderAll();
  }
}

// Re-evaluate after a limit change (a lowered limit may already be exceeded).
function recheckAll() {
  for (const p of PORTS) checkLimit(p);
}

// ---- reset --------------------------------------------------------------

function resetCounts() {
  PORTS.forEach((p) => (counts[p] = 0));
  alertedPort = null;
  renderAll();
}

// New game starts a fresh ledge-grab tally. Both online (match id changes) and
// offline (match.playing rising edge) are honored.
client.onPath("slippi.match.id", (next, prev) => {
  if (next != null && prev !== undefined && next !== prev) resetCounts();
});
client.onPath("match.playing", (next, prev) => {
  if (next === true && prev !== true) resetCounts();
});

// ---- identity / port selection ------------------------------------------

function slippiValid() {
  return client.get("slippi.connection_state") != null;
}

// A port has a live entity when its pointer-chased action_state is non-null.
function activePorts() {
  return PORTS.filter((p) => client.get(`player.${p}.entity.action_state`) != null);
}

function playerName(port) {
  const name = client.get(`slippi.player.${port}.name`);
  return name && name.length > 0 ? name : `Player ${port}`;
}

// Resolve up to two players for a 2-person match. Prefer Slippi identity;
// fall back to dynamically-detected active ports offline.
function resolvePlayers() {
  const localIdx = client.get("slippi.local_player.index"); // 0-based
  const remoteIdx = client.get("slippi.remote_player.index");

  if (slippiValid() && localIdx != null && remoteIdx != null && localIdx !== remoteIdx) {
    return [
      { port: localIdx + 1, role: "local" },
      { port: remoteIdx + 1, role: "remote" },
    ].map((p) => ({
      ...p,
      name: client.get(`slippi.player.${p.port}.name`),
      code: client.get(`slippi.player.${p.port}.connect_code`),
    }));
  }

  return activePorts()
    .slice(0, 2)
    .map((port) => ({ port, role: "none", name: null, code: null }));
}

// ---- alert --------------------------------------------------------------

function fireAlert(port) {
  document.body.classList.add("alarm");
  launchConfetti();

  // Speak only after the sting finishes so the announcement isn't buried under
  // it. Fall back to speaking immediately if the audio can't start.
  const message = `${playerName(port)} has exceeded the ledge grab limit`;
  try {
    const sting = new Audio("HBOX.mp3");
    sting.addEventListener("ended", () => speak(message), { once: true });
    sting.play().catch(() => speak(message));
  } catch (_) {
    speak(message);
  }
}

function speak(text) {
  if (!("speechSynthesis" in window)) return;
  try {
    window.speechSynthesis.speak(new SpeechSynthesisUtterance(text));
  } catch (_) {}
}

// ---- rendering ----------------------------------------------------------

function setStatus(text, cls) {
  const e = el("conn");
  e.textContent = text;
  e.className = cls;
}

function renderPlayers() {
  const players = resolvePlayers();
  const have = players.length > 0;

  el("no-data").hidden = have;
  el("players").hidden = !have;
  if (!have) return;

  const limit = getLimit();
  const container = el("players");
  container.innerHTML = "";

  for (const p of players) {
    const count = counts[p.port];
    const isOffender = p.port === alertedPort;
    const pct = Math.min(100, (count / limit) * 100);

    const roleCls =
      p.role === "local" ? "role-local" : p.role === "remote" ? "role-remote" : "role-none";
    const roleLabel = p.role === "none" ? "—" : p.role;

    const card = document.createElement("div");
    card.className = "player-card" + (isOffender ? " offender" : "");
    card.innerHTML =
      `<span class="role-badge ${roleCls}">${roleLabel}</span>` +
      `<div class="slot-label">Port ${p.port}</div>` +
      `<div class="player-name${p.name ? "" : " empty"}">` +
      `${p.name || `Player ${p.port}`}${isOffender ? '<span class="offender-emoji">🎊🎉🎉🥳🥳🎊</span>' : ""}</div>` +
      `<div class="connect-code">${p.code || "&nbsp;"}</div>` +
      `<div class="count-row"><span class="count">${count}</span>` +
      `<span class="count-limit">/ ${limit}</span></div>` +
      `<div class="count-meter"><span style="width:${pct}%"></span></div>`;
    container.appendChild(card);
  }
}

function renderAll() {
  renderPlayers();
}

// ---- confetti -----------------------------------------------------------

// Self-contained canvas confetti burst — no external dependency so the page
// stays single-purpose and works offline from file://.
const confettiCanvas = el("confetti");
const cctx = confettiCanvas.getContext("2d");
let confettiParticles = [];
let confettiRunning = false;

function sizeConfetti() {
  confettiCanvas.width = window.innerWidth;
  confettiCanvas.height = window.innerHeight;
}
window.addEventListener("resize", sizeConfetti);
sizeConfetti();

function launchConfetti() {
  const colors = ["#ff4d4f", "#ffcc00", "#4cd964", "#4ea1ff", "#c08cff", "#ffffff"];
  const W = confettiCanvas.width;
  for (let i = 0; i < 220; i++) {
    confettiParticles.push({
      x: W / 2 + (i % 2 ? 1 : -1) * Math.sqrt(i) * 6,
      y: -20 - (i % 40) * 6,
      vx: (((i * 53) % 100) / 100 - 0.5) * 8,
      vy: 2 + ((i * 17) % 100) / 25,
      size: 4 + ((i * 7) % 6),
      rot: ((i * 31) % 360) * (Math.PI / 180),
      vr: (((i * 13) % 100) / 100 - 0.5) * 0.4,
      color: colors[i % colors.length],
      life: 220 + ((i * 11) % 120),
    });
  }
  if (!confettiRunning) {
    confettiRunning = true;
    requestAnimationFrame(stepConfetti);
  }
}

function stepConfetti() {
  cctx.clearRect(0, 0, confettiCanvas.width, confettiCanvas.height);
  confettiParticles = confettiParticles.filter(
    (p) => p.life > 0 && p.y < confettiCanvas.height + 40
  );
  for (const p of confettiParticles) {
    p.x += p.vx;
    p.y += p.vy;
    p.vy += 0.12; // gravity
    p.vx *= 0.99;
    p.rot += p.vr;
    p.life--;
    cctx.save();
    cctx.translate(p.x, p.y);
    cctx.rotate(p.rot);
    cctx.fillStyle = p.color;
    cctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.6);
    cctx.restore();
  }
  if (confettiParticles.length > 0) {
    requestAnimationFrame(stepConfetti);
  } else {
    confettiRunning = false;
    cctx.clearRect(0, 0, confettiCanvas.width, confettiCanvas.height);
  }
}

// ---- controls -----------------------------------------------------------

(function initControls() {
  const input = el("limit-input");
  const stored = parseInt(localStorage.getItem(LS_KEY) || "", 10);
  if (Number.isFinite(stored) && stored > 0) input.value = String(stored);

  input.addEventListener("change", () => {
    const v = getLimit();
    input.value = String(v);
    localStorage.setItem(LS_KEY, String(v));
    recheckAll();
    renderAll();
  });

  el("reset-btn").addEventListener("click", resetCounts);

  // The first user gesture unlocks audio + speech for the rest of the session.
  el("enable-sound").addEventListener("click", () => {
    el("enable-sound").classList.add("armed");
    el("enable-sound").textContent = "🔊 sound enabled";
    // Prime both APIs inside the gesture so the later, event-driven alert plays.
    try {
      const a = new Audio("HBOX.mp3");
      a.volume = 0;
      a.play()
        .then(() => a.pause())
        .catch(() => {});
    } catch (_) {}
    if ("speechSynthesis" in window) {
      try {
        window.speechSynthesis.speak(new SpeechSynthesisUtterance(""));
      } catch (_) {}
    }
  });
})();

// ---- wire lifecycle -----------------------------------------------------

client.on("welcome", () => {
  setStatus("connected", "s-open");
  renderAll();
});
client.on("attach", () => {
  setStatus(`attached · ${client.process && client.process.name}`, "s-open");
  renderAll();
});
client.on("detach", () => {
  setStatus("detached", "s-connecting");
  renderAll();
});
client.on("snapshot", renderAll);
client.on("delta", renderAll);
client.on("error", (e) => {
  setStatus(`closed (${e.code})`, "s-closed");
  renderAll();
});

renderAll();
client.connect();
