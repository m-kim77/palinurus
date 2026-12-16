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

type tempFileCapturePreset struct {
	testPreset
	launch chan session.LaunchSpec
}

func (p tempFileCapturePreset) Start(s *session.Session) (session.LaunchSpec, error) {
	spec, err := p.testPreset.Start(s)
	if err != nil {
		return spec, err
	}
	f, err := os.CreateTemp("", "palinurus-temp-cfg-*")
	if err != nil {
		return spec, err
	}
	if err := f.Chmod(0600); err != nil {
		_ = f.Close()
		_ = os.Remove(f.Name())
		return spec, err
	}
	_ = f.Close()
	spec.TempFiles = append(spec.TempFiles, f.Name())
	s.PrepareMCP(&spec)
	p.launch <- spec
	return spec, nil
}

func TestControlSocketRejectsNonHelloAndCleansUpOnNaturalExit(t *testing.T) {
	home := t.TempDir()
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(t.TempDir(), "developer", "project")
	if err != nil {
		t.Fatal(err)
	}
	launch := make(chan session.LaunchSpec, 1)
	preset := tempFileCapturePreset{
		testPreset: testPreset{script: "printf 'ready\n'; IFS= read -r _; exit 0"},
		launch:     launch,
	}
	c := newTestClient(t, hostConfig{workspaces: store, presets: []agentPreset{{id: "test", adapter: preset}}})
	c.send(map[string]any{"type": "start", "workspace_id": record.ID, "agent": "test", "mcp": map[string]any{"port": 18747, "token": "pair"}})
	id := c.receive("started").SessionID
	c.receive("activity")
	c.collect("ready\r\n")

	spec := <-launch
	sockPath := spec.MCPEnv["PALINURUS_CTL"]
	secret := spec.MCPEnv["PALINURUS_CTL_SECRET"]
	tempFile := spec.TempFiles[0]

	// Non-hello first frame and malformed JSON must both be rejected immediately.
	for _, payload := range []string{`{"type":"audit","action":"spoof"}` + "\n", "not-json\n"} {
		bad, err := net.Dial("unix", sockPath)
		if err != nil {
			t.Fatal(err)
		}
		_ = bad.SetDeadline(time.Now().Add(2 * time.Second))
		_, _ = bad.Write([]byte(payload))
		if _, err := bad.Read(make([]byte, 1)); err == nil || os.IsTimeout(err) {
			_ = bad.Close()
			t.Fatalf("payload %q was not rejected: %v", payload, err)
		}
		_ = bad.Close()
	}

	// Valid client receives session_ending when the CLI exits naturally.
	conn, err := net.Dial("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
	if err := json.NewEncoder(conn).Encode(map[string]string{
		"type": "hello", "version": version, "role": "hub", "secret": secret,
	}); err != nil {
		t.Fatal(err)
	}

	c.send(map[string]any{"type": "input", "session_id": id, "data": "bye\n"})
	var end map[string]string
	if err := json.NewDecoder(conn).Decode(&end); err != nil || end["type"] != "session_ending" {
		t.Fatalf("natural exit control event = %v, %v; want session_ending", end, err)
	}
	for {
		frame, err := transport.Read(c.out)
		if err != nil {
			t.Fatal(err)
		}
		var reply struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal(frame, &reply); err != nil {
			t.Fatal(err)
		}
		if reply.Type == "exit" {
			break
		}
	}
	if _, err := os.Stat(filepath.Dir(sockPath)); !os.IsNotExist(err) {
		t.Fatalf("socket dir remained after natural exit: %v", err)
	}
	if _, err := os.Stat(tempFile); !os.IsNotExist(err) {
		t.Fatalf("temp config file remained after natural exit: %v", err)
	}
}

func TestControlSocketReceivesSessionEndingAndCleansUpOnStdinEOF(t *testing.T) {
	home := t.TempDir()
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(t.TempDir(), "developer", "project")
	if err != nil {
		t.Fatal(err)
	}
	launch := make(chan session.LaunchSpec, 1)
	preset := tempFileCapturePreset{
		testPreset: testPreset{script: "printf 'alive\n'; exec /bin/sleep 30"},
		launch:     launch,
	}
	c := newTestClient(t, hostConfig{workspaces: store, presets: []agentPreset{{id: "test", adapter: preset}}})
	c.send(map[string]any{"type": "start", "workspace_id": record.ID, "agent": "test", "mcp": map[string]any{"port": 18747, "token": "pair"}})
	c.receive("started")
	c.receive("activity")
	c.collect("alive\r\n")

	spec := <-launch
	sockPath := spec.MCPEnv["PALINURUS_CTL"]
	secret := spec.MCPEnv["PALINURUS_CTL_SECRET"]
	tempFile := spec.TempFiles[0]

	conn, err := net.Dial("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
	if err := json.NewEncoder(conn).Encode(map[string]string{
		"type": "hello", "version": version, "role": "hub", "secret": secret,
	}); err != nil {
		t.Fatal(err)
	}

	// Give the control socket goroutine a moment to complete handshake before stdin EOF.
	if err := json.NewEncoder(conn).Encode(map[string]string{"type": "browser_waiting", "request_id": "r-eof", "tool": "get_page"}); err != nil {
		t.Fatal(err)
	}
	c.receive("browser_waiting")

	_ = c.in.Close()
	var end map[string]string
	if err := json.NewDecoder(conn).Decode(&end); err != nil || end["type"] != "session_ending" {
		t.Fatalf("stdin EOF control event = %v, %v; want session_ending", end, err)
	}
	select {
	case err := <-c.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("host did not exit on stdin EOF")
	}
	if _, err := os.Stat(filepath.Dir(sockPath)); !os.IsNotExist(err) {
		t.Fatalf("socket dir remained after stdin EOF: %v", err)
	}
	if _, err := os.Stat(tempFile); !os.IsNotExist(err) {
		t.Fatalf("temp config file remained after stdin EOF: %v", err)
	}
}
