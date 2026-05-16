// m-protocold milestone 2 spike: load a JSON memory map at startup, attach
// to Dolphin, poll at ~60Hz. On each fresh attach print a one-shot snapshot
// of every direct (non-pointer) field; per-tick continue printing the five
// milestone-1 anchor values so the existing eyeball-verification flow keeps
// working. See docs/plan.md.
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

	"github.com/gainge/m-protocol/internal/memmap"
	"github.com/gainge/m-protocol/internal/osmem"
)

// Anchor fields kept from milestone 1 for ongoing eyeball verification.
// These are paths the loaded map is expected to contain.
var anchorPaths = []string{
	"menu.major",
	"match.paused",
	"match.timer.frame",
	"player.1.character",
	"player.1.position_x",
}

const pollInterval = time.Second / 60

func main() {
	mapPath := flag.String("map", "",
		"path to memory map JSON file (default: embedded)")
	flag.Parse()

	log.SetFlags(log.Ltime)
	log.SetOutput(os.Stderr)

	var (
		m      *memmap.Map
		source string
		err    error
	)
	if *mapPath == "" {
		m, err = memmap.LoadDefault()
		source = "embedded"
	} else {
		m, err = memmap.Load(*mapPath)
		source = *mapPath
	}
	if err != nil {
		log.Fatalf("load map: %v", err)
	}
	direct := m.DirectFields()
	log.Printf("loaded map %s (%s): %d total fields, %d direct, %d pointer",
		m.GameID, source, len(m.Fields), len(direct), m.PointerFieldCount())

	anchors, missing := resolveAnchors(m, anchorPaths)
	if len(missing) > 0 {
		log.Printf("warning: anchor paths missing from map: %v", missing)
	}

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
		printSnapshot(handle, direct)
		runPollLoop(ctx, handle, anchors)
		_ = handle.Close()
		log.Println("detached")
	}
}

// printSnapshot reads every direct field once and prints `path=value` lines.
// A field that fails to read is logged but does not abort the snapshot —
// e.g. addresses inside match-only regions are nonsense until a game starts.
func printSnapshot(h osmem.Handle, fields []memmap.Field) {
	log.Printf("snapshot: %d fields", len(fields))
	for _, f := range fields {
		raw, err := h.ReadBytes(f.Address, f.Type.Size())
		if err != nil {
			log.Printf("  %s @ 0x%08x: %v", f.Name, f.Address, err)
			continue
		}
		v, err := f.Type.Decode(raw)
		if err != nil {
			log.Printf("  %s: decode: %v", f.Name, err)
			continue
		}
		fmt.Printf("%s=%s\n", f.Name, formatValue(v))
	}
	log.Println("snapshot complete")
}

func runPollLoop(done <-chan struct{}, h osmem.Handle, anchors []memmap.Field) {
	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()

	var tick uint64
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
		parts := make([]string, 0, len(anchors)+1)
		parts = append(parts, fmt.Sprintf("tick=%d", tick))
		failed := false
		for _, f := range anchors {
			raw, err := h.ReadBytes(f.Address, f.Type.Size())
			if err != nil {
				// One read miss aborts this tick; loop continues. Matches
				// milestone 1 behavior — transient mid-frame unmaps are
				// noisy but harmless.
				log.Printf("read error: %v", err)
				failed = true
				break
			}
			v, err := f.Type.Decode(raw)
			if err != nil {
				log.Printf("decode error: %v", err)
				failed = true
				break
			}
			parts = append(parts, fmt.Sprintf("%s=%s", f.Name, formatValue(v)))
		}
		if !failed {
			fmt.Println(joinSpace(parts))
		}
	}
}

func formatValue(v any) string {
	switch x := v.(type) {
	case bool:
		return fmt.Sprintf("%t", x)
	case float32:
		// Avoid scientific notation for typical Melee coordinate ranges.
		if math.IsNaN(float64(x)) || math.IsInf(float64(x), 0) {
			return fmt.Sprintf("%g", x)
		}
		return fmt.Sprintf("%.3f", x)
	default:
		return fmt.Sprintf("%v", x)
	}
}

func resolveAnchors(m *memmap.Map, paths []string) (found []memmap.Field, missing []string) {
	by := make(map[string]memmap.Field, len(m.Fields))
	for _, f := range m.Fields {
		by[f.Name] = f
	}
	for _, p := range paths {
		if f, ok := by[p]; ok && f.Type != memmap.KindPointer {
			found = append(found, f)
		} else {
			missing = append(missing, p)
		}
	}
	return
}

func joinSpace(parts []string) string {
	if len(parts) == 0 {
		return ""
	}
	out := parts[0]
	for _, p := range parts[1:] {
		out += " " + p
	}
	return out
}

// signalContext returns a channel that's closed on SIGINT/SIGTERM and
// a cancel func that closes it explicitly.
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

// sleepOrDone sleeps for d, returning true if shutdown was signaled.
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

