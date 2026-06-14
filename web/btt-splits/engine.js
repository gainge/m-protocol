"use strict";

// Run state machine + split firing.
//
// Lifecycle:
//   IDLE     — no BTT context detected
//   ARMED    — in a BTT stage; match not yet playing (e.g., on the start banner)
//   RUNNING  — match.playing 1; timer ticks
//   FINISHED — match ended (complete / failed / quit / reset)
//
// Signals (all delivered via Engine.onValueChange):
//   stage.btargets.remaining  — in [0,10] → we're in BTT, else IDLE
//   match.playing             — 0→1 transitions ARMED→RUNNING (visual GO!)
//   match.finished            — 0→1 ends the run (outcome from match.result)
//   frame                     — global frame counter; the canonical clock
//   menu.player_one_port      — active port (0-indexed)
//
// Timing: the canonical clock is the global `frame` counter (resets to ~0 at
// stage load), offset by TIMER_START_FRAME so GO! = 0. The pre-GO "Go!" window
// (during which the player has control and can break targets) is therefore
// negative, the visual on-screen timer begins at GO!. This matches the
// convention in ../m-target-bkacjios/source/targets.lua (getTimerFrame) and
// ../btt-input-history/melee.lua.
//
// The engine owns:
//   - the value cache (snapshot/delta merged externally; engine reads from it)
//   - the active profile (set externally on character change)
//   - the per-run "fired splits" set
//
// `match.result` outcome codes (from m-target-bkacjios reference):
//   4 = fell off, 6 = complete, 7 = quit (LRAS), 8 = reset (Z)

const OUTCOME = {
  0: "none",
  4: "failed",
  6: "complete",
  7: "quit",
  8: "reset",
};

// The global `frame` counter reads ~124 frames at GO! (it resets to ~0 at stage
// load). Subtracting this offset aligns GO! with frame 0; the pre-GO window is
// negative. See ../m-target-bkacjios/source/targets.lua and
// ../btt-input-history/melee.lua.
const TIMER_START_FRAME = -124;

// Target Test menu identifiers (../m-target-bkacjios/source/melee.lua). We're in
// an actual BTT run only when the major mode is Target Test AND the minor state
// is INGAME — the character-select screen (minor CSS) and all other menus are
// excluded. Gating on these instead of a stale stage.btargets read keeps the
// timer from ticking, and the run from spuriously "finishing", outside a match.
const MENU_TARGET_TEST = 0x0f; // menu.major
const MENU_TARGET_TEST_INGAME = 0x01; // menu.minor
const MENU_TARGET_TEST_CSS = 0x00; // menu.minor (character-select screen)

// CSS card mode for a disabled port (../m-target-bkacjios/source/melee.lua:646,
// isPortEnabled). On the Target Test CSS the human player's slot is enabled;
// a slot reading this value holds no live selection.
const PORT_DISABLED = 0x03;

// Target Test is a single-player mode, so the CSS character/skin selection lives
// in PORT 1's `select` struct regardless of which port drives the menu — mirrors
// melee.getPlayer's single-player branch (../m-target-bkacjios/source/melee.lua:546).
const CSS_PORT = 1;

class Engine {
  constructor() {
    this.values = Object.create(null); // path → latest value
    this.state = "IDLE";
    this.outcome = null; // string when FINISHED
    this.activePort = 1; // 1..4; default until menu.player_one_port arrives
    this.profile = null; // currently selected profile object
    this.profilePaths = new Set(); // union of paths referenced by this.profile's splits
    this.runId = 0; // bumped on each fresh-run start; identifies a run for dedupe
    this.currentFrame = 0; // relFrame (global frame + TIMER_START_FRAME); GO! = 0
    this.targetsArmed = false; // splits fire only once the stage's targets are initialized
    this.splitsFired = Object.create(null); // splitId → cumulativeFrames
    this.lastCharacterId = null;
    this.lastStageId = null;
    this.onChange = null; // host-provided render trigger
  }

  setOnChange(cb) {
    this.onChange = cb;
  }

  _emit() {
    if (this.onChange) this.onChange();
  }

  // Replace the entire value cache (snapshot).
  reset(values) {
    this.values = Object.assign(Object.create(null), values || {});
    this._reevaluatePort();
    this._reevaluateState();
    if (this._isLive()) this._evaluateSplits();
    this._emit();
  }

  // Merge a delta-style values object. Triggers split evaluation and state
  // transitions as appropriate.
  applyValues(values) {
    if (!values) return;
    const changedPaths = [];
    for (const k in values) {
      const prev = this.values[k];
      const next = values[k];
      if (prev !== next) {
        this.values[k] = next;
        changedPaths.push(k);
      }
    }
    if (changedPaths.length === 0) return;

    let portChanged = false;
    let stateRelevant = false;
    let splitRelevant = false;

    for (const p of changedPaths) {
      if (p === "menu.player_one_port") portChanged = true;
      if (
        p === "stage.btargets.remaining" ||
        p === "match.playing" ||
        p === "match.finished" ||
        p === "match.result" ||
        p === "frame" ||
        p === "stage.id" ||
        p === "menu.major" ||
        p === "menu.minor"
      )
        stateRelevant = true;
      if (this.profilePaths.has(p)) splitRelevant = true;
    }

    if (portChanged) this._reevaluatePort();

    // Update currentFrame from the new values BEFORE split eval so split
    // times reflect the frame the triggering value arrived on. _reevaluateState
    // also updates currentFrame, but does so after this point.
    if (stateRelevant) this._updateFrame();

    // Fire any splits valid under the PRE-transition state. This handles the
    // critical case where btargets→0 and match.finished both land in the same
    // delta: we need T10 to fire before the state transition to FINISHED.
    if (splitRelevant && this._isLive()) this._evaluateSplits();

    if (stateRelevant) this._reevaluateState();

    // Also fire after the transition — covers IDLE/ARMED → RUNNING where the
    // delta itself satisfied a split condition. _evaluateSplits is idempotent.
    if (splitRelevant && this._isLive()) this._evaluateSplits();

    this._emit();
  }

  setProfile(profile) {
    this.profile = profile;
    this._rebuildProfilePaths();
    // Switching profile mid-run is disabled by the UI, but if it happens we
    // restart the fired-splits set so the new profile starts clean.
    this.splitsFired = Object.create(null);
    this._emit();
  }

  _rebuildProfilePaths() {
    this.profilePaths = new Set();
    if (!this.profile) return;
    for (const split of this.profile.splits) {
      Conditions.collectPaths(split.condition, this.activePort, this.profilePaths);
    }
  }

  // User-driven reset: clear run state and re-derive. Moving state to IDLE
  // first defeats the FINISHED stickiness so the next _reevaluateState picks
  // the right state from current memory values (ARMED in BTT, IDLE elsewhere).
  reset_run() {
    this.state = "IDLE";
    this.splitsFired = Object.create(null);
    this.outcome = null;
    this.targetsArmed = false;
    this._reevaluateState();
    if (this._isLive()) this._evaluateSplits();
    this._emit();
  }

  // --- private ---

  // True while the timer is live (in BTT, not yet FINISHED) — i.e. ARMED (the
  // pre-GO "Go!" window) or RUNNING. Splits may fire in either; the pre-GO ones
  // record negative cumulative times.
  _isLive() {
    return this.state === "RUNNING" || this.state === "ARMED";
  }

  // Refresh currentFrame (relFrame; GO! = 0) from the global frame counter.
  // Only advances while the run is live (ARMED/RUNNING): this freezes the timer
  // at the finishing frame (the global counter keeps ticking after a run ends,
  // unlike the visual timer) and keeps it at 0 while IDLE. Leaves the prior
  // value untouched if `frame` isn't a number yet.
  //
  // While ARMED, the frame counter ticks continuously through CSS and loading
  // screens before resetting to ~0 when the pre-GO countdown actually begins.
  // Two sources of stale reads to suppress:
  //   1. relFrame > 0: counter hasn't reset yet (or previous match's final frame
  //      is still cached); any positive relFrame in ARMED state is invalid.
  //   2. !targetsArmed: even if relFrame ≤ 0, the counter can pass through
  //      values in [0, 124) during the reset process before targets initialize.
  //      targetsArmed flips true on the same delta that delivers btargets = 10
  //      (the first reliable signal that the stage is fully loaded). Any frame
  //      write before that is still pre-load noise.
  // The update resumes once both conditions are satisfied: targets armed AND
  // relFrame ≤ 0.
  _updateFrame() {
    if (!this._isLive()) return;
    const f = this.values["frame"];
    if (typeof f !== "number") return;
    const relFrame = f + TIMER_START_FRAME;
    if (this.state === "ARMED" && (!this.targetsArmed || relFrame > 0)) return;
    this.currentFrame = relFrame;
  }

  _reevaluatePort() {
    const raw = this.values["menu.player_one_port"];
    if (typeof raw === "number") {
      const port = raw + 1;
      if (port >= 1 && port <= 4 && port !== this.activePort) {
        this.activePort = port;
        // Profile paths are port-dependent — rebuild without resetting run state.
        this._rebuildProfilePaths();
      }
    }
  }

  // True while sitting on the Target Test character-select screen (not in a
  // match). Here the live selection lives in the `select` struct, not the
  // in-game player_static (which still holds the previous match's character).
  _onBTTCharSelect() {
    return (
      this.values["menu.major"] === MENU_TARGET_TEST &&
      this.values["menu.minor"] === MENU_TARGET_TEST_CSS
    );
  }

  // External character id for the displayed player, resolved by context — the
  // same source switch the reference makes (../m-target-bkacjios/source/melee.lua,
  // getPlayer/getCharacterID). In a BTT match: the active port's in-game
  // player_static character. On the BTT CSS: PORT 1's live `select` byte, so
  // picking a character on the CSS updates the panel before the run starts. On
  // any other menu: null (no character shown), unchanged from before. Both
  // sources are the same external id space, so profiles and sprites match either
  // way.
  _characterId() {
    if (this._onBTTCharSelect()) {
      // Suppress only an explicitly-disabled slot; a missing card.mode (unknown)
      // should not hide the selection.
      const mode = this.values[`player.${CSS_PORT}.card.mode`];
      if (typeof mode === "number" && mode === PORT_DISABLED) return null;
      const sel = this.values[`player.${CSS_PORT}.select.character`];
      return typeof sel === "number" ? sel : null;
    }
    if (this._inBTTMatch()) {
      const v = this.values[`player.${this.activePort}.character`];
      return typeof v === "number" ? v : null;
    }
    return null;
  }

  // Costume/skin index for the displayed player, resolved by the same context
  // switch as _characterId so the stock sprite's costume matches. In a BTT
  // match: the active port's in-game player.N.skin. On the BTT CSS: PORT 1's
  // select.skin. null when unknown (consumer falls back to skin 0).
  _skinId() {
    if (this._onBTTCharSelect()) {
      const sel = this.values[`player.${CSS_PORT}.select.skin`];
      return typeof sel === "number" ? sel : null;
    }
    if (this._inBTTMatch()) {
      const v = this.values[`player.${this.activePort}.skin`];
      return typeof v === "number" ? v : null;
    }
    return null;
  }

  _stageId() {
    const v = this.values["stage.id"];
    return typeof v === "number" ? v : null;
  }

  // True only inside an actual BTT run (stage loaded, including the pre-GO
  // window) — not on the BTT character-select screen or in other menus, where a
  // stale stage.btargets read can otherwise look in-range. Matches
  // isInBTTMatch() in ../m-target-bkacjios/source/targets.lua.
  _inBTTMatch() {
    return (
      this.values["menu.major"] === MENU_TARGET_TEST &&
      this.values["menu.minor"] === MENU_TARGET_TEST_INGAME
    );
  }

  // Derive the FSM state from the current value cache, then apply transition
  // side effects (capture outcome, bump runId, reset fired splits).
  //
  // The state is derived, not transition-only: a fresh-run signal naturally
  // pulls us out of FINISHED back to ARMED when the player retries the same
  // stage (btargets jumps back to 10, match.playing/match.finished both
  // false). Leaving the match (menu.minor → CSS) drops us to IDLE. This avoids
  // getting stuck in FINISHED across retries or when returning to the CSS.
  _reevaluateState() {
    const inBTT = this._inBTTMatch();
    const playing = !!this.values["match.playing"];
    const finished = !!this.values["match.finished"];
    const targets = this.values["stage.btargets.remaining"];
    this._updateFrame();

    // Arm split-firing only once this attempt's targets are initialized to their
    // full count (10) — or the match is already playing (covers attach-mid-run).
    // A fresh attempt's pre-init / post-reset window reads stage.btargets as a
    // stale 0, which would otherwise fire the T10 (eq 0) split the instant we go
    // ARMED. Mirrors btt-input-history's "remaining == 10 starts the run, hits
    // only count once initialized" model (run_recorder.lua:364-388). Disarmed on
    // each fresh-run boundary (entering ARMED/IDLE) below.
    if (inBTT && (targets === 10 || playing)) this.targetsArmed = true;

    let desired;
    if (!inBTT) {
      desired = "IDLE";
    } else if (this.state === "FINISHED") {
      // Sticky: stay in FINISHED until we see a clean fresh-run signal.
      // Fresh run = match not playing AND not finished AND targets back to a
      // non-cleared count. This catches both "Z-reset same stage" (targets
      // jumps from 0 → 10) and "started a new attempt".
      const freshRun = !playing && !finished && typeof targets === "number" && targets > 0;
      desired = freshRun ? "ARMED" : "FINISHED";
    } else if (finished) {
      desired = "FINISHED";
    } else if (
      typeof targets === "number" &&
      targets === 0 &&
      (this.state === "RUNNING" || playing)
    ) {
      // Cleared via T10 — captured even if match.finished hasn't landed yet.
      desired = "FINISHED";
    } else if (playing) {
      desired = "RUNNING";
    } else {
      desired = "ARMED";
    }

    if (desired === this.state) return;

    // ---- transitions ----
    const prev = this.state;
    this.state = desired;

    // Re-settle the clock under the NEW state: entering ARMED/RUNNING refreshes
    // currentFrame so a split firing on this same delta sees the live relFrame;
    // entering FINISHED is a no-op (freezes at the finishing frame); IDLE is
    // zeroed explicitly below.
    this._updateFrame();

    if (desired === "IDLE") {
      this.outcome = null;
      this.splitsFired = Object.create(null);
      this.currentFrame = 0;
      this.targetsArmed = false;
      return;
    }

    if (desired === "ARMED") {
      // Either booting into BTT or recovering from FINISHED for a retry — a
      // fresh run begins here (the pre-GO "Go!" window is part of the run).
      // Disarm until this attempt's targets re-initialize to 10, so the stale
      // pre-init btargets=0 can't fire T10; re-armed at the top next tick.
      this.outcome = null;
      this.splitsFired = Object.create(null);
      this.runId++;
      this.targetsArmed = false;
      // The scene frame counter (0x80479D60) resets to ~0 a few ticks AFTER
      // menu.minor flips to INGAME. The cached `frame` value at this moment is
      // stale — it could be the previous match's final frame (triggering a large
      // positive currentFrame), or any value in [0, 124) from a Z-reset mid-run
      // (triggering a wrong negative position). Either way, the _updateFrame()
      // above produced a stale currentFrame. Reset unconditionally so the display
      // shows a valid "-2.04" placeholder; the first frame delta after the stage
      // finishes loading corrects it to the actual countdown position.
      this.currentFrame = TIMER_START_FRAME;
      return;
    }

    if (desired === "RUNNING") {
      // Bump runId only on a true IDLE/FINISHED→RUNNING (attaching mid-run,
      // where we never passed through ARMED). A normal ARMED→RUNNING already
      // counted this run; don't double-bump or re-bump on RUNNING transients.
      if (prev !== "RUNNING" && prev !== "ARMED") {
        this.runId++;
      }
      return;
    }

    if (desired === "FINISHED") {
      // Capture outcome from match.result if present, else infer from targets.
      const code = this.values["match.result"];
      if (typeof targets === "number" && targets === 0) {
        this.outcome = "complete";
      } else if (code != null && OUTCOME[code]) {
        this.outcome = OUTCOME[code];
      } else {
        this.outcome = "finished";
      }
      return;
    }
  }

  // Walk unfired splits in profile order; fire any whose condition is true.
  // Conditions are evaluated in profile order so the cumulative-time invariant
  // holds (a later split firing before an earlier one is a config issue, not
  // a runtime problem — we still fire in arrival order).
  _evaluateSplits() {
    if (!this.profile) return;
    // Don't fire until this attempt's targets are initialized (see targetsArmed
    // in _reevaluateState) — guards against the stale pre-init btargets=0.
    if (!this.targetsArmed) return;
    // currentFrame is relFrame (GO! = 0); splits fired in the pre-GO window
    // record negative cumulative times. No clamp.
    const elapsed = this.currentFrame;
    for (const split of this.profile.splits) {
      if (this.splitsFired[split.id] != null) continue;
      if (Conditions.evaluate(split.condition, this.values, this.activePort)) {
        this.splitsFired[split.id] = elapsed;
      }
    }
  }

  // ---- read-only views for the UI ----

  snapshot() {
    return {
      state: this.state,
      outcome: this.outcome,
      activePort: this.activePort,
      characterId: this._characterId(),
      skinId: this._skinId(),
      stageId: this._stageId(),
      currentFrame: this.currentFrame,
      runId: this.runId,
      elapsedFrames: this.currentFrame,
      splitsFired: { ...this.splitsFired },
      profileId: this.profile ? this.profile.id : null,
    };
  }
}

window.Engine_ = { Engine };
