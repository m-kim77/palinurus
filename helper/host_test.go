package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/session"
	"github.com/m-kim77/palinurus/helper/transport"
	"github.com/m-kim77/palinurus/helper/workspace"
	"golang.org/x/sys/unix"
)

type testPreset struct {
	session.PTYAdapter
	script string
}

func (a testPreset) Detect() (session.Detection, error) {
	return session.Detection{Installed: true, Path: "/bin/sh", Version: "test"}, nil
}
func (a testPreset) Capabilities() session.Capabilities {
	return session.Capabilities{Tier: "experimental", Modes: []string{"developer"}}
}
func (a testPreset) ConfigureMcp(s *session.Session) (session.LaunchSpec, error) {
	return a.Start(s)
}
func (a testPreset) Resume(s *session.Session, _ string) (session.LaunchSpec, error) {
	return a.Start(s)
}
func (a testPreset) Start(*session.Session) (session.LaunchSpec, error) {
	return session.LaunchSpec{Path: "/bin/sh", Args: []string{"-c", a.script}}, nil
}

type testFolders struct {
	dir           string
	opened        chan string
	chooseStarted chan struct{}
}

func (f testFolders) Choose(ctx context.Context) (string, error) {
	if f.chooseStarted != nil {
		close(f.chooseStarted)
		<-ctx.Done()
		return "", ctx.Err()
	}
	return f.dir, nil
}
func (f testFolders) Open(_ context.Context, path string) error {
	f.opened <- path
	return nil
}

type testClient struct {
	*testing.T
	in   *io.PipeWriter
	out  *io.PipeReader
	done <-chan error
}

func newTestClient(t *testing.T, config hostConfig) testClient {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	input, toHelper := io.Pipe()
	fromHelper, output := io.Pipe()
	done := make(chan error, 1)
	go func() { done <- serve(ctx, input, output, config) }()
	t.Cleanup(func() {
		cancel()
		_ = toHelper.Close()
		_ = fromHelper.Close()
	})
	return testClient{t, toHelper, fromHelper, done}
}

func (c testClient) send(message map[string]any) {
	c.Helper()
	if err := transport.Write(c.in, message); err != nil {
		c.Fatal(err)
	}
}

type wireReply struct {
	Type        string
	Code        string
	SessionID   string `json:"session_id"`
	WorkspaceID string `json:"workspace_id"`
	Data        []byte
	Event       string
	Workspaces  []workspace.Summary
	Session     *runningSession
}

func (c testClient) receive(kind string) wireReply {
	c.Helper()
	frame, err := transport.Read(c.out)
	if err != nil {
		c.Fatal(err)
	}
	var reply wireReply
	if err := json.Unmarshal(frame, &reply); err != nil || reply.Type != kind ||
		strings.Contains(string(frame), `"path":`) {
		c.Fatalf("reply = %s, %v; want %q without paths", frame, err, kind)
	}
	return reply
}

func (c testClient) collect(until string) string {
	c.Helper()
	var output strings.Builder
	for !strings.Contains(output.String(), until) {
		reply := c.receive("event")
		if reply.Event != "pty_output" {
			c.Fatalf("event = %q", reply.Event)
		}
		output.Write(reply.Data)
	}
	return output.String()
}

func TestHostUsesOnlyRegisteredWorkspaceAndPreset(t *testing.T) {
	home, dir := t.TempDir(), t.TempDir()
	registry := workspace.NewStore(workspace.DefaultPath(home), home)
	folders := testFolders{dir: dir, opened: make(chan string, 1)}
	client := newTestClient(t, hostConfig{
		workspaces: registry, folders: folders,
		presets: []agentPreset{{id: "fixture", adapter: testPreset{
			script: "stty -echo; printf 'cwd:%s\n' \"$PWD\"; IFS= read -r line; printf 'input:%s\n' \"$line\"; exec /bin/sleep 30",
		}}},
	})

	client.send(map[string]any{"type": "hello", "version": version})
	if hello := client.receive("hello"); hello.Session != nil {
		t.Fatal("reported a session before start")
	}
	client.send(map[string]any{"type": "list_workspaces"})
	if list := client.receive("workspaces"); len(list.Workspaces) != 0 {
		t.Fatal("new registry was not empty")
	}
	client.send(map[string]any{"type": "add_workspace", "name": "Project", "mode": "developer", "path": "/tmp"})
	added := client.receive("workspaces")
	if len(added.Workspaces) != 1 || added.WorkspaceID != added.Workspaces[0].ID {
		t.Fatalf("added workspace = %+v", added)
	}
	workspaceID := added.WorkspaceID
	canonicalDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	client.send(map[string]any{"type": "open_folder", "workspace_id": workspaceID, "path": "/tmp"})
	select {
	case opened := <-folders.opened:
		if opened != canonicalDir {
			t.Fatalf("opened %q; want %q", opened, canonicalDir)
		}
	case <-time.After(time.Second):
		t.Fatal("folder was not opened")
	}
	client.send(map[string]any{"type": "start", "workspace_id": "missing", "agent": "fixture"})
	if got := client.receive("error").Code; got != "unknown_workspace" {
		t.Fatalf("unknown workspace code = %q", got)
	}
	client.send(map[string]any{"type": "start", "workspace_id": workspaceID, "agent": "missing"})
	if got := client.receive("error").Code; got != "unknown_agent" {
		t.Fatalf("unknown agent code = %q", got)
	}
	client.send(map[string]any{"type": "init_workspace", "workspace_id": workspaceID, "tools": []string{"bad"}})
	if got := client.receive("error").Code; got != "invalid_tools" && got != "invalid_message" {
		t.Fatalf("init_workspace code = %q", got)
	}
	client.send(map[string]any{
		"type": "start", "workspace_id": workspaceID, "agent": "fixture", "cols": 80, "rows": 24,
		"path": "/tmp", "cwd": "/tmp", "args": []string{"-c", "exit 93"}, "command": "/usr/bin/false",
		"mode": "assistant", "mcp": map[string]any{"port": 18741, "token": "unused"},
	})
	started := client.receive("started")
	client.receive("activity")
	startup := client.collect("\r\n")
	if startup != "cwd:"+canonicalDir+"\r\n" {
		t.Fatalf("preset or launch directory changed: %q", startup)
	}
	client.send(map[string]any{"type": "hello", "version": version})
	if active := client.receive("hello").Session; active == nil || active.SessionID != started.SessionID {
		t.Fatalf("hello session = %+v; want %q", active, started.SessionID)
	}
	client.send(map[string]any{"type": "audit", "action": "ignored"})
	client.send(map[string]any{"type": "input", "session_id": started.SessionID, "data": "test input\n"})
	output := client.collect("input:test input\r\n")
	client.send(map[string]any{"type": "replay", "session_id": started.SessionID})
	if replay := client.receive("replay"); string(replay.Data) != startup+output {
		t.Fatalf("replay = %q; want %q", replay.Data, startup+output)
	}
	client.send(map[string]any{"type": "stop", "session_id": started.SessionID})
	raw, err := transport.Read(client.out)
	if err != nil || !strings.Contains(string(raw), `"type":"exit"`) {
		t.Fatalf("stop response = %s, %v", raw, err)
	}
}

func TestStdinEOFStopsProcessGroupDuringFolderDialog(t *testing.T) {
	home, dir := t.TempDir(), t.TempDir()
	registry := workspace.NewStore(workspace.DefaultPath(home), home)
	registered, err := registry.Add(dir, "developer", "Process Group")
	if err != nil {
		t.Fatal(err)
	}
	chooseStarted := make(chan struct{})
	client := newTestClient(t, hostConfig{
		workspaces: registry, folders: testFolders{chooseStarted: chooseStarted},
		presets: []agentPreset{{id: "fixture", adapter: testPreset{
			script: "trap 'printf hup > hangup; exit 0' HUP; /bin/sh -c 'trap \"\" HUP; printf \"%s\\n\" \"$$\"; exec /bin/sleep 30' & wait",
		}}},
	})
	client.send(map[string]any{"type": "start", "workspace_id": registered.ID, "agent": "fixture", "cols": 80, "rows": 24})
	client.receive("started")
	client.receive("activity")
	output := client.collect("\r\n")
	pid, err := strconv.Atoi(strings.TrimSpace(output))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if t.Failed() {
			_ = unix.Kill(pid, unix.SIGKILL)
		}
	})
	client.send(map[string]any{"type": "add_workspace", "name": "Other", "mode": "developer"})
	select {
	case <-chooseStarted:
	case <-time.After(time.Second):
		t.Fatal("folder dialog did not start")
	}
	_ = client.in.Close()
	select {
	case err := <-client.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("helper did not shut down on stdin EOF")
	}
	if marker, err := os.ReadFile(filepath.Join(dir, "hangup")); err != nil || string(marker) != "hup" {
		t.Fatalf("leader did not handle SIGHUP: %q, %v", marker, err)
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if errors.Is(unix.Kill(pid, 0), unix.ESRCH) {
			return
		}
		state, err := exec.Command("/bin/ps", "-o", "stat=", "-p", strconv.Itoa(pid)).Output()
		if err == nil && strings.HasPrefix(strings.TrimSpace(string(state)), "Z") {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("child %d survived process-group shutdown", pid)
}

func TestInitWorkspaceCreatesTemplateOnlyForAssistant(t *testing.T) {
	for _, tc := range []struct {
		mode      string
		wantFiles bool
	}{{"assistant", true}, {"developer", false}} {
		t.Run(tc.mode, func(t *testing.T) {
			home, dir := t.TempDir(), t.TempDir()
			client := newTestClient(t, hostConfig{
				workspaces: workspace.NewStore(workspace.DefaultPath(home), home),
				folders:    testFolders{dir: dir, opened: make(chan string, 1)},
			})
			client.send(map[string]any{"type": "add_workspace", "name": "W", "mode": tc.mode})
			id := client.receive("workspaces").WorkspaceID
			client.send(map[string]any{"type": "init_workspace", "workspace_id": id, "tools": []map[string]string{
				{"name": "get_page", "category": "read"}, {"name": "evaluate_js", "category": "high_risk"},
			}})
			client.send(map[string]any{"type": "init_workspace", "workspace_id": "missing", "tools": []map[string]string{}})
			if got := client.receive("error").Code; got != "unknown_workspace" {
				t.Fatalf("code = %q", got)
			}
			entries, err := os.ReadDir(dir)
			if err != nil {
				t.Fatal(err)
			}
			if (len(entries) > 0) != tc.wantFiles {
				t.Fatalf("%s: %d entries in project folder", tc.mode, len(entries))
			}
			if tc.wantFiles {
				data, err := os.ReadFile(filepath.Join(dir, ".claude", "settings.json"))
				if err != nil || !strings.Contains(string(data), "mcp__palinurus__get_page") {
					t.Fatalf("settings.json: %v %s", err, data)
				}
			}
		})
	}
}
