// Package memmap loads a JSON memory map (produced by tools/lua-map-to-json.lua)
// and exposes its fields to the daemon. Maps are keyed by game id and version
// and shape the daemon's read schedule + the wire protocol's path namespace.
package memmap

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"sort"
	"strconv"
	"strings"
)

// Kind identifies the wire-level type of a leaf field.
type Kind int

const (
	KindUnknown Kind = iota
	KindBool
	KindU8
	KindS8
	KindU16
	KindS16
	KindU32
	KindS32
	KindFloat32
	KindPointer
	KindString
)

// Size returns the byte length of a primitive Kind. 0 for Pointer and Unknown.
func (k Kind) Size() int {
	switch k {
	case KindBool, KindU8, KindS8:
		return 1
	case KindU16, KindS16:
		return 2
	case KindU32, KindS32, KindFloat32:
		return 4
	}
	return 0
}

func (k Kind) String() string {
	switch k {
	case KindBool:
		return "bool"
	case KindU8:
		return "u8"
	case KindS8:
		return "s8"
	case KindU16:
		return "u16"
	case KindS16:
		return "s16"
	case KindU32:
		return "u32"
	case KindS32:
		return "s32"
	case KindFloat32:
		return "float"
	case KindPointer:
		return "pointer"
	case KindString:
		return "string"
	}
	return "unknown"
}

// parseKind normalizes the type aliases
func parseKind(s string) (Kind, error) {
	switch strings.ToLower(s) {
	case "bool":
		return KindBool, nil
	case "u8", "byte":
		return KindU8, nil
	case "s8", "sbyte":
		return KindS8, nil
	case "u16":
		return KindU16, nil
	case "s16", "short":
		return KindS16, nil
	case "u32":
		return KindU32, nil
	case "s32", "int":
		return KindS32, nil
	case "float":
		return KindFloat32, nil
	case "pointer":
		return KindPointer, nil
	case "string":
		return KindString, nil
	}
	return KindUnknown, fmt.Errorf("unknown type %q", s)
}

// Field describes one entry in the memory map.
//
// At the top level, Address is set and Offset is 0. Inside a parent's
// Struct slice, Offset is set (relative to the pointer target) and Address
// is 0. Pointer fields carry their nested layout in Struct.
type Field struct {
	Address uint32  // absolute GC address (top-level only)
	Offset  uint32  // offset relative to parent pointer (struct entries)
	Type    Kind
	Name    string  // dotted path, e.g. "player.1.position_x"
	Desc    string  // optional human-readable documentation
	Debug   bool
	Length  uint32  // byte length for KindString; 0 for all other kinds
	Struct  []Field // populated when Type == KindPointer
}

// Size returns the number of bytes to read for this field. Use this instead
// of f.Type.Size() whenever the field may be KindString.
func (f Field) Size() int {
	if f.Type == KindString {
		return int(f.Length)
	}
	return f.Type.Size()
}

// Map is a parsed memory map document.
type Map struct {
	GameID  string
	Name    string
	Source  string
	Version string // identifier shipped in welcome.mapVersion; "unknown" if absent
	Fields  []Field
}

// rawJSONField mirrors the on-disk schema. Addresses and offsets are
// hex strings ("0x80479D30") for human readability.
type rawJSONField struct {
	Address string         `json:"address,omitempty"`
	Offset  string         `json:"offset,omitempty"`
	Type    string         `json:"type"`
	Name    string         `json:"name,omitempty"`
	Desc    string         `json:"desc,omitempty"`
	Debug   *bool          `json:"debug,omitempty"`
	Length  *int           `json:"length,omitempty"`
	Struct  []rawJSONField `json:"struct,omitempty"`
}

type rawJSONDoc struct {
	GameID  string         `json:"gameId"`
	Name    string         `json:"name"`
	Source  string         `json:"source"`
	Version string         `json:"version,omitempty"`
	Fields  []rawJSONField `json:"fields"`
}

// Load parses a JSON memory map from disk.
func Load(path string) (*Map, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	return parse(data, path)
}

func parse(data []byte, source string) (*Map, error) {
	var raw rawJSONDoc
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, fmt.Errorf("parse %s: %w", source, err)
	}
	version := raw.Version
	if version == "" {
		version = "unknown"
	}
	m := &Map{
		GameID:  raw.GameID,
		Name:    raw.Name,
		Source:  raw.Source,
		Version: version,
	}
	for i, rf := range raw.Fields {
		f, err := convertField(rf, true)
		if err != nil {
			return nil, fmt.Errorf("%s field #%d: %w", source, i, err)
		}
		m.Fields = append(m.Fields, f)
	}
	sort.Slice(m.Fields, func(i, j int) bool {
		if m.Fields[i].Address != m.Fields[j].Address {
			return m.Fields[i].Address < m.Fields[j].Address
		}
		return m.Fields[i].Name < m.Fields[j].Name
	})
	return m, nil
}

func convertField(rf rawJSONField, topLevel bool) (Field, error) {
	kind, err := parseKind(rf.Type)
	if err != nil {
		return Field{}, fmt.Errorf("name=%q: %w", rf.Name, err)
	}
	f := Field{Type: kind, Name: rf.Name, Desc: rf.Desc}
	if rf.Debug != nil {
		f.Debug = *rf.Debug
	}
	if rf.Length != nil {
		f.Length = uint32(*rf.Length)
	}

	if topLevel {
		addr, err := parseHexU32(rf.Address)
		if err != nil {
			return Field{}, fmt.Errorf("name=%q address: %w", rf.Name, err)
		}
		f.Address = addr
	} else {
		off, err := parseHexU32(rf.Offset)
		if err != nil {
			return Field{}, fmt.Errorf("name=%q offset: %w", rf.Name, err)
		}
		f.Offset = off
	}

	if kind == KindPointer {
		for _, sub := range rf.Struct {
			child, err := convertField(sub, false)
			if err != nil {
				return Field{}, fmt.Errorf("name=%q struct: %w", rf.Name, err)
			}
			f.Struct = append(f.Struct, child)
		}
	}
	return f, nil
}

func parseHexU32(s string) (uint32, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, fmt.Errorf("empty value")
	}
	s = strings.TrimPrefix(s, "0x")
	s = strings.TrimPrefix(s, "0X")
	v, err := strconv.ParseUint(s, 16, 32)
	if err != nil {
		return 0, err
	}
	return uint32(v), nil
}

// DirectFields returns the subset of top-level fields whose Type is a primitive (not pointer)
func (m *Map) DirectFields() []Field {
	out := make([]Field, 0, len(m.Fields))
	for _, f := range m.Fields {
		if f.Type != KindPointer && f.Type != KindUnknown {
			out = append(out, f)
		}
	}
	return out
}

// Decode parses a big-endian byte slice into a Go value matching k.
// The slice must be at least k.Size() bytes long.
func (k Kind) Decode(buf []byte) (any, error) {
	if len(buf) < k.Size() {
		return nil, fmt.Errorf("decode %s: need %d bytes, got %d", k, k.Size(), len(buf))
	}
	switch k {
	case KindBool:
		return buf[0] != 0, nil
	case KindU8:
		return buf[0], nil
	case KindS8:
		return int8(buf[0]), nil
	case KindU16:
		return binary.BigEndian.Uint16(buf), nil
	case KindS16:
		return int16(binary.BigEndian.Uint16(buf)), nil
	case KindU32:
		return binary.BigEndian.Uint32(buf), nil
	case KindS32:
		return int32(binary.BigEndian.Uint32(buf)), nil
	case KindFloat32:
		return math.Float32frombits(binary.BigEndian.Uint32(buf)), nil
	case KindString:
		n := bytes.IndexByte(buf, 0)
		if n < 0 {
			n = len(buf)
		}
		return string(buf[:n]), nil
	}
	return nil, fmt.Errorf("decode %s: unsupported", k)
}

// GameCube main RAM bounds. The emulator maps this range into the host
// process, and osmem.Handle.ReadBytes takes addresses in this range
// directly. A pointer read out of GC RAM (or zero) is treated as invalid
// for the purposes of pointer chasing.
const (
	GCRAMStart uint32 = 0x80000000
	GCRAMEnd   uint32 = 0x81800000
)

// IsValidGCPointer reports whether p looks like a usable pointer into
// GameCube main RAM. Zero, addresses below GCRAMStart, and addresses at
// or beyond GCRAMEnd are all rejected.
func IsValidGCPointer(p uint32) bool {
	return p >= GCRAMStart && p < GCRAMEnd
}

// PointerFields returns the subset of top-level fields whose Type is
// KindPointer, in stable iteration order. The returned Fields carry
// their nested Struct slice so the engine can chase them.
func (m *Map) PointerFields() []Field {
	out := make([]Field, 0, m.PointerFieldCount())
	for _, f := range m.Fields {
		if f.Type == KindPointer {
			out = append(out, f)
		}
	}
	return out
}

// PointerFieldCount reports how many top-level pointer entries exist.
func (m *Map) PointerFieldCount() int {
	n := 0
	for _, f := range m.Fields {
		if f.Type == KindPointer {
			n++
		}
	}
	return n
}

// PathInfo describes one emittable wire path for the discovery catalog.
//
// Nullable mirrors the protocol's null-on-invalidation contract: any path
// reached through a pointer can emit null when its owning pointer is invalid,
// whereas direct (top-level address) fields never do.
type PathInfo struct {
	Path     string `json:"path"`
	Type     string `json:"type"`
	Nullable bool   `json:"nullable"`
	Length   uint32 `json:"length,omitempty"`
	Debug    bool   `json:"debug,omitempty"`
	Desc     string `json:"desc,omitempty"`
}

// Catalog is the document served at GET /paths.json: every subscribable path
// the loaded map can emit, with its wire type, nullability, and documentation.
type Catalog struct {
	Game       string     `json:"game"`
	MapVersion string     `json:"mapVersion"`
	Paths      []PathInfo `json:"paths"`
}

// Paths enumerates every leaf path the map can emit, sorted by path. Direct
// fields are non-nullable; everything chased through a pointer is nullable.
// Pointer name-joining matches the engine's rule (empty components are
// skipped, so an unnamed inner pointer acts as a passthrough prefix).
func (m *Map) Paths() []PathInfo {
	var out []PathInfo
	for _, f := range m.DirectFields() {
		out = append(out, leafInfo(f, f.Name, false))
	}
	for _, f := range m.PointerFields() {
		out = appendPointerPaths(out, f, "")
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out
}

func appendPointerPaths(out []PathInfo, f Field, parentPrefix string) []PathInfo {
	prefix := joinPath(parentPrefix, f.Name)
	for _, sub := range f.Struct {
		if sub.Type == KindPointer {
			out = appendPointerPaths(out, sub, prefix)
			continue
		}
		if sub.Type == KindUnknown {
			continue
		}
		out = append(out, leafInfo(sub, joinPath(prefix, sub.Name), true))
	}
	return out
}

func leafInfo(f Field, path string, nullable bool) PathInfo {
	return PathInfo{
		Path:     path,
		Type:     f.Type.String(),
		Nullable: nullable,
		Length:   f.Length,
		Debug:    f.Debug,
		Desc:     f.Desc,
	}
}

// joinPath joins a dotted prefix and a leaf name, skipping empty components so
// an unnamed intermediate pointer acts as a passthrough (yielding
// "slippi.connection_state" rather than "slippi..connection_state"). Mirrors
// the engine's path-joining rule.
func joinPath(prefix, name string) string {
	switch {
	case prefix == "":
		return name
	case name == "":
		return prefix
	default:
		return prefix + "." + name
	}
}

// Catalog builds the served path-discovery document from the map.
func (m *Map) BuildCatalog() Catalog {
	return Catalog{
		Game:       m.GameID,
		MapVersion: m.Version,
		Paths:      m.Paths(),
	}
}
