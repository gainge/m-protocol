//go:build windows

package osmem

import (
	"fmt"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Process names that may host an emulated GameCube/Melee instance.
// Ported from btt-input-history/modules/memory/windows.lua:206-213.
var dolphinProcessNames = []string{
	"Dolphin.exe",
	"Slippi Dolphin.exe",
	"Slippi_Dolphin.exe",
	"Citrus Dolphin.exe",
	"DolphinWx.exe",
	"DolphinQt2.exe",
	"Project Rio.exe",
}

const (
	// Win32 constant absent from x/sys/windows.
	memMapped = 0x40000

	// GetExitCodeProcess returns this while the process is running.
	stillActive = 259

	// GameCube RAM size signature. The mapped region in Dolphin is at
	// least 32 MB (24 MB main RAM, can be 64 MB with extended memory).
	gcRAMRegionMin = 0x2000000

	// GameCube physical address range (MEM1).
	gcRAMStart = 0x80000000
	gcRAMEnd   = 0x81800000
)

var (
	psapi                 = windows.NewLazySystemDLL("psapi.dll")
	procQueryWorkingSetEx = psapi.NewProc("QueryWorkingSetEx")
)

// PSAPI_WORKING_SET_EX_INFORMATION as documented by Microsoft.
// VirtualAttributes is a ULONG_PTR flags word; the Valid bit is bit 0.
type psapiWorkingSetExInformation struct {
	VirtualAddress    uintptr
	VirtualAttributes uintptr
}

type winHandle struct {
	mu      sync.Mutex
	process windows.Handle
	pid     uint32
	base    uintptr
	closed  bool
}

// Attach scans for a running Dolphin-family process, opens it, and locates
// the host-process address of GameCube RAM.
func Attach() (Handle, error) {
	pid, name, err := findDolphinPID()
	if err != nil {
		return nil, err
	}

	const access = windows.PROCESS_VM_OPERATION |
		windows.PROCESS_VM_READ |
		windows.PROCESS_QUERY_INFORMATION
	h, err := windows.OpenProcess(access, false, pid)
	if err != nil {
		return nil, fmt.Errorf("OpenProcess pid=%d (%s): %w", pid, name, err)
	}

	base, err := findGCBase(h)
	if err != nil {
		windows.CloseHandle(h)
		return nil, fmt.Errorf("locate GC RAM in %s pid=%d: %w", name, pid, err)
	}

	return &winHandle{process: h, pid: pid, base: base}, nil
}

func findDolphinPID() (uint32, string, error) {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return 0, "", fmt.Errorf("CreateToolhelp32Snapshot: %w", err)
	}
	defer windows.CloseHandle(snap)

	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))

	if err := windows.Process32First(snap, &entry); err != nil {
		return 0, "", fmt.Errorf("Process32First: %w", err)
	}
	for {
		name := windows.UTF16ToString(entry.ExeFile[:])
		for _, candidate := range dolphinProcessNames {
			if name == candidate {
				return entry.ProcessID, name, nil
			}
		}
		if err := windows.Process32Next(snap, &entry); err != nil {
			// ERROR_NO_MORE_FILES at end of iteration.
			return 0, "", ErrNotFound
		}
	}
}

// findGCBase scans the target's address space for the MEM_MAPPED region
// that Dolphin uses to host emulated GameCube RAM, and returns the host
// address corresponding to GC 0x80000000.
//
// Ported from btt-input-history/modules/memory/windows.lua:297-318.
func findGCBase(process windows.Handle) (uintptr, error) {
	var addr uintptr
	const maxAddr = uintptr(0x7FFFFFFFFFFF) // user-mode upper bound on x64

	for addr < maxAddr {
		var info windows.MemoryBasicInformation
		err := windows.VirtualQueryEx(process, addr, &info, unsafe.Sizeof(info))
		if err != nil {
			// End of address space, or a hole we can't query.
			break
		}
		if info.RegionSize == 0 {
			break
		}

		if info.RegionSize >= gcRAMRegionMin && info.Type == memMapped {
			if regionUsable(process, info.BaseAddress) {
				return info.BaseAddress, nil
			}
		}

		next := addr + info.RegionSize
		if next <= addr {
			break // overflow guard
		}
		addr = next
	}
	return 0, fmt.Errorf("no MEM_MAPPED region >= 0x%x found", gcRAMRegionMin)
}

func isResident(process windows.Handle, addr uintptr) bool {
	info := psapiWorkingSetExInformation{VirtualAddress: addr}
	r1, _, _ := syscall.SyscallN(
		procQueryWorkingSetEx.Addr(),
		uintptr(process),
		uintptr(unsafe.Pointer(&info)),
		unsafe.Sizeof(info),
	)
	if r1 == 0 {
		return false
	}
	// Bit 0 of VirtualAttributes is the Valid flag.
	return info.VirtualAttributes&1 == 1
}

// regionUsable probes residency at several offsets spanning the
// GameCube main-RAM window (24 MB at offset 0) of a candidate region.
// Probing only the first page (the original isResident behavior) is too
// permissive: when Dolphin is running but not currently emulating, the
// virtual reservation can persist with a resident-looking first page
// while most of the body is decommitted or stale, which then yields
// endless ERROR_PARTIAL_COPY at read time. Requiring every probe to be
// resident rejects those regions and keeps scanning for a live one.
func regionUsable(process windows.Handle, base uintptr) bool {
	probeOffsets := [...]uintptr{
		0,
		0x100000,  // 1 MB
		0x800000,  // 8 MB
		0x1000000, // 16 MB
		0x1700000, // 23 MB (near end of MEM1)
	}
	for _, off := range probeOffsets {
		if !isResident(process, base+off) {
			return false
		}
	}
	return true
}

func (h *winHandle) ReadBytes(gcAddr uint32, n int) ([]byte, error) {
	if gcAddr < gcRAMStart || uint64(gcAddr)+uint64(n) > gcRAMEnd {
		return nil, fmt.Errorf("gcAddr 0x%08x len=%d outside GC RAM [0x%x,0x%x)",
			gcAddr, n, gcRAMStart, gcRAMEnd)
	}
	offset := uintptr(gcAddr - gcRAMStart)

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return nil, fmt.Errorf("handle closed")
	}
	process := h.process
	base := h.base
	h.mu.Unlock()

	buf := make([]byte, n)
	var read uintptr
	err := windows.ReadProcessMemory(
		process,
		base+offset,
		&buf[0],
		uintptr(n),
		&read,
	)
	if err != nil {
		return nil, fmt.Errorf("ReadProcessMemory 0x%08x: %w", gcAddr, err)
	}
	if int(read) != n {
		return nil, fmt.Errorf("ReadProcessMemory short read at 0x%08x: %d/%d", gcAddr, read, n)
	}
	return buf, nil
}

func (h *winHandle) Alive() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return false
	}
	var code uint32
	if err := windows.GetExitCodeProcess(h.process, &code); err != nil {
		return false
	}
	return code == stillActive
}

func (h *winHandle) PID() uint32         { return h.pid }
func (h *winHandle) BaseAddress() uintptr { return h.base }

func (h *winHandle) Close() error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return nil
	}
	h.closed = true
	return windows.CloseHandle(h.process)
}
