package bridge

import (
	"context"
	"crypto/hmac"
	"encoding/json"
	"errors"
	"fmt"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
)

var errRefused = errors.New("The bridge on this port closed the connection.")

// join connects to the hub on the port; it returns the socket and the session the hub gave this connection ("" if it gave none).
func (b *Bridge) join(port int) (*websocket.Conn, string, error) {
	ctx, cancel := context.WithTimeout(b.ctx, 4*time.Second)
	defer cancel()
	deadline, _ := ctx.Deadline()
	dialer := websocket.Dialer{}
	ws, _, err := dialer.DialContext(ctx, "ws://"+b.addr+"/", nil)
	if errors.Is(err, syscall.ECONNREFUSED) {
		return nil, "", errRefused
	}
	notBridge := fmt.Errorf("Port %d is in use by a program that is not a Palinurus bridge.", port)
	if err != nil {
		return nil, "", notBridge
	}
	joined := false
	defer func() {
		if !joined {
			ws.Close()
		}
	}()
	stop := context.AfterFunc(b.ctx, func() { ws.Close() })
	defer stop()
	ws.SetReadLimit(maxPayload)
	ws.SetReadDeadline(deadline)
	ws.SetWriteDeadline(deadline)
	var expected string
	for {
		m, err := read(ws)
		switch {
		case err == invalidFrame:
			continue
		case websocket.IsCloseError(err, 4001):
			return nil, "", fmt.Errorf("The Palinurus bridge already running on port %d has a different token. Give every MCP client the same PALINURUS_TOKEN.", port)
		case websocket.IsCloseError(err, 4003):
			return nil, "", errors.New("The bridge already running on this port is a different version; restart the MCP clients.")
		case err != nil:
			if time.Now().Before(deadline) {
				return nil, "", errRefused
			}
			return nil, "", notBridge
		case m["type"] == "hello" && expected == "":
			if m["v"] != json.Number("1") {
				return nil, "", fmt.Errorf("The bridge on port %d speaks protocol %v, this one 1; restart the MCP clients.", port, m["v"])
			}
			nonce, _ := m["nonce"].(string)
			if !validNonce(nonce) {
				return nil, "", errors.New("Bad handshake.")
			}
			mine := randomHex(16)
			expected = proof(b.token, "hub", nonce, mine)
			if ws.WriteJSON(Message{"type": "auth", "role": "relay", "nonce": mine, "proof": proof(b.token, "relay", nonce, mine)}) != nil {
				return nil, "", errRefused
			}
		case m["type"] == "ready" && expected != "":
			signature, _ := m["proof"].(string)
			if !hmac.Equal([]byte(signature), []byte(expected)) {
				return nil, "", fmt.Errorf("The program on port %d could not prove it has the token.", port)
			}
			ws.SetReadDeadline(time.Time{})
			joined = true
			return ws, stringOf(m["session"]), nil
		default:
			return nil, "", errors.New("Unexpected handshake message.")
		}
	}
}

func (b *Bridge) runRelay(ws *websocket.Conn, session string) {
	defer ws.Close()
	stop := context.AfterFunc(b.ctx, func() { ws.Close() })
	defer stop()
	p := newPeer(ws, false)
	defer close(p.done)
	b.mu.Lock()
	b.upstream = p
	b.role, b.problem = "relay", ""
	b.relaySession = ""
	if validSessionID(session) {
		b.relaySession = session
	}
	// First after ready: the key this process proves its session with (§3.4).
	if b.key != nil {
		p.send(Message{"type": "register", "key": b.key.pub})
	}
	b.changedLocked()
	b.mu.Unlock()
	for {
		m, err := read(ws)
		if err == invalidFrame {
			continue
		}
		if err != nil {
			break
		}
		b.mu.Lock()
		switch m["type"] {
		case "tools":
			b.setToolsLocked(validTools(m["tools"]), m)
		case "result":
			b.finishLocked(m)
		case "challenge":
			b.answerLocked(m)
		}
		b.mu.Unlock()
	}
	b.mu.Lock()
	b.role = ""
	b.relaySession = ""
	b.disconnectLocked(hubLeft)
	b.mu.Unlock()
}
