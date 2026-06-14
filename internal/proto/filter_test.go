package proto

import (
	"strings"
	"testing"
)

// TestFilterMatchAll locks the documented contract: a nil/empty
// subscribe list, "*", or "" all match every path.
func TestFilterMatchAll(t *testing.T) {
	cases := []struct {
		name     string
		patterns []string
	}{
		{"nil", nil},
		{"empty", []string{}},
		{"star", []string{"*"}},
		{"empty string", []string{""}},
		{"star plus extras", []string{"*", "match.paused"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := NewFilter(tc.patterns)
			if !f.matchAll {
				t.Fatalf("expected matchAll=true for %v", tc.patterns)
			}
			for _, p := range []string{"match.paused", "player.1.percent", "anything.at.all"} {
				if !f.Match(p) {
					t.Errorf("expected Match(%q)=true under %v", p, tc.patterns)
				}
			}
		})
	}
}

func TestFilterPrefix(t *testing.T) {
	f := NewFilter([]string{"player.1.*"})

	matches := []string{
		"player.1.percent",
		"player.1.entity.x",
		"player.1.", // edge: bare prefix dot is technically a prefix match
	}
	for _, p := range matches {
		if !f.Match(p) {
			t.Errorf("expected Match(%q)=true with prefix 'player.1.*'", p)
		}
	}

	nonMatches := []string{
		"player.1",        // missing trailing dot
		"player.10.thing", // 'player.1' is a prefix in bytes but not in path segments — but the filter checks raw prefix incl. the dot, so this should NOT match
		"player.2.percent",
		"match.paused",
	}
	// Note: "player.10.thing" — the stored prefix is "player.1." with the
	// trailing dot kept (filter.go:39), so "player.10.thing" does not
	// start with "player.1." (it starts with "player.10"). Confirm this
	// is what the implementation does.
	for _, p := range nonMatches {
		if f.Match(p) {
			t.Errorf("expected Match(%q)=false with prefix 'player.1.*'", p)
		}
	}
}

func TestFilterExact(t *testing.T) {
	f := NewFilter([]string{"match.paused"})
	if !f.Match("match.paused") {
		t.Fatalf("expected exact match for 'match.paused'")
	}
	for _, p := range []string{"match.pause", "match.paused.x", "player.1.percent"} {
		if f.Match(p) {
			t.Errorf("expected no match for %q under exact 'match.paused'", p)
		}
	}
}

// TestFilterMidStringWildcardIsExact pins the documented behavior:
// patterns with a wildcard in the middle (e.g. "player.*.percent") are
// silently treated as exact and never match anything. CLAUDE.md calls
// this out as "a known limitation, not a bug to fix without a real use
// case."
func TestFilterMidStringWildcardIsExact(t *testing.T) {
	f := NewFilter([]string{"player.*.percent"})

	// Should NOT match — silent exact behavior.
	for _, p := range []string{
		"player.1.percent",
		"player.2.percent",
		"player.anything.percent",
	} {
		if f.Match(p) {
			t.Errorf("expected mid-string wildcard 'player.*.percent' to NOT match %q (silent-exact contract)", p)
		}
	}

	// But the literal string IS an exact match — that's what "silent
	// exact" means.
	if !f.Match("player.*.percent") {
		t.Errorf("expected literal 'player.*.percent' to match itself as exact pattern")
	}
}

// A mid-string wildcard still can't match (see above), but it now
// produces a warning so the misuse isn't silent.
func TestFilterWarnsOnMidStringWildcard(t *testing.T) {
	f := NewFilter([]string{
		"match.paused",         // exact, fine — no warning
		"player.1.*",           // trailing wildcard, fine — no warning
		"*",                    // matchAll, fine — no warning
		"player.*.percent",     // mid-string '*' — warn
		"slippi.player.*.name", // mid-string '*' — warn
	})

	got := f.Warnings()
	if len(got) != 2 {
		t.Fatalf("expected 2 warnings for mid-string wildcards, got %d: %v", len(got), got)
	}
	for _, w := range got {
		if !strings.Contains(w, "player.*.percent") && !strings.Contains(w, "slippi.player.*.name") {
			t.Errorf("warning does not name the offending pattern: %q", w)
		}
	}
}

func TestFilterNoWarningsWhenWellFormed(t *testing.T) {
	f := NewFilter([]string{"match.paused", "player.1.*", "slippi.player.0.name"})
	if w := f.Warnings(); len(w) != 0 {
		t.Errorf("expected no warnings for well-formed patterns, got %v", w)
	}
}

func TestFilterApplyMatchAllReturnsDefensiveCopy(t *testing.T) {
	f := NewFilter(nil) // matchAll
	in := map[string]any{"a": 1, "b": 2}
	out := f.Apply(in)

	if len(out) != 2 || out["a"] != 1 || out["b"] != 2 {
		t.Fatalf("expected matchAll copy to equal input, got %+v", out)
	}

	// Mutate the returned map — input must remain untouched. This
	// matters because OnSnapshot iterates per-client over a shared
	// values map.
	out["a"] = 999
	delete(out, "b")
	if in["a"] != 1 || in["b"] != 2 {
		t.Fatalf("Apply must defensive-copy; original mutated to %+v", in)
	}
}

func TestFilterApplySubsetAndEmpty(t *testing.T) {
	f := NewFilter([]string{"player.1.*", "match.paused"})

	in := map[string]any{
		"match.paused":     false,
		"player.1.percent": 0,
		"player.2.percent": 0,
		"controller.1.btn": false,
	}
	out := f.Apply(in)

	if _, ok := out["match.paused"]; !ok {
		t.Errorf("expected match.paused in filtered output")
	}
	if _, ok := out["player.1.percent"]; !ok {
		t.Errorf("expected player.1.percent in filtered output")
	}
	if _, ok := out["player.2.percent"]; ok {
		t.Errorf("player.2.percent leaked past filter")
	}
	if _, ok := out["controller.1.btn"]; ok {
		t.Errorf("controller.1.btn leaked past filter")
	}

	// No-match case must return nil, not an empty map — callers use
	// nil to skip publishing empty deltas (filter.go:65, 82).
	empty := f.Apply(map[string]any{"unrelated.path": 1})
	if empty != nil {
		t.Errorf("expected nil for no-match Apply result, got %+v", empty)
	}
}
