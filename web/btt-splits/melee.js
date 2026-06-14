"use strict";

// Character art (stock icons, series watermarks) is served by the daemon over
// /assets/* — see the root project's "Daemon serves base assets" decision.
// This module just builds those URLs from the raw ids the protocol already
// broadcasts (player.N.character / player.N.skin); the daemon owns the
// character→filename table and the fallback chain (unknown character →
// wireframe, out-of-range skin → skin 0). The local CHARACTERS table this
// used to carry now lives canonically upstream in maps/GALE01-02.assets.yaml.
//
// ASSETS_BASE must point at the same daemon host:port as WS_ENDPOINT /
// LOOKUPS_ENDPOINT in app.js.

const ASSETS_BASE = "http://127.0.0.1:43501/assets";

// Sentinel character id for "no/unknown character"; the daemon resolves it to
// the wireframe sprite. Callers pass this when no character is selected yet.
const WIREFRAME = 0x21;

// GET /assets/stock/<character>/<skin>; the daemon resolves the fallback chain.
function stockSprite(charId, skinIdx) {
  return ASSETS_BASE + "/stock/" + charId + "/" + (skinIdx || 0);
}

// GET /assets/series/<character>.
function seriesSprite(charId) {
  return ASSETS_BASE + "/series/" + charId;
}

window.Melee_ = { stockSprite, seriesSprite, WIREFRAME };
