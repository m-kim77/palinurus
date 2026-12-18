package bridge

import (
	"context"
	"crypto/hmac"
	"maps"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

func (b *Bridge) accept(w http.ResponseWriter, r *http.Request) {
	if !websocket.IsWebSocketUpgrade(r) {
		http.Error(w, "Palinurus MCP bridge (WebSocket only)", 426)
		return
	}
	u := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool {
		for _, v := range r.Header.Values("Origin") {
			if !strings.HasPrefix(v, "chrome-extension://") {
				return false
			}
		}
		return true
	}}
	ws, err := u.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	stop := context.AfterFunc(b.ctx, func() { ws.Close() })
	defer stop()
	ws.SetReadLimit(maxPayload)
	refuse := func(code int, reason string) {
		ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
	}
	deadline := time.Now().Add(5 * time.Second)
	ws.SetReadDeadline(deadline)
	ws.SetWriteDeadline(deadline)
	nonce := randomHex(16)
	if ws.WriteJSON(Message{"type": "hello", "v": 1, "nonce": nonce, "caps": hubCaps, "build": hubBuild, "pid": os.Getpid()}) != nil {
		return
	}
	auth, err := read(ws)
	role, _ := auth["role"].(string)
	other, _ := auth["nonce"].(string)
	signature, _ := auth["proof"].(string)
	if err != nil || auth["type"] != "auth" || (role != "panel" && role != "relay") || !validNonce(other) {
		refuse(4004, "expected auth")
		return
	}
	if !hmac.Equal([]byte(signature), []byte(proof(b.token, role, nonce, other))) {
		refuse(4001, "wrong token")
		return
	}
	ws.SetReadDeadline(time.Time{})
	b.mu.Lock()
	if role == "panel" && b.upstream != nil {
		b.mu.Unlock()
		refuse(4002, "another side panel is connected")
		return
	}
	p := newPeer(ws, true)
	defer close(p.done)
	ready := Message{"type": "ready", "proof": proof(b.token, "hub", nonce, other)}
	if role == "relay" {
		// A relay is told its session now, so it can sign its calls for it from the first one.
		ready["session"] = p.session
	}
	p.send(ready)
	if role == "panel" {
		b.upstream = p
		b.panelProves = provesSessions(auth)
		if b.panelProves {
			b.registerAllLocked()
		}
	} else {
		b.relays[p] = true
		p.send(b.currentToolsLocked())
	}
	b.mu.Unlock()
	defer b.detach(p)
	for {
		m, err := read(ws)
		if err != nil {
			if err == invalidFrame {
				refuse(4004, "not JSON")
			}
			return
		}
		if m["type"] == "auth" {
			refuse(4004, "unexpected auth")
			return
		}
		if role == "panel" && m["type"] == "tools" {
			tools := validTools(m["tools"])
			if tools == nil {
				refuse(4004, "bad tool list")
				return
			}
			delete(m, "session")
			delete(m, "id")
			b.mu.Lock()
			b.setToolsLocked(tools, m)
			b.mu.Unlock()
			continue
		}
		b.mu.Lock()
		switch {
		case role == "relay":
			b.fromRelayLocked(p, m)
		case m["type"] == "result":
			b.finishLocked(m)
		case m["type"] == "challenge":
			b.challengeLocked(m)
		}
		b.mu.Unlock()
	}
}

// hubCaps and hubBuild are what this hub says about itself in hello, the
// same fields as the Node bridge (mcp-bridge/src/protocol.ts): it forwards a
// relay's call with its lane proof untouched, so it has "lane-proof". It does
// not step down on request, so it does not offer "handover". hubBuild matches
// the Node bridge's BRIDGE_BUILD for what a hub forwards and checks.
var hubCaps = []string{"lane-proof"}

const hubBuild = 1

func (b *Bridge) fromRelayLocked(r *peer, m Message) {
	if b.relaySessionLocked(r, m) {
		return
	}
	id, ok := m["id"].(string)
	if !ok {
		return
	}
	switch m["type"] {
	case "call":
		if _, ok := m["name"].(string); !ok {
			return
		}
		p := pending{relay: r, relayID: id}
		if b.upstream == nil {
			p.deliver(Failure(NotConnected))
			return
		}
		hubID := b.nextID()
		b.pending[hubID] = p
		m["id"], m["session"] = hubID, r.session
		if _, ok := m["args"].(Message); !ok {
			m["args"] = Message{}
		}
		if _, ok := m["client"].(string); !ok {
			delete(m, "client")
		}
		b.upstream.send(m)
	case "cancel":
		for hubID, p := range b.pending {
			if p.relay != r || p.relayID != id {
				continue
			}
			delete(b.pending, hubID)
			cancel := maps.Clone(m)
			delete(cancel, "session")
			cancel["id"] = hubID
			b.upstream.send(cancel)
			p.deliver(Failure("Cancelled."))
		}
	}
}

func (b *Bridge) detach(p *peer) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if p == b.upstream {
		b.disconnectLocked(panelLeft)
		return
	}
	delete(b.relays, p)
	for id, call := range b.pending {
		if call.relay != p {
			continue
		}
		delete(b.pending, id)
		b.upstream.send(Message{"type": "cancel", "id": id})
	}
	// A relay that said bye has ended; one that dropped may come back and prove
	// its key (§3.4). A panel without the session-proof capability knows only session-end.
	if b.upstream != nil {
		kind := "session-end"
		if b.panelProves && !p.leaving {
			kind = "session-drop"
		}
		b.upstream.send(Message{"type": kind, "session": p.session})
	}
}
