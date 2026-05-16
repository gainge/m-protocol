// m-protocold milestone 3 spike: load embedded memory map, attach to
// Dolphin, run a diff engine at ~60Hz. First poll after attach emits a
// full snapshot (one line per field); subsequent ticks emit only the
// fields whose values changed. Empty ticks are silent. See docs/plan.md.
package main

import (
	"errors"
	"flag"
	"fmt"
	"log"
	"math"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/gainge/m-protocol/internal/engine"
	"github.com/gainge/m-protocol/internal/memmap"
	"github.com/gainge/m-protocol/internal/osmem"
)

const pollInterval = time.Second / 60

func main() {
	mapPath := flag.String("map", "",
		"path to memory map JSON file (default: embedded)")
	flag.Parse()

	log.SetFlags(log.Ltime)
	log.SetOutput(os.Stderr)

	m, source, err := loadMap(*mapPath)
	if err != nil {
		log.Fatalf("load map: %v", err)
	}
	direct := m.DirectFields()
	log.Printf("loaded map %s (%s): %d total fields, %d direct, %d pointer",
		m.GameID, source, len(m.Fields), len(direct), m.PointerFieldCount())

	ctx, stop := signalContext()
	defer stop()

	for {
		select {
		case <-ctx:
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
			if sleepOrDone(ctx, time.Second) {
				return
			}
			continue
		}

		log.Printf("attached: pid=%d base=0x%x", handle.PID(), handle.BaseAddress())
		eng := engine.New(handle, direct)
		runSession(ctx, handle, eng)
		_ = handle.Close()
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

// runSession polls until the handle is dead or shutdown is signaled.
// The first poll yields the full snapshot; subsequent polls yield only
// per-tick deltas.
func runSession(done <-chan struct{}, h osmem.Handle, eng *engine.Engine) {
	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()

	var (
		tick        uint64
		seenInitial bool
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

		if !seenInitial {
			// First successful read of *anything* draws the snapshot line.
			// Until we've actually read something, keep silent — the snapshot
			// would otherwise be partial during transient mid-attach errors.
			if len(changes) > 0 {
				printSnapshot(changes, len(errs))
				seenInitial = true
			} else if len(errs) > 0 && tick%60 == 0 {
				// Once a second while still waiting for a successful read.
				log.Printf("still no readable fields: %d errors (sample: %v)",
					len(errs), errs[0].Err)
			}
			continue
		}

		// Steady state. The first time a previously-failing field reads
		// successfully it shows up here with First=true (effectively a
		// late-arriving snapshot entry); subsequent updates are deltas.
		// Both are interesting, both print.
		for _, c := range changes {
			fmt.Printf("tick=%d %s=%s\n", tick, c.Field.Name, formatValue(c.Value))
		}
		if len(errs) > 0 && tick%60 == 0 {
			// One-line, once-a-second summary so persistent error storms
			// (e.g. emulator state transition) are visible without flooding.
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

func formatValue(v any) string {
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
