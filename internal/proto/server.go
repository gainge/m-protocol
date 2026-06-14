package proto

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

// outboundBuffer is the per-client send queue depth. At ~60Hz this
// gives roughly four seconds of headroom before backpressure kicks in.
const outboundBuffer = 256

// assetContentType is the media type for served stock/series art. Hardcoded
// here so proto carries no dependency on the assets package.
const assetContentType = "image/png"

// Server is a multi-client WebSocket broadcaster. It caches the latest
// attach state and per-path values so freshly-connected clients receive
// a complete (filter-respecting) snapshot before deltas resume.
//
// In addition to /ws it serves an optional GET /lookups.json endpoint
// that returns the sidecar decode tables. See SetLookups.
type Server struct {
	addr   string
	game   string
	mapVer string
	logger *log.Logger

	mu      sync.Mutex
	state   serverState
	clients map[*clientConn]struct{}

	// Sidecar lookup data. Both fields are set together by SetLookups,
	// which is called from cmd/m-protocold/main.go after loading the
	// JSON. nil bytes → /lookups.json responds 503.
	lookupsMu      sync.RWMutex
	lookupsBytes   []byte
	lookupsVersion string

	// Base game art served over /assets/*. nil → those endpoints respond
	// 503. Set once at startup via SetAssets; read-only thereafter, so a
	// plain field guarded by the same lifecycle as lookups suffices.
	assetsMu sync.RWMutex
	assets   AssetServer

	// Path-discovery catalog served over /paths.json. nil bytes → 503.
	// Derived from the loaded map and set once at startup via SetPaths.
	pathsMu    sync.RWMutex
	pathsBytes []byte
}

// AssetServer resolves character ids to embedded art bytes. It is satisfied
// by *internal/assets.Assets; declared here as an interface so proto carries
// no dependency on the assets package.
type AssetServer interface {
	Version() string
	ManifestBytes() []byte
	Stock(charID, skin int) (data []byte, resolved string, err error)
	Series(charID int) (data []byte, resolved string, err error)
}

type serverState struct {
	attached bool
	process  string
	pid      uint32
	tick     uint64
	values   map[string]any
}

type clientConn struct {
	ws       *websocket.Conn
	outbound chan Message
	done     chan struct{}
	filter   *Filter
	addr     string
	closeOne sync.Once

	// Number of frames dropped because outbound was full since the
	// last `lagged` notice. Atomic so the broadcast goroutine and
	// the writer can both touch it without locking.
	dropped uint64
}

// NewServer constructs a server bound to addr (e.g. "127.0.0.1:43501")
// that advertises game and mapVersion in its welcome frame.
func NewServer(addr, game, mapVersion string, logger *log.Logger) *Server {
	return &Server{
		addr:    addr,
		game:    game,
		mapVer:  mapVersion,
		logger:  logger,
		state:   serverState{values: make(map[string]any)},
		clients: make(map[*clientConn]struct{}),
	}
}

// SetLookups attaches the sidecar JSON document and its version. Pass
// nil bytes to disable the /lookups.json endpoint (it will respond 503).
// Safe to call before or after ListenAndServe begins serving.
func (s *Server) SetLookups(b []byte, version string) {
	s.lookupsMu.Lock()
	s.lookupsBytes = b
	s.lookupsVersion = version
	s.lookupsMu.Unlock()
}

func (s *Server) snapshotLookupsVersion() string {
	s.lookupsMu.RLock()
	defer s.lookupsMu.RUnlock()
	return s.lookupsVersion
}

// SetPaths attaches the path-discovery catalog served at /paths.json. Pass
// nil bytes to disable the endpoint (it will respond 503). The catalog is
// versioned by the map's version (already advertised in welcome), so it adds
// no new welcome field. Safe to call before serving.
func (s *Server) SetPaths(b []byte) {
	s.pathsMu.Lock()
	s.pathsBytes = b
	s.pathsMu.Unlock()
}

// SetAssets attaches the base-art server backing /assets/*. Pass nil to leave
// those endpoints disabled (they respond 503). Safe to call before serving.
func (s *Server) SetAssets(a AssetServer) {
	s.assetsMu.Lock()
	s.assets = a
	s.assetsMu.Unlock()
}

func (s *Server) snapshotAssets() AssetServer {
	s.assetsMu.RLock()
	defer s.assetsMu.RUnlock()
	return s.assets
}

func (s *Server) snapshotAssetsVersion() string {
	if a := s.snapshotAssets(); a != nil {
		return a.Version()
	}
	return ""
}

// ListenAndServe binds the HTTP listener and blocks until ctx is done
// or the listener errors. It does not return ErrServerClosed on a
// graceful shutdown.
func (s *Server) ListenAndServe(ctx context.Context) error {
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", s.handleWS)
	mux.HandleFunc("/lookups.json", s.handleLookups)
	mux.HandleFunc("/paths.json", s.handlePaths)
	mux.HandleFunc("/assets/manifest.json", s.handleAssetManifest)
	mux.HandleFunc("/assets/stock/", s.handleAssetStock)
	mux.HandleFunc("/assets/series/", s.handleAssetSeries)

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

func (s *Server) OnAttach(process string, pid uint32) {
	s.mu.Lock()
	s.state.attached = true
	s.state.process = process
	s.state.pid = pid
	s.state.values = make(map[string]any)
	s.state.tick = 0
	clients := s.snapshotClients()
	s.mu.Unlock()
	msg := Message{Type: TypeAttach, Process: process, PID: pid}
	for _, cc := range clients {
		s.send(cc, msg, false)
	}
}

func (s *Server) OnDetach() {
	s.mu.Lock()
	s.state.attached = false
	s.state.process = ""
	s.state.pid = 0
	s.state.values = make(map[string]any)
	clients := s.snapshotClients()
	s.mu.Unlock()
	msg := Message{Type: TypeDetach}
	for _, cc := range clients {
		s.send(cc, msg, false)
	}
}

func (s *Server) OnSnapshot(tick uint64, values map[string]any) {
	s.mu.Lock()
	s.state.tick = tick
	s.state.values = make(map[string]any, len(values))
	for k, v := range values {
		s.state.values[k] = v
	}
	clients := s.snapshotClients()
	s.mu.Unlock()
	for _, cc := range clients {
		filtered := cc.filter.Apply(values)
		if filtered == nil && !cc.filter.matchAll {
			continue
		}
		s.send(cc, Message{Type: TypeSnapshot, Tick: tick, Values: filtered}, true)
	}
}

func (s *Server) OnDelta(tick uint64, values map[string]any) {
	if len(values) == 0 {
		return
	}
	s.mu.Lock()
	s.state.tick = tick
	for k, v := range values {
		s.state.values[k] = v
	}
	clients := s.snapshotClients()
	s.mu.Unlock()
	for _, cc := range clients {
		filtered := cc.filter.Apply(values)
		if len(filtered) == 0 {
			continue
		}
		s.send(cc, Message{Type: TypeDelta, Tick: tick, Values: filtered}, true)
	}
}

// snapshotClients copies the clients set under the lock so the caller
// can iterate it without holding mu across the I/O.
func (s *Server) snapshotClients() []*clientConn {
	out := make([]*clientConn, 0, len(s.clients))
	for c := range s.clients {
		out = append(out, c)
	}
	return out
}

// send enqueues a message on a client's outbound queue. When droppable
// is true (snapshot/delta), a full queue causes the message to be
// dropped and the client's dropped counter incremented; the writer
// goroutine emits a `lagged` notice on its next successful drain.
// Lifecycle messages (welcome/attach/detach/lagged) are non-droppable;
// if those overflow, we close the client (something is very wrong).
func (s *Server) send(cc *clientConn, msg Message, droppable bool) {
	select {
	case <-cc.done:
		return
	default:
	}
	select {
	case cc.outbound <- msg:
	default:
		if droppable {
			atomic.AddUint64(&cc.dropped, 1)
			return
		}
		s.logger.Printf("client %s: lifecycle send blocked, closing", cc.addr)
		s.dropClient(cc, websocket.StatusPolicyViolation, "outbound blocked")
	}
}

func (s *Server) dropClient(cc *clientConn, code websocket.StatusCode, reason string) {
	s.mu.Lock()
	delete(s.clients, cc)
	s.mu.Unlock()
	closeClient(cc, code, reason)
}

// --- HTTP / WS handler -----------------------------------------------------

// handleLookups serves the optional sidecar JSON document. If no
// lookups have been registered via SetLookups the handler responds 503;
// the daemon is still fully usable over /ws.
func (s *Server) handleLookups(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.lookupsMu.RLock()
	body := s.lookupsBytes
	s.lookupsMu.RUnlock()
	if body == nil {
		http.Error(w, "lookups sidecar not available", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	_, _ = w.Write(body)
}

// handlePaths serves the path-discovery catalog. If no catalog has been
// registered via SetPaths the handler responds 503; the daemon is still
// fully usable over /ws.
func (s *Server) handlePaths(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.pathsMu.RLock()
	body := s.pathsBytes
	s.pathsMu.RUnlock()
	if body == nil {
		http.Error(w, "path catalog not available", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	_, _ = w.Write(body)
}

// handleAssetManifest serves the base-art index. 503 when assets are disabled.
func (s *Server) handleAssetManifest(w http.ResponseWriter, r *http.Request) {
	if !assetMethodOK(w, r) {
		return
	}
	a := s.snapshotAssets()
	if a == nil {
		http.Error(w, "assets not available", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	_, _ = w.Write(a.ManifestBytes())
}

// handleAssetStock serves GET /assets/stock/{character}/{skin}. The daemon
// resolves the fallback chain (unknown character → wireframe, out-of-range
// skin → skin 0), so the response is the resolved art with 200; the
// X-Asset-Resolved header reports which file was actually served. The skin
// segment is optional and defaults to 0.
func (s *Server) handleAssetStock(w http.ResponseWriter, r *http.Request) {
	rest, ok := assetPath(w, r, "/assets/stock/")
	if !ok {
		return
	}
	a := s.snapshotAssets()
	if a == nil {
		http.Error(w, "assets not available", http.StatusServiceUnavailable)
		return
	}
	parts := strings.Split(rest, "/")
	charID, err := strconv.Atoi(parts[0])
	if err != nil {
		http.Error(w, "character id must be an integer", http.StatusBadRequest)
		return
	}
	skin := 0
	if len(parts) > 1 && parts[1] != "" {
		if skin, err = strconv.Atoi(parts[1]); err != nil {
			http.Error(w, "skin must be an integer", http.StatusBadRequest)
			return
		}
	}
	data, resolved, err := a.Stock(charID, skin)
	serveAsset(w, r, data, resolved, err)
}

// handleAssetSeries serves GET /assets/series/{character}.
func (s *Server) handleAssetSeries(w http.ResponseWriter, r *http.Request) {
	rest, ok := assetPath(w, r, "/assets/series/")
	if !ok {
		return
	}
	a := s.snapshotAssets()
	if a == nil {
		http.Error(w, "assets not available", http.StatusServiceUnavailable)
		return
	}
	charID, err := strconv.Atoi(strings.Split(rest, "/")[0])
	if err != nil {
		http.Error(w, "character id must be an integer", http.StatusBadRequest)
		return
	}
	data, resolved, err := a.Series(charID)
	serveAsset(w, r, data, resolved, err)
}

func assetMethodOK(w http.ResponseWriter, r *http.Request) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return false
	}
	return true
}

// assetPath validates the method and returns the path remainder after prefix.
func assetPath(w http.ResponseWriter, r *http.Request, prefix string) (string, bool) {
	if !assetMethodOK(w, r) {
		return "", false
	}
	rest := strings.TrimPrefix(r.URL.Path, prefix)
	if rest == "" {
		http.Error(w, "character id required", http.StatusBadRequest)
		return "", false
	}
	return rest, true
}

// serveAsset writes resolved PNG bytes, or 404 when even the fallback art is
// missing (a build error, not a runtime case). The X-Asset-Resolved header
// always reports the filename the daemon attempted.
func serveAsset(w http.ResponseWriter, r *http.Request, data []byte, resolved string, err error) {
	w.Header().Set("X-Asset-Resolved", resolved)
	w.Header().Set("Access-Control-Allow-Origin", "*")
	if err != nil {
		http.Error(w, "asset not found: "+resolved, http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", assetContentType)
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	_, _ = w.Write(data)
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	addr := r.RemoteAddr
	origin := r.Header.Get("Origin")
	userAgent := r.Header.Get("User-Agent")
	s.logger.Printf("client %s upgrading: origin=%q ua=%q", addr, origin, userAgent)

	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
		CompressionMode:    websocket.CompressionDisabled,
	})
	if err != nil {
		s.logger.Printf("accept ws: %v", err)
		return
	}
	defer c.Close(websocket.StatusInternalError, "")

	ctx := r.Context()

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
		s.logger.Printf("client %s: protocol mismatch: client=%q daemon=%q",
			addr, hello.Protocol, Version)
		_ = c.Close(websocket.StatusPolicyViolation,
			fmt.Sprintf("protocol mismatch (daemon=%s)", Version))
		return
	}

	filter := NewFilter(hello.Subscribe)
	cc := &clientConn{
		ws:       c,
		outbound: make(chan Message, outboundBuffer),
		done:     make(chan struct{}),
		filter:   filter,
		addr:     addr,
	}

	// Build the connection's initial frame burst under lock so the
	// snapshot can't interleave with an in-flight OnSnapshot/OnDelta.
	s.mu.Lock()
	s.clients[cc] = struct{}{}
	welcome := Message{
		Type:                 TypeWelcome,
		Protocol:             Version,
		Game:                 s.game,
		MapVersion:           s.mapVer,
		LookupsVersion:       s.snapshotLookupsVersion(),
		AssetsVersion:        s.snapshotAssetsVersion(),
		Tick:                 s.state.tick,
		SubscriptionWarnings: filter.Warnings(),
	}
	cc.outbound <- welcome
	if s.state.attached {
		cc.outbound <- Message{Type: TypeAttach, Process: s.state.process, PID: s.state.pid}
		if len(s.state.values) > 0 {
			values := filter.Apply(s.state.values)
			if values != nil || filter.matchAll {
				cc.outbound <- Message{
					Type:   TypeSnapshot,
					Tick:   s.state.tick,
					Values: values,
				}
			}
		}
	} else {
		cc.outbound <- Message{Type: TypeDetach}
	}
	clientCount := len(s.clients)
	s.mu.Unlock()

	s.logger.Printf("client %s connected (subscribe=%v); %d total client(s)",
		addr, hello.Subscribe, clientCount)
	for _, w := range filter.Warnings() {
		s.logger.Printf("client %s: subscribe warning: %s", addr, w)
	}

	go s.writeLoop(ctx, cc)
	s.readLoop(ctx, cc)

	// Reader has exited (client closed or errored). Remove this client.
	s.mu.Lock()
	delete(s.clients, cc)
	remaining := len(s.clients)
	s.mu.Unlock()
	closeClient(cc, websocket.StatusNormalClosure, "")
	s.logger.Printf("client %s disconnected; %d remaining", addr, remaining)
}

func (s *Server) writeLoop(ctx context.Context, cc *clientConn) {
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
			// If we dropped frames since the last successful drain,
			// send a `lagged` notice before this message so the client
			// learns it missed deltas.
			if dropped := atomic.SwapUint64(&cc.dropped, 0); dropped > 0 {
				laggedCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
				err := wsjson.Write(laggedCtx, cc.ws,
					Message{Type: TypeLagged, Dropped: dropped})
				cancel()
				if err != nil {
					s.logger.Printf("client %s lagged write: %v", cc.addr, err)
					s.dropClient(cc, websocket.StatusInternalError, "write failed")
					return
				}
			}
			writeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			err := wsjson.Write(writeCtx, cc.ws, msg)
			cancel()
			if err != nil {
				s.logger.Printf("client %s write: %v", cc.addr, err)
				s.dropClient(cc, websocket.StatusInternalError, "write failed")
				return
			}
		}
	}
}

func (s *Server) readLoop(ctx context.Context, cc *clientConn) {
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
			return
		}
		s.logger.Printf("client %s sent unexpected message type=%q", cc.addr, ignored.Type)
	}
}

func closeClient(cc *clientConn, code websocket.StatusCode, reason string) {
	cc.closeOne.Do(func() {
		close(cc.done)
		_ = cc.ws.Close(code, reason)
	})
}
