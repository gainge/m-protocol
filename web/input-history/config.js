"use strict";

const WS_ENDPOINT = "ws://127.0.0.1:43501/ws";
const LOOKUPS_ENDPOINT = "http://127.0.0.1:43501/lookups.json";

const CONFIG = {
  // Active player port (1..4). Not user-configured: auto-detected from
  // menu.player_one_port at runtime (see reevaluatePort in app.js). 1 is the
  // default until the daemon reports the controlling port.
  port: 1,
  maxStoredRuns: 100,
};

const TIMER_START_FRAME = -124;
const FRAME_RATE = 59.94;
