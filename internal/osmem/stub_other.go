//go:build !windows

package osmem

import "errors"

// Attach is unimplemented on non-Windows platforms
// This stub exists so `go build` / `go vet` / IDE tooling succeed when
// developing from WSL or Linux; the real binary is cross-compiled with
// GOOS=windows.
func Attach() (Handle, error) {
	return nil, errors.New("osmem: only Windows is implemented in milestone 1")
}
