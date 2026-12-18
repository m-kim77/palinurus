package bridge

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

const testToken = "0123456789abcdef0123456789abcdef"

func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

func start(t *testing.T, port int, token, role string) *Bridge {
	t.Helper()
	b := Start(port, token, nil)
	t.Cleanup(b.Close)
	waitFor(t, b, func(s State) bool { return s.Role == role })
	return b
}

func waitFor(t *testing.T, b *Bridge, ok func(State) bool) {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		s := b.State()
		if ok(s) {
			return
		}
		select {
		case <-s.Changed:
		case <-deadline:
			t.Fatalf("last state %+v", s)
		}
	}
}

func TestTokenAndMutualAuth(t *testing.T) {
	p := freePort(t)
	missing := start(t, p, "short", "")
	if got := missing.Call(t.Context(), Message{}); got["text"] != NoToken || got["error"] != true {
		t.Fatal(got)
	}
	start(t, p, testToken, "hub")
	bad := Start(p, strings.Repeat("z", 32), nil)
	defer bad.Close()
	waitFor(t, bad, func(s State) bool { return strings.Contains(s.Problem, "different token") })
}

func TestRelayRejectsImpostor(t *testing.T) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u := websocket.Upgrader{}
		ws, err := u.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		ws.WriteJSON(Message{"type": "hello", "v": 1, "nonce": testToken})
		var auth Message
		if ws.ReadJSON(&auth) != nil || auth["type"] != "auth" {
			t.Error("missing auth")
		}
		ws.WriteJSON(Message{"type": "ready", "proof": "x"})
		ws.WriteJSON(Message{"type": "tools", "tools": []any{}})
	})}
	go srv.Serve(l)
	defer srv.Close()
	b := Start(l.Addr().(*net.TCPAddr).Port, testToken, nil)
	defer b.Close()
	waitFor(t, b, func(s State) bool { return s.Role == "" && s.Tools == nil && strings.Contains(s.Problem, "prove") })
}

func TestRelayRoundTripAndTakeover(t *testing.T) {
	p := freePort(t)
	h := start(t, p, testToken, "hub")
	r := start(t, p, testToken, "relay")
	panel, _, err := websocket.DefaultDialer.Dial("ws://"+h.addr+"/", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer panel.Close()
	panel.SetReadDeadline(time.Now().Add(4 * time.Second))
	var hello, ready Message
	if err := panel.ReadJSON(&hello); err != nil {
		t.Fatal(err)
	}
	// The panel flags a hub without lane-proof or with a build below 1 as stale (mcp-bridge hubIsStale).
	if caps, _ := hello["caps"].([]any); len(caps) != 1 || caps[0] != "lane-proof" || hello["build"] != float64(1) || hello["pid"] == nil {
		t.Fatalf("hello = %v; want caps [lane-proof], build 1 and a pid", hello)
	}
	panel.WriteJSON(Message{"type": "auth", "role": "panel", "nonce": testToken, "proof": proof(testToken, "panel", hello["nonce"].(string), testToken)})
	if err := panel.ReadJSON(&ready); err != nil || ready["type"] != "ready" {
		t.Fatal(ready, err)
	}
	panel.WriteJSON(Message{"type": "tools", "tools": []Message{{"name": "click", "description": "Click", "parameters": Message{}, "future": "yes"}}})
	waitFor(t, r, func(s State) bool { return s.Tools != nil })
	if r.State().Tools[0]["future"] != "yes" {
		t.Fatal(r.State())
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	results := make(chan Message, 1)
	call := func() {
		results <- r.Call(ctx, Message{"name": "click", "session": "forged", "session_id": "S", "client_label": "Claude Code", "request_id": "R", "future": json.Number("987654321012345678")})
	}
	go call()
	var m Message
	if err := panel.ReadJSON(&m); err != nil || m["session"] == "forged" || m["session_id"] != "S" || m["request_id"] != "R" || m["client_label"] != "Claude Code" {
		t.Fatal(m, err)
	}
	panel.WriteJSON(Message{"type": "result", "id": m["id"], "request_id": "R", "future": json.Number("987654321012345678")})
	if res := <-results; res["request_id"] != "R" || res["future"] != json.Number("987654321012345678") {
		t.Fatal(res)
	}
	go call()
	if err := panel.ReadJSON(&m); err != nil {
		t.Fatal(err)
	}
	cancel()
	if err := panel.ReadJSON(&m); err != nil || m["type"] != "cancel" {
		t.Fatal(m, err)
	}
	if res := <-results; res["text"] != "Cancelled." {
		t.Fatal(res)
	}
	h.Close()
	waitFor(t, r, func(s State) bool { return s.Role == "hub" && s.Tools == nil })
}
