# m-protocol

A single-binary local daemon that attaches to a running Dolphin emulator, reads Super Smash Bros. Melee game memory, and exposes that state in real time over a stable WebSocket protocol on `127.0.0.1`. Consumer web apps subscribe over WebSocket and receive a delta-encoded stream of typed values at named paths.

## Requirements

- **Go ≥ 1.18.** This is a floor, not an exact pin: `go.mod` declares `go 1.18`, and the dependency `golang.org/x/sys` is held at `v0.15.0` because `v0.16+` requires Go 1.25. A newer Go toolchain builds fine; don't bump `x/sys` past `v0.15.0` unless you also raise the Go floor. No CGO — the build is pure Go (`CGO_ENABLED=0`), so no C compiler is needed.
- **`make`** and a POSIX shell with coreutils (`cp`, `mkdir`, `rm`) — the `make gen` asset target copies the PNG trees into the embed bundle.
- Go module dependencies are fetched on first build, so network access is needed once

**Runtime target:**

- **Windows (amd64)** is the primary, shipped target — the daemon attaches to Dolphin and reads GameCube memory via Win32 `ReadProcessMemory`.
- A running **Dolphin emulator** playing **Super Smash Bros. Melee NTSC 1.02 (`GALE01`)**, including Slippi builds. The daemon discovers and attaches to the Dolphin process automatically.
- The daemon binds `127.0.0.1:43501` by default (override with `-listen`); that port must be free.

## Build

```sh
make windows           # → bin/m-protocold.exe (windows/amd64)
```

`make windows` regenerates the embedded memory map, lookups, and asset bundle from the canonical sources before building. To regenerate without rebuilding the binary:

```sh
make gen               # YAML → JSON for map + lookups, and the embedded asset bundle
```

The canonical sources are `maps/GALE01-02.yaml` (memory map), `maps/GALE01-02.lookups.yaml` (decode tables), and `maps/GALE01-02.assets.yaml` + the repo-root `assets/{stocks,series}/` PNG trees. Edit those; the generator (`tools/mapgen/`) produces the JSON and manifest consumed by `//go:embed` and the `-map` / `-lookups` / `-assets` flags. The generated outputs are gitignored — you must `make gen` once on a fresh checkout before any `go build`.

## Run

On Windows:

```
bin\m-protocold.exe                       # uses embedded map + lookups + assets, listens on 127.0.0.1:43501
bin\m-protocold.exe -listen 127.0.0.1:9000
bin\m-protocold.exe -map maps\custom.json
bin\m-protocold.exe -lookups -            # disable /lookups.json (503)
bin\m-protocold.exe -assets -             # disable /assets/* (503)
bin\m-protocold.exe -no-paths             # disable /paths.json (503)
```

Stdout streams a debug-friendly snapshot-then-delta feed of all readable paths; the WS server simultaneously serves any connected consumers. Alongside `/ws`, the same listener serves static reference data over HTTP: `/paths.json` (the discovery catalog — every subscribable path with its type, nullability, and description), `/lookups.json` (decode tables), `/assets/manifest.json` (the art index), and `/assets/stock/<char>/<skin>` + `/assets/series/<char>` (character art addressed by the raw ids the protocol emits; the daemon resolves the fallback chain and reports the file served via `X-Asset-Resolved`).

## Consume

Open pages directly from disk (`file://` works):

- `web/index.html` — reference consumer. Subscribes to `match.*`, `player.1.*`, `player.2.*`, `stage.*`. Renders a stage canvas with player dots (sized to live blast-zone bounds when available), character names resolved through `/lookups.json`, the match timer and pause state, and a live event log.
- `web/test.html` — dev console. Configurable subscription field, per-tab snapshot/delta/lagged counters, raw message log. Open multiple tabs at once to verify multi-client + filter behavior.
- `web/docs.html` — self-serve reference. Fetches `/paths.json` to render a searchable table of every subscribable path (type, nullability, description, cross-referenced lookups table) plus a protocol-usage guide. Click a path to copy it; shift-click to copy its `prefix.*` pattern.

### Using the client library

`web/m-protocol.js` is a drop-in browser client that owns the WebSocket lifecycle, the path→value cache, the `/lookups.json` fetch, snapshot/detach reset semantics, and auto-reconnect. New consumers should build on it rather than re-implementing the wire dispatch by hand:

```html
<script src="m-protocol.js"></script>
<script>
  const client = new MProtocol({ subscribe: ["match.*", "player.1.*"] });
  client.on("welcome", (m) => console.log("connected:", m.game));
  client.on("delta", () => render());
  client.onPath("match.paused", (v) => console.log("paused →", v));
  client.connect();

  function render() {
    document.getElementById("frame").textContent = client.get("match.timer.frame") ?? "—";
  }
</script>
```

Key APIs:

- `client.on(event, cb)` — lifecycle events: `welcome`, `attach`, `detach`, `snapshot`, `delta`, `lagged`, `error`.
- `client.onPath(pattern, cb)` — value-changed callbacks. Same `*` / `prefix.*` / exact grammar as the WS subscribe filter.
- `client.get(path)` — current cached value (may be `null`; see the protocol section).
- `client.has(path)` — `true` if the path has ever been observed, even as `null`.
- `client.lookups` — parsed `/lookups.json`, populated before `welcome` fires.
- `client.subscriptionWarnings` — daemon notices about malformed subscribe patterns (e.g. an unsupported mid-string wildcard), populated from `welcome`. Each is also `console.warn`'d automatically, so a bad pattern shows up in the devtools console without any handler wiring.

`web/index.html` is the canonical example of using the library; copy it as a starting point for a new consumer.

## Example Consumers

### controller-viewer

Port of basic [m-overlay](https://github.com/bkacjios/m-overlay/) functionality. Displays real-time information on connected gamecube controller inputs. Compatible with live input and slippi playback

![Screenshot of controller viewer app](https://i.imgur.com/zOPs5m5.png "controller viewer")

### btt-splits

Port of basic [m-target](https://github.com/bkacjios/m-target/) functionality. Logs splits of break the targets runs and supports custom split profiles with nuanced trigger logic (e.g. character position, action state)

![Screenshot of btt splits app](https://i.imgur.com/856qIeY.png "btt splits")

### input-history

Scrolling frame-by-frame input feed during break the targets runs. Supports live feed, input review during pause, and viewing past stored runs. Displays basic controller button state and analog stick information, alongside sampled action states and key run events.

![Screenshot of input history app](https://i.imgur.com/rIQZu3w.png "input history")

## Protocol

Client → server, once after connect:

```json
{ "type": "hello", "protocol": "1", "subscribe": ["match.*", "player.1.*"] }
```

`subscribe` accepts `"*"`, exact paths, and `prefix.*` patterns. Empty array means "everything". A `*` used anywhere but as a trailing `.*` (e.g. `slippi.player.*.name`) is unsupported and won't match; the daemon flags it in the `welcome` frame's `subscriptionWarnings`.

Server → client:

```json
{ "type": "welcome", "protocol": "1", "game": "GALE01-02", "mapVersion": "2026-05-15", "lookupsVersion": "2026-05-15", "assetsVersion": "2026-06-14", "tick": 0 }
{ "type": "attach",  "process": "Dolphin", "pid": 1234 }
{ "type": "snapshot","tick": N, "values": { "match.paused": false, "player.1.character": 2, "player.1.entity.action_state": null, ... } }
{ "type": "delta",   "tick": N, "values": { "player.1.position_x": 12.345 } }
{ "type": "lagged",  "dropped": 8 }
{ "type": "detach" }
```

`tick` is the daemon's per-poll counter (~60Hz local). It is **not** the in-game GC frame — for that, subscribe to `match.timer.frame`.

### Null values mean "pointer currently invalid"

A `null` inside a `snapshot` or `delta` `values` map signals that the path is pointer-chased and its owning pointer is presently invalid (e.g. between matches, on the character-select screen, when an entity GObj has been torn down). The path may resume emitting typed values once the pointer becomes valid again. Consumers must treat `T | null` as the value type for these path families:

- `player.N.entity.*` — chased through the per-port entity pointer
- `slippi.*` — chased through the Slippi static pointer

Direct-read paths (`controller.N.*`, `match.*`, `player.N.character`, `player.N.position_x`, etc.) never emit `null` — they are read from absolute addresses every poll and have no pointer to invalidate.

`null` is distinct from `undefined`: `undefined` means the path has not been observed yet (e.g. it isn't covered by your subscription, or the daemon hasn't read it yet); `null` means the daemon has read it and the pointer is currently invalid. Late-joining clients receive the `null` in their initial `snapshot` if the pointer happens to be invalid at connect time.

The daemon is read-only — `WriteProcessMemory` is not exposed over the wire.

## Layout

```
cmd/m-protocold/   entrypoint
internal/osmem/    OS-specific process attach + ReadProcessMemory (Windows only so far)
internal/memmap/   JSON memory-map loader + embedded default
internal/lookups/  decode-table sidecar loader + embedded default
internal/assets/   base-art server (id → embedded PNG) + embedded default
internal/engine/   diff engine: per-poll change detection
internal/proto/    wire types + multi-client WS broadcaster + subscription filter + HTTP endpoints
maps/              canonical YAML map + lookups + asset index (committed); generated JSON is gitignored
assets/            canonical base-art PNGs (stocks/ + series/), embedded at build time
tools/mapgen/      Go YAML → JSON generator (map | lookups | assets)
web/               reference consumers + dev console
```
