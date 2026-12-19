package bridge

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"math/rand/v2"
	"net"
	"net/http"
	"strconv"
	"sync"
	"syscall"
	"time"
	"unicode/utf16"
)

// State is an immutable snapshot. Changed closes on the next role, error or tool update.
// A nil Tools slice means disconnected. A connected panel may offer zero tools.
type State struct {
	Role    string
	Problem string
	Tools   []Message
	Changed <-chan struct{}
}

type Bridge struct {
	addr, token string
	log         func(string)
	ctx         context.Context
	cancel      context.CancelFunc
	done        chan struct{}

	mu            sync.Mutex
	role, problem string
	changed       chan struct{}
	tools         []Message
	toolFrame     Message
	// The upstream is the panel on a hub, or the hub on a relay.
	upstream *peer
	relays   map[*peer]bool
	session  string
	// On a relay: the session the hub gave this connection when it became ready. Its calls are signed for it.
	relaySession string
	seq          uint64
	pending      map[string]pending
	// This process's session key (nil if it could not be made: then it never registers).
	key *sessionKey
	// The connected panel announced the session-proof capability.
	panelProves bool
	// The terminal session this process belongs to, if the helper started it: its id and
	// the secret only the helper and this process know (see terminal.go). Nil otherwise.
	terminal *terminalProof
}

type pending struct {
	relay   *peer
	relayID string
	local   chan Message
}

func (p pending) deliver(m Message) {
	if p.relay != nil {
		m["id"] = p.relayID
		p.relay.send(m)
	} else {
		p.local <- m
	}
}

// Option tunes Start.
type Option func(*Bridge)

// WithTerminalSession makes the bridge prove that it belongs to the helper-started terminal
// session `id`, whose secret the helper wrote to its private folder. Empty values change nothing.
func WithTerminalSession(id, secret string) Option {
	return func(b *Bridge) {
		if validTerminalID(id) && validTerminalSecret(secret) {
			b.terminal = &terminalProof{id: id, secret: secret}
		}
	}
}

func Start(port int, token string, log func(string), opts ...Option) *Bridge {
	ctx, cancel := context.WithCancel(context.Background())
	if log == nil {
		log = func(string) {}
	}
	b := &Bridge{addr: "127.0.0.1:" + strconv.Itoa(port), token: token, log: log, ctx: ctx, cancel: cancel, done: make(chan struct{}),
		changed: make(chan struct{}), relays: make(map[*peer]bool), pending: make(map[string]pending), session: randomHex(6)}
	for _, opt := range opts {
		opt(b)
	}
	if key, err := newSessionKey(); err == nil {
		b.key = key
	} else {
		log("no session key (" + err.Error() + "); this client's tabs will not survive a bridge change")
	}
	if len(utf16.Encode([]rune(token))) < 32 {
		b.problem = NoToken
		log(NoToken)
		close(b.done)
	} else {
		go b.establish(port)
	}
	return b
}

// Close ends this client's session cleanly (the panel cleans up at once, §3.4) and stops.
func (b *Bridge) Close() { b.farewell(); b.cancel(); <-b.done }

func (b *Bridge) State() State {
	b.mu.Lock()
	defer b.mu.Unlock()
	return State{b.role, b.problem, b.tools, b.changed}
}

func (b *Bridge) changedLocked() {
	close(b.changed)
	b.changed = make(chan struct{})
}

func (b *Bridge) setRole(role, problem string) {
	b.mu.Lock()
	b.role, b.problem = role, problem
	b.changedLocked()
	b.mu.Unlock()
}

func jitter(ms int) time.Duration { return time.Duration(ms+rand.IntN(ms)) * time.Millisecond }

func (b *Bridge) establish(port int) {
	defer close(b.done)
	for b.ctx.Err() == nil {
		var delay time.Duration
		l, err := net.Listen("tcp4", b.addr)
		switch {
		case err == nil:
			srv := http.Server{Handler: http.HandlerFunc(b.accept), ReadHeaderTimeout: 5 * time.Second}
			stop := context.AfterFunc(b.ctx, func() { srv.Close() })
			b.setRole("hub", "")
			b.log("listening on " + b.addr + " (hub)")
			err = srv.Serve(l)
			stop()
			if b.ctx.Err() != nil {
				return
			}
		case errors.Is(err, syscall.EADDRINUSE):
			ws, session, joinErr := b.join(port)
			if joinErr == nil {
				b.log(fmt.Sprintf("joined the bridge on port %d (relay)", port))
				b.runRelay(ws, session)
				b.log("the hub went away; taking over")
				delay = jitter(150)
			} else {
				b.setRole("", joinErr.Error())
				if errors.Is(joinErr, errRefused) {
					delay = jitter(100)
				} else {
					b.log(joinErr.Error())
					delay = 3 * time.Second
				}
			}
			err = nil
		}
		if err != nil {
			problem := fmt.Sprintf("The Palinurus bridge cannot listen on %s: %v", b.addr, err)
			b.setRole("", problem)
			b.log(problem)
			delay = 5 * time.Second
		}
		select {
		case <-b.ctx.Done():
			return
		case <-time.After(delay):
		}
	}
}

func (b *Bridge) nextID() string {
	b.seq++
	return strconv.FormatUint(b.seq, 10)
}

// Call sends once on the current route. The caller decides how long to wait
// for a panel before sending. Never retry a call that might have executed.
func (b *Bridge) Call(ctx context.Context, call Message) Message {
	b.mu.Lock()
	if ctx.Err() != nil || b.ctx.Err() != nil {
		b.mu.Unlock()
		return Failure("Cancelled.")
	}
	if b.upstream == nil {
		problem := b.problem
		b.mu.Unlock()
		if problem == "" {
			problem = NotConnected
		}
		return Failure(problem)
	}
	id := b.nextID()
	result := make(chan Message, 1)
	b.pending[id] = pending{local: result}
	m := maps.Clone(call)
	m["type"], m["id"] = "call", id
	delete(m, "session")
	session := b.relaySession
	if b.role == "hub" {
		session = b.session
		m["session"] = session
	}
	// The proof is made for this call's own session, name and arguments, whatever route it takes.
	b.proveCall(m, session, time.Now())
	b.upstream.send(m)
	b.mu.Unlock()
	select {
	case r := <-result:
		return r
	case <-ctx.Done():
	case <-b.ctx.Done():
	}
	b.mu.Lock()
	if _, ok := b.pending[id]; ok {
		delete(b.pending, id)
		b.upstream.send(Message{"type": "cancel", "id": id})
		result <- Failure("Cancelled.")
	}
	b.mu.Unlock()
	return <-result
}

func (b *Bridge) finishLocked(m Message) {
	id, ok := m["id"].(string)
	p, found := b.pending[id]
	if !ok || !found {
		return
	}
	delete(b.pending, id)
	normalizeResult(m)
	p.deliver(m)
}

func (b *Bridge) disconnectLocked(reason string) {
	b.upstream = nil
	b.panelProves = false
	for id, p := range b.pending {
		delete(b.pending, id)
		if p.relay == nil || b.ctx.Err() == nil {
			p.deliver(Failure(reason))
		}
	}
	b.setToolsLocked(nil, nil)
}

func (b *Bridge) setToolsLocked(tools []Message, frame Message) {
	b.tools, b.toolFrame = tools, frame
	for r := range b.relays {
		r.send(b.currentToolsLocked())
	}
	b.changedLocked()
}

func (b *Bridge) currentToolsLocked() Message {
	if b.toolFrame != nil {
		return b.toolFrame
	}
	return Message{"type": "tools", "tools": nil}
}
