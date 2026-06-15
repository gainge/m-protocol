"use strict";

// BTN, isPressed, PORT_COLORS, BUTTON_COLORS come from buttons.js loaded earlier.

// menu.major scene id for Slippi replay playback (lookups table 'menus', id 14).
// In this scene the physical controller is idle and recorded inputs drive the
// player entity instead — see ControllerTile._source.
const SCENE_SLIPPI_REPLAY = 0x0e;

// We tint white PNG masks with the canonical button color via an offscreen
// canvas (drawImage + globalCompositeOperation="source-in" + fillRect).
//
// Firefox taints any canvas that has consumed a file:// image and refuses
// toDataURL() ("The operation is insecure."), so we cannot round-trip through
// a data URL into an <img>. Instead we use the <canvas> element directly as
// the rendered visual layer — DOM nodes are unique, so each tile builds its
// own tinted canvas at construction time. Source PNGs load once into TINT_IMGS;
// makeTintedCanvas(key) produces a fresh tinted copy on demand.
//
// Layering model (inverted from m-overlay's default skin):
//   - "*-outline" PNGs are tinted to the button color and shown by default.
//   - "*-filled" PNGs are tinted to the button color and shown ONLY when
//     pressed, producing a solid color disc.
//   - The c-stick gate, stick outline, and stick body are all tinted yellow.
//   - "*-pressed.png" assets are unused (they baked in a depth/shadow look
//     that conflicts with the flat aesthetic).

const TINT_TARGETS = {
  // Face buttons — outline shows always, filled shows when pressed.
  "a-outline": { file: "a-outline.png", color: "a" },
  "a-filled": { file: "a-filled.png", color: "a" },
  "b-outline": { file: "b-outline.png", color: "b" },
  "b-filled": { file: "b-filled.png", color: "b" },
  "x-outline": { file: "x-outline.png", color: "x" },
  "x-filled": { file: "x-filled.png", color: "x" },
  "y-outline": { file: "y-outline.png", color: "y" },
  "y-filled": { file: "y-filled.png", color: "y" },
  "z-outline": { file: "z-outline.png", color: "z" },
  "z-filled": { file: "z-filled.png", color: "z" },
  "start-outline": { file: "start-outline.png", color: "start" },
  "start-filled": { file: "start-filled.png", color: "start" },
  // C-stick: gate frame, moving stick outline, moving stick body — all yellow.
  "c-stick-gate": { file: "c-stick-gate.png", color: "cstick" },
  "c-stick": { file: "c-stick.png", color: "cstick" },
  "c-stick-filled": { file: "c-stick-filled.png", color: "cstick" },
};

const TINT_IMGS = {};

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("failed to load " + src));
    img.src = src;
  });
}

async function preloadTintedMasks() {
  await Promise.all(
    Object.entries(TINT_TARGETS).map(async ([key, t]) => {
      TINT_IMGS[key] = await loadImage("assets/" + t.file);
    })
  );
}

function makeTintedCanvas(key) {
  const img = TINT_IMGS[key];
  const color = BUTTON_COLORS[TINT_TARGETS[key].color];
  const c = document.createElement("canvas");
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const ctx = c.getContext("2d");
  ctx.drawImage(img, 0, 0);
  ctx.globalCompositeOperation = "source-in";
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, c.width, c.height);
  return c;
}

// Tile coordinate system mirrors m-overlay's default skin: 512×256 base canvas,
// with each button image natively 128×128. CSS scales the whole tile via a
// CSS custom property (--tile-scale) so the 2×2 grid fits the viewport.
// All x/y values below are the *m-overlay positions* — they are the top-left
// corner of the 128×128 image, in the 512×256 reference frame.

const BUTTONS = [
  { id: "a", bit: BTN.A, x: 332, y: 48, cls: "btn-a" },
  { id: "b", bit: BTN.B, x: 272, y: 92, cls: "btn-b" },
  { id: "x", bit: BTN.X, x: 394, y: 32, cls: "btn-x" },
  { id: "y", bit: BTN.Y, x: 316, y: -16, cls: "btn-y" },
  { id: "z", bit: BTN.Z, x: 384, y: -32, cls: "btn-z" },
  { id: "start", bit: BTN.START, x: 256, y: 26, cls: "btn-start" },
];

const DPAD_DIRS = [
  { id: "up", bit: BTN.D_UP },
  { id: "down", bit: BTN.D_DOWN },
  { id: "left", bit: BTN.D_LEFT },
  { id: "right", bit: BTN.D_RIGHT },
];

const DPAD_POS = { x: 108, y: 144 };
const JOY_GATE_POS = { x: 22, y: 52 }; // 128×128
const CSTICK_GATE_POS = { x: 176, y: 52 }; // 128×128
const STICK_TRAVEL_JOY = 44; // px of translation per ±1 axis input
const STICK_TRAVEL_CSTICK = 32;

// Trigger bar positions (standard non-Slippi-replay layout from default.lua):
// outline at (30, 14) for L and (182, 14) for R, sized 116×24.
const TRIG_L_POS = { x: 30, y: 14, w: 116, h: 24 };
const TRIG_R_POS = { x: 182, y: 14, w: 116, h: 24 };

class ControllerTile {
  constructor(port, parent) {
    this.port = port;

    const root = document.createElement("div");
    root.className = "tile unplugged";
    root.setAttribute("data-port", String(port));
    parent.appendChild(root);
    this.root = root;

    // Port label / chip
    const chip = document.createElement("div");
    chip.className = "port-chip";
    chip.textContent = `P${port}`;
    chip.style.background = PORT_COLORS[port];
    root.appendChild(chip);

    // Trigger bars (drawn first so the buttons paint over their edges if needed)
    this.trigL = this._makeTrigger(TRIG_L_POS, "l");
    this.trigR = this._makeTrigger(TRIG_R_POS, "r");

    // Sticks
    this.joyStick = this._makeStick(
      JOY_GATE_POS,
      "joystick-gate.png",
      "joystick.png",
      STICK_TRAVEL_JOY,
      "joy"
    );
    this.cStick = this._makeStick(
      CSTICK_GATE_POS,
      "c-stick-gate.png",
      "c-stick.png",
      STICK_TRAVEL_CSTICK,
      "cstick"
    );

    // D-pad
    this._makeDpad();

    // Face buttons
    this.btnEls = {};
    for (const b of BUTTONS) {
      this.btnEls[b.id] = this._makeButton(b);
    }
  }

  _makeImg(src, x, y, w, h, cls) {
    const img = document.createElement("img");
    img.src = "assets/" + src;
    img.className = cls;
    img.style.left = x + "px";
    img.style.top = y + "px";
    if (w) img.style.width = w + "px";
    if (h) img.style.height = h + "px";
    img.draggable = false;
    this.root.appendChild(img);
    return img;
  }

  // Position a tinted canvas like an absolutely-placed image. The canvas's
  // intrinsic pixel size (from the source PNG) is preserved; CSS scales it
  // to (w, h) on display.
  _placeCanvas(canvas, x, y, w, h, cls) {
    canvas.className = cls;
    canvas.style.position = "absolute";
    canvas.style.left = x + "px";
    canvas.style.top = y + "px";
    if (w) canvas.style.width = w + "px";
    if (h) canvas.style.height = h + "px";
    return canvas;
  }

  _makeButton(b) {
    // OUTLINE is the colored ring (+ letter), always visible — establishes
    // the button's identity at rest. FILLED is the solid colored disc, shown
    // only when the button is pressed (toggled via the `.on` class).
    const outline = this._placeCanvas(
      makeTintedCanvas(`${b.id}-outline`),
      b.x,
      b.y,
      128,
      128,
      `btn ${b.cls} btn-outline`
    );
    this.root.appendChild(outline);
    const filled = this._placeCanvas(
      makeTintedCanvas(`${b.id}-filled`),
      b.x,
      b.y,
      128,
      128,
      `btn ${b.cls} btn-filled`
    );
    this.root.appendChild(filled);
    return { outline, filled };
  }

  _makeStick(pos, gateSrc, stickSrc, travel, idPrefix) {
    // Outer area: contains the gate. The stick lives in a perspective wrapper
    // so we can do CSS rotateX/rotateY for a faux-3D tilt.
    const area = document.createElement("div");
    area.className = `stick-area ${idPrefix}-area`;
    area.style.left = pos.x + "px";
    area.style.top = pos.y + "px";
    area.style.width = "128px";
    area.style.height = "128px";
    this.root.appendChild(area);

    // C-stick gate/stick/body are tinted yellow. Joystick has no canonical
    // per-port tint in m-overlay, so it falls back to the plain white PNGs.
    const tinted = idPrefix === "cstick";

    let gate;
    if (tinted) {
      gate = makeTintedCanvas("c-stick-gate");
      gate.className = "stick-gate";
    } else {
      gate = document.createElement("img");
      gate.src = "assets/" + gateSrc;
      gate.className = "stick-gate";
      gate.draggable = false;
    }
    area.appendChild(gate);

    const wrapper = document.createElement("div");
    wrapper.className = "stick-wrapper";
    area.appendChild(wrapper);

    let filled = null;
    if (tinted) {
      filled = makeTintedCanvas("c-stick-filled");
      filled.className = "stick-img stick-filled";
      wrapper.appendChild(filled);
    }

    let stick;
    if (tinted) {
      stick = makeTintedCanvas("c-stick");
      stick.className = "stick-img";
    } else {
      stick = document.createElement("img");
      stick.src = "assets/" + stickSrc;
      stick.className = "stick-img";
      stick.draggable = false;
    }
    wrapper.appendChild(stick);

    return { area, gate, wrapper, stick, filled, travel };
  }

  _makeDpad() {
    const area = document.createElement("div");
    area.className = "dpad-area";
    area.style.left = DPAD_POS.x + "px";
    area.style.top = DPAD_POS.y + "px";
    area.style.width = "128px";
    area.style.height = "128px";
    this.root.appendChild(area);

    const gate = document.createElement("img");
    gate.src = "assets/d-pad-gate.png";
    gate.className = "dpad-gate";
    gate.draggable = false;
    area.appendChild(gate);

    this.dpadEls = {};
    for (const d of DPAD_DIRS) {
      const img = document.createElement("img");
      img.src = `assets/d-pad-pressed-${d.id}.png`;
      img.className = `dpad-press dpad-${d.id}`;
      img.draggable = false;
      area.appendChild(img);
      this.dpadEls[d.id] = img;
    }
  }

  _makeTrigger(pos, side) {
    // side: "l" or "r". Mirrors the geometry of m-overlay default.lua:368-413.
    // Outer wrap is 116×24 (the PNG outline). Inner clip is 100×12 at offset
    // (8, 6), border-radius:6 (full pill) — drawn by CSS. Inside the clip:
    //   L: [analog 88px][digital 12px (with left divider)]
    //   R: [digital 12px (with right divider)][analog 88px]
    const wrap = document.createElement("div");
    wrap.className = `trigger trig-${side}`;
    wrap.style.left = pos.x + "px";
    wrap.style.top = pos.y + "px";
    wrap.style.width = pos.w + "px";
    wrap.style.height = pos.h + "px";
    this.root.appendChild(wrap);

    const outline = document.createElement("img");
    outline.src = "assets/analog-outline.png";
    outline.className = "trig-outline";
    outline.draggable = false;
    wrap.appendChild(outline);

    const clip = document.createElement("div");
    clip.className = `trig-clip trig-clip-${side}`;
    wrap.appendChild(clip);

    const analog = document.createElement("div");
    analog.className = "trig-analog";
    const analogFill = document.createElement("div");
    analogFill.className = `trig-analog-fill trig-analog-fill-${side}`;
    analogFill.style.transform = "scaleX(0)";
    analog.appendChild(analogFill);

    const digital = document.createElement("div");
    digital.className = `trig-digital trig-digital-${side}`;

    // DOM order matches L; CSS `flex-direction: row-reverse` on .trig-clip-r
    // flips R without needing a different DOM tree.
    clip.appendChild(analog);
    clip.appendChild(digital);

    return { wrap, outline, analog, analogFill, digital };
  }

  // -------- render --------

  render(state) {
    const src = this._source(state.values);
    this.root.classList.toggle("unplugged", !src.plugged);

    const mask = src.buttons;

    // Face buttons — outline stays visible; filled fades in when pressed.
    for (const b of BUTTONS) {
      const on = isPressed(mask, b.bit);
      this.btnEls[b.id].filled.classList.toggle("on", on);
    }

    // D-pad — each direction shows only when its bit is set
    for (const d of DPAD_DIRS) {
      const on = isPressed(mask, d.bit);
      this.dpadEls[d.id].style.opacity = on ? 1 : 0;
    }

    // Sticks
    this._applyStick(this.joyStick, src.joyX, src.joyY);
    this._applyStick(this.cStick, src.cX, src.cY);

    // Triggers
    const lDigital = isPressed(mask, BTN.L);
    const rDigital = isPressed(mask, BTN.R);
    // Digital press forces analog to 100% (mirrors m-overlay's default.lua).
    const lAnalog = lDigital ? 1 : src.analogL;
    const rAnalog = rDigital ? 1 : src.analogR;
    this.trigL.analogFill.style.transform = `scaleX(${lAnalog})`;
    this.trigR.analogFill.style.transform = `scaleX(${rAnalog})`;
    this.trigL.digital.classList.toggle("on", lDigital);
    this.trigR.digital.classList.toggle("on", rDigital);
  }

  // Resolve which memory source feeds this tile, mirroring m-overlay's
  // replay handling: the raw controller.N.* struct reflects the physical
  // port, but during Slippi replay playback the physical controller is idle —
  // the recorded inputs only drive the player entity. So when menu.major is
  // the replay scene we read player.N.entity.controller.* instead, which is
  // the input actually animating gameplay (in both live and replay it is the
  // post-processing copy; only in replay does it diverge from the raw struct).
  //
  // Returns a normalized snapshot so render() stays source-agnostic.
  _source(v) {
    const port = this.port;
    const replay = v["menu.major"] === SCENE_SLIPPI_REPLAY;

    if (replay) {
      const base = `player.${port}.entity.controller.`;
      const buttons = v[`${base}buttons.pressed`];
      // Entity paths are pointer-chased: null between matches / on CSS / while
      // the replay is still loading. Treat absent as "no active input".
      const present = buttons != null;
      // Replay data exposes a single processed analog value, not per-trigger
      // L/R bytes. We can't recover which shoulder produced it, so we feed the
      // same value to both bars; the digital L/R bits above still disambiguate
      // a hard press. (m-overlay collapses this to one combined bar.)
      const analog = clamp01(v[`${base}analog.float`] || 0);
      return {
        replay: true,
        plugged: present,
        buttons: buttons | 0,
        joyX: v[`${base}joystick.x`] || 0,
        joyY: v[`${base}joystick.y`] || 0,
        cX: v[`${base}cstick.x`] || 0,
        cY: v[`${base}cstick.y`] || 0,
        analogL: analog,
        analogR: analog,
      };
    }

    // Live (local VS or Slippi netplay): the raw per-port struct is authoritative.
    // Plugged — Melee writes 0x00 to controller.N.plugged once a controller is
    // detected; the byte is 0xFF (or absent) otherwise. Note: unplugging
    // mid-session does not reset the byte (Melee quirk).
    const base = `controller.${port}.`;
    return {
      replay: false,
      plugged: v[`${base}plugged`] === 0,
      buttons: v[`${base}buttons.pressed`] | 0,
      joyX: v[`${base}joystick.x`] || 0,
      joyY: v[`${base}joystick.y`] || 0,
      cX: v[`${base}cstick.x`] || 0,
      cY: v[`${base}cstick.y`] || 0,
      analogL: clamp01(v[`${base}analog.l`] || 0),
      analogR: clamp01(v[`${base}analog.r`] || 0),
    };
  }

  _applyStick(stick, x, y) {
    // GC stick range is -1..1 on each axis; daemon reports the raw float.
    // y is "up positive" in game space — invert for screen (DOM y grows down).
    const tx = x * stick.travel;
    const ty = -y * stick.travel;
    // Add a small perspective tilt proportional to displacement so the stick
    // reads as tilted into the distance, approximating the Lua perspective
    // transform without porting the quad math.
    const rotY = x * 18; // degrees
    const rotX = y * 18;
    const transform = `translate3d(${tx}px, ${ty}px, 0) rotateY(${rotY}deg) rotateX(${rotX}deg)`;
    stick.stick.style.transform = transform;
    if (stick.filled) stick.filled.style.transform = transform;
  }
}

function clamp01(v) {
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}
