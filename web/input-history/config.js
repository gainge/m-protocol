"use strict";

const WS_ENDPOINT = "ws://127.0.0.1:43501/ws";
const LOOKUPS_ENDPOINT = "http://127.0.0.1:43501/lookups.json";

const CONFIG = {
  port: 1,
  // frame_perfect emits a sample on every raw-value change (matches original
  // Lua app's default). debounced filters sub-deadzone stick/trigger movement,
  // which can make pre-GO! adjustments invisible. Switch via topbar dropdown.
  fidelity: "frame_perfect",
  stickDeadzone: 0.2875,
  analogDeadzone: 0.3,
  maxStoredRuns: 100,
};

const TIMER_START_FRAME = -124;
const FRAME_RATE = 59.94;

const LS_PORT = "input-history:port";
const LS_FIDELITY = "input-history:fidelity";

(function loadPrefs() {
  try {
    const p = localStorage.getItem(LS_PORT);
    if (p) {
      const n = parseInt(p, 10);
      if (n >= 1 && n <= 4) CONFIG.port = n;
    }
    const f = localStorage.getItem(LS_FIDELITY);
    if (f === "frame_perfect" || f === "debounced") CONFIG.fidelity = f;
  } catch (_) {
    /* localStorage unavailable */
  }
})();

function savePort(n) {
  try {
    localStorage.setItem(LS_PORT, String(n));
  } catch (_) {}
}
function saveFidelity(f) {
  try {
    localStorage.setItem(LS_FIDELITY, f);
  } catch (_) {}
}
