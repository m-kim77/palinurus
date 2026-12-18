// Package bridge speaks the side panel's authenticated Hub/Relay protocol.
package bridge

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

const (
	NoToken      = "PALINURUS_TOKEN is not set (or too short) for this MCP server. Copy the token from the Palinurus side panel (Settings → MCP connection) into the server's env in .mcp.json or ~/.codex/config.toml, then restart the MCP client."
	NotConnected = "Palinurus is not connected: open the Palinurus side panel in Chrome and turn on Settings → MCP connection (Claude Code · Codex), with the same token and port as this MCP server. Then call the tool again."
	panelLeft    = "The Palinurus side panel disconnected during this call; the action may or may not have happened. Call get_page to see the current state."
	hubLeft      = "The bridge this client went through stopped (its MCP client exited); the action may or may not have happened. Call the tool again in a moment."
	maxPayload   = 64 << 20
	pingInterval = 15 * time.Second
)

// Message retains extension fields, including numbers larger than a float64 can represent.
type Message = map[string]any

func Failure(text string) Message { return Message{"type": "result", "error": true, "text": text} }

func randomHex(n int) string {
	data := make([]byte, n)
	rand.Read(data)
	return hex.EncodeToString(data)
}

func proof(token, who, hub, peer string) string {
	mac := hmac.New(sha256.New, []byte(token))
	io.WriteString(mac, "browser-pilot/1\n"+who+"\n"+hub+"\n"+peer)
	return hex.EncodeToString(mac.Sum(nil))
}

func validNonce(n string) bool {
	if len(n) < 16 || len(n) > 128 {
		return false
	}
	for _, x := range n {
		if !(x >= '0' && x <= '9' || x >= 'a' && x <= 'f') {
			return false
		}
	}
	return true
}

func validTools(v any) []Message {
	raw, ok := v.([]any)
	if !ok {
		return nil
	}
	tools := make([]Message, 0, len(raw))
	for _, item := range raw {
		tool, _ := item.(Message)
		_, name := tool["name"].(string)
		_, desc := tool["description"].(string)
		_, params := tool["parameters"].(Message)
		if !name || !desc || !params {
			return nil
		}
		tools = append(tools, tool)
	}
	return tools
}

func normalizeResult(m Message) {
	delete(m, "session")
	text, _ := m["text"].(string)
	m["text"] = text
	for _, k := range []string{"error", "declined"} {
		if m[k] != true {
			delete(m, k)
		}
	}
	raw, _ := m["images"].([]any)
	var images []string
	for _, v := range raw {
		if s, ok := v.(string); ok {
			images = append(images, s)
		}
	}
	delete(m, "images")
	if len(images) > 0 {
		m["images"] = images
	}
}

var invalidFrame = errors.New("expected one JSON object")

func read(ws *websocket.Conn) (Message, error) {
	_, data, err := ws.ReadMessage()
	if err != nil {
		return nil, err
	}
	var m Message
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	if d.Decode(&m) != nil || m == nil || d.Decode(new(any)) != io.EOF {
		return nil, invalidFrame
	}
	return m, nil
}

// Each peer has one ordered writer. A stalled socket must never block routing
// for all clients or hold the bridge mutex across network I/O.
type peer struct {
	ws      *websocket.Conn
	session string
	out     chan outbound
	done    chan struct{}
	alive   atomic.Bool
	// Guarded by the bridge mutex: the key a relay registered, and whether it said bye.
	key     string
	leaving bool
}

// written is closed once the message has been written (or the writer gave up).
type outbound struct {
	m       Message
	written chan struct{}
}

func newPeer(ws *websocket.Conn, ping bool) *peer {
	p := &peer{ws: ws, session: randomHex(6), out: make(chan outbound, 64), done: make(chan struct{})}
	if ping {
		p.alive.Store(true)
		ws.SetPongHandler(func(string) error { p.alive.Store(true); return nil })
	}
	go p.write(ping)
	return p
}

func (p *peer) send(m Message) {
	select {
	case p.out <- outbound{m: m}:
	default:
		p.ws.Close()
	}
}

// flush sends m and waits until it is written, for at most d: the last word before a clean close.
func (p *peer) flush(m Message, d time.Duration) {
	written := make(chan struct{})
	select {
	case p.out <- outbound{m: m, written: written}:
	default:
		return
	}
	select {
	case <-written:
	case <-p.done:
	case <-time.After(d):
	}
}

func (p *peer) write(ping bool) {
	defer p.ws.Close()
	var tick <-chan time.Time
	if ping {
		timer := time.NewTicker(pingInterval)
		defer timer.Stop()
		tick = timer.C
	}
	for {
		select {
		case <-p.done:
			return
		case o := <-p.out:
			p.ws.SetWriteDeadline(time.Now().Add(pingInterval))
			err := p.ws.WriteJSON(o.m)
			if o.written != nil {
				close(o.written)
			}
			if err != nil {
				return
			}
		case <-tick:
			if !p.alive.Swap(false) || p.ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)) != nil {
				return
			}
		}
	}
}
