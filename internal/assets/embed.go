package assets

import (
	"embed"
	"fmt"
	"io/fs"
)

// data is a build-time bundle — manifest.json plus the stocks/ and series/
// PNG trees — populated by `make gen` (which generates the manifest from
// maps/GALE01-02.assets.yaml and copies the canonical assets/ trees here).
// Kept inside the package because //go:embed cannot reach outside the
// importing package's directory. The bundle is gitignored; a clean checkout
// runs `make gen` (implied by `make windows`) before building.
//
//go:embed data
var data embed.FS

// LoadDefault returns the asset bundle embedded in the binary. The daemon
// uses this when no -assets override is provided so it serves art correctly
// from any working directory.
func LoadDefault() (*Assets, error) {
	blobs, err := fs.Sub(data, "data")
	if err != nil {
		return nil, err
	}
	manifest, err := fs.ReadFile(blobs, "manifest.json")
	if err != nil {
		return nil, fmt.Errorf("read embedded manifest: %w", err)
	}
	return parse(manifest, blobs)
}
