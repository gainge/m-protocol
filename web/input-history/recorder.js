"use strict";

// BTT run-lifecycle FSM. Ported from btt-input-history/run_recorder.lua.
//
// The original ran on hooks (memory.hook(path, fn) — fires on path-value
// change). Here we don't have a hook layer; instead Recorder.onTick(values, f)
// runs once per WebSocket delta, compares against the previous tick's values,
// and triggers the equivalent hook handler whenever a watched path changed.
// startRun is idempotent — first hook to fire wins, others no-op.
//
// All five start hooks are preserved:
//   1. menu.minor → INGAME while menu.major == TARGET_TEST   (earliest)
//   2. stage.btargets.remaining → 10                          (Z-reset retry)
//   3. stage.id → BTT stage id                                (stage-load backup)
//   4. match.result → NONE                                    (post-reset)
//   5. match.playing → true                                   (late fallback)
//   6. player.N.movement bit MOVEMENT_CONTROL                 (ultra-fallback)

const Recorder = (function () {
  const SCHEMA_VERSION = 2;
  const APP_VERSION    = "0.2.0-browser";

  // ---- BTT / Melee constants (ported from melee.lua) ----------------------
  const MENU_TARGET_TEST        = 0x0F;
  const MENU_TARGET_TEST_INGAME = 0x1;

  const RESULT_NONE     = 0x0;
  const RESULT_FAILURE  = 0x4;
  const RESULT_COMPLETE = 0x6;
  const RESULT_LRAS     = 0x7;
  const RESULT_RESET    = 0x8;
  const RESULT_TEXT = {
    [RESULT_NONE]:     "NO_RESULT",
    [RESULT_FAILURE]:  "FAILURE",
    [RESULT_COMPLETE]: "COMPLETE",
    [RESULT_LRAS]:     "LRAS",
    [RESULT_RESET]:    "RESET",
  };
  function resultName(c) { return RESULT_TEXT[c] || "UNKNOWN"; }

  const MOVEMENT_CONTROL = 0x64;

  const BTT_STAGES = {
    0x28: "Mario Target Test",        0x29: "Captain Falcon Target Test",
    0x2A: "Young Link Target Test",   0x2B: "Donkey Kong Target Test",
    0x2C: "Dr. Mario Target Test",    0x2D: "Falco Target Test",
    0x2E: "Fox Target Test",          0x2F: "Ice Climbers Target Test",
    0x30: "Kirby Target Test",        0x31: "Bowser Target Test",
    0x32: "Link Target Test",         0x33: "Luigi Target Test",
    0x34: "Marth Target Test",        0x35: "Mewtwo Target Test",
    0x36: "Ness Target Test",         0x37: "Peach Target Test",
    0x38: "Pichu Target Test",        0x39: "Pikachu Target Test",
    0x3A: "Jigglypuff Target Test",   0x3B: "Samus Target Test",
    0x3C: "Sheik Target Test",        0x3D: "Yoshi Target Test",
    0x3E: "Zelda Target Test",        0x3F: "Mr. G&W Target Test",
    0x40: "Roy Target Test",          0x41: "Ganondorf Target Test",
    0x4E: "Wolf Target Test",
  };
  function isBTTStage(id)  { return id != null && BTT_STAGES[id] != null; }
  function stageName(id)   {
    if (id == null) return "Unknown stage";
    return BTT_STAGES[id] || ("Stage 0x" + Number(id).toString(16).toUpperCase().padStart(2, "0"));
  }

  // Mirrors melee.getMeleeTimestamp — Melee's BTT timer formula (~59.94 Hz).
  // The decimal part uses a 99-step scale (what the player sees on screen):
  //   whole seconds = floor(|frame| / 60)
  //   fractional    = floor((|frame| % 60) * 99 / 59) / 100
  function getMeleeTimestamp(frame) {
    const sign  = frame < 0 ? -1 : 1;
    const f     = Math.abs(frame);
    const whole = Math.floor(f / 60);
    const dec   = Math.floor((f % 60) * 99 / 59) / 100;
    return sign * (whole + dec);
  }
  // Backward-compat alias used internally.
  const meleeTimestamp = getMeleeTimestamp;

  // Format a frame count as the Melee in-game time string a player sees.
  // Always shows 2 decimal places (e.g. frame=60→"1.00", frame=61→"1.01").
  function formatMeleeTime(frames) {
    const ts    = getMeleeTimestamp(frames);
    const sign  = ts < 0 ? "-" : "";
    const abs   = Math.abs(ts);
    const whole = Math.floor(abs);
    // Round to nearest 1/99 step to avoid floating-point jitter.
    const frac  = Math.round((abs - whole) * 100);
    return sign + String(whole) + "." + String(frac).padStart(2, "0");
  }

  function framesToMs(frame) { return Math.floor(getMeleeTimestamp(frame) * 1000); }

  // ---- module state -------------------------------------------------------
  let port = 1;
  let fidelity = "debounced";
  let current = null;        // active Run or null
  let prevValues = {};       // last-tick snapshot for change detection
  let prevFrameVal = null;   // tracks raw `frame` to detect BTT-init reset
  const callbacks = {
    onRunStarted: null,
    onSample:     null,
    onEvent:      null,
    onRunEnded:   null,
  };

  function setCallbacks(cbs)  { Object.assign(callbacks, cbs); }
  function setPort(n)         { port = n; }
  function setFidelity(f)     { fidelity = f; }
  function isRecording()      { return current !== null && !current.closed; }

  function isInBTTMatch(v) {
    return v["menu.major"] === MENU_TARGET_TEST
        && v["menu.minor"] === MENU_TARGET_TEST_INGAME;
  }

  // ---- Run object ---------------------------------------------------------
  function newRun(meta) {
    return {
      metadata: meta,
      startedAt: new Date(),
      startFrame: meta.startFrame, // relative frame

      result: { code: RESULT_NONE, name: resultName(RESULT_NONE) },
      targets: { total: 10, hits: [] },
      samples: [],
      events:  [],
      baseline: meta.baseline,

      goEmitted: false,
      closed: false,
    };
  }
  function recordEventOn(run, type, payload, frame) {
    const entry = { f: frame, type };
    if (payload) for (const k in payload) entry[k] = payload[k];
    run.events.push(entry);
    if (callbacks.onEvent) callbacks.onEvent(entry);
    return entry;
  }
  function closeRun(run, resultCode, endFrame) {
    if (run.closed) return;
    run.closed = true;
    run.result.code = resultCode;
    run.result.name = resultName(resultCode);
    run.result.endFrame      = endFrame;
    run.result.elapsedFrames = endFrame - run.startFrame;
    run.result.elapsedMs     = framesToMs(run.result.elapsedFrames);
    recordEventOn(run, "result", { code: resultCode, name: run.result.name }, endFrame);
  }
  function runToRecord(run) {
    return {
      schemaVersion: SCHEMA_VERSION,
      appVersion:    APP_VERSION,
      fidelity:      run.metadata.fidelity || fidelity,
      createdAt:     run.startedAt.toISOString(),
      metadata: {
        stageId:       run.metadata.stageId,
        stageName:     stageName(run.metadata.stageId),
        characterId:   run.metadata.characterId,
        characterName: Lookups.characterName(run.metadata.characterId),
        port:          run.metadata.port,
        gameId:        run.metadata.gameId,
        gameVersion:   run.metadata.gameVersion,
      },
      result:             run.result,
      targets:            run.targets,
      controllerBaseline: run.baseline,
      samples:            run.samples,
      events:             run.events,
    };
  }

  // ---- lifecycle entrypoints ----------------------------------------------
  function startRun(values, frame) {
    if (isRecording()) return current;
    if (!isInBTTMatch(values)) return null;
    const stageId = values["stage.id"];
    if (!isBTTStage(stageId)) return null;

    const cb = `controller.${port}`;
    const ent = `player.${port}.entity.action_state`;
    const ax = values[`${cb}.joystick.x`] || 0;
    const ay = values[`${cb}.joystick.y`] || 0;
    // For display purposes, anchor the baseline at the canonical countdown
    // start (-124) so the timeline is contiguous from the first countdown
    // frame onward regardless of which start hook actually won the race.
    // Without this, a late hook (e.g. match.playing → true at ~GO!) would
    // clip the timeline so the user couldn't scroll back to the countdown.
    // meta.startFrame still tracks the real hook-fire frame for elapsed calcs.
    const displayFrame = Math.min(frame, TIMER_START_FRAME);
    const baseline = {
      frame: displayFrame,
      buttons:  values[`${cb}.buttons.pressed`] || 0,
      joystick: { x: ax, y: ay },
      analog: {
        l: values[`${cb}.analog.l`] || 0,
        r: values[`${cb}.analog.r`] || 0,
      },
      actionState: values[ent] != null ? values[ent] : 0,
    };

    const charPath  = `player.${port}.character`;
    const cardPath  = `player.${port}.select.character`;
    const charId    = values[charPath] != null ? values[charPath] : values[cardPath];

    const meta = {
      stageId,
      characterId: charId,
      port,
      gameId:      AppState && AppState.meta ? AppState.meta.game        : null,
      gameVersion: AppState && AppState.meta ? AppState.meta.mapVersion  : null,
      startFrame:  frame,
      fidelity,
      baseline,
    };

    current = newRun(meta);
    Capture.seedFromBaseline(baseline);
    if (callbacks.onRunStarted) callbacks.onRunStarted(current.metadata, current.baseline);
    recordEventOn(current, "match_start", null, frame);
    return current;
  }

  function endRun(resultCode, frame) {
    const run = current;
    if (!run || run.closed) return;
    closeRun(run, resultCode, frame);
    // Discard empty runs (matches Lua behavior).
    if (run.samples.length === 0) {
      current = null;
      return;
    }
    const record = runToRecord(run);
    if (callbacks.onRunEnded) callbacks.onRunEnded(record);
    current = null;
  }

  function appendSample(sample) {
    const run = current;
    if (!run || run.closed) return;
    run.samples.push(sample);
    if (callbacks.onSample) callbacks.onSample(sample);
  }

  // ---- onTick: drive hooks from path-value changes ------------------------
  function onTick(values, frame) {
    // Hook 0: memory.frame reset (backwards jump > 10 frames).
    // The game's `frame` counter at 0x80479D60 resets to 0 at BTT match init,
    // but Hook 1 (menu.minor → INGAME) fires BEFORE that reset. Without this
    // detection, baseline + match_start anchor at the stale pre-reset frame
    // (typically 1000+) and the timeline takes ~24 wall-time seconds to
    // extrapolate to where samples actually land. Mirrors m-target-bkacjios's
    // save-state detector (source/targets.lua:207-228) but used here to
    // re-baseline rather than for save-state tracking.
    const curFrameVal = values["frame"];
    if (isRecording() && typeof prevFrameVal === "number" && typeof curFrameVal === "number"
        && curFrameVal < prevFrameVal - 10) {
      current = null;
      if (isInBTTMatch(values) && isBTTStage(values["stage.id"])) {
        startRun(values, frame);
      }
    }
    if (typeof curFrameVal === "number") prevFrameVal = curFrameVal;

    // Resolve "did this path change?" with a tri-state check that treats
    // undefined as "no value yet" rather than "transitioned from undefined".
    const prev = prevValues;
    const changed = (path) => prev[path] !== values[path] && values[path] !== undefined;

    // ---- Start hooks (each idempotent, first-fire wins) ----
    // Hook 1: menu.minor → INGAME while menu.major == TARGET_TEST
    if (changed("menu.minor")
        && values["menu.minor"] === MENU_TARGET_TEST_INGAME
        && values["menu.major"] === MENU_TARGET_TEST) {
      startRun(values, frame);
    }
    // Hook 2: stage.btargets.remaining → 10 (Z-reset retry)
    if (changed("stage.btargets.remaining")
        && values["stage.btargets.remaining"] === 10
        && isInBTTMatch(values)
        && !isRecording()) {
      startRun(values, frame);
    }
    // Hook 3: stage.id → BTT stage id (stage-load backup)
    if (changed("stage.id") && isInBTTMatch(values) && isBTTStage(values["stage.id"])) {
      startRun(values, frame);
    }
    // Hook 4: match.result → NONE (post-reset)
    if (changed("match.result") && values["match.result"] === RESULT_NONE) {
      startRun(values, frame);
    }
    // Hook 5: match.playing → true (late fallback)
    if (changed("match.playing") && values["match.playing"] === true) {
      startRun(values, frame);
    }
    // Hook 6: player.N.movement bit MOVEMENT_CONTROL (ultra-fallback + GO! event)
    const mvPath = `player.${port}.movement`;
    if (changed(mvPath)) {
      const flags = values[mvPath];
      if (typeof flags === "number" && (flags & MOVEMENT_CONTROL) === MOVEMENT_CONTROL) {
        if (!isRecording()) startRun(values, frame);
        if (current && !current.goEmitted) {
          current.goEmitted = true;
          recordEventOn(current, "go", null, frame);
        }
      }
    }

    // ---- End hooks ----
    // End A: match.result transitioned to a terminal non-COMPLETE outcome.
    if (changed("match.result")) {
      const r = values["match.result"];
      if (r !== RESULT_NONE && r !== RESULT_COMPLETE && isRecording()) {
        endRun(r, frame);
      }
    }
    // End B: stage.btargets.remaining → 0 forces COMPLETE (frame-accurate
    // final hit; mirrors the Lua targets.lua saveSplit:122-126 behavior).
    if (changed("stage.btargets.remaining") && isRecording()) {
      const rem = values["stage.btargets.remaining"];
      if (typeof rem === "number" && rem < current.targets.total) {
        current.targets.hits.push({
          remaining: rem,
          frame,
          ms: framesToMs(frame),
        });
        recordEventOn(current, "target_hit", { remaining: rem }, frame);
        if (rem <= 0) endRun(RESULT_COMPLETE, frame);
      }
    }
    // End C: match.playing → false during a run is the Z-reset fallback
    // (match.result during Z-reset is a 1-frame window often missed).
    if (changed("match.playing") && values["match.playing"] === false && isRecording()) {
      endRun(RESULT_RESET, frame);
    }

    // ---- Save prev snapshot for next-tick change detection ----
    // Shallow copy is fine; values are primitives.
    for (const k in values) prev[k] = values[k];
  }

  function reset() {
    current = null;
    prevValues = {};
    prevFrameVal = null;
  }

  return {
    onTick, reset, isRecording, appendSample,
    setPort, setFidelity, setCallbacks,
    // exported for app.js's UI labels
    stageName, isBTTStage, resultName,
    RESULT_NONE, RESULT_FAILURE, RESULT_COMPLETE, RESULT_LRAS, RESULT_RESET,
    // time utilities
    getMeleeTimestamp, formatMeleeTime,
  };
})();
