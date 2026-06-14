// Package assets serves the daemon's base game art — character stock icons
// and series watermarks — addressed by the same raw ids the wire protocol
// broadcasts (player.N.character, player.N.skin). Consumers fetch art by id
// and let the daemon resolve the filename and fallback chain, instead of each
// reimplementing a character→sprite table.
//
// The art is described by a manifest (the canonical maps/GALE01-02.assets.yaml,
// generated to manifest.json by `make gen`) and a tree of PNGs. Both are
// embedded into the binary so the daemon serves art from any working
// directory; see embed.go.
package assets

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"strconv"
)

// ContentType is the media type for every served stock/series asset.
const ContentType = "image/png"

// charMeta mirrors a manifest `characters.<id>` entry.
type charMeta struct {
	Name     string   `json:"name"`
	Series   string   `json:"series"`
	Skins    []string `json:"skins"`
	Skinless bool     `json:"skinless"`
}

type manifestDoc struct {
	Version  string `json:"version"`
	Fallback struct {
		Character int `json:"character"`
	} `json:"fallback"`
	Characters map[string]charMeta `json:"characters"`
}

// Assets resolves character ids to embedded PNG bytes. It retains the raw
// manifest bytes so the HTTP handler can stream them verbatim at
// GET /assets/manifest.json without a re-encode.
type Assets struct {
	version  string
	manifest []byte
	blobs    fs.FS
	chars    map[string]charMeta
	fallback int
}

// Version is the manifest's version string, surfaced in the welcome frame as
// assetsVersion so consumers can pair cached art with the running daemon.
func (a *Assets) Version() string {
	if a == nil {
		return ""
	}
	return a.version
}

// ManifestBytes returns the raw manifest JSON. The slice is shared; callers
// must not mutate it.
func (a *Assets) ManifestBytes() []byte {
	if a == nil {
		return nil
	}
	return a.manifest
}

// Stock returns the PNG bytes for a character's stock icon at the given costume
// index, plus the resolved filename (for diagnostics). The fallback chain
// mirrors the prior client-side logic: an unknown character resolves to the
// wireframe sentinel; an out-of-range skin resolves to skin 0; a skinless
// character ignores skin entirely.
func (a *Assets) Stock(charID, skin int) (data []byte, resolved string, err error) {
	c := a.charOrFallback(charID)
	var name string
	if c.Skinless || len(c.Skins) == 0 {
		name = "stocks/" + c.Name + ".png"
	} else {
		if skin < 0 || skin >= len(c.Skins) {
			skin = 0
		}
		name = "stocks/" + c.Name + "-" + c.Skins[skin] + ".png"
	}
	b, err := fs.ReadFile(a.blobs, name)
	return b, name, err
}

// Series returns the PNG bytes for a character's series watermark, plus the
// resolved filename. Unknown characters resolve to the fallback's series.
func (a *Assets) Series(charID int) (data []byte, resolved string, err error) {
	c := a.charOrFallback(charID)
	name := "series/" + c.Series + ".png"
	b, err := fs.ReadFile(a.blobs, name)
	return b, name, err
}

func (a *Assets) charOrFallback(id int) charMeta {
	if c, ok := a.chars[strconv.Itoa(id)]; ok {
		return c
	}
	return a.chars[strconv.Itoa(a.fallback)]
}

// Load reads an asset bundle from a directory containing manifest.json plus
// stocks/ and series/ PNG trees. Used by the -assets override flag.
func Load(dir string) (*Assets, error) {
	fsys := os.DirFS(dir)
	b, err := fs.ReadFile(fsys, "manifest.json")
	if err != nil {
		return nil, fmt.Errorf("read %s/manifest.json: %w", dir, err)
	}
	return parse(b, fsys)
}

func parse(manifest []byte, blobs fs.FS) (*Assets, error) {
	var doc manifestDoc
	if err := json.Unmarshal(manifest, &doc); err != nil {
		return nil, fmt.Errorf("parse manifest: %w", err)
	}
	if len(doc.Characters) == 0 {
		return nil, fmt.Errorf("manifest has no characters")
	}
	if _, ok := doc.Characters[strconv.Itoa(doc.Fallback.Character)]; !ok {
		return nil, fmt.Errorf("fallback character %d missing from manifest", doc.Fallback.Character)
	}
	return &Assets{
		version:  doc.Version,
		manifest: manifest,
		blobs:    blobs,
		chars:    doc.Characters,
		fallback: doc.Fallback.Character,
	}, nil
}
