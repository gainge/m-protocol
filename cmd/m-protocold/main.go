// Load embedded memory map, attach to Dolphin, run a 
// diff engine at ~60Hz, and broadcast snapshot/delta frames 
// over a local WebSocket to a single connected client. Stdout
// also continues to receive a debug-friendly stream of the same data.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"math"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/gainge/m-protocol/internal/assets"
	"github.com/gainge/m-protocol/internal/engine"
	"github.com/gainge/m-protocol/internal/lookups"
	"github.com/gainge/m-protocol/internal/memmap"
	"github.com/gainge/m-protocol/internal/osmem"
	"github.com/gainge/m-protocol/internal/proto"
)

const (
	pollInterval = time.Second / 60

	// staleRegionTicks is the number of consecutive polls where every
	// field errors before we treat the cached GC RAM base as stale and
	// force a re-attach. Dolphin emits brief bursts of ERROR_PARTIAL_COPY
	// at game boot/shutdown that we want to ride out; a persistent run
	// of all-errors instead signals the host-side mapping has shifted
	// underneath us (idle Dolphin → game start, or game stop without a
	// process exit). At ~60Hz this is roughly two seconds.
	staleRegionTicks = 120
)

func main() {
	mapPath := flag.String("map", "",
		"path to memory map JSON file (default: embedded)")
	lookupsPath := flag.String("lookups", "",
		"path to lookups sidecar JSON file (default: embedded; '-' disables)")
	assetsPath := flag.String("assets", "",
		"path to asset bundle dir (manifest.json + stocks/ + series/; default: embedded; '-' disables)")
	listenAddr := flag.String("listen", "127.0.0.1:43501",
		"address to bind the WebSocket server")
	disablePaths := flag.Bool("no-paths", false,
		"disable the /paths.json discovery catalog (it will return 503)")
	flag.Parse()

	log.SetFlags(log.Ltime)
	log.SetOutput(os.Stderr)

	m, source, err := loadMap(*mapPath)
	if err != nil {
		log.Fatalf("load map: %v", err)
	}
	log.Printf("loaded map %s v%s (%s): %d total fields, %d direct, %d pointer subtrees chased",
		m.GameID, m.Version, source, len(m.Fields), len(m.DirectFields()), m.PointerFieldCount())

	lk, lkSource := loadLookups(*lookupsPath)
	if lk != nil {
		log.Printf("loaded lookups v%s (%s)", lk.Version, lkSource)
	}

	as, asSource := loadAssets(*assetsPath)
	if as != nil {
		log.Printf("loaded assets v%s (%s)", as.Version(), asSource)
	}

	rootCtx, stop := signalContext()
	defer stop()

	// Wrap the signal channel as a context for the http server's lifecycle.
	srvCtx, srvCancel := context.WithCancel(context.Background())
	defer srvCancel()
	go func() {
		<-rootCtx
		srvCancel()
	}()

	server := proto.NewServer(*listenAddr, m.GameID, m.Version, log.Default())
	if lk != nil {
		server.SetLookups(lk.Bytes(), lk.Version)
	}
	if as != nil {
		server.SetAssets(as)
	}
	if *disablePaths {
		log.Printf("path catalog disabled by flag (-no-paths); /paths.json will return 503")
	} else if b, err := json.Marshal(m.BuildCatalog()); err != nil {
		log.Printf("warning: build path catalog: %v; /paths.json will return 503", err)
	} else {
		server.SetPaths(b)
		log.Printf("path catalog ready: %d paths (/paths.json)", len(m.Paths()))
	}
	go func() {
		if err := server.ListenAndServe(srvCtx); err != nil {
			log.Printf("ws server: %v", err)
		}
	}()

	for {
		select {
		case <-rootCtx:
			fmt.Fprintln(os.Stderr)
			log.Println("shutting down")
			return
		default:
		}

		handle, err := osmem.Attach()
		if err != nil {
			if errors.Is(err, osmem.ErrNotFound) {
				log.Println("waiting for Dolphin...")
			} else {
				log.Printf("attach failed: %v", err)
			}
			if sleepOrDone(rootCtx, time.Second) {
				return
			}
			continue
		}

		log.Printf("attached: pid=%d base=0x%x", handle.PID(), handle.BaseAddress())
		server.OnAttach(processNameOf(handle), handle.PID())

		eng := engine.New(handle, m)
		runSession(rootCtx, handle, eng, server)

		_ = handle.Close()
		server.OnDetach()
		log.Println("detached")
	}
}

func loadMap(path string) (*memmap.Map, string, error) {
	if path == "" {
		m, err := memmap.LoadDefault()
		return m, "embedded", err
	}
	m, err := memmap.Load(path)
	return m, path, err
}

// loadLookups returns the sidecar lookups document. If path is empty,
// the embedded default is used. The literal "-" disables the sidecar so
// the daemon does not serve /lookups.json. On a load error the daemon
// logs a warning and continues without lookups — the sidecar is
// enrichment, not core protocol.
func loadLookups(path string) (*lookups.Lookups, string) {
	if path == "-" {
		log.Printf("lookups disabled by flag (-lookups -); /lookups.json will return 503")
		return nil, ""
	}
	if path == "" {
		lk, err := lookups.LoadDefault()
		if err != nil {
			log.Printf("warning: load embedded lookups: %v", err)
			return nil, ""
		}
		return lk, "embedded"
	}
	lk, err := lookups.Load(path)
	if err != nil {
		log.Printf("warning: load lookups %s: %v; /lookups.json will return 503", path, err)
		return nil, ""
	}
	return lk, path
}

// loadAssets returns the base-art bundle backing /assets/*. Empty path uses
// the embedded default; "-" disables the endpoints; a path is a bundle dir
// (manifest.json + stocks/ + series/). On error the daemon logs and continues
// without art — it is enrichment, not core protocol.
func loadAssets(path string) (*assets.Assets, string) {
	if path == "-" {
		log.Printf("assets disabled by flag (-assets -); /assets/* will return 503")
		return nil, ""
	}
	if path == "" {
		as, err := assets.LoadDefault()
		if err != nil {
			log.Printf("warning: load embedded assets: %v; /assets/* will return 503", err)
			return nil, ""
		}
		return as, "embedded"
	}
	as, err := assets.Load(path)
	if err != nil {
		log.Printf("warning: load assets %s: %v; /assets/* will return 503", path, err)
		return nil, ""
	}
	return as, path
}

// processNameOf returns a display string for the attached emulator.
// osmem doesn't surface the process name yet, so this is currently a hardcoded "Dolphin"
func processNameOf(_ osmem.Handle) string {
	return "Dolphin"
}

// runSession polls the engine at ~60Hz and forwards results to both
// stdout (for local debugging) and the WS server (for connected
// consumers). The first successful poll after attach is treated as a
// full snapshot; subsequent polls produce only per-tick deltas.
func runSession(done <-chan struct{}, h osmem.Handle, eng *engine.Engine, server *proto.Server) {
	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()

	var (
		tick               uint64
		seenInitial        bool
		consecutiveBadTicks int
	)
	for {
		select {
		case <-done:
			return
		case <-ticker.C:
		}
		if !h.Alive() {
			return
		}
		tick++

		changes := eng.Poll()
		errs := eng.Errors()

		// A tick is "bad" when every field errored. Persistent runs of
		// these mean the cached GC RAM base no longer points at a live
		// region — bail out and let the outer loop re-Attach.
		if len(changes) == 0 && len(errs) > 0 {
			consecutiveBadTicks++
		} else {
			consecutiveBadTicks = 0
		}
		if consecutiveBadTicks >= staleRegionTicks {
			sample := "(none)"
			if len(errs) > 0 {
				sample = fmt.Sprintf("%v", errs[0].Err)
			}
			log.Printf("tick=%d cached region appears stale (%d consecutive all-error polls, sample: %s); re-attaching",
				tick, consecutiveBadTicks, sample)
			return
		}

		if !seenInitial {
			if len(changes) > 0 {
				printSnapshot(changes, len(errs))
				server.OnSnapshot(tick, valuesOf(changes))
				seenInitial = true
			} else if len(errs) > 0 && tick%60 == 0 {
				log.Printf("still no readable fields: %d errors (sample: %v)",
					len(errs), errs[0].Err)
			}
			continue
		}

		// Steady state.
		if len(changes) > 0 {
			for _, c := range changes {
				fmt.Printf("tick=%d %s=%s\n", tick, c.Field.Name, formatValue(c.Value))
			}
			server.OnDelta(tick, valuesOf(changes))
		}
		if len(errs) > 0 && tick%60 == 0 {
			log.Printf("tick=%d read errors: %d (sample: %v)", tick, len(errs), errs[0].Err)
		}
	}
}

func printSnapshot(changes []engine.Change, errCount int) {
	log.Printf("snapshot: %d fields readable, %d errored", len(changes), errCount)
	for _, c := range changes {
		fmt.Printf("snapshot %s=%s\n", c.Field.Name, formatValue(c.Value))
	}
	log.Println("snapshot complete")
}

func valuesOf(changes []engine.Change) map[string]any {
	out := make(map[string]any, len(changes))
	for _, c := range changes {
		out[c.Field.Name] = c.Value
	}
	return out
}

func formatValue(v any) string {
	if v == nil {
		return "null"
	}
	switch x := v.(type) {
	case bool:
		return fmt.Sprintf("%t", x)
	case float32:
		if math.IsNaN(float64(x)) || math.IsInf(float64(x), 0) {
			return fmt.Sprintf("%g", x)
		}
		return fmt.Sprintf("%.3f", x)
	default:
		return fmt.Sprintf("%v", x)
	}
}

func signalContext() (<-chan struct{}, func()) {
	done := make(chan struct{})
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	var stopped bool
	go func() {
		<-sig
		close(done)
	}()
	stop := func() {
		signal.Stop(sig)
		if !stopped {
			stopped = true
			select {
			case <-done:
			default:
				close(done)
			}
		}
	}
	return done, stop
}

func sleepOrDone(done <-chan struct{}, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-done:
		return true
	case <-t.C:
		return false
	}
}
