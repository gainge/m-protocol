// Package engine reads memory-mapped fields on each poll, caches their
// raw bytes, and reports the subset that changed since the previous
// poll. It is the bridge between osmem (raw process reads) and the
// future WS protocol's snapshot/delta semantics.
//
// Milestone 3 scope: direct (non-pointer) fields only. Pointer chasing
// lands when the protocol layer demands it.
package engine

import (
	"bytes"

	"github.com/gainge/m-protocol/internal/memmap"
	"github.com/gainge/m-protocol/internal/osmem"
)

// Change reports a single field whose value has been observed.
//
// First is true the first time the engine successfully reads this
// field — on the initial poll after attach, every successful read is
// First=true. After that, only fields whose raw bytes differ from
// their cached value produce a Change.
//
// On a failed read this poll, the engine produces no Change for that
// field; the cached value is left intact so the next successful read
// is compared against the last good state.
type Change struct {
	Field memmap.Field
	Value any // decoded current value
	Prev  any // decoded previous value; nil when First
	First bool
}

// FieldError records a per-field read or decode failure during a poll.
type FieldError struct {
	Field memmap.Field
	Err   error
}

// Engine holds per-field caches and tracks polling state for one
// attached emulator session. Construct a fresh Engine on each new
// attach so the cache starts empty.
type Engine struct {
	handle osmem.Handle
	fields []memmap.Field
	cache  map[string]entry
	errs   []FieldError
}

type entry struct {
	raw     []byte
	decoded any
}

// New returns an engine that reads the given fields from h. Only
// direct (primitive) fields should be passed — pointer fields are a
// no-op until pointer chasing lands.
func New(h osmem.Handle, fields []memmap.Field) *Engine {
	return &Engine{
		handle: h,
		fields: fields,
		cache:  make(map[string]entry, len(fields)),
	}
}

// Poll reads every field once and returns the set of Changes since the
// previous Poll. The first call returns every field that read
// successfully (First=true), which the caller can present as a
// snapshot.
func (e *Engine) Poll() []Change {
	changes := make([]Change, 0, 8)
	e.errs = e.errs[:0]

	for _, f := range e.fields {
		size := f.Type.Size()
		if size == 0 {
			continue // pointer or unknown kind — milestone 3 skips
		}
		raw, err := e.handle.ReadBytes(f.Address, size)
		if err != nil {
			e.errs = append(e.errs, FieldError{Field: f, Err: err})
			continue
		}
		prev, hadPrev := e.cache[f.Name]
		if hadPrev && bytes.Equal(prev.raw, raw) {
			continue // unchanged
		}
		decoded, err := f.Type.Decode(raw)
		if err != nil {
			e.errs = append(e.errs, FieldError{Field: f, Err: err})
			continue
		}
		ch := Change{Field: f, Value: decoded, First: !hadPrev}
		if hadPrev {
			ch.Prev = prev.decoded
		}
		changes = append(changes, ch)
		e.cache[f.Name] = entry{raw: raw, decoded: decoded}
	}
	return changes
}

// Errors returns the per-field failures from the most recent Poll.
// The slice is reused across calls; copy it if you need to retain it
// past the next Poll.
func (e *Engine) Errors() []FieldError {
	return e.errs
}
