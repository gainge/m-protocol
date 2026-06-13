"use strict";

// Character → sprite mapping, ported from
// ../m-target-bkacjios/source/melee.lua (character_selections, ~L340-517 and
// the drawStock/drawSeries/getStockTexture/getSeriesTexture helpers ~L579-621).
//
// Drives the overlay's top-right character stock icon and the faint per-series
// background watermark. The table is self-contained — no /lookups.json round
// trip needed for sprite selection. Filenames match the copied assets under
// assets/stocks/{name}-{skin}.png and assets/series/{series}.png.
//
// `skin` indexes (0-based) map a costume value (player.N.skin) to a filename
// suffix. `skinless` characters (hands, wireframe) have a single sprite at
// assets/stocks/{name}.png.

const STOCK_DIR = "assets/stocks/";
const SERIES_DIR = "assets/series/";

// Sentinel character id used by the reference for "no/unknown character".
const WIREFRAME = 0x21;

const CHARACTERS = {
  0x00: {
    name: "captain",
    series: "fzero",
    skin: ["original", "black", "red", "white", "green", "blue", "teal"],
  },
  0x01: {
    name: "donkey",
    series: "donkey_kong",
    skin: ["original", "black", "red", "blue", "green", "gold"],
  },
  0x02: { name: "fox", series: "star_fox", skin: ["original", "red", "blue", "green", "gold"] },
  0x03: {
    name: "gamewatch",
    series: "game_and_watch",
    skin: ["original", "red", "blue", "green", "white"],
  },
  0x04: {
    name: "kirby",
    series: "kirby",
    skin: ["original", "yellow", "blue", "red", "green", "white", "purple"],
  },
  0x05: { name: "koopa", series: "mario", skin: ["green", "red", "blue", "black", "orange"] },
  0x06: { name: "link", series: "zelda", skin: ["green", "red", "blue", "black", "white", "gold"] },
  0x07: { name: "luigi", series: "mario", skin: ["green", "white", "blue", "red", "purple"] },
  0x08: {
    name: "mario",
    series: "mario",
    skin: ["red", "yellow", "black", "blue", "green", "teal"],
  },
  0x09: {
    name: "marth",
    series: "fire_emblem",
    skin: ["original", "red", "green", "black", "white", "gold"],
  },
  0x0a: { name: "mewtwo", series: "pokemon", skin: ["original", "red", "blue", "green", "black"] },
  0x0b: {
    name: "ness",
    series: "earthbound",
    skin: ["original", "yellow", "blue", "green", "pink"],
  },
  0x0c: {
    name: "peach",
    series: "mario",
    skin: ["original", "daisy", "white", "blue", "green", "red"],
  },
  0x0d: {
    name: "pikachu",
    series: "pokemon",
    skin: ["original", "red", "blue", "green", "detective"],
  },
  0x0e: {
    name: "ice_climber",
    series: "ice_climbers",
    skin: ["original", "green", "orange", "red", "blue"],
  },
  0x0f: {
    name: "purin",
    series: "pokemon",
    skin: ["original", "red", "blue", "green", "crown", "pink"],
  },
  0x10: {
    name: "samus",
    series: "metroid",
    skin: ["red", "pink", "black", "green", "blue", "teal"],
  },
  0x11: {
    name: "yoshi",
    series: "yoshi",
    skin: ["green", "red", "blue", "yellow", "pink", "light_blue", "black"],
  },
  0x12: {
    name: "zelda",
    series: "zelda",
    skin: ["original", "red", "blue", "green", "white", "gold"],
  },
  0x13: {
    name: "sheik",
    series: "zelda",
    skin: ["original", "red", "blue", "green", "white", "gold"],
  },
  0x14: { name: "falco", series: "star_fox", skin: ["original", "red", "blue", "green", "pink"] },
  0x15: {
    name: "younglink",
    series: "zelda",
    skin: ["green", "red", "blue", "white", "black", "purple"],
  },
  0x16: {
    name: "mariod",
    series: "mario",
    skin: ["white", "red", "blue", "green", "black", "purple"],
  },
  0x17: {
    name: "roy",
    series: "fire_emblem",
    skin: ["original", "red", "blue", "green", "yellow", "purple"],
  },
  0x18: { name: "pichu", series: "pokemon", skin: ["original", "red", "blue", "green", "hat"] },
  0x19: {
    name: "ganon",
    series: "zelda",
    skin: ["original", "red", "blue", "green", "purple", "gold"],
  },
  0x1a: { name: "master_hand", series: "smash", skinless: true },
  0x1d: { name: "giga_bowser", series: "smash", skinless: true },
  0x1e: { name: "crazy_hand", series: "smash", skinless: true },
  0x21: { name: "wireframe", series: "smash", skinless: true },
};

// assets/stocks/<name>-<skin>.png, with the reference's fallback chain:
// requested skin → skin 0 → wireframe. Skinless chars use a single sprite.
function stockSprite(charId, skinIdx) {
  const c = CHARACTERS[charId];
  if (!c) return STOCK_DIR + CHARACTERS[WIREFRAME].name + ".png";
  if (c.skinless) return STOCK_DIR + c.name + ".png";
  const skin = c.skin[skinIdx] || c.skin[0];
  if (!skin) return STOCK_DIR + CHARACTERS[WIREFRAME].name + ".png";
  return STOCK_DIR + c.name + "-" + skin + ".png";
}

// assets/series/<series>.png; unknown ids fall back to the smash series icon.
function seriesSprite(charId) {
  const c = CHARACTERS[charId];
  return SERIES_DIR + (c ? c.series : CHARACTERS[WIREFRAME].series) + ".png";
}

window.Melee_ = { stockSprite, seriesSprite, WIREFRAME };
