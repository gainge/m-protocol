package proto

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"sync"
	"time"

	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

// outboundBuffer is the per-client send queue depth. At ~60Hz this
// gives roughly four seconds of headroom before a slow client gets
// dropped — generous for milestone 4 since each session has at most
// one client.
const outboundBuffer = 256

// Server is a single-client WebSocket broadcaster. It caches the
// latest attach state and per-path values so a freshly-connected
// client receives a complete snapshot before deltas resume.
type Server struct {
	addr   string
	game   string
	mapVer string
	logger *log.Logger

	mu     sync.Mutex
	state  serverState
	client *clientConn
}

type serverState struct {
	attached bool
	process  string
	pid      uint32
	frame    uint64
	values   map[string]any
}

type clientConn struct {
	ws       *websocket.Conn
	outbound chan Message
	done     chan struct{}
	closeOne sync.Once
}

// NewServer constructs a server bound to addr (e.g. "127.0.0.1:43501")
// that advertises game and mapVersion in its welcome frame.
func NewServer(addr, game, mapVersion string, logger *log.Logger) *Server {
	return &Server{
		addr:   addr,
		game:   game,
		mapVer: mapVersion,
		logger: logger,
		state:  serverState{values: make(map[string]any)},
	}
}

// ListenAndServe binds the HTTP listener and blocks until ctx is done
// or the listener errors. It does not return ErrServerClosed on a
// graceful shutdown.
func (s *Server) ListenAndServe(ctx context.Context) error {
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", s.handleWS)

	srv := &http.Server{
		Addr:              s.addr,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}

	shutdownDone := make(chan struct{})
	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
		close(shutdownDone)
	}()

	s.logger.Printf("ws server listening on ws://%s/ws", s.addr)
	err := srv.ListenAndServe()
	<-shutdownDone
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

// --- session inputs (called by the poll loop) ------------------------------

// OnAttach updates the cached attach state and notifies the current
// client (if any). Call with an empty values map; the snapshot comes
// from the next OnSnapshot.
func (s *Server) OnAttach(process string, pid uint32) {
	s.mu.Lock()
	s.state.attached = true
	s.state.process = process
	s.state.pid = pid
	s.state.values = make(map[string]any)
	s.state.frame = 0
	msg := Message{Type: TypeAttach, Process: process, PID: pid}
	s.mu.Unlock()
	s.broadcast(msg)
}

// OnDetach updates cached state and notifies the current client.
func (s *Server) OnDetach() {
	s.mu.Lock()
	s.state.attached = false
	s.state.process = ""
	s.state.pid = 0
	s.state.values = make(map[string]any)
	msg := Message{Type: TypeDetach}
	s.mu.Unlock()
	s.broadcast(msg)
}

// OnSnapshot stores the full state and broadcasts a snapshot frame.
// Called after the engine's first successful poll of an attach.
func (s *Server) OnSnapshot(frame uint64, values map[string]any) {
	s.mu.Lock()
	s.state.frame = frame
	s.state.values = make(map[string]any, len(values))
	for k, v := range values {
		s.state.values[k] = v
	}
	msg := Message{Type: TypeSnapshot, Frame: frame, Values: copyMap(values)}
	s.mu.Unlock()
	s.broadcast(msg)
}

// OnDelta merges new values into cached state and broadcasts a delta.
func (s *Server) OnDelta(frame uint64, values map[string]any) {
	if len(values) == 0 {
		return
	}
	s.mu.Lock()
	s.state.frame = frame
	for k, v := range values {
		s.state.values[k] = v
	}
	msg := Message{Type: TypeDelta, Frame: frame, Values: copyMap(values)}
	s.mu.Unlock()
	s.broadcast(msg)
}

// --- internals -------------------------------------------------------------

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	addr := r.RemoteAddr
	origin := r.Header.Get("Origin")
	userAgent := r.Header.Get("User-Agent")
	s.logger.Printf("client %s upgrading: origin=%q ua=%q", addr, origin, userAgent)

	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		// Local-only daemon: skip Origin checks. CORS-style pairing
		// is a post-v1 item per docs/plan.md.
		InsecureSkipVerify: true,
		// Disable permessage-deflate. nhooyr.io/websocket negotiates
		// compression by default, which interops poorly with some
		// browser builds — the upgrade succeeds but the first frame
		// never decodes, surfacing as a read-deadline-exceeded hang.
		// Bandwidth on 127.0.0.1 isn't a concern.
		CompressionMode: websocket.CompressionDisabled,
	})
	if err != nil {
		s.logger.Printf("accept ws: %v", err)
		return
	}
	defer c.Close(websocket.StatusInternalError, "")

	ctx := r.Context()

	// Block read for hello.
	var hello Message
	readStart := time.Now()
	readCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	err = wsjson.Read(readCtx, c, &hello)
	cancel()
	if err != nil {
		s.logger.Printf("client %s: hello read failed after %v: %v",
			addr, time.Since(readStart).Round(time.Millisecond), err)
		_ = c.Close(websocket.StatusPolicyViolation, "expected hello")
		return
	}
	if hello.Type != TypeHello {
		s.logger.Printf("client %s: first message type %q, want %q", addr, hello.Type, TypeHello)
		_ = c.Close(websocket.StatusPolicyViolation, "expected hello")
		return
	}
	if hello.Protocol != Version {
		s.logger.Printf("client %s: protocol mismatch: client=%q daemon=%q", addr, hello.Protocol, Version)
		_ = c.Close(websocket.StatusPolicyViolation,
			fmt.Sprintf("protocol mismatch (daemon=%s)", Version))
		return
	}

	// Build the connection's initial frame burst under lock so we
	// can't interleave with a session call.
	s.mu.Lock()
	// Single-client policy: politely close any prior connection so
	// the new one wins. Milestone 5 lifts this.
	if s.client != nil {
		prev := s.client
		s.client = nil
		go closeClient(prev, websocket.StatusGoingAway, "replaced by new client")
	}
	cc := &clientConn{
		ws:       c,
		outbound: make(chan Message, outboundBuffer),
		done:     make(chan struct{}),
	}
	s.client = cc

	welcome := Message{
		Type:       TypeWelcome,
		Protocol:   Version,
		Game:       s.game,
		MapVersion: s.mapVer,
		Frame:      s.state.frame,
	}
	cc.outbound <- welcome
	if s.state.attached {
		cc.outbound <- Message{Type: TypeAttach, Process: s.state.process, PID: s.state.pid}
		if len(s.state.values) > 0 {
			cc.outbound <- Message{
				Type:   TypeSnapshot,
				Frame:  s.state.frame,
				Values: copyMap(s.state.values),
			}
		}
	} else {
		cc.outbound <- Message{Type: TypeDetach}
	}
	s.mu.Unlock()

	s.logger.Printf("client %s connected (subscribe=%v ignored)", addr, hello.Subscribe)

	// Spawn the writer; run the reader inline. The reader is mostly a
	// liveness check — milestone 4 has no other client→server frames.
	go s.writeLoop(ctx, cc, addr)
	s.readLoop(ctx, cc, addr)

	// Reader has exited (client closed or errored). Detach this client
	// from the server if it's still the active one.
	s.mu.Lock()
	if s.client == cc {
		s.client = nil
	}
	s.mu.Unlock()
	closeClient(cc, websocket.StatusNormalClosure, "")
	s.logger.Printf("client %s disconnected", addr)
}

func (s *Server) writeLoop(ctx context.Context, cc *clientConn, addr string) {
	for {
		select {
		case <-cc.done:
			return
		case <-ctx.Done():
			return
		case msg, ok := <-cc.outbound:
			if !ok {
				return
			}
			writeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			err := wsjson.Write(writeCtx, cc.ws, msg)
			cancel()
			if err != nil {
				s.logger.Printf("client %s write: %v", addr, err)
				closeClient(cc, websocket.StatusInternalError, "write failed")
				return
			}
		}
	}
}

func (s *Server) readLoop(ctx context.Context, cc *clientConn, addr string) {
	// Drain any inbound frames. Milestone 4 has no per-tick client
	// messages, so any unexpected message just gets logged.
	for {
		select {
		case <-ctx.Done():
			return
		case <-cc.done:
			return
		default:
		}
		var ignored Message
		if err := wsjson.Read(ctx, cc.ws, &ignored); err != nil {
			// Normal: client closed connection.
			return
		}
		s.logger.Printf("client %s sent unexpected message type=%q", addr, ignored.Type)
	}
}

func (s *Server) broadcast(msg Message) {
	s.mu.Lock()
	cc := s.client
	s.mu.Unlock()
	if cc == nil {
		return
	}
	select {
	case cc.outbound <- msg:
	default:
		// Slow client — close it. Milestone 5 will add a `lagged`
		// notice + per-client filter so this case is rarer.
		s.logger.Printf("client outbound full, closing (lagged)")
		closeClient(cc, websocket.StatusPolicyViolation, "lagged")
		s.mu.Lock()
		if s.client == cc {
			s.client = nil
		}
		s.mu.Unlock()
	}
}

func closeClient(cc *clientConn, code websocket.StatusCode, reason string) {
	cc.closeOne.Do(func() {
		close(cc.done)
		_ = cc.ws.Close(code, reason)
	})
}

func copyMap(in map[string]any) map[string]any {
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}
