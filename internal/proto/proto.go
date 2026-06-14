// Package proto defines the m-protocol wire format and a WebSocket
// server that exposes engine output to local consumers.
package proto

// Version is the protocol version this binary speaks. Bump on any
// breaking change to the message shapes.
const Version = "1"

// Message is the single envelope for all m-protocol frames. Optional
// fields are omitted when zero so wire frames stay compact and the
// receiver can distinguish message types by Type alone.
//
// Values uses `any` because the wire schema is polymorphic — a path's
// type comes from the loaded memory map, not the message itself.
//
// A value of nil (marshaled as JSON null) signals a pointer-chased
// path whose owning pointer is currently invalid (e.g. the player
// entity has been torn down between matches). The path may resume
// emitting typed values once the pointer becomes valid again.
type Message struct {
	Type string `json:"type"`

	// Common to most server→client frames.
	Protocol       string `json:"protocol,omitempty"`
	Game           string `json:"game,omitempty"`
	MapVersion     string `json:"mapVersion,omitempty"`
	LookupsVersion string `json:"lookupsVersion,omitempty"`
	AssetsVersion  string `json:"assetsVersion,omitempty"`

	// Tick is the daemon's per-poll counter (~60Hz local). It is NOT the
	// in-game GC frame — for that, subscribe to `match.timer.frame`. This
	// field used to be named `frame`; renamed to disambiguate from the
	// memory-map `frame` path and from `match.timer.frame`.
	Tick uint64 `json:"tick,omitempty"`

	// hello (client→server)
	Subscribe []string `json:"subscribe,omitempty"`

	// welcome: per-connection notices about subscribe patterns that
	// compiled to something unintended (e.g. an unsupported mid-string
	// wildcard). Omitted when every pattern is well-formed.
	SubscriptionWarnings []string `json:"subscriptionWarnings,omitempty"`

	// snapshot, delta
	Values map[string]any `json:"values,omitempty"`

	// attach
	Process string `json:"process,omitempty"`
	PID     uint32 `json:"pid,omitempty"`

	// lagged
	Dropped uint64 `json:"dropped,omitempty"`
}

// Message type constants. Keep the list ≤ 10
const (
	TypeHello    = "hello"
	TypeWelcome  = "welcome"
	TypeSnapshot = "snapshot"
	TypeDelta    = "delta"
	TypeAttach   = "attach"
	TypeDetach   = "detach"
	TypeLagged   = "lagged"
)
