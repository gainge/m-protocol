// Package osmem provides OS-specific attachment to a running Dolphin
// emulator process and raw reads from emulated GameCube memory.
//
// Only the Windows implementation is real in milestone 1. Other platforms
// compile but Attach returns an error so editor/tooling builds on non-
// Windows hosts (e.g. WSL) still succeed.
package osmem

import "errors"

// ErrNotFound means no acceptable Dolphin-family process is currently
// running. Callers typically wait and retry.
var ErrNotFound = errors.New("no Dolphin process found")

// Handle is an open attachment to a Dolphin process with the GameCube
// memory region located.
type Handle interface {
	// ReadBytes reads n bytes at the given GameCube address (typically
	// 0x80XXXXXX) from the attached process. The returned slice is
	// freshly allocated; the caller decodes endianness/type.
	ReadBytes(gcAddr uint32, n int) ([]byte, error)

	// Alive reports whether the attached process is still running.
	// Once it returns false the handle should be Closed and a new
	// Attach attempted.
	Alive() bool

	// PID is the OS process id of the attached emulator. Informational.
	PID() uint32

	// BaseAddress is the host-process address corresponding to GC
	// address 0x80000000. Informational.
	BaseAddress() uintptr

	// Close releases the OS handle. Safe to call multiple times.
	Close() error
}
