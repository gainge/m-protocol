"use strict";

// Frame-locked controller sampler. Ported from btt-input-history/capture.lua.
//
// Called on every WebSocket delta tick. Reads the configured port's buttons,
// joystick, analog L/R, and the player's entity action_state from
// AppState.values; if any field changed since the previous tick, emits a
// delta-encoded sample to the Recorder. C-stick is intentionally omitted —
// in vanilla BTT it only moves the camera.

const Capture = (function () {
  let port = 1;
  let lastState = null;

  function readState(values, p) {
    const cb = `controller.${p}`;
    const ce = `player.${p}.entity.action_state`;
    // Wait until we've seen at least one controller value before treating
    // anything as "the current state" — otherwise we'd spuriously seed with
    // zeros on the very first tick after attach.
    if (
      values[`${cb}.buttons.pressed`] === undefined &&
      values[`${cb}.joystick.x`] === undefined &&
      values[`${cb}.analog.l`] === undefined
    ) {
      return null;
    }
    return {
      b: values[`${cb}.buttons.pressed`] || 0,
      jx: values[`${cb}.joystick.x`] || 0,
      jy: values[`${cb}.joystick.y`] || 0,
      l: values[`${cb}.analog.l`] || 0,
      r: values[`${cb}.analog.r`] || 0,
      a: values[ce], // may be null (pointer invalid) or undefined
    };
  }

  function setPort(n) {
    port = n;
    lastState = null;
  }
  function reset() {
    lastState = null;
  }

  // Seed lastState from a Run baseline so the first emitted sample after
  // startRun is a true delta against the baseline (not against zero).
  function seedFromBaseline(baseline) {
    lastState = {
      b: baseline.buttons || 0,
      jx: (baseline.joystick && baseline.joystick.x) || 0,
      jy: (baseline.joystick && baseline.joystick.y) || 0,
      l: (baseline.analog && baseline.analog.l) || 0,
      r: (baseline.analog && baseline.analog.r) || 0,
      a: baseline.actionState != null ? baseline.actionState : 0,
    };
  }

  function tick(values, frame) {
    if (!Recorder.isRecording()) return null;
    if (values["match.paused"] === true) return null;

    const cur = readState(values, port);
    if (!cur) return null;

    if (!lastState) {
      lastState = cur;
      return null;
    }

    let sample = null;
    const set = (k, v) => {
      if (!sample) sample = {};
      sample[k] = v;
    };

    if (cur.b !== lastState.b) set("b", cur.b);

    // Action state: discrete u32 ID. Emit on every change in both modes.
    // Skip emitting when current is null (pointer invalid) so the sample
    // doesn't carry a junk action_state. The display already handles null.
    if (cur.a != null && cur.a !== lastState.a) set("a", cur.a);

    if (cur.jx !== lastState.jx) set("jx", cur.jx);
    if (cur.jy !== lastState.jy) set("jy", cur.jy);
    if (cur.l !== lastState.l) set("l", cur.l);
    if (cur.r !== lastState.r) set("r", cur.r);

    if (sample) {
      sample.f = frame;
      Recorder.appendSample(sample);
      lastState = cur;
      return sample;
    }
    return null;
  }

  return { tick, reset, setPort, seedFromBaseline };
})();
