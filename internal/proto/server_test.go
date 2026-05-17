package proto

import (
	"context"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

// newTestServer spins up the proto server's WS handler on an httptest
// listener and returns the ws:// URL. Cleanup is registered with t.
func newTestServer(t *testing.T) (*Server, string) {
	t.Helper()
	logger := log.New(io.Discard, "", 0)
	srv := NewServer("test", "GALE01-02", "test-map-v1", logger)

	mux := http.NewServeMux()
	mux.HandleFunc("/ws", srv.handleWS)
	mux.HandleFunc("/lookups.json", srv.handleLookups)
	hs := httptest.NewServer(mux)
	t.Cleanup(hs.Close)

	wsURL := "ws" + strings.TrimPrefix(hs.URL, "http")
	return srv, wsURL
}

// dialAndHello connects, sends a valid hello with the given subscribe
// list, and returns the client connection. It registers cleanup that
// closes the conn.
func dialAndHello(t *testing.T, wsURL string, subscribe []string) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	c, _, err := websocket.Dial(ctx, wsURL+"/ws", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { _ = c.Close(websocket.StatusNormalClosure, "") })

	hello := Message{Type: TypeHello, Protocol: Version, Subscribe: subscribe}
	if err := wsjson.Write(ctx, c, hello); err != nil {
		t.Fatalf("write hello: %v", err)
	}
	return c
}

func readMsg(t *testing.T, c *websocket.Conn, timeout time.Duration) Message {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	var msg Message
	if err := wsjson.Read(ctx, c, &msg); err != nil {
		t.Fatalf("read message: %v", err)
	}
	return msg
}

func TestHandshakeHelloWelcome(t *testing.T) {
	_, wsURL := newTestServer(t)
	c := dialAndHello(t, wsURL, nil)

	msg := readMsg(t, c, 2*time.Second)
	if msg.Type != TypeWelcome {
		t.Fatalf("expected welcome, got %q", msg.Type)
	}
	if msg.Protocol != Version {
		t.Errorf("welcome.protocol: got %q, want %q", msg.Protocol, Version)
	}
	if msg.Game != "GALE01-02" {
		t.Errorf("welcome.game: got %q, want GALE01-02", msg.Game)
	}
	if msg.MapVersion != "test-map-v1" {
		t.Errorf("welcome.mapVersion: got %q, want test-map-v1", msg.MapVersion)
	}
}

func TestHandshakeRejectsBadProtocol(t *testing.T) {
	_, wsURL := newTestServer(t)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	c, _, err := websocket.Dial(ctx, wsURL+"/ws", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer c.Close(websocket.StatusNormalClosure, "")

	if err := wsjson.Write(ctx, c, Message{Type: TypeHello, Protocol: "999"}); err != nil {
		t.Fatalf("write hello: %v", err)
	}

	// Next read should error with a close frame.
	var msg Message
	err = wsjson.Read(ctx, c, &msg)
	if err == nil {
		t.Fatalf("expected close after bad protocol, got msg %+v", msg)
	}
	status := websocket.CloseStatus(err)
	if status != websocket.StatusPolicyViolation {
		t.Errorf("expected StatusPolicyViolation, got %v (err=%v)", status, err)
	}
}

func TestHandshakeRejectsMissingHello(t *testing.T) {
	_, wsURL := newTestServer(t)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	c, _, err := websocket.Dial(ctx, wsURL+"/ws", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer c.Close(websocket.StatusNormalClosure, "")

	// Send a non-hello message as the first frame.
	if err := wsjson.Write(ctx, c, Message{Type: TypeDelta}); err != nil {
		t.Fatalf("write: %v", err)
	}

	var msg Message
	err = wsjson.Read(ctx, c, &msg)
	if err == nil {
		t.Fatalf("expected close, got msg %+v", msg)
	}
	if status := websocket.CloseStatus(err); status != websocket.StatusPolicyViolation {
		t.Errorf("expected StatusPolicyViolation, got %v (err=%v)", status, err)
	}
}

// TestInitialSnapshotAfterAttach verifies a late-joining client gets a
// filter-respecting snapshot of cached state in the documented order:
// welcome → attach → snapshot.
func TestInitialSnapshotAfterAttach(t *testing.T) {
	srv, wsURL := newTestServer(t)

	srv.OnAttach("Dolphin", 1234)
	srv.OnSnapshot(7, map[string]any{
		"match.paused":     false,
		"player.1.percent": uint32(0),
		"player.2.percent": uint32(0),
	})

	c := dialAndHello(t, wsURL, []string{"player.1.*"})

	welcome := readMsg(t, c, 2*time.Second)
	if welcome.Type != TypeWelcome {
		t.Fatalf("frame 1: expected welcome, got %q", welcome.Type)
	}
	if welcome.Frame != 7 {
		t.Errorf("welcome.frame: got %d, want 7 (latest cached)", welcome.Frame)
	}

	attach := readMsg(t, c, 2*time.Second)
	if attach.Type != TypeAttach {
		t.Fatalf("frame 2: expected attach, got %q", attach.Type)
	}
	if attach.Process != "Dolphin" || attach.PID != 1234 {
		t.Errorf("attach: got process=%q pid=%d", attach.Process, attach.PID)
	}

	snap := readMsg(t, c, 2*time.Second)
	if snap.Type != TypeSnapshot {
		t.Fatalf("frame 3: expected snapshot, got %q", snap.Type)
	}
	if _, ok := snap.Values["player.1.percent"]; !ok {
		t.Errorf("snapshot missing player.1.percent: %+v", snap.Values)
	}
	if _, ok := snap.Values["player.2.percent"]; ok {
		t.Errorf("snapshot leaked player.2.percent past filter: %+v", snap.Values)
	}
	if _, ok := snap.Values["match.paused"]; ok {
		t.Errorf("snapshot leaked match.paused past filter: %+v", snap.Values)
	}
}

func TestDeltaFilteredAfterConnect(t *testing.T) {
	srv, wsURL := newTestServer(t)
	srv.OnAttach("Dolphin", 1)

	c := dialAndHello(t, wsURL, []string{"match.*"})

	// Drain welcome + attach. (No snapshot — values map is empty.)
	_ = readMsg(t, c, 2*time.Second) // welcome
	_ = readMsg(t, c, 2*time.Second) // attach

	srv.OnDelta(10, map[string]any{
		"match.paused":     true,
		"player.1.percent": uint32(42), // filtered out
	})

	msg := readMsg(t, c, 2*time.Second)
	if msg.Type != TypeDelta {
		t.Fatalf("expected delta, got %q", msg.Type)
	}
	if v, ok := msg.Values["match.paused"]; !ok || v != true {
		t.Errorf("delta missing match.paused=true: %+v", msg.Values)
	}
	if _, ok := msg.Values["player.1.percent"]; ok {
		t.Errorf("filter leak: delta contains player.1.percent: %+v", msg.Values)
	}

	// A delta whose paths are all filtered out should produce no frame
	// at all (server.go:190-191).
	srv.OnDelta(11, map[string]any{"player.1.percent": uint32(99)})
	srv.OnDelta(12, map[string]any{"match.paused": false}) // this one passes filter

	msg = readMsg(t, c, 2*time.Second)
	if msg.Type != TypeDelta || msg.Frame != 12 {
		t.Fatalf("expected delta frame=12 (frame 11 fully filtered), got %+v", msg)
	}
}

// TestLaggedEmittedOnBackpressure proves that when a client's outbound
// queue overflows, the server drops frames silently AND announces the
// drop count via a `lagged` message on the next successful drain.
func TestLaggedEmittedOnBackpressure(t *testing.T) {
	srv, wsURL := newTestServer(t)
	srv.OnAttach("Dolphin", 1)

	c := dialAndHello(t, wsURL, nil) // matchAll
	defer c.Close(websocket.StatusNormalClosure, "")

	// Drain welcome + attach so the writer goroutine starts pulling
	// from the outbound channel — we want subsequent backpressure to
	// hit the *channel*, not the unread WS frames.
	_ = readMsg(t, c, 2*time.Second) // welcome
	_ = readMsg(t, c, 2*time.Second) // attach

	// Now stop reading. The client's outbound chan buffers 256; the
	// next blast must exceed it so the server drops and increments the
	// `dropped` counter. Send well above outboundBuffer to be safe —
	// each delta is independent so order doesn't matter for the count.
	const blast = outboundBuffer * 3
	for i := 0; i < blast; i++ {
		srv.OnDelta(uint64(i+1), map[string]any{"x": uint32(i)})
	}

	// Allow the writer goroutine a moment to flush whatever it can to
	// the (unread) socket buffer before we begin draining. This is the
	// only sleep in the test — bounded and short.
	time.Sleep(100 * time.Millisecond)

	// Drain the connection looking for a `lagged` frame. We may
	// receive a few delta frames before lagged appears (the writer
	// flushes buffered frames from before the queue filled).
	deadline := time.Now().Add(3 * time.Second)
	sawLagged := false
	var laggedDropped uint64
	for time.Now().Before(deadline) {
		ctx, cancel := context.WithTimeout(context.Background(), 1*time.Second)
		var msg Message
		err := wsjson.Read(ctx, c, &msg)
		cancel()
		if err != nil {
			break
		}
		if msg.Type == TypeLagged {
			sawLagged = true
			laggedDropped = msg.Dropped
			break
		}
	}

	if !sawLagged {
		t.Fatalf("expected a `lagged` frame after dropping %d deltas; queue depth = %d", blast, outboundBuffer)
	}
	if laggedDropped == 0 {
		t.Errorf("lagged.dropped = 0, expected > 0")
	}
}

// TestLookupsHTTP503WhenUnset ensures the /lookups.json sidecar handler
// responds 503 when no lookups are loaded (server.go:251-253).
func TestLookupsHTTP503WhenUnset(t *testing.T) {
	_, wsURL := newTestServer(t)
	httpURL := "http" + strings.TrimPrefix(wsURL, "ws")

	resp, err := http.Get(httpURL + "/lookups.json")
	if err != nil {
		t.Fatalf("GET /lookups.json: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Errorf("expected 503 when lookups unset, got %d", resp.StatusCode)
	}
}

func TestLookupsHTTP200WhenSet(t *testing.T) {
	srv, wsURL := newTestServer(t)
	srv.SetLookups([]byte(`{"version":"2026-05-16","tables":{}}`), "2026-05-16")
	httpURL := "http" + strings.TrimPrefix(wsURL, "ws")

	resp, err := http.Get(httpURL + "/lookups.json")
	if err != nil {
		t.Fatalf("GET /lookups.json: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	body, _ := io.ReadAll(resp.Body)
	if !strings.Contains(string(body), `"version":"2026-05-16"`) {
		t.Errorf("body missing expected sidecar content: %s", body)
	}

	// Welcome frame should now advertise the lookups version too.
	c := dialAndHello(t, wsURL, nil)
	welcome := readMsg(t, c, 2*time.Second)
	if welcome.LookupsVersion != "2026-05-16" {
		t.Errorf("welcome.lookupsVersion: got %q, want 2026-05-16", welcome.LookupsVersion)
	}
}
