package mcpserver

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/m-kim77/palinurus/helper/bridge"
	"github.com/m-kim77/palinurus/helper/control"
)

func testConfig(t *testing.T) config {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return config{token: strings.Repeat("k", 32), port: l.Addr().(*net.TCPAddr).Port, session: "S", workspace: "W", grace: 20 * time.Millisecond, progress: 20 * time.Millisecond, timeout: 2 * time.Second}
}

func terminal(t *testing.T, c config, role string) (*rpcClient, net.Conn, *json.Decoder) {
	dir, err := os.MkdirTemp("/tmp", "pal-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	c.path, c.secret = dir+"/ctl", "secret"
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: c.path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	l.SetDeadline(time.Now().Add(3 * time.Second))
	r := connect(t, c)
	conn, err := l.Accept()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	d := json.NewDecoder(conn)
	var hello control.Hello
	if err := d.Decode(&hello); err != nil || hello.Type != "hello" || hello.Role != role || hello.Version != "test" || hello.Secret != c.secret {
		t.Fatal("invalid hello", err)
	}
	r.send(2, "tools/list", nil)
	tools := r.result(2)["tools"].([]any)
	if tools[len(tools)-1].(bridge.Message)["name"] != "wait_user" {
		t.Fatal("missing wait_user")
	}
	return r, conn, d
}

func panel(t *testing.T, c config) *websocket.Conn {
	ws, _, err := websocket.DefaultDialer.Dial(fmt.Sprintf("ws://127.0.0.1:%d/", c.port), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.Close() })
	ws.SetReadDeadline(time.Now().Add(4 * time.Second))
	var hello, ready bridge.Message
	if err := ws.ReadJSON(&hello); err != nil {
		t.Fatal(err)
	}
	nonce := strings.Repeat("e", 32)
	mac := hmac.New(sha256.New, []byte(c.token))
	fmt.Fprintf(mac, "browser-pilot/1\npanel\n%s\n%s", hello["nonce"], nonce)
	ws.WriteJSON(bridge.Message{"type": "auth", "nonce": nonce, "role": "panel", "proof": hex.EncodeToString(mac.Sum(nil))})
	if err := ws.ReadJSON(&ready); err != nil || ready["type"] != "ready" {
		t.Fatal(err)
	}
	ws.WriteJSON(bridge.Message{"type": "tools", "tools": []bridge.Message{{"name": "get_page", "description": "read", "parameters": bridge.Message{}, "extra": true}, {"name": "click", "description": "write", "parameters": bridge.Message{}}}})
	return ws
}

func text(result bridge.Message) string {
	return result["content"].([]any)[0].(bridge.Message)["text"].(string)
}

func TestWaitUser(t *testing.T) {
	for _, role := range []string{"hub", "relay"} {
		t.Run(role, func(t *testing.T) {
			c := testConfig(t)
			if role == "relay" {
				hub := bridge.Start(c.port, c.token, nil)
				defer hub.Close()
				for state := hub.State(); state.Role != "hub"; state = hub.State() {
					select {
					case <-state.Changed:
					case <-time.After(time.Second):
						t.Fatal("no hub")
					}
				}
			}
			r, _, events := terminal(t, c, role)
			var waiting []control.Event
			for i, name := range []string{"get_page", "click", "navigate", "open_tab", "upload_file"} {
				r.send(10+i, "tools/call", bridge.Message{"name": name, "arguments": bridge.Message{"detail": "full"}})
				result := r.result(10 + i)
				var e control.Event
				if err := events.Decode(&e); err != nil || e.Type != "browser_waiting" || e.RequestID == "" || e.Tool != name || !strings.Contains(text(result), e.RequestID) || !strings.Contains(text(result), "wait_user") {
					t.Fatal(result, e, err)
				}
				waiting = append(waiting, e)
			}
			resume := func(id int, i int) {
				r.send(id, "tools/call", bridge.Message{"name": "wait_user", "arguments": bridge.Message{"request_id": waiting[i].RequestID}})
			}
			checkEvent := func(i int) {
				var e control.Event
				if err := events.Decode(&e); err != nil || e.Type != "browser_resumed" || e.RequestID != waiting[i].RequestID || e.Tool != waiting[i].Tool {
					t.Fatal(e, err)
				}
			}
			resume(20, 0)
			ws := panel(t, c)
			var call bridge.Message
			if err := ws.ReadJSON(&call); err != nil || call["name"] != "get_page" || call["client"] != "claude-code" || call["client_label"] != "Claude Code" || call["session_id"] != "S" || call["args"].(bridge.Message)["detail"] != "full" {
				t.Fatal(call, err)
			}
			ws.WriteJSON(bridge.Message{"type": "result", "id": call["id"], "text": "fresh"})
			if got := text(r.result(20)); got != "fresh" {
				t.Fatal(got)
			}
			checkEvent(0)
			resume(21, 0)
			if r.result(21)["isError"] != true {
				t.Fatal("consumed request reused")
			}
			for i := 1; i < len(waiting); i++ {
				resume(30+i, i)
				if got := text(r.result(30 + i)); !strings.Contains(got, "check state with get_page and retry") {
					t.Fatal(got)
				}
				checkEvent(i)
			}
			// A subsequent ordinary call is the very next frame, proving no writes were replayed.
			r.send(40, "tools/call", bridge.Message{"name": "get_page"})
			if err := ws.ReadJSON(&call); err != nil || call["name"] != "get_page" {
				t.Fatal(call, err)
			}
			ws.WriteJSON(bridge.Message{"type": "result", "id": call["id"], "text": "ok"})
			r.result(40)
		})
	}
}

func TestProgressAndEnding(t *testing.T) {
	c := testConfig(t)
	r, conn, _ := terminal(t, c, "hub")
	ws := panel(t, c)
	if n := r.read(); n["method"] != "notifications/tools/list_changed" {
		t.Fatal(n)
	}
	r.send(3, "tools/list", nil)
	tools := r.result(3)["tools"].([]any)
	if len(tools) != 13 || tools[0].(bridge.Message)["extra"] != true {
		t.Fatal(tools)
	}
	r.send(4, "tools/call", bridge.Message{"name": "click", "_meta": bridge.Message{"progressToken": 0}})
	var call bridge.Message
	if err := ws.ReadJSON(&call); err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 2; i++ {
		n := r.read()
		if n["method"] != "notifications/progress" || n["params"].(bridge.Message)["progressToken"] != float64(0) || n["params"].(bridge.Message)["progress"] != float64(i) {
			t.Fatal(n)
		}
	}
	ws.WriteJSON(bridge.Message{"type": "result", "id": call["id"], "text": "approved"})
	if got := text(r.result(4)); got != "approved" {
		t.Fatal(got)
	}
	r.send(5, "tools/call", bridge.Message{"name": "click"})
	if err := ws.ReadJSON(&call); err != nil {
		t.Fatal(err)
	}
	json.NewEncoder(conn).Encode(control.Event{Type: "session_ending"})
	if got := text(r.result(5)); got != "Cancelled." {
		t.Fatal(got)
	}
}

func TestHumanTimeoutCancelsOriginal(t *testing.T) {
	c := testConfig(t)
	c.timeout = 100 * time.Millisecond
	r, _, _ := terminal(t, c, "hub")
	ws := panel(t, c)
	r.read()
	r.send(4, "tools/call", bridge.Message{"name": "click"})
	var call, cancel bridge.Message
	if err := ws.ReadJSON(&call); err != nil {
		t.Fatal(err)
	}
	if got := text(r.result(4)); !strings.Contains(got, "Nothing was confirmed") || !strings.Contains(got, "get_page") {
		t.Fatal(got)
	}
	if err := ws.ReadJSON(&cancel); err != nil || cancel["type"] != "cancel" || cancel["id"] != call["id"] {
		t.Fatal(cancel, err)
	}
}

func TestPanelAnswerInsideGraceWins(t *testing.T) {
	c := testConfig(t)
	c.timeout = 100 * time.Millisecond
	c.answerGrace = 2 * time.Second
	r, _, _ := terminal(t, c, "hub")
	ws := panel(t, c)
	r.read()
	r.send(4, "tools/call", bridge.Message{"name": "click", "_meta": bridge.Message{"progressToken": 1}})
	var call bridge.Message
	if err := ws.ReadJSON(&call); err != nil {
		t.Fatal(err)
	}
	time.Sleep(3 * c.timeout)
	ws.WriteJSON(bridge.Message{"type": "result", "id": call["id"], "text": "the user did not answer, nothing was done"})
	if got := text(r.result(4)); got != "the user did not answer, nothing was done" {
		t.Fatal(got)
	}
}

func TestWaitUserRechecksAfterTimeout(t *testing.T) {
	c := testConfig(t)
	c.timeout = 120 * time.Millisecond
	r, conn, events := terminal(t, c, "hub")
	r.send(3, "tools/call", bridge.Message{"name": "get_page"})
	first := r.result(3)
	var e control.Event
	if err := events.Decode(&e); err != nil || e.Type != "browser_waiting" || e.RequestID == "" {
		t.Fatal(e, err)
	}
	args := bridge.Message{"name": "wait_user", "arguments": bridge.Message{"request_id": e.RequestID}}
	r.send(4, "tools/call", args)
	if got := text(r.result(4)); got != text(first) {
		t.Fatal(got)
	}
	args["_meta"] = bridge.Message{"progressToken": "wait"}
	r.send(5, "tools/call", args)
	if n := r.read(); n["method"] != "notifications/progress" || n["params"].(bridge.Message)["progressToken"] != "wait" {
		t.Fatal(n)
	}
	json.NewEncoder(conn).Encode(control.Event{Type: "session_ending"})
	if got := text(r.result(5)); got != "Cancelled." {
		t.Fatal(got)
	}
}

func TestDelayedCallAfterCatalogDisappears(t *testing.T) {
	c := testConfig(t)
	r, _, events := terminal(t, c, "hub")
	ws := panel(t, c)
	r.read()
	ws.WriteJSON(bridge.Message{"type": "tools", "tools": []bridge.Message{{"name": "panel_only", "description": "dynamic", "parameters": bridge.Message{}}}})
	r.read()
	r.send(3, "tools/list", nil)
	if tool := r.result(3)["tools"].([]any)[0].(bridge.Message); tool["name"] != "panel_only" {
		t.Fatal(tool)
	}
	ws.Close()
	r.read()
	// A client may already have planned a call to a tool absent from tools.json.
	r.send(4, "tools/call", bridge.Message{"name": "panel_only"})
	if got := text(r.result(4)); !strings.Contains(got, "wait_user") {
		t.Fatal(got)
	}
	var e control.Event
	if err := events.Decode(&e); err != nil || e.Type != "browser_waiting" || e.Tool != "panel_only" {
		t.Fatal(e, err)
	}
}

func TestWaitUserReplayableVsNonReplayableMatrix(t *testing.T) {
	c := testConfig(t)
	r, _, events := terminal(t, c, "hub")

	pureRead := []string{
		"get_page", "get_page_text", "list_tabs", "find", "search_text",
		"get_html", "list_images", "view_images", "screenshot", "list_files", "read_file",
	}
	nonRead := []string{
		"click", "type", "navigate", "open_tab", "switch_tab",
		"fill_personal", "fill_form", "evaluate_js", "upload_file", "ask_page",
	}

	// Park every tool while the panel is disconnected.
	readReqs := make([]control.Event, 0, len(pureRead))
	nonReadReqs := make([]control.Event, 0, len(nonRead))
	seq := 100
	parkTool := func(name string) control.Event {
		seq++
		r.send(seq, "tools/call", bridge.Message{"name": name, "arguments": bridge.Message{}})
		res := r.result(seq)
		var e control.Event
		if err := events.Decode(&e); err != nil || e.Type != "browser_waiting" || e.Tool != name || !strings.Contains(text(res), "wait_user") {
			t.Fatalf("park %s failed: res=%v event=%+v err=%v", name, res, e, err)
		}
		return e
	}
	for _, name := range pureRead {
		readReqs = append(readReqs, parkTool(name))
	}
	for _, name := range nonRead {
		nonReadReqs = append(nonReadReqs, parkTool(name))
	}

	// Connect panel advertising every tool in both sets so only replayable() governs auto-execution.
	ws := panel(t, c)
	r.read()
	catalog := make([]bridge.Message, 0, len(pureRead)+len(nonRead))
	for _, name := range append(append([]string{}, pureRead...), nonRead...) {
		catalog = append(catalog, bridge.Message{"name": name, "description": name, "parameters": bridge.Message{}})
	}
	ws.WriteJSON(bridge.Message{"type": "tools", "tools": catalog})
	r.read()

	// Every pure-read tool must auto-execute via the panel on wait_user.
	for _, req := range readReqs {
		seq++
		r.send(seq, "tools/call", bridge.Message{"name": "wait_user", "arguments": bridge.Message{"request_id": req.RequestID}})
		var call bridge.Message
		if err := ws.ReadJSON(&call); err != nil || call["name"] != req.Tool || call["request_id"] != req.RequestID {
			t.Fatalf("pure-read %s did not auto-replay: call=%v err=%v", req.Tool, call, err)
		}
		ws.WriteJSON(bridge.Message{"type": "result", "id": call["id"], "text": "ok:" + req.Tool})
		if got := text(r.result(seq)); got != "ok:"+req.Tool {
			t.Fatalf("pure-read %s result = %q", req.Tool, got)
		}
		var resumed control.Event
		if err := events.Decode(&resumed); err != nil || resumed.Type != "browser_resumed" || resumed.RequestID != req.RequestID {
			t.Fatalf("resumed event for %s = %+v, %v", req.Tool, resumed, err)
		}
	}

	// Every non-read tool must NOT auto-execute and must return the state-check-and-retry message.
	for _, req := range nonReadReqs {
		seq++
		r.send(seq, "tools/call", bridge.Message{"name": "wait_user", "arguments": bridge.Message{"request_id": req.RequestID}})
		if got := text(r.result(seq)); !strings.Contains(got, "check state with get_page and retry") {
			t.Fatalf("non-read %s result = %q; want state-check retry message", req.Tool, got)
		}
		var resumed control.Event
		if err := events.Decode(&resumed); err != nil || resumed.Type != "browser_resumed" || resumed.RequestID != req.RequestID {
			t.Fatalf("resumed event for %s = %+v, %v", req.Tool, resumed, err)
		}
	}

	// Prove no non-read calls were sent to the panel by checking the very next WebSocket frame.
	seq++
	r.send(seq, "tools/call", bridge.Message{"name": "get_page", "arguments": bridge.Message{}})
	var call bridge.Message
	if err := ws.ReadJSON(&call); err != nil || call["name"] != "get_page" {
		t.Fatalf("unexpected queued call on panel: %v, %v", call, err)
	}
	ws.WriteJSON(bridge.Message{"type": "result", "id": call["id"], "text": "clean"})
	r.result(seq)
}
