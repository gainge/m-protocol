// Package engine reads memory-mapped fields on each poll, caches their
// raw bytes, and reports the subset that changed since the previous
// poll. It is the bridge between osmem (raw process reads) and the
// WS protocol's snapshot/delta semantics.
//
// Pointer-chased fields are emitted at their joined dotted path (parent
// pointer's name + sub-field's leaf name, skipping empty components so
// unnamed intermediate pointers act as passthroughs). When a pointer
// reads as invalid (0 or out of GC RAM), every previously-emitted child
// path under that subtree is emitted once with a nil Value and dropped
// from the cache; polling resumes when the pointer becomes valid again.
package engine

import (
	"bytes"
	"encoding/binary"

	"github.com/gainge/m-protocol/internal/memmap"
	"github.com/gainge/m-protocol/internal/osmem"
)

// Change reports a single field whose value has been observed.
//
// First is true the first time the engine successfully reads this
// field — on the initial poll after attach, every successful read is
// First=true. After that, only fields whose value differs from the
// cached value produce a Change.
//
// On a failed read this poll, the engine produces no Change for that
// field; the cached value is left intact so the next successful read
// is compared against the last good state.
//
// A Change with Value == nil signals a pointer-chased path whose
// owning pointer just became invalid. Prev carries the last decoded
// value so consumers can detect the transition.
type Change struct {
	Field memmap.Field
	Value any // decoded current value; nil = pointer-invalidated path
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
	handle   osmem.Handle
	direct   []memmap.Field
	pointers []*pointerNode
	cache    map[string]entry
	errs     []FieldError
}

type entry struct {
	raw     []byte
	decoded any
}

// pointerNode mirrors one pointer field's chasing state. The tree is
// built once at construction so per-poll work is allocation-free.
type pointerNode struct {
	field      memmap.Field // the pointer field this node represents
	prefix     string       // joined path prefix for paths emitted from this subtree
	primitives []primField  // direct sub-fields under this pointer's target
	children   []*pointerNode
	childOff   []uint32 // offset of each child pointer within this subtree's bulk buffer
	bulkOff    uint32   // smallest offset across primitives + child pointers
	bulkLen    int      // span length (max(offset+size) - bulkOff)
	valid      bool
	lastPtr    uint32
	emitted    map[string]struct{} // primitive paths under this node that have ever emitted
}

type primField struct {
	field memmap.Field
	path  string
}

// New returns an engine that polls the given map from h. Direct fields
// are read each tick at their absolute address; pointer fields are
// chased recursively.
func New(h osmem.Handle, m *memmap.Map) *Engine {
	direct := m.DirectFields()
	e := &Engine{
		handle: h,
		direct: direct,
		cache:  make(map[string]entry, len(direct)),
	}
	for _, f := range m.PointerFields() {
		if node := buildPointerNode(f, ""); node != nil {
			e.pointers = append(e.pointers, node)
		}
	}
	return e
}

// joinPath glues a parent prefix to a leaf name with a dot, treating an
// empty component as a passthrough (so the unnamed inner pointer under
// "slippi" yields "slippi.connection_state" rather than "slippi..connection_state").
func joinPath(prefix, name string) string {
	switch {
	case prefix == "":
		return name
	case name == "":
		return prefix
	default:
		return prefix + "." + name
	}
}

// buildPointerNode walks the map's nested Struct slice and produces a
// pointerNode tree. Returns nil for a pointer with no readable
// children, so we don't waste a syscall on empty bulk reads.
func buildPointerNode(f memmap.Field, parentPrefix string) *pointerNode {
	node := &pointerNode{
		field:   f,
		prefix:  joinPath(parentPrefix, f.Name),
		emitted: make(map[string]struct{}),
	}
	var lo uint32 = ^uint32(0)
	var hi uint32
	hasField := false
	for _, sub := range f.Struct {
		size := sub.Type.Size()
		if sub.Type == memmap.KindPointer {
			child := buildPointerNode(sub, node.prefix)
			if child == nil {
				continue
			}
			node.children = append(node.children, child)
			node.childOff = append(node.childOff, sub.Offset)
			size = 4 // the pointer word itself contributes 4 bytes to the bulk span
		} else if size == 0 {
			continue // unknown kind — skip silently
		} else {
			full := sub
			full.Name = joinPath(node.prefix, sub.Name)
			node.primitives = append(node.primitives, primField{
				field: full,
				path:  full.Name,
			})
		}
		if sub.Offset < lo {
			lo = sub.Offset
		}
		if end := sub.Offset + uint32(size); end > hi {
			hi = end
		}
		hasField = true
	}
	if !hasField {
		return nil
	}
	node.bulkOff = lo
	node.bulkLen = int(hi - lo)
	return node
}

// Poll reads every field once and returns the set of Changes since the
// previous Poll. The first call after attach returns every successfully
// read field (First=true), which the caller can present as a snapshot.
func (e *Engine) Poll() []Change {
	changes := make([]Change, 0, 8)
	e.errs = e.errs[:0]

	for _, f := range e.direct {
		size := f.Type.Size()
		if size == 0 {
			continue
		}
		raw, err := e.handle.ReadBytes(f.Address, size)
		if err != nil {
			e.errs = append(e.errs, FieldError{Field: f, Err: err})
			continue
		}
		prev, hadPrev := e.cache[f.Name]
		if hadPrev && bytes.Equal(prev.raw, raw) {
			continue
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

	for _, node := range e.pointers {
		e.chaseTopPointer(node, &changes)
	}

	return changes
}

// chaseTopPointer reads the 4-byte pointer word at the top-level
// pointer's absolute address and hands the value off to the recursive
// resolver. Used only for entries whose Address is set (the map root).
func (e *Engine) chaseTopPointer(node *pointerNode, changes *[]Change) {
	raw, err := e.handle.ReadBytes(node.field.Address, 4)
	if err != nil {
		e.errs = append(e.errs, FieldError{Field: node.field, Err: err})
		return
	}
	e.resolvePointer(node, binary.BigEndian.Uint32(raw), changes)
}

// resolvePointer runs the validity state machine for one pointerNode
// against an already-decoded pointer value, then bulk-reads the target
// struct and walks its children.
func (e *Engine) resolvePointer(node *pointerNode, newPtr uint32, changes *[]Change) {
	nowValid := memmap.IsValidGCPointer(newPtr)

	if node.valid && !nowValid {
		e.invalidateSubtree(node, changes)
		node.lastPtr = newPtr
		return
	}
	if !nowValid {
		node.lastPtr = newPtr
		return
	}
	node.valid = true
	node.lastPtr = newPtr

	if node.bulkLen == 0 {
		return
	}
	buf, err := e.handle.ReadBytes(newPtr+node.bulkOff, node.bulkLen)
	if err != nil {
		// Transient read failure (e.g. ERROR_PARTIAL_COPY) — preserve
		// cache & validity; try again next tick.
		e.errs = append(e.errs, FieldError{Field: node.field, Err: err})
		return
	}

	for _, p := range node.primitives {
		size := p.field.Type.Size()
		rel := p.field.Offset - node.bulkOff
		if int(rel)+size > len(buf) {
			continue // defensive — shouldn't happen given bulkLen math
		}
		slice := buf[rel : int(rel)+size]
		prev, hadPrev := e.cache[p.path]
		if hadPrev && bytes.Equal(prev.raw, slice) {
			continue
		}
		decoded, err := p.field.Type.Decode(slice)
		if err != nil {
			e.errs = append(e.errs, FieldError{Field: p.field, Err: err})
			continue
		}
		// Copy out of buf so a later read with a different length
		// can't alias the previous tick's cached bytes.
		rawCopy := make([]byte, size)
		copy(rawCopy, slice)
		ch := Change{Field: p.field, Value: decoded, First: !hadPrev}
		if hadPrev {
			ch.Prev = prev.decoded
		}
		*changes = append(*changes, ch)
		e.cache[p.path] = entry{raw: rawCopy, decoded: decoded}
		node.emitted[p.path] = struct{}{}
	}

	for i, child := range node.children {
		rel := node.childOff[i] - node.bulkOff
		if int(rel)+4 > len(buf) {
			continue
		}
		childPtr := binary.BigEndian.Uint32(buf[rel : int(rel)+4])
		e.resolvePointer(child, childPtr, changes)
	}
}

// invalidateSubtree emits a nil-valued Change for every primitive path
// that has ever been seen under this node and recursively does the same
// for child pointer nodes, then clears their cache and validity state.
func (e *Engine) invalidateSubtree(node *pointerNode, changes *[]Change) {
	for path := range node.emitted {
		prev, hadPrev := e.cache[path]
		ch := Change{
			Field: memmap.Field{Name: path},
			Value: nil,
		}
		if hadPrev {
			ch.Prev = prev.decoded
		}
		*changes = append(*changes, ch)
		delete(e.cache, path)
	}
	for k := range node.emitted {
		delete(node.emitted, k)
	}
	node.valid = false
	for _, child := range node.children {
		if child.valid {
			e.invalidateSubtree(child, changes)
		}
	}
}

// Errors returns the per-field failures from the most recent Poll.
// The slice is reused across calls; copy it if you need to retain it
// past the next Poll.
func (e *Engine) Errors() []FieldError {
	return e.errs
}
