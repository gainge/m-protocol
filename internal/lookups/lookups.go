// Package lookups loads the sidecar JSON document that maps raw memory
// values (character IDs, stage IDs, action-state IDs, etc.) to
// human-readable names. The daemon serves the parsed bytes over HTTP at
// GET /lookups.json so consumers can decode field values without
// re-implementing the tables.
package lookups

import (
	"encoding/json"
	"fmt"
	"os"
)

// Lookups holds the parsed sidecar header and the original JSON bytes.
// The bytes are retained so the HTTP handler can stream them directly
// without a re-encode roundtrip.
type Lookups struct {
	Game       string
	Version    string
	MapVersion string

	raw []byte
}

// Bytes returns the original JSON document. The slice is shared; callers
// must not mutate it.
func (l *Lookups) Bytes() []byte {
	if l == nil {
		return nil
	}
	return l.raw
}

// rawJSONHeader mirrors only the top-level fields of the sidecar that
// the daemon cares about. The rest of the document (tables, cross-
// reference) is passed through verbatim to consumers.
type rawJSONHeader struct {
	Game       string `json:"game"`
	Version    string `json:"version"`
	MapVersion string `json:"mapVersion"`
}

// Load parses a sidecar JSON document from disk.
func Load(path string) (*Lookups, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	return parse(data, path)
}

func parse(data []byte, source string) (*Lookups, error) {
	var hdr rawJSONHeader
	if err := json.Unmarshal(data, &hdr); err != nil {
		return nil, fmt.Errorf("parse %s: %w", source, err)
	}
	if hdr.Version == "" {
		hdr.Version = "unknown"
	}
	return &Lookups{
		Game:       hdr.Game,
		Version:    hdr.Version,
		MapVersion: hdr.MapVersion,
		raw:        data,
	}, nil
}
