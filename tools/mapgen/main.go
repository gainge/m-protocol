// mapgen converts the canonical YAML map/lookups documents under maps/
// into the JSON shapes consumed by internal/memmap and internal/lookups.
//
// Usage:
//
//	go run ./tools/mapgen -kind=map     -in=maps/GALE01-02.yaml         -out=internal/memmap/default.json
//	go run ./tools/mapgen -kind=lookups -in=maps/GALE01-02.lookups.yaml -out=internal/lookups/default.json
//	go run ./tools/mapgen -kind=assets  -in=maps/GALE01-02.assets.yaml  -out=internal/assets/data/manifest.json
//
// Schema: see header comments in maps/GALE01-02.yaml,
// maps/GALE01-02.lookups.yaml, and maps/GALE01-02.assets.yaml. Output JSON
// matches internal/memmap/memmap.go's rawJSONDoc, internal/lookups/lookups.go's
// header expectations, and internal/assets/assets.go's manifest schema.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
)

func main() {
	kind := flag.String("kind", "", "map | lookups | assets")
	in := flag.String("in", "", "input YAML path")
	out := flag.String("out", "", "output JSON path")
	flag.Parse()
	if *kind == "" || *in == "" || *out == "" {
		fmt.Fprintln(os.Stderr, "usage: mapgen -kind=<map|lookups|assets> -in=<src.yaml> -out=<dst.json>")
		os.Exit(2)
	}
	data, err := os.ReadFile(*in)
	check(err)
	var b []byte
	switch *kind {
	case "map":
		b, err = renderMap(data)
	case "lookups":
		b, err = renderLookups(data)
	case "assets":
		b, err = renderAssets(data)
	default:
		err = fmt.Errorf("unknown -kind %q (want map | lookups | assets)", *kind)
	}
	check(err)
	check(os.WriteFile(*out, append(b, '\n'), 0o644))
	fmt.Fprintf(os.Stderr, "wrote %s (%d bytes)\n", *out, len(b)+1)
}

func check(err error) {
	if err == nil {
		return
	}
	fmt.Fprintln(os.Stderr, "mapgen:", err)
	os.Exit(1)
}

// --- map ------------------------------------------------------------------

type mapYAML struct {
	GameID    string                     `yaml:"gameId"`
	Name      string                     `yaml:"name"`
	Source    string                     `yaml:"source"`
	Version   string                     `yaml:"version"`
	Templates map[string][]templateEntry `yaml:"templates"`
	Fields    []topField                 `yaml:"fields"`
	Groups    []group                    `yaml:"groups"`
}

// templateEntry is a struct-entry within a template (or inline struct).
// Either Type is a primitive and Template/Struct are empty, or Type is
// "pointer" and exactly one of Template or Struct is populated.
type templateEntry struct {
	Offset   uint32          `yaml:"offset"`
	Type     string          `yaml:"type"`
	Name     string          `yaml:"name"`
	Desc     string          `yaml:"desc,omitempty"`
	Debug    *bool           `yaml:"debug,omitempty"`
	Length   *int            `yaml:"length,omitempty"`
	Template string          `yaml:"template,omitempty"`
	Struct   []templateEntry `yaml:"struct,omitempty"`
}

type topField struct {
	Address  uint32          `yaml:"address"`
	Type     string          `yaml:"type"`
	Name     string          `yaml:"name"`
	Desc     string          `yaml:"desc,omitempty"`
	Debug    *bool           `yaml:"debug,omitempty"`
	Length   *int            `yaml:"length,omitempty"`
	Template string          `yaml:"template,omitempty"`
	Struct   []templateEntry `yaml:"struct,omitempty"`
}

type group struct {
	NamePrefix string         `yaml:"name_prefix"`
	Template   string         `yaml:"template"`
	Pointers   []groupPointer `yaml:"pointers,omitempty"`
	Bases      []base         `yaml:"bases"`
}

type groupPointer struct {
	Offset   uint32 `yaml:"offset"`
	Name     string `yaml:"name"`
	Desc     string `yaml:"desc,omitempty"`
	Template string `yaml:"template"`
}

type base struct {
	I       int    `yaml:"i,omitempty"`
	Address uint32 `yaml:"address"`
}

// fieldJSON mirrors internal/memmap/memmap.go's rawJSONField.
// Field ordering here drives JSON key ordering (address|offset, type, name, debug, struct).
type fieldJSON struct {
	Address string      `json:"address,omitempty"`
	Offset  string      `json:"offset,omitempty"`
	Type    string      `json:"type"`
	Name    string      `json:"name,omitempty"`
	Desc    string      `json:"desc,omitempty"`
	Debug   *bool       `json:"debug,omitempty"`
	Length  *int        `json:"length,omitempty"`
	Struct  []fieldJSON `json:"struct,omitempty"`
}

type docJSON struct {
	GameID  string      `json:"gameId"`
	Name    string      `json:"name"`
	Version string      `json:"version,omitempty"`
	Source  string      `json:"source"`
	Fields  []fieldJSON `json:"fields"`
}

func renderMap(data []byte) ([]byte, error) {
	var doc mapYAML
	if err := yaml.Unmarshal(data, &doc); err != nil {
		return nil, fmt.Errorf("parse yaml: %w", err)
	}

	var fields []fieldJSON

	// Top-level fields.
	for i, f := range doc.Fields {
		fj, err := convertTopField(f, doc.Templates)
		if err != nil {
			return nil, fmt.Errorf("fields[%d] (%q): %w", i, f.Name, err)
		}
		fields = append(fields, fj)
	}

	// Groups: expand each template across each base, plus per-base pointer entries.
	for gi, g := range doc.Groups {
		tpl, ok := doc.Templates[g.Template]
		if !ok {
			return nil, fmt.Errorf("groups[%d]: unknown template %q", gi, g.Template)
		}
		for bi, b := range g.Bases {
			prefix := strings.ReplaceAll(g.NamePrefix, "{i}", fmt.Sprintf("%d", b.I))
			for _, e := range tpl {
				if e.Type == "pointer" {
					return nil, fmt.Errorf("groups[%d].bases[%d]: pointer entries in flat templates not supported (use group.pointers); template %q", gi, bi, g.Template)
				}
				fields = append(fields, fieldJSON{
					Address: hex32(b.Address + e.Offset),
					Type:    e.Type,
					Name:    prefix + e.Name,
					Desc:    e.Desc,
					Debug:   e.Debug,
				})
			}
			for pi, p := range g.Pointers {
				inner, ok := doc.Templates[p.Template]
				if !ok {
					return nil, fmt.Errorf("groups[%d].pointers[%d]: unknown template %q", gi, pi, p.Template)
				}
				sub, err := convertTemplateEntries(inner, doc.Templates)
				if err != nil {
					return nil, fmt.Errorf("groups[%d].pointers[%d] template %q: %w", gi, pi, p.Template, err)
				}
				fields = append(fields, fieldJSON{
					Address: hex32(b.Address + p.Offset),
					Type:    "pointer",
					Name:    prefix + p.Name,
					Desc:    p.Desc,
					Struct:  sub,
				})
			}
		}
	}

	// Stable sort: by address, then by name.
	sort.SliceStable(fields, func(i, j int) bool {
		if fields[i].Address != fields[j].Address {
			return fields[i].Address < fields[j].Address
		}
		return fields[i].Name < fields[j].Name
	})

	out := docJSON{
		GameID:  doc.GameID,
		Name:    doc.Name,
		Version: doc.Version,
		Source:  doc.Source,
		Fields:  fields,
	}
	return marshalIndent(out)
}

func convertTopField(f topField, templates map[string][]templateEntry) (fieldJSON, error) {
	fj := fieldJSON{
		Address: hex32(f.Address),
		Type:    f.Type,
		Name:    f.Name,
		Desc:    f.Desc,
		Debug:   f.Debug,
		Length:  f.Length,
	}
	if f.Type == "pointer" {
		sub, err := resolvePointerBody(f.Template, f.Struct, templates)
		if err != nil {
			return fieldJSON{}, err
		}
		fj.Struct = sub
	}
	return fj, nil
}

func resolvePointerBody(templateName string, inline []templateEntry, templates map[string][]templateEntry) ([]fieldJSON, error) {
	if templateName != "" && len(inline) > 0 {
		return nil, fmt.Errorf("pointer has both template:%q and inline struct", templateName)
	}
	if templateName != "" {
		tpl, ok := templates[templateName]
		if !ok {
			return nil, fmt.Errorf("unknown template %q", templateName)
		}
		return convertTemplateEntries(tpl, templates)
	}
	return convertTemplateEntries(inline, templates)
}

func convertTemplateEntries(entries []templateEntry, templates map[string][]templateEntry) ([]fieldJSON, error) {
	out := make([]fieldJSON, 0, len(entries))
	for _, e := range entries {
		fj := fieldJSON{
			Offset: hex32(e.Offset),
			Type:   e.Type,
			Name:   e.Name,
			Desc:   e.Desc,
			Debug:  e.Debug,
			Length: e.Length,
		}
		if e.Type == "pointer" {
			sub, err := resolvePointerBody(e.Template, e.Struct, templates)
			if err != nil {
				return nil, fmt.Errorf("offset 0x%X (%q): %w", e.Offset, e.Name, err)
			}
			fj.Struct = sub
		}
		out = append(out, fj)
	}
	return out, nil
}

func hex32(v uint32) string {
	return fmt.Sprintf("0x%08X", v)
}

// --- lookups --------------------------------------------------------------

// lookupEntry order = JSON output order: name, internal_id, external_id,
// bitmask, filename, description. Matches the Lua key_order table.
type lookupEntry struct {
	Name        string `json:"name,omitempty" yaml:"name,omitempty"`
	InternalID  *int   `json:"internal_id,omitempty" yaml:"internal_id,omitempty"`
	ExternalID  *int   `json:"external_id,omitempty" yaml:"external_id,omitempty"`
	Bitmask     *int   `json:"bitmask,omitempty" yaml:"bitmask,omitempty"`
	Filename    string `json:"filename,omitempty" yaml:"filename,omitempty"`
	Description string `json:"description,omitempty" yaml:"description,omitempty"`
}

type lookupsDoc struct {
	Game           string                            `json:"game" yaml:"game"`
	Version        string                            `json:"version" yaml:"version"`
	MapVersion     string                            `json:"mapVersion" yaml:"mapVersion"`
	Tables         map[string]map[string]lookupEntry `json:"tables" yaml:"tables"`
	CrossReference map[string]string                 `json:"cross_reference,omitempty" yaml:"cross_reference,omitempty"`
}

func renderLookups(data []byte) ([]byte, error) {
	var doc lookupsDoc
	if err := yaml.Unmarshal(data, &doc); err != nil {
		return nil, fmt.Errorf("parse yaml: %w", err)
	}
	return marshalIndent(doc)
}

// --- assets ---------------------------------------------------------------

// assetChar carries both yaml and json tags so the same struct serves as the
// canonical-YAML input shape and the served manifest output shape.
type assetChar struct {
	Name     string   `json:"name" yaml:"name"`
	Series   string   `json:"series" yaml:"series"`
	Skins    []string `json:"skins,omitempty" yaml:"skins,omitempty"`
	Skinless bool     `json:"skinless,omitempty" yaml:"skinless,omitempty"`
}

type assetFallback struct {
	Character int `json:"character" yaml:"character"`
}

type assetsYAML struct {
	Game       string                `yaml:"game"`
	Version    string                `yaml:"version"`
	Fallback   assetFallback         `yaml:"fallback"`
	Characters map[string]assetChar  `yaml:"characters"`
}

// assetsManifest is the document served verbatim at GET /assets/manifest.json
// and parsed in-process by internal/assets to resolve ids → filenames. The
// `endpoints` block documents the URL templates so a consumer can build asset
// URLs from the manifest alone.
type assetsManifest struct {
	Game       string               `json:"game"`
	Version    string               `json:"version"`
	Fallback   assetFallback        `json:"fallback"`
	Endpoints  map[string]string    `json:"endpoints"`
	Characters map[string]assetChar `json:"characters"`
}

func renderAssets(data []byte) ([]byte, error) {
	var doc assetsYAML
	if err := yaml.Unmarshal(data, &doc); err != nil {
		return nil, fmt.Errorf("parse yaml: %w", err)
	}
	if len(doc.Characters) == 0 {
		return nil, fmt.Errorf("no characters defined")
	}
	if _, ok := doc.Characters[strconv.Itoa(doc.Fallback.Character)]; !ok {
		return nil, fmt.Errorf("fallback.character %d is not present in characters", doc.Fallback.Character)
	}
	for id, c := range doc.Characters {
		if c.Name == "" || c.Series == "" {
			return nil, fmt.Errorf("character %q: name and series are required", id)
		}
		if !c.Skinless && len(c.Skins) == 0 {
			return nil, fmt.Errorf("character %q: needs skins[] unless skinless", id)
		}
	}
	out := assetsManifest{
		Game:     doc.Game,
		Version:  doc.Version,
		Fallback: doc.Fallback,
		Endpoints: map[string]string{
			"stock":  "/assets/stock/{character}/{skin}",
			"series": "/assets/series/{character}",
		},
		Characters: doc.Characters,
	}
	return marshalIndent(out)
}

// marshalIndent uses json.MarshalIndent with the same 2-space indent the Lua
// converter produced, so regenerated JSON stays diff-friendly for review.
func marshalIndent(v any) ([]byte, error) {
	return json.MarshalIndent(v, "", "  ")
}
