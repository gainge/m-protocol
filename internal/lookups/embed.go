package lookups

import _ "embed"

// default.json is a build-time copy of maps/GALE01-02.lookups.json kept
// here because Go's //go:embed cannot reach outside the importing
// package's directory. The Makefile refreshes it before building; both
// files are committed so a clean checkout builds without first running
// the Lua → JSON converter.
//
//go:embed default.json
var defaultBytes []byte

// LoadDefault returns the sidecar embedded in the binary. The daemon
// uses this when no -lookups override is provided so it runs correctly
// from any working directory.
func LoadDefault() (*Lookups, error) {
	return parse(defaultBytes, "<embedded default>")
}
