package memmap

import _ "embed"

// default.json is a build-time copy of maps/GALE01-02.json kept here
// because Go's //go:embed cannot reach outside the importing package's
// directory. The Makefile refreshes it before building; both files are
// committed so a clean checkout builds without first running the
// Lua → JSON converter.
//
//go:embed default.json
var defaultMapBytes []byte

// LoadDefault returns the memory map embedded in the binary. The daemon
// uses this when no -map override is provided so it runs correctly from
// any working directory (e.g. a Windows double-click).
func LoadDefault() (*Map, error) {
	return parse(defaultMapBytes, "<embedded default>")
}
