package engine

import (
	"encoding/binary"
	"fmt"
	"sort"
	"testing"

	"github.com/gainge/m-protocol/internal/memmap"
)

// fakeHandle implements osmem.Handle against an in-memory byte map keyed
// by GC address. Reads that fall outside any registered range return an
// error so tests catch silent zero-reads. errAt lets a test inject a
// read failure on a specific GC address — used to exercise the engine's
// ERROR_PARTIAL_COPY cache-preservation path.
type fakeHandle struct {
	regions map[uint32][]byte // base GC addr -> bytes
	errAt   map[uint32]error  // addr -> err returned by ReadBytes when requested base matches
}

func newFakeHandle() *fakeHandle {
	return &fakeHandle{
		regions: make(map[uint32][]byte),
		errAt:   make(map[uint32]error),
	}
}

func (h *fakeHandle) set(addr uint32, b []byte) {
	h.regions[addr] = append([]byte(nil), b...)
}

func (h *fakeHandle) setU32BE(addr, v uint32) {
	b := make([]byte, 4)
	binary.BigEndian.PutUint32(b, v)
	h.set(addr, b)
}

// setReadErr causes ReadBytes to fail with err when called with the
// given base address. Cleared with clearReadErr.
func (h *fakeHandle) setReadErr(addr uint32, err error) {
	h.errAt[addr] = err
}

func (h *fakeHandle) clearReadErr(addr uint32) {
	delete(h.errAt, addr)
}

func (h *fakeHandle) ReadBytes(addr uint32, n int) ([]byte, error) {
	if err, ok := h.errAt[addr]; ok {
		return nil, err
	}
	// Find the region containing [addr, addr+n).
	for base, buf := range h.regions {
		if addr >= base && addr+uint32(n) <= base+uint32(len(buf)) {
			out := make([]byte, n)
			copy(out, buf[addr-base:int(addr-base)+n])
			return out, nil
		}
	}
	return nil, fmt.Errorf("fake: no mapping for 0x%08x..+%d", addr, n)
}

func (h *fakeHandle) Alive() bool          { return true }
func (h *fakeHandle) PID() uint32          { return 1 }
func (h *fakeHandle) BaseAddress() uintptr { return 0 }
func (h *fakeHandle) Close() error         { return nil }

// helper: build a Map with a single top-level pointer at ptrAddr whose
// target struct exposes a u32 "value" at offset 0.
func singlePointerMap(ptrAddr uint32) *memmap.Map {
	return &memmap.Map{
		Fields: []memmap.Field{
			{
				Address: ptrAddr,
				Type:    memmap.KindPointer,
				Name:    "ptr",
				Struct: []memmap.Field{
					{Offset: 0, Type: memmap.KindU32, Name: "value"},
				},
			},
		},
	}
}

// sortChanges returns the changes keyed by Field.Name for stable assertions.
func mapChanges(c []Change) map[string]Change {
	out := make(map[string]Change, len(c))
	for _, ch := range c {
		out[ch.Field.Name] = ch
	}
	return out
}

func TestPointerInvalidNoEmission(t *testing.T) {
	h := newFakeHandle()
	h.setU32BE(0x80100000, 0) // pointer reads as 0 -> invalid
	m := singlePointerMap(0x80100000)
	e := New(h, m)

	got := e.Poll()
	if len(got) != 0 {
		t.Fatalf("expected no changes on invalid pointer, got %d: %+v", len(got), got)
	}
	if len(e.Errors()) != 0 {
		t.Fatalf("expected no errors, got %v", e.Errors())
	}
}

func TestPointerBecomesValidFirstEmit(t *testing.T) {
	h := newFakeHandle()
	target := uint32(0x80200000)
	h.setU32BE(0x80100000, target)
	h.setU32BE(target, 0x42) // value at target+0

	m := singlePointerMap(0x80100000)
	e := New(h, m)

	got := e.Poll()
	if len(got) != 1 {
		t.Fatalf("expected 1 change, got %d: %+v", len(got), got)
	}
	ch := got[0]
	if ch.Field.Name != "ptr.value" {
		t.Fatalf("expected ptr.value, got %q", ch.Field.Name)
	}
	if v, ok := ch.Value.(uint32); !ok || v != 0x42 {
		t.Fatalf("expected uint32(0x42), got %T(%v)", ch.Value, ch.Value)
	}
	if !ch.First {
		t.Fatalf("expected First=true on initial valid read")
	}
}

func TestPointerSteadyStateDiff(t *testing.T) {
	h := newFakeHandle()
	target := uint32(0x80200000)
	h.setU32BE(0x80100000, target)
	h.setU32BE(target, 0x42)
	m := singlePointerMap(0x80100000)
	e := New(h, m)

	_ = e.Poll() // first emission
	got := e.Poll()
	if len(got) != 0 {
		t.Fatalf("expected no changes on steady-state, got %+v", got)
	}

	h.setU32BE(target, 0x99)
	got = e.Poll()
	if len(got) != 1 || got[0].Value.(uint32) != 0x99 {
		t.Fatalf("expected single delta to 0x99, got %+v", got)
	}
	if got[0].First {
		t.Fatalf("First should be false after initial emit")
	}
	if prev, ok := got[0].Prev.(uint32); !ok || prev != 0x42 {
		t.Fatalf("expected Prev=0x42, got %T(%v)", got[0].Prev, got[0].Prev)
	}
}

func TestPointerValidThenInvalidEmitsNull(t *testing.T) {
	h := newFakeHandle()
	target := uint32(0x80200000)
	h.setU32BE(0x80100000, target)
	h.setU32BE(target, 0x42)
	m := singlePointerMap(0x80100000)
	e := New(h, m)

	_ = e.Poll() // emit value=0x42

	h.setU32BE(0x80100000, 0) // pointer goes null
	got := e.Poll()
	if len(got) != 1 {
		t.Fatalf("expected single null change, got %+v", got)
	}
	if got[0].Field.Name != "ptr.value" {
		t.Fatalf("expected path 'ptr.value', got %q", got[0].Field.Name)
	}
	if got[0].Value != nil {
		t.Fatalf("expected nil Value, got %T(%v)", got[0].Value, got[0].Value)
	}
	if prev, ok := got[0].Prev.(uint32); !ok || prev != 0x42 {
		t.Fatalf("expected Prev=0x42, got %T(%v)", got[0].Prev, got[0].Prev)
	}

	// Subsequent tick while still invalid: nothing.
	got = e.Poll()
	if len(got) != 0 {
		t.Fatalf("expected no further changes while invalid, got %+v", got)
	}
}

func TestPointerInvalidThenValidReEmitsAll(t *testing.T) {
	h := newFakeHandle()
	target := uint32(0x80200000)
	h.setU32BE(0x80100000, target)
	h.setU32BE(target, 0x42)
	m := singlePointerMap(0x80100000)
	e := New(h, m)

	_ = e.Poll()                              // value=0x42
	h.setU32BE(0x80100000, 0)                 // invalid
	_ = e.Poll()                              // null emission
	h.setU32BE(0x80100000, target)            // valid again, same target & value
	got := e.Poll()
	if len(got) != 1 {
		t.Fatalf("expected re-emit on revalidation, got %+v", got)
	}
	if got[0].Value.(uint32) != 0x42 {
		t.Fatalf("expected 0x42, got %v", got[0].Value)
	}
	if !got[0].First {
		t.Fatalf("expected First=true after cache wipe")
	}
}

func TestPointerChurnDiffsAgainstCache(t *testing.T) {
	// valid A -> valid B (no invalid frame): only fields whose decoded
	// value differs from cache should emit.
	h := newFakeHandle()
	targetA := uint32(0x80200000)
	targetB := uint32(0x80300000)
	h.setU32BE(0x80100000, targetA)
	h.setU32BE(targetA, 0x42)
	m := singlePointerMap(0x80100000)
	e := New(h, m)

	_ = e.Poll() // emit value=0x42 from targetA

	// Switch to targetB but keep the same value 0x42 there.
	h.setU32BE(0x80100000, targetB)
	h.setU32BE(targetB, 0x42)
	got := e.Poll()
	if len(got) != 0 {
		t.Fatalf("expected no changes when value matches across pointer churn, got %+v", got)
	}

	// Now targetB's value differs — single delta.
	h.setU32BE(targetB, 0x77)
	got = e.Poll()
	if len(got) != 1 || got[0].Value.(uint32) != 0x77 {
		t.Fatalf("expected delta to 0x77, got %+v", got)
	}
}

func TestNestedPointerInnerInvalid(t *testing.T) {
	// outer pointer valid, inner pointer reads as 0 -> nothing emits;
	// when inner becomes valid, its children emit.
	outerTarget := uint32(0x80200000)
	innerTarget := uint32(0x80300000)

	h := newFakeHandle()
	h.setU32BE(0x80100000, outerTarget) // outer pointer value
	h.setU32BE(outerTarget, 0)          // inner pointer = NULL initially

	m := &memmap.Map{
		Fields: []memmap.Field{
			{
				Address: 0x80100000,
				Type:    memmap.KindPointer,
				Name:    "outer",
				Struct: []memmap.Field{
					{
						Offset: 0,
						Type:   memmap.KindPointer,
						// no name -> passthrough
						Struct: []memmap.Field{
							{Offset: 0, Type: memmap.KindU8, Name: "leaf"},
						},
					},
				},
			},
		},
	}
	e := New(h, m)

	got := e.Poll()
	if len(got) != 0 {
		t.Fatalf("expected no emission with invalid inner pointer, got %+v", got)
	}

	// Inner becomes valid.
	h.setU32BE(outerTarget, innerTarget)
	h.set(innerTarget, []byte{0xAA})
	got = e.Poll()
	if len(got) != 1 {
		t.Fatalf("expected 1 emission, got %+v", got)
	}
	if got[0].Field.Name != "outer.leaf" {
		t.Fatalf("expected path 'outer.leaf' (unnamed inner pointer passthrough), got %q", got[0].Field.Name)
	}
	if got[0].Value.(uint8) != 0xAA {
		t.Fatalf("expected 0xAA, got %v", got[0].Value)
	}

	// Inner goes invalid again -> emit null for the leaf.
	h.setU32BE(outerTarget, 0)
	got = e.Poll()
	if len(got) != 1 || got[0].Field.Name != "outer.leaf" || got[0].Value != nil {
		t.Fatalf("expected null for outer.leaf, got %+v", got)
	}
}

func TestNestedPointerOuterInvalidCascades(t *testing.T) {
	// Outer valid + inner valid -> children emit; outer goes invalid ->
	// inner's children get null-emitted too (cascade).
	outerTarget := uint32(0x80200000)
	innerTarget := uint32(0x80300000)

	h := newFakeHandle()
	h.setU32BE(0x80100000, outerTarget)
	h.setU32BE(outerTarget, innerTarget)
	h.set(innerTarget, []byte{0xAA})

	m := &memmap.Map{
		Fields: []memmap.Field{
			{
				Address: 0x80100000,
				Type:    memmap.KindPointer,
				Name:    "outer",
				Struct: []memmap.Field{
					{
						Offset: 0,
						Type:   memmap.KindPointer,
						Struct: []memmap.Field{
							{Offset: 0, Type: memmap.KindU8, Name: "leaf"},
						},
					},
				},
			},
		},
	}
	e := New(h, m)

	_ = e.Poll() // emit outer.leaf=0xAA

	h.setU32BE(0x80100000, 0) // outer goes null
	got := e.Poll()
	if len(got) != 1 || got[0].Field.Name != "outer.leaf" || got[0].Value != nil {
		t.Fatalf("expected cascading null for outer.leaf, got %+v", got)
	}
}

func TestPointerBulkReadFailurePreservesCache(t *testing.T) {
	// CLAUDE.md operational gotcha: ERROR_PARTIAL_COPY on the bulk
	// pointer read must NOT clobber cached bytes — the engine emits no
	// Change, records an error, and resumes diffing against the last
	// known-good value once the read recovers.
	h := newFakeHandle()
	target := uint32(0x80200000)
	h.setU32BE(0x80100000, target)
	h.setU32BE(target, 0x42)
	m := singlePointerMap(0x80100000)
	e := New(h, m)

	_ = e.Poll() // emit value=0x42, cache it

	// Inject a read failure on the bulk read address (target + bulkOff=0).
	h.setReadErr(target, fmt.Errorf("ERROR_PARTIAL_COPY"))
	got := e.Poll()
	if len(got) != 0 {
		t.Fatalf("expected no changes during transient read failure, got %+v", got)
	}
	errs := e.Errors()
	if len(errs) != 1 {
		t.Fatalf("expected 1 FieldError, got %d: %+v", len(errs), errs)
	}
	if errs[0].Field.Name != "ptr" {
		t.Fatalf("expected error on pointer field 'ptr', got %q", errs[0].Field.Name)
	}

	// Clear the error and change the underlying value. The next Poll
	// should emit a single delta whose Prev is the PRE-error value —
	// proving the cache survived the failure intact.
	h.clearReadErr(target)
	h.setU32BE(target, 0x99)
	got = e.Poll()
	if len(got) != 1 {
		t.Fatalf("expected 1 change after recovery, got %+v", got)
	}
	if got[0].Value.(uint32) != 0x99 {
		t.Fatalf("expected new value 0x99, got %v", got[0].Value)
	}
	if prev, ok := got[0].Prev.(uint32); !ok || prev != 0x42 {
		t.Fatalf("cache lost across failure: expected Prev=0x42, got %T(%v)", got[0].Prev, got[0].Prev)
	}
	if got[0].First {
		t.Fatalf("First should be false — cache was preserved across the failure")
	}
}

func TestDirectFieldReadFailurePreservesCache(t *testing.T) {
	// Same cache-preservation contract for the direct (non-pointer)
	// field read path (engine.go:177-197).
	h := newFakeHandle()
	addr := uint32(0x80500000)
	h.set(addr, []byte{0x07})
	m := &memmap.Map{
		Fields: []memmap.Field{
			{Address: addr, Type: memmap.KindU8, Name: "direct"},
		},
	}
	e := New(h, m)

	_ = e.Poll() // cache value=0x07

	h.setReadErr(addr, fmt.Errorf("ERROR_PARTIAL_COPY"))
	got := e.Poll()
	if len(got) != 0 {
		t.Fatalf("expected no changes during read failure on direct field, got %+v", got)
	}
	if errs := e.Errors(); len(errs) != 1 || errs[0].Field.Name != "direct" {
		t.Fatalf("expected 1 error on 'direct', got %+v", errs)
	}

	h.clearReadErr(addr)
	h.set(addr, []byte{0x99})
	got = e.Poll()
	if len(got) != 1 {
		t.Fatalf("expected 1 change after recovery, got %+v", got)
	}
	if got[0].Value.(uint8) != 0x99 {
		t.Fatalf("expected 0x99, got %v", got[0].Value)
	}
	if prev, ok := got[0].Prev.(uint8); !ok || prev != 0x07 {
		t.Fatalf("cache lost across failure: expected Prev=0x07, got %T(%v)", got[0].Prev, got[0].Prev)
	}
}

func TestErrorsResetEachPoll(t *testing.T) {
	// The errs slice is reused across Poll() calls via e.errs[:0]
	// (engine.go:170). A successful poll after a failing one must NOT
	// leak the old errors.
	h := newFakeHandle()
	addr := uint32(0x80500000)
	// Don't register any region — first read fails (no mapping).
	m := &memmap.Map{
		Fields: []memmap.Field{
			{Address: addr, Type: memmap.KindU8, Name: "direct"},
		},
	}
	e := New(h, m)

	_ = e.Poll()
	if len(e.Errors()) != 1 {
		t.Fatalf("expected 1 error on first failing poll, got %v", e.Errors())
	}

	// Now register the region. Next poll succeeds; errors slice must be empty.
	h.set(addr, []byte{0x07})
	_ = e.Poll()
	if errs := e.Errors(); len(errs) != 0 {
		t.Fatalf("expected errors cleared after successful poll, got %+v", errs)
	}
}

func TestDirectAndPointerCoexist(t *testing.T) {
	// Mix one direct field and one pointer field; both should emit on
	// initial poll, both decoded correctly.
	target := uint32(0x80200000)
	h := newFakeHandle()
	h.set(0x80500000, []byte{0x07}) // direct u8
	h.setU32BE(0x80100000, target)
	h.set(target, []byte{0x09})

	m := &memmap.Map{
		Fields: []memmap.Field{
			{Address: 0x80500000, Type: memmap.KindU8, Name: "direct"},
			{
				Address: 0x80100000,
				Type:    memmap.KindPointer,
				Name:    "ptr",
				Struct: []memmap.Field{
					{Offset: 0, Type: memmap.KindU8, Name: "child"},
				},
			},
		},
	}
	e := New(h, m)

	got := mapChanges(e.Poll())
	wantPaths := []string{"direct", "ptr.child"}
	sort.Strings(wantPaths)
	gotPaths := make([]string, 0, len(got))
	for k := range got {
		gotPaths = append(gotPaths, k)
	}
	sort.Strings(gotPaths)
	if fmt.Sprint(gotPaths) != fmt.Sprint(wantPaths) {
		t.Fatalf("paths: got %v want %v", gotPaths, wantPaths)
	}
}
