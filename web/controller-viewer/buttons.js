"use strict";

// Button bit constants, transliterated from
// ../m-overlay/source/overlay/env.lua (the BUTTONS table).
// The daemon streams `controller.N.buttons.pressed` as a u32 bitmask
// that ORs all currently-held button bits together.
const BTN = {
  Z:       0x0010,
  R:       0x0020,
  L:       0x0040,
  A:       0x0100,
  B:       0x0200,
  X:       0x0400,
  Y:       0x0800,
  START:   0x1000,

  D_LEFT:  0x0001,
  D_RIGHT: 0x0002,
  D_DOWN:  0x0004,
  D_UP:    0x0008,
};

function isPressed(mask, bit) {
  if (mask == null) return false;
  return (mask & bit) === bit;
}

// Port colors from ../m-overlay/source/melee.lua PLAYER_COLORS.
const PORT_COLORS = {
  1: "rgb(245, 46, 46)",
  2: "rgb(84, 99, 255)",
  3: "rgb(255, 199, 23)",
  4: "rgb(31, 158, 64)",
};

// Canonical Melee button-body colors, from ../m-overlay/source/overlay/skins/default.lua
// (the COLOR field on each BUTTON_TEXTURES entry). Applied to the *-filled.png masks
// via offscreen-canvas tinting at startup. Keys match BUTTONS[].id in controller.js.
const BUTTON_COLORS = {
  a:      "rgb(0, 225, 150)",
  b:      "rgb(230, 0, 0)",
  x:      "rgb(255, 255, 255)",
  y:      "rgb(255, 255, 255)",
  z:      "rgb(165, 75, 165)",
  start:  "rgb(255, 255, 255)",
  cstick: "rgb(255, 235, 0)",
};
