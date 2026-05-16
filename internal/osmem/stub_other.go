//go:build !windows

package osmem

import "errors"

// Attach is unimplemented on non-Windows platforms in milestone 1.
// This stub exists so `go build` / `go vet` / IDE tooling succeed when
// developing from WSL or Linux; the real binary is cross-compiled with
// GOOS=windows. Linux support lands in milestone 7.
func Attach() (Handle, error) {
	return nil, errors.New("osmem: only Windows is implemented in milestone 1")
}
