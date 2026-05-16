package proto

import "strings"

// Filter is a compiled set of subscription patterns evaluated against
// memory-map paths like "match.paused" or "player.1.position_x".
//
// Supported pattern forms (kept intentionally small for milestone 5):
//
//   - "*"             matches every path
//   - "match.*"       matches anything starting with "match."
//   - "player.1.*"    nested prefix match
//   - "exact.path"    exact match
//
// An empty pattern list also matches everything — a client that sends
// {"subscribe": []} is treated as "send me everything". A pattern of
// the form "x.*.y" (wildcard in the middle) is currently treated as
// exact and will never match anything; revisit if a real use case
// shows up.
type Filter struct {
	matchAll bool
	exact    map[string]struct{}
	prefixes []string // each entry ends with "."
}

// NewFilter compiles the patterns. Unknown / unsupported forms are
// silently treated as exact matches.
func NewFilter(patterns []string) *Filter {
	f := &Filter{exact: make(map[string]struct{})}
	if len(patterns) == 0 {
		f.matchAll = true
		return f
	}
	for _, p := range patterns {
		switch {
		case p == "" || p == "*":
			f.matchAll = true
		case strings.HasSuffix(p, ".*"):
			f.prefixes = append(f.prefixes, p[:len(p)-1]) // keep the trailing dot
		default:
			f.exact[p] = struct{}{}
		}
	}
	return f
}

// Match reports whether the given path is covered by the filter.
func (f *Filter) Match(path string) bool {
	if f.matchAll {
		return true
	}
	if _, ok := f.exact[path]; ok {
		return true
	}
	for _, pre := range f.prefixes {
		if strings.HasPrefix(path, pre) {
			return true
		}
	}
	return false
}

// Apply returns the subset of values whose keys match the filter.
// Returns nil when no values match — callers can use that to skip
// publishing an empty delta.
func (f *Filter) Apply(values map[string]any) map[string]any {
	if f.matchAll {
		// Defensive copy: callers mutate the cache; we hand a snapshot
		// to each client so an in-flight write doesn't race a cache
		// update.
		out := make(map[string]any, len(values))
		for k, v := range values {
			out[k] = v
		}
		return out
	}
	var out map[string]any
	for k, v := range values {
		if !f.Match(k) {
			continue
		}
		if out == nil {
			out = make(map[string]any)
		}
		out[k] = v
	}
	return out
}
