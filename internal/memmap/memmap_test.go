package memmap

import (
	"math"
	"strings"
	"testing"
)

// TestKindDecodeBigEndian locks in the big-endian decode contract for
// every primitive Kind. GameCube memory is big-endian; the host is
// little-endian. A regression here produces plausible-looking-but-wrong
// values — exactly the kind of bug that's hard to spot in the wild.
func TestKindDecodeBigEndian(t *testing.T) {
	cases := []struct {
		name string
		kind Kind
		buf  []byte
		want any
	}{
		{"bool/zero", KindBool, []byte{0x00}, false},
		{"bool/one", KindBool, []byte{0x01}, true},
		{"bool/0xFF", KindBool, []byte{0xFF}, true},

		{"u8", KindU8, []byte{0xAB}, uint8(0xAB)},
		{"s8/positive", KindS8, []byte{0x7F}, int8(127)},
		{"s8/negative", KindS8, []byte{0xFF}, int8(-1)},

		{"u16/BE", KindU16, []byte{0x12, 0x34}, uint16(0x1234)},
		{"u16/max", KindU16, []byte{0xFF, 0xFF}, uint16(0xFFFF)},
		{"s16/negative", KindS16, []byte{0xFF, 0xFF}, int16(-1)},
		{"s16/min", KindS16, []byte{0x80, 0x00}, int16(-32768)},

		{"u32/BE", KindU32, []byte{0x12, 0x34, 0x56, 0x78}, uint32(0x12345678)},
		{"u32/dolphin-base", KindU32, []byte{0x80, 0x10, 0x00, 0x00}, uint32(0x80100000)},
		{"s32/negative", KindS32, []byte{0xFF, 0xFF, 0xFF, 0xFF}, int32(-1)},
		{"s32/min", KindS32, []byte{0x80, 0x00, 0x00, 0x00}, int32(math.MinInt32)},

		// Pi in IEEE 754 single is 0x40490FDB. GC writes that as
		// {0x40, 0x49, 0x0F, 0xDB} — host reading little-endian would
		// see 0xDB0F4940 which is a wildly different float. Test pins
		// the BE path.
		{"float32/pi", KindFloat32,
			[]byte{0x40, 0x49, 0x0F, 0xDB},
			math.Float32frombits(0x40490FDB)},
		{"float32/zero", KindFloat32,
			[]byte{0x00, 0x00, 0x00, 0x00}, float32(0)},
		{"float32/negative", KindFloat32,
			[]byte{0xBF, 0x80, 0x00, 0x00}, float32(-1)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := tc.kind.Decode(tc.buf)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.want {
				t.Fatalf("decode %s: got %T(%v), want %T(%v)",
					tc.kind, got, got, tc.want, tc.want)
			}
		})
	}
}

// TestKindDecodeTruncatedBuffer ensures every Kind's decode guards
// against short input (memmap.go:249). A panic here would crash the
// poll loop on a malformed map.
func TestKindDecodeTruncatedBuffer(t *testing.T) {
	cases := []struct {
		kind Kind
		buf  []byte // shorter than Size()
	}{
		{KindBool, nil},
		{KindU8, nil},
		{KindS8, nil},
		{KindU16, []byte{0x00}},
		{KindS16, []byte{0x00}},
		{KindU32, []byte{0x00, 0x00, 0x00}},
		{KindS32, []byte{0x00, 0x00, 0x00}},
		{KindFloat32, []byte{0x00, 0x00, 0x00}},
	}
	for _, tc := range cases {
		t.Run(tc.kind.String(), func(t *testing.T) {
			defer func() {
				if r := recover(); r != nil {
					t.Fatalf("decode panicked on short buffer: %v", r)
				}
			}()
			_, err := tc.kind.Decode(tc.buf)
			if err == nil {
				t.Fatalf("expected error on %d-byte input for %s, got nil", len(tc.buf), tc.kind)
			}
		})
	}
}

// TestKindDecodeUnknown verifies KindUnknown and KindPointer both
// produce an error (they're not directly decodable as values).
func TestKindDecodeUnknown(t *testing.T) {
	for _, k := range []Kind{KindUnknown, KindPointer} {
		_, err := k.Decode([]byte{0, 0, 0, 0, 0, 0, 0, 0})
		if err == nil {
			t.Fatalf("expected error decoding %s, got nil", k)
		}
	}
}

// TestIsValidGCPointer locks the GameCube RAM range [0x80000000,
// 0x81800000) used by the pointer-chasing FSM.
func TestIsValidGCPointer(t *testing.T) {
	cases := []struct {
		ptr  uint32
		want bool
	}{
		{0x00000000, false}, // null
		{0x00000001, false}, // low
		{0x7FFFFFFF, false}, // just below
		{0x80000000, true},  // start
		{0x80100000, true},  // typical
		{0x817FFFFF, true},  // just below end
		{0x81800000, false}, // end (exclusive)
		{0x90000000, false}, // way above
		{0xFFFFFFFF, false}, // max
	}
	for _, tc := range cases {
		got := IsValidGCPointer(tc.ptr)
		if got != tc.want {
			t.Errorf("IsValidGCPointer(0x%08x): got %v, want %v", tc.ptr, got, tc.want)
		}
	}
}

func TestParseHexU32(t *testing.T) {
	t.Run("happy paths", func(t *testing.T) {
		cases := []struct {
			in   string
			want uint32
		}{
			{"0x80100000", 0x80100000},
			{"0X80100000", 0x80100000},
			{"80100000", 0x80100000},
			{"0x0", 0},
			{"ffffffff", 0xFFFFFFFF},
			{"  0x42  ", 0x42}, // surrounding whitespace
		}
		for _, tc := range cases {
			got, err := parseHexU32(tc.in)
			if err != nil {
				t.Errorf("parseHexU32(%q) error: %v", tc.in, err)
				continue
			}
			if got != tc.want {
				t.Errorf("parseHexU32(%q): got 0x%x, want 0x%x", tc.in, got, tc.want)
			}
		}
	})

	t.Run("malformed inputs", func(t *testing.T) {
		bad := []string{
			"",
			"   ",
			"zzz",
			"0xGGGG",
			"100000000", // > 32 bits (4294967296)
		}
		for _, in := range bad {
			if _, err := parseHexU32(in); err == nil {
				t.Errorf("parseHexU32(%q): expected error, got nil", in)
			}
		}
	})
}

// TestDirectFieldsFilter verifies DirectFields returns only primitive
// top-level entries (no pointer, no unknown).
func TestDirectFieldsFilter(t *testing.T) {
	m := &Map{
		Fields: []Field{
			{Address: 0x80000001, Type: KindU8, Name: "a"},
			{Address: 0x80000002, Type: KindPointer, Name: "ptr"},
			{Address: 0x80000003, Type: KindUnknown, Name: "junk"},
			{Address: 0x80000004, Type: KindFloat32, Name: "b"},
		},
	}
	direct := m.DirectFields()
	if len(direct) != 2 {
		t.Fatalf("expected 2 direct fields, got %d: %+v", len(direct), direct)
	}
	names := map[string]bool{}
	for _, f := range direct {
		names[f.Name] = true
	}
	if !names["a"] || !names["b"] {
		t.Fatalf("expected direct={a,b}, got %v", names)
	}
	if names["ptr"] || names["junk"] {
		t.Fatalf("pointer/unknown leaked into direct fields: %v", names)
	}
}

// TestMapPaths verifies the discovery catalog: direct fields are
// non-nullable, anything chased through a pointer is nullable and carries
// its desc, and an unnamed inner pointer acts as a passthrough prefix
// (no doubled dot).
func TestMapPaths(t *testing.T) {
	m := &Map{
		GameID:  "GALE01-02",
		Version: "test",
		Fields: []Field{
			{Address: 0x80000001, Type: KindBool, Name: "match.paused"},
			{Address: 0x80000010, Type: KindPointer, Name: "player.1", Struct: []Field{
				{Offset: 0xB0, Type: KindPointer, Name: "entity", Struct: []Field{
					{Offset: 0x8C, Type: KindFloat32, Name: "facing", Desc: "1=right, -1=left"},
				}},
			}},
			// Unnamed inner pointer (passthrough): children emit at slippi.<leaf>.
			{Address: 0x80000020, Type: KindPointer, Name: "slippi", Struct: []Field{
				{Offset: 0x0, Type: KindPointer, Name: "", Struct: []Field{
					{Offset: 0x0, Type: KindU8, Name: "connection_state"},
				}},
			}},
		},
	}

	byPath := map[string]PathInfo{}
	for _, p := range m.Paths() {
		byPath[p.Path] = p
	}

	direct, ok := byPath["match.paused"]
	if !ok || direct.Nullable {
		t.Fatalf("match.paused: want present & non-nullable, got %+v (present=%v)", direct, ok)
	}

	facing, ok := byPath["player.1.entity.facing"]
	if !ok {
		t.Fatalf("player.1.entity.facing missing from catalog: %v", byPath)
	}
	if !facing.Nullable {
		t.Errorf("pointer-chased path should be nullable: %+v", facing)
	}
	if facing.Desc != "1=right, -1=left" {
		t.Errorf("desc not carried through: %q", facing.Desc)
	}
	if facing.Type != "float" {
		t.Errorf("type mismatch: got %q want float", facing.Type)
	}

	if _, ok := byPath["slippi.connection_state"]; !ok {
		t.Fatalf("passthrough path slippi.connection_state missing: %v", byPath)
	}
	for p := range byPath {
		if strings.Contains(p, "..") {
			t.Errorf("doubled dot in path (passthrough join broken): %q", p)
		}
	}

	// BuildCatalog carries map identity.
	cat := m.BuildCatalog()
	if cat.Game != "GALE01-02" || cat.MapVersion != "test" {
		t.Errorf("catalog identity wrong: %+v", cat)
	}
	if len(cat.Paths) != len(byPath) {
		t.Errorf("catalog path count %d != unique paths %d", len(cat.Paths), len(byPath))
	}
}
