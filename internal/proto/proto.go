// Package proto defines the m-protocol wire format and a WebSocket
// server that exposes engine output to local consumers.
//
// Milestone 4 implements the minimum viable protocol:
//
//	→ client→server (once, immediately after connect)
//	  { "type": "hello", "protocol": "1", "subscribe": [...] }
//
//	← server→client
//	  { "type": "welcome", "protocol": "1", "game": "...", "mapVersion": "...", "lookupsVersion": "...", "frame": N }
//	  { "type": "snapshot", "frame": N, "values": { path: value, ... } }
//	  { "type": "delta",    "frame": N, "values": { path: newValue, ... } }
//	  { "type": "attach",   "process": "...", "pid": N }
//	  { "type": "detach" }
//
// `subscribe` in hello is accepted but ignored in milestone 4 — every
// connected client receives every path. Subscription filtering lands
// in milestone 5.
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
	Frame          uint64 `json:"frame,omitempty"`

	// hello (client→server)
	Subscribe []string `json:"subscribe,omitempty"`

	// snapshot, delta
	Values map[string]any `json:"values,omitempty"`

	// attach
	Process string `json:"process,omitempty"`
	PID     uint32 `json:"pid,omitempty"`

	// lagged
	Dropped uint64 `json:"dropped,omitempty"`
}

// Message type constants. Keep the list ≤ 10 per docs/plan.md.
const (
	TypeHello    = "hello"
	TypeWelcome  = "welcome"
	TypeSnapshot = "snapshot"
	TypeDelta    = "delta"
	TypeAttach   = "attach"
	TypeDetach   = "detach"
	TypeLagged   = "lagged"
)
