package main

import (
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/session"
	"github.com/m-kim77/palinurus/helper/transport"
	"github.com/m-kim77/palinurus/helper/workspace"
)

type capturePreset struct {
	testPreset
	launch chan session.LaunchSpec
}

func (p capturePreset) Start(s *session.Session) (session.LaunchSpec, error) {
	spec, err := p.testPreset.Start(s)
	s.PrepareMCP(&spec)
	p.launch <- spec
	return spec, err
}

func TestControlSocket(t *testing.T) {
	home := t.TempDir()
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(t.TempDir(), "developer", "project")
	if err != nil {
		t.Fatal(err)
	}
	launch := make(chan session.LaunchSpec, 1)
	t.Setenv("PALINURUS_CTL_SECRET", "inherited")
	preset := capturePreset{testPreset{script: "printf '[%s]' \"$PALINURUS_CTL_SECRET\"; exec /bin/sleep 30"}, launch}
	c := newTestClient(t, hostConfig{workspaces: store, presets: []agentPreset{{id: "test", adapter: preset}}})
	c.send(map[string]any{"type": "start", "workspace_id": record.ID, "agent": "test", "mcp": map[string]any{"port": 18747, "token": "pair"}})
	id := c.receive("started").SessionID
	c.receive("activity")
	if got := c.collect("]"); got != "[]" {
		t.Fatalf("M-only env inherited by CLI: %s", got)
	}
	env := (<-launch).MCPEnv
	path, secret := env["PALINURUS_CTL"], env["PALINURUS_CTL_SECRET"]
	if len(secret) < 20 || env["PALINURUS_SESSION_ID"] != id || env["PALINURUS_WORKSPACE_ID"] != record.ID || env["PALINURUS_PORT"] != "18747" || env["PALINURUS_TOKEN"] != "pair" {
		t.Fatal("incomplete M-only environment")
	}
	for file, mode := range map[string]os.FileMode{path: 0600, filepath.Dir(path): 0700} {
		info, err := os.Stat(file)
		if err != nil || info.Mode().Perm() != mode {
			t.Fatalf("expected %o: %v %v", mode, info, err)
		}
	}
	connect := func(key string) net.Conn {
		conn, err := net.Dial("unix", path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.Close() })
		conn.SetDeadline(time.Now().Add(2 * time.Second))
		json.NewEncoder(conn).Encode(map[string]string{"type": "hello", "version": version, "role": "hub", "secret": key})
		return conn
	}
	bad := connect("wrong")
	if _, err := bad.Read(make([]byte, 1)); err == nil || os.IsTimeout(err) {
		t.Fatal("bad secret not refused", err)
	}
	conn := connect(secret)
	send := json.NewEncoder(conn)
	send.Encode(map[string]string{"type": "audit", "action": "test"})
	for _, m := range []map[string]string{
		{"type": "browser_waiting", "request_id": "r", "tool": "get_page"},
		{"type": "task_changed", "task_id": "42", "title": "Task", "status": "running"},
		{"type": "browser_resumed", "request_id": "r", "tool": "get_page"},
	} {
		if err := send.Encode(m); err != nil {
			t.Fatal(err)
		}
		frame, err := transport.Read(c.out)
		var got map[string]string
		if err != nil || json.Unmarshal(frame, &got) != nil || got["session_id"] != id || len(got) != len(m)+1 {
			t.Fatal(string(frame), err)
		}
		for k, v := range m {
			if got[k] != v {
				t.Fatal(got)
			}
		}
	}
	c.send(map[string]any{"type": "stop", "session_id": id})
	var end map[string]string
	if err := json.NewDecoder(conn).Decode(&end); err != nil || end["type"] != "session_ending" {
		t.Fatal(end, err)
	}
	if _, err := transport.Read(c.out); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Dir(path)); !os.IsNotExist(err) {
		t.Fatal("socket directory remained")
	}
}
