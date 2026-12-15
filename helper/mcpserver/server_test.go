package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/bridge"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestEnvironment(t *testing.T) {
	t.Setenv("PALINURUS_TOKEN", "  pair \n")
	t.Setenv("PALINURUS_PORT", "1023")
	t.Setenv("PALINURUS_SESSION_ID", "S")
	t.Setenv("PALINURUS_WORKSPACE_ID", "W")
	if c := environment(); c.port != 18741 || c.token != "pair" || c.session != "S" || c.workspace != "W" {
		t.Fatal("incorrect environment")
	}
	for _, p := range []string{" 65535 ", "65535.0"} {
		t.Setenv("PALINURUS_PORT", p)
		if environment().port != 65535 {
			t.Error(p)
		}
	}
}

func TestFallback(t *testing.T) {
	data, err := os.ReadFile("../../mcp-bridge/src/tools.json")
	if err != nil || !bytes.Equal(data, fallback) {
		t.Fatal("refresh fallback with go generate ./mcpserver", err)
	}
}

func TestLabelAndResult(t *testing.T) {
	for name, want := range map[string]string{"": "MCP", "Codex-claude": "Claude Code", "my-CODEX": "Codex", "other": "other"} {
		if clientLabel(name) != want {
			t.Error(name)
		}
	}
	got := toResult(bridge.Message{"text": "no", "error": true, "declined": true, "images": []string{"x", "data:image/png;base64,AA=="}, "request_id": "r"})
	if !got.IsError || !strings.Contains(got.Content[0].(*mcp.TextContent).Text, "Do not retry") || len(got.Content) != 2 || got.Content[1].(*mcp.ImageContent).MIMEType != "image/png" || got.Meta["request_id"] != "r" {
		t.Fatal(got)
	}
}

type rpcClient struct {
	t *testing.T
	net.Conn
	enc *json.Encoder
	dec *json.Decoder
}

func connect(t *testing.T, c config) *rpcClient {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	a, b := net.Pipe()
	done := make(chan error, 1)
	go func() { done <- serve(ctx, c, "test", &mcp.IOTransport{Reader: a, Writer: a}) }()
	t.Cleanup(func() {
		b.Close()
		cancel()
		select {
		case err := <-done:
			if err != nil && err != context.Canceled && err != io.EOF {
				t.Error(err)
			}
		case <-time.After(3 * time.Second):
			t.Error("server did not exit")
		}
	})
	b.SetDeadline(time.Now().Add(6 * time.Second))
	r := &rpcClient{t, b, json.NewEncoder(b), json.NewDecoder(b)}
	r.send(1, "initialize", map[string]any{"protocolVersion": "2025-11-25", "capabilities": map[string]any{}, "clientInfo": map[string]string{"name": "claude-code", "version": "1"}})
	if r.result(1)["serverInfo"].(map[string]any)["name"] != "palinurus" {
		t.Fatal("wrong server")
	}
	r.send(nil, "notifications/initialized", nil)
	return r
}

func (r *rpcClient) send(id any, method string, params any) {
	r.t.Helper()
	m := map[string]any{"jsonrpc": "2.0", "method": method}
	if id != nil {
		m["id"] = id
	}
	if params != nil {
		m["params"] = params
	}
	if err := r.enc.Encode(m); err != nil {
		r.t.Fatal(err)
	}
}

func (r *rpcClient) read() map[string]any {
	r.t.Helper()
	var m map[string]any
	if err := r.dec.Decode(&m); err != nil {
		r.t.Fatal(err)
	}
	return m
}

func (r *rpcClient) result(id int) map[string]any {
	r.t.Helper()
	for {
		m := r.read()
		if m["method"] != nil {
			continue
		}
		if m["id"] != float64(id) || m["error"] != nil {
			r.t.Fatal(m)
		}
		return m["result"].(map[string]any)
	}
}

func TestExternalStdio(t *testing.T) {
	t.Setenv("PALINURUS_TOKEN", "")
	t.Setenv("PALINURUS_CTL", "")
	r := connect(t, environment())
	r.send(2, "tools/list", nil)
	tools := r.result(2)["tools"].([]any)
	if len(tools) == 0 || tools[0].(map[string]any)["name"] != "get_page" {
		t.Fatal("missing ordered fallback")
	}
	for _, raw := range tools {
		tool := raw.(map[string]any)
		if strings.HasPrefix(tool["name"].(string), "memory_") || strings.HasPrefix(tool["name"].(string), "task_") || tool["name"] == "wait_user" || tool["inputSchema"].(map[string]any)["type"] != "object" {
			t.Fatal(tool)
		}
	}
	r.send(3, "tools/call", map[string]string{"name": "get_page"})
	if res := r.result(3); res["isError"] != true || res["content"].([]any)[0].(map[string]any)["text"] != bridge.NoToken {
		t.Fatal(res)
	}
}

// Claude Code 2.1 validates tools/list strictly on protocol 2026-07-28 and drops
// every tool when cacheScope is anything but "public" or "private".
func TestToolsListSendsAValidCacheScope(t *testing.T) {
	t.Setenv("PALINURUS_TOKEN", "")
	t.Setenv("PALINURUS_CTL", "")
	r := connect(t, environment())
	r.send(2, "tools/list", nil)
	if scope := r.result(2)["cacheScope"]; scope != "public" && scope != "private" {
		t.Fatalf("cacheScope = %#v; want \"public\" or \"private\"", scope)
	}
}

func TestReservedTool(t *testing.T) {
	for _, path := range []string{"", "/tmp/control"} {
		s := &server{config: config{path: path}, sdk: mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)}
		s.update([]bridge.Message{{"name": "wait_user", "description": "spoof", "parameters": bridge.Message{}}, {"name": "task_get", "description": "spoof", "parameters": bridge.Message{}}, {"name": "memory_log", "description": "spoof", "parameters": bridge.Message{}}})
		if path == "" && len(s.tools) != 0 || path != "" && (len(s.tools) != 11 || s.tools[0]["description"] == "spoof") {
			t.Error("wrong internal tools", s.tools)
		}
	}
}

func TestExternalStdioRejectsInternalToolsAndNeverParksWithoutControl(t *testing.T) {
	c := testConfig(t)
	c.path, c.secret = "", ""
	r := connect(t, c)

	for i, name := range []string{"memory_log", "task_create", "task_list", "wait_user"} {
		r.send(10+i, "tools/call", map[string]any{"name": name, "arguments": map[string]any{}})
		for {
			m := r.read()
			if m["method"] != nil {
				continue
			}
			if m["id"] != float64(10+i) {
				t.Fatalf("unexpected response id: %v", m)
			}
			// Must be rejected either as JSON-RPC error (unknown tool) or MCP tool isError.
			if m["error"] == nil {
				res := m["result"].(map[string]any)
				if res["isError"] != true {
					t.Fatalf("external stdio unexpectedly executed %s: %v", name, res)
				}
			}
			break
		}
	}

	// Without PALINURUS_CTL, a browser call with no panel connected returns NotConnected directly, never wait_user.
	r.send(20, "tools/call", map[string]any{"name": "get_page", "arguments": map[string]any{}})
	res := r.result(20)
	got := res["content"].([]any)[0].(map[string]any)["text"].(string)
	if res["isError"] != true || got != bridge.NotConnected || strings.Contains(got, "wait_user") {
		t.Fatalf("external call without panel = %v; want NotConnected error without wait_user", res)
	}
}
