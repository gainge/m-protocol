"use strict";

// m-protocol — a tiny browser client for the m-protocol daemon.
//
// Drop-in: <script src="m-protocol.js"></script>. No bundler, no exports.
// Exposes MProtocol on window.
//
// Owns the WebSocket lifecycle, the path → value cache, the /lookups.json
// fetch, snapshot/detach reset semantics, and auto-reconnect. Surfaces
// lifecycle frames as events ("welcome", "attach", "detach", "snapshot",
// "delta", "lagged", "error") and per-path subscriptions via onPath().
//
// Malformed subscribe patterns (e.g. an unsupported mid-string wildcard) are
// reported by the daemon in the welcome frame; the client exposes them on
// client.subscriptionWarnings and console.warns each so the misuse is visible
// without any handler wiring.
//
// Two value-state distinctions external authors must understand:
//
//   undefined — the path has not been observed yet. Either it isn't covered
//               by the current subscription, or the daemon hasn't read it
//               yet, or no Dolphin is attached.
//   null      — the daemon HAS read this path, but its owning pointer is
//               currently invalid (e.g. between matches, on the CSS, entity
//               GObj torn down). Only pointer-chased paths (player.N.entity.*,
//               slippi.*) can emit null. The path may resume emitting typed
//               values once the pointer becomes valid again.
//
// client.get(path) returns the cached value (may be null). client.has(path)
// returns true if the path has ever been observed (including null).

(function (global) {
  const PROTOCOL_VERSION = "1";
  const DEFAULT_WS_URL = "ws://127.0.0.1:43501/ws";
  const DEFAULT_LOOKUPS_URL = "http://127.0.0.1:43501/lookups.json";
  const DEFAULT_RECONNECT_DELAY_MS = 1500;

  const LIFECYCLE_EVENTS = new Set([
    "welcome",
    "attach",
    "detach",
    "snapshot",
    "delta",
    "lagged",
    "error",
  ]);

  // Compiled subscription pattern. Same grammar as internal/proto/filter.go:
  // "*" or "" → match all; "prefix.*" → prefix match (including the dot);
  // anything else → exact match.
  function compilePattern(p) {
    if (p === "" || p === "*") return { kind: "all" };
    if (p.endsWith(".*")) return { kind: "prefix", prefix: p.slice(0, -1) };
    return { kind: "exact", path: p };
  }

  function patternMatches(pat, path) {
    switch (pat.kind) {
      case "all":
        return true;
      case "prefix":
        return path.startsWith(pat.prefix);
      case "exact":
        return path === pat.path;
    }
    return false;
  }

  class MProtocol {
    constructor(opts) {
      opts = opts || {};
      this.url = opts.url || DEFAULT_WS_URL;
      this.lookupsUrl = opts.lookupsUrl === undefined ? DEFAULT_LOOKUPS_URL : opts.lookupsUrl;
      this.subscribe = (opts.subscribe && opts.subscribe.slice()) || ["*"];
      this.protocol = opts.protocol || PROTOCOL_VERSION;
      this.reconnectDelayMs =
        opts.reconnect === null
          ? null
          : opts.reconnect && typeof opts.reconnect.delayMs === "number"
            ? opts.reconnect.delayMs
            : DEFAULT_RECONNECT_DELAY_MS;

      // Public read-only-ish state. Mutated by the library; external code
      // should read but not write.
      this.connected = false;
      this.attached = false;
      this.meta = { game: null, mapVersion: null, lookupsVersion: null };
      this.process = null; // {name, pid} after attach
      this.stats = { snapshots: 0, deltas: 0, lagged: 0 };
      this.lookups = null;

      // Daemon-reported notices about subscribe patterns that compiled to
      // something unintended (e.g. an unsupported mid-string wildcard like
      // "slippi.player.*.name"). Populated from the welcome frame; empty when
      // every pattern is well-formed. Also auto-logged via console.warn so the
      // misuse surfaces even if no one wires up an on("welcome") handler.
      this.subscriptionWarnings = [];

      // Path cache. Includes null entries for pointer-invalidated paths.
      this._values = Object.create(null);

      // Listeners keyed by event name, plus path listeners as a flat list.
      this._listeners = Object.create(null);
      this._pathListeners = []; // [{pattern, cb}]

      this._ws = null;
      this._reconnectTimer = null;
      this._userClosed = false;
    }

    // ---- event registration ----------------------------------------------

    on(event, cb) {
      if (!LIFECYCLE_EVENTS.has(event)) {
        throw new Error(`MProtocol.on: unknown event "${event}"`);
      }
      (this._listeners[event] || (this._listeners[event] = [])).push(cb);
      return this;
    }

    off(event, cb) {
      const list = this._listeners[event];
      if (!list) return this;
      const i = list.indexOf(cb);
      if (i >= 0) list.splice(i, 1);
      return this;
    }

    // Subscribe to value changes on a specific path or pattern. Same grammar
    // as the daemon's subscribe filter. The callback receives the NEW value,
    // the PREVIOUS value (undefined on first observation), and the full path.
    // Note this is a client-side filter — the daemon still streams whatever
    // the WS-level subscribe asks for. Use onPath() to fan out within an
    // already-subscribed namespace.
    onPath(pattern, cb) {
      this._pathListeners.push({ pattern: compilePattern(pattern), cb });
      return this;
    }

    // ---- cache access ----------------------------------------------------

    get(path) {
      return this._values[path];
    }

    has(path) {
      return path in this._values;
    }

    // Returns a shallow copy of the current cache (path → value). Includes
    // null entries.
    snapshot() {
      return Object.assign(Object.create(null), this._values);
    }

    // ---- connection control ----------------------------------------------

    async connect() {
      this._userClosed = false;
      // Lookups fetch is best-effort and one-shot — we await it before
      // opening the WS so client.lookups is populated by the time "welcome"
      // fires. Failure (daemon not up yet, sidecar disabled with -lookups -,
      // CORS in a hosted-page context) is non-fatal; client.lookups stays null.
      if (this.lookupsUrl && this.lookups === null) {
        try {
          const res = await fetch(this.lookupsUrl, { cache: "no-cache" });
          if (res.ok) this.lookups = await res.json();
        } catch (_) {
          /* keep this.lookups = null */
        }
      }
      this._openSocket();
      return this;
    }

    // Close the socket and stop auto-reconnect. After close(), call connect()
    // to start a new session.
    close() {
      this._userClosed = true;
      if (this._reconnectTimer !== null) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }
      if (this._ws) {
        try {
          this._ws.close();
        } catch (_) {}
      }
    }

    // Replace the WS-level subscribe set. Until the daemon supports an in-band
    // re-subscribe message, this closes and reopens the WS — values seen
    // before the reconnect remain cached on the new connection's snapshot.
    updateSubscribe(patterns) {
      this.subscribe = patterns.slice();
      if (this._ws) {
        try {
          this._ws.close();
        } catch (_) {}
      }
    }

    // ---- internals -------------------------------------------------------

    _openSocket() {
      let ws;
      try {
        ws = new WebSocket(this.url);
      } catch (e) {
        this._scheduleReconnect();
        this._emit("error", { code: 0, reason: String(e && e.message), cause: "construct" });
        return;
      }
      this._ws = ws;

      ws.addEventListener("open", () => {
        this.connected = true;
        ws.send(
          JSON.stringify({
            type: "hello",
            protocol: this.protocol,
            subscribe: this.subscribe,
          })
        );
      });

      ws.addEventListener("message", (e) => {
        let msg;
        try {
          msg = JSON.parse(e.data);
        } catch (_) {
          return;
        }
        this._handleMessage(msg);
      });

      ws.addEventListener("close", (e) => {
        const wasConnected = this.connected;
        this.connected = false;
        this.attached = false;
        this.process = null;
        if (this._ws === ws) this._ws = null;
        // Surface non-1000 closes (and protocol-rejection 1008 in particular)
        // as a synthetic error so consumers don't have to listen to raw close.
        if (wasConnected && e.code !== 1000 && e.code !== 1005) {
          this._emit("error", { code: e.code, reason: e.reason || "", cause: "close" });
        }
        this._scheduleReconnect();
      });

      ws.addEventListener("error", () => {
        // The 'error' DOM event carries no useful detail; we rely on 'close'
        // for the actual code/reason. Don't double-emit.
      });
    }

    _scheduleReconnect() {
      if (this._userClosed || this.reconnectDelayMs === null) return;
      if (this._reconnectTimer !== null) return;
      this._reconnectTimer = setTimeout(() => {
        this._reconnectTimer = null;
        this._openSocket();
      }, this.reconnectDelayMs);
    }

    _handleMessage(msg) {
      switch (msg.type) {
        case "welcome":
          this.meta.game = msg.game || null;
          this.meta.mapVersion = msg.mapVersion || null;
          this.meta.lookupsVersion = msg.lookupsVersion || null;
          this.subscriptionWarnings = msg.subscriptionWarnings || [];
          for (const w of this.subscriptionWarnings) {
            console.warn("MProtocol subscribe warning:", w);
          }
          this._emit("welcome", msg);
          return;

        case "attach":
          this.attached = true;
          this.process = { name: msg.process || null, pid: msg.pid || null };
          this._emit("attach", msg);
          return;

        case "detach":
          this.attached = false;
          this.process = null;
          // Drop the cache: a detach means the next attach is a new session
          // and stale paths from the previous one would be misleading. The
          // daemon will re-emit a snapshot on next attach anyway.
          this._resetCacheAndNotify();
          this._emit("detach", msg);
          return;

        case "snapshot":
          // Snapshot is authoritative for the subscribed namespace. Clear
          // first so paths from a previous session/subscription don't linger.
          this._resetCacheAndNotify();
          this._mergeValues(msg.values || {});
          this.stats.snapshots++;
          this._emit("snapshot", msg);
          return;

        case "delta":
          this._mergeValues(msg.values || {});
          this.stats.deltas++;
          this._emit("delta", msg);
          return;

        case "lagged":
          this.stats.lagged += msg.dropped || 0;
          this._emit("lagged", msg);
          return;
      }
      // Unknown message types are ignored — additive protocol changes (new
      // type constants) must remain non-breaking for existing consumers.
    }

    _mergeValues(values) {
      for (const path in values) {
        const next = values[path];
        const prev = this._values[path];
        this._values[path] = next; // store nulls verbatim
        if (prev === next) continue;
        this._firePathListeners(path, next, prev);
      }
    }

    // Drop all cached paths and notify path listeners that anything they were
    // watching has gone undefined. Used on snapshot (about to be repopulated)
    // and on detach.
    _resetCacheAndNotify() {
      const old = this._values;
      this._values = Object.create(null);
      for (const path in old) {
        this._firePathListeners(path, undefined, old[path]);
      }
    }

    _firePathListeners(path, next, prev) {
      for (const { pattern, cb } of this._pathListeners) {
        if (patternMatches(pattern, path)) {
          try {
            cb(next, prev, path);
          } catch (e) {
            // Don't let a single broken listener kill the message pump.
            // Consumers can listen to console.error in dev.
            console.error("MProtocol onPath listener threw:", e);
          }
        }
      }
    }

    _emit(event, payload) {
      const list = this._listeners[event];
      if (!list) return;
      for (const cb of list) {
        try {
          cb(payload);
        } catch (e) {
          console.error(`MProtocol on("${event}") listener threw:`, e);
        }
      }
    }
  }

  global.MProtocol = MProtocol;
})(typeof window !== "undefined" ? window : globalThis);
