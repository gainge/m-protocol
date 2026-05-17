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
//   match.playing             — 0→1 transitions ARMED→RUNNING, sets startFrame
//   match.finished            — 0→1 ends the run (outcome from match.result)
//   match.timer.frame         — live timer
//   menu.player_one_port      — active port (0-indexed)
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

class Engine {
  constructor() {
    this.values = Object.create(null);  // path → latest value
    this.state = "IDLE";
    this.outcome = null;                // string when FINISHED
    this.activePort = 1;                // 1..4; default until menu.player_one_port arrives
    this.profile = null;                // currently selected profile object
    this.profilePaths = new Set();      // union of paths referenced by this.profile's splits
    this.startFrame = 0;
    this.currentFrame = 0;
    this.splitsFired = Object.create(null); // splitId → cumulativeFrames
    this.lastCharacterId = null;
    this.lastStageId = null;
    this.onChange = null;               // host-provided render trigger
  }

  setOnChange(cb) { this.onChange = cb; }

  _emit() { if (this.onChange) this.onChange(); }

  // Replace the entire value cache (snapshot).
  reset(values) {
    this.values = Object.assign(Object.create(null), values || {});
    this._reevaluatePort();
    this._reevaluateState();
    if (this.state === "RUNNING") this._evaluateSplits();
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
      if (p === "stage.btargets.remaining"
          || p === "match.playing"
          || p === "match.finished"
          || p === "match.result"
          || p === "match.timer.frame"
          || p === "stage.id") stateRelevant = true;
      if (this.profilePaths.has(p)) splitRelevant = true;
    }

    if (portChanged) this._reevaluatePort();

    // Update currentFrame from the new values BEFORE split eval so split
    // times reflect the frame the triggering value arrived on. _reevaluateState
    // also updates currentFrame, but does so after this point.
    if (stateRelevant) {
      const tf = this.values["match.timer.frame"];
      if (typeof tf === "number") this.currentFrame = tf;
    }

    // Fire any splits valid under the PRE-transition state. This handles the
    // critical case where btargets→0 and match.finished both land in the same
    // delta: we need T10 to fire before the state transition to FINISHED.
    if (splitRelevant && this.state === "RUNNING") this._evaluateSplits();

    if (stateRelevant) this._reevaluateState();

    // Also fire after the transition — covers IDLE/ARMED → RUNNING where the
    // delta itself satisfied a split condition. _evaluateSplits is idempotent.
    if (splitRelevant && this.state === "RUNNING") this._evaluateSplits();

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
    this.startFrame = 0;
    this._reevaluateState();
    if (this.state === "RUNNING") this._evaluateSplits();
    this._emit();
  }

  // --- private ---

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

  _characterId() {
    const v = this.values[`player.${this.activePort}.character`];
    return typeof v === "number" ? v : null;
  }

  _stageId() {
    const v = this.values["stage.id"];
    return typeof v === "number" ? v : null;
  }

  _inBTT() {
    const t = this.values["stage.btargets.remaining"];
    return typeof t === "number" && t >= 0 && t <= 10;
  }

  // Derive the FSM state from the current value cache, then apply transition
  // side effects (capture outcome, capture startFrame, reset fired splits).
  //
  // The state is derived, not transition-only: a fresh-run signal naturally
  // pulls us out of FINISHED back to ARMED when the player retries the same
  // stage (btargets jumps back to 10, match.playing/match.finished both
  // false). This avoids getting stuck in FINISHED across retries.
  _reevaluateState() {
    const inBTT = this._inBTT();
    const playing = !!this.values["match.playing"];
    const finished = !!this.values["match.finished"];
    const targets = this.values["stage.btargets.remaining"];
    const tf = this.values["match.timer.frame"];
    if (typeof tf === "number") this.currentFrame = tf;

    let desired;
    if (!inBTT) {
      desired = "IDLE";
    } else if (this.state === "FINISHED") {
      // Sticky: stay in FINISHED until we see a clean fresh-run signal.
      // Fresh run = match not playing AND not finished AND targets back to a
      // non-cleared count. This catches both "Z-reset same stage" (targets
      // jumps from 0 → 10) and "started a new attempt".
      const freshRun = !playing && !finished
        && typeof targets === "number" && targets > 0;
      desired = freshRun ? "ARMED" : "FINISHED";
    } else if (finished) {
      desired = "FINISHED";
    } else if (typeof targets === "number" && targets === 0
        && (this.state === "RUNNING" || playing)) {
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

    if (desired === "IDLE") {
      this.outcome = null;
      this.splitsFired = Object.create(null);
      this.startFrame = 0;
      this.currentFrame = 0;
      return;
    }

    if (desired === "ARMED") {
      // Either booting into BTT or recovering from FINISHED for a retry.
      this.outcome = null;
      this.splitsFired = Object.create(null);
      this.startFrame = typeof tf === "number" ? tf : 0;
      return;
    }

    if (desired === "RUNNING") {
      // Capture startFrame only on a true ARMED→RUNNING (or IDLE→RUNNING when
      // attaching mid-run). Don't re-capture if some prior transient bumped
      // us out of RUNNING and back.
      if (prev !== "RUNNING") {
        this.startFrame = typeof tf === "number" ? tf : 0;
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
    const elapsed = Math.max(0, this.currentFrame - this.startFrame);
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
      stageId: this._stageId(),
      currentFrame: this.currentFrame,
      startFrame: this.startFrame,
      elapsedFrames: Math.max(0, this.currentFrame - this.startFrame),
      splitsFired: { ...this.splitsFired },
      profileId: this.profile ? this.profile.id : null,
    };
  }
}

window.Engine_ = { Engine };
