package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/adapter"
	"github.com/m-kim77/palinurus/helper/audit"
	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/session"
	"github.com/m-kim77/palinurus/helper/transport"
	"github.com/m-kim77/palinurus/helper/workspace"
)

// sessionReader reads host frames and sorts terminal output by session, so a
// test can wait for one session while keeping what the others sent.
type sessionReader struct {
	testClient
	output map[string]*strings.Builder
	exits  map[string]bool
}

func newSessionReader(c testClient) *sessionReader {
	return &sessionReader{testClient: c, output: map[string]*strings.Builder{}, exits: map[string]bool{}}
}

// read reads one frame. Output, activity and exit frames are recorded and
// reported as handled; any other frame is returned.
func (r *sessionReader) read() (wireReply, bool) {
	r.Helper()
	frame, err := transport.Read(r.out)
	if err != nil {
		r.Fatal(err)
	}
	var head struct {
		Type      string `json:"type"`
		SessionID string `json:"session_id"`
	}
	if err := json.Unmarshal(frame, &head); err != nil {
		r.Fatalf("reply = %s, %v", frame, err)
	}
	if head.Type == "exit" {
		r.exits[head.SessionID] = true
		return wireReply{}, true
	}
	var reply wireReply
	if err := json.Unmarshal(frame, &reply); err != nil {
		r.Fatalf("reply = %s, %v", frame, err)
	}
	switch reply.Type {
	case "event":
		if r.output[reply.SessionID] == nil {
			r.output[reply.SessionID] = &strings.Builder{}
		}
		r.output[reply.SessionID].Write(reply.Data)
	case "activity":
	default:
		return reply, false
	}
	return wireReply{}, true
}

// next returns the next frame other than output, activity and exit.
func (r *sessionReader) next() wireReply {
	r.Helper()
	for {
		if reply, handled := r.read(); !handled {
			return reply
		}
	}
}

func (r *sessionReader) expect(kind string) wireReply {
	r.Helper()
	reply := r.next()
	if reply.Type != kind {
		r.Fatalf("reply = %+v; want %q", reply, kind)
	}
	return reply
}

func (r *sessionReader) text(id string) string {
	if b := r.output[id]; b != nil {
		return b.String()
	}
	return ""
}

// waitFor reads until cond holds; any frame other than output, activity
// and exit fails the test. The test client's lifetime bounds the wait.
func (r *sessionReader) waitFor(what string, cond func() bool) {
	r.Helper()
	for !cond() {
		if reply, handled := r.read(); !handled {
			r.Fatalf("unexpected %+v while waiting for %s", reply, what)
		}
	}
}

func (r *sessionReader) waitOutput(id, until string) {
	r.Helper()
	r.waitFor(until, func() bool { return strings.Contains(r.text(id), until) })
}

func (r *sessionReader) waitExit(id string) {
	r.Helper()
	r.waitFor("exit of "+id, func() bool { return r.exits[id] })
}

const multiScript = "stty -echo; printf 'ready\\n'; while IFS= read -r line; do " +
	"if [ \"$line\" = size ]; then printf 'size:%s\\n' \"$(stty size)\"; else printf 'got:%s\\n' \"$line\"; fi; done"

func multiSessionClient(t *testing.T, launch chan session.LaunchSpec) (*sessionReader, string) {
	t.Helper()
	return multiSessionClientWithAudit(t, launch, nil)
}

func multiSessionClientWithAudit(t *testing.T, launch chan session.LaunchSpec, log *audit.Log) (*sessionReader, string) {
	t.Helper()
	home, dir := t.TempDir(), t.TempDir()
	registry := workspace.NewStore(workspace.DefaultPath(home), home)
	registered, err := registry.Add(dir, "developer", "Multi")
	if err != nil {
		t.Fatal(err)
	}
	var adapter session.Adapter = testPreset{script: multiScript}
	if launch != nil {
		adapter = tempFileCapturePreset{testPreset: testPreset{script: multiScript}, launch: launch}
	}
	c := newTestClient(t, hostConfig{workspaces: registry, audit: log, presets: []agentPreset{{id: "fixture", adapter: adapter}}})
	return newSessionReader(c), registered.ID
}

func startMessage(workspaceID string) map[string]any {
	return map[string]any{
		"type": "start", "workspace_id": workspaceID, "agent": "fixture",
		"cols": 80, "rows": 24, "mcp": map[string]any{"port": 18741, "token": "tok"},
	}
}

func TestTwoSessionsRunAtOnceViaHost(t *testing.T) {
	launch := make(chan session.LaunchSpec, 2)
	r, workspaceID := multiSessionClient(t, launch)
	r.send(startMessage(workspaceID))
	first := r.expect("started").SessionID
	firstSpec := <-launch
	r.waitOutput(first, "ready\r\n")
	r.send(startMessage(workspaceID))
	second := r.expect("started").SessionID
	secondSpec := <-launch
	r.waitOutput(second, "ready\r\n")
	if first == second || r.exits[first] {
		t.Fatalf("second start replaced the first: %q %q %v", first, second, r.exits)
	}

	r.send(map[string]any{"type": "hello", "version": version})
	hello := r.expect("hello")
	if hello.Session == nil || hello.Session.SessionID != second {
		t.Fatalf("hello.session = %+v; want the latest, %s", hello.Session, second)
	}
	if len(hello.Sessions) != 2 || hello.Sessions[0].SessionID != first || hello.Sessions[1].SessionID != second {
		t.Fatalf("hello.sessions = %+v", hello.Sessions)
	}
	for _, s := range hello.Sessions {
		if s.WorkspaceID != workspaceID || s.Agent != "fixture" || s.Activity != "busy" ||
			s.Protection == nil || s.Protection.Level != "none" {
			t.Fatalf("session entry = %+v", s)
		}
	}

	r.send(map[string]any{"type": "input", "session_id": first, "data": "for first\n"})
	r.send(map[string]any{"type": "input", "session_id": second, "data": "for second\n"})
	r.waitOutput(first, "got:for first\r\n")
	r.waitOutput(second, "got:for second\r\n")
	r.send(map[string]any{"type": "replay", "session_id": first})
	replay := r.expect("replay")
	if replay.SessionID != first || string(replay.Data) != "ready\r\ngot:for first\r\n" {
		t.Fatalf("first replay = %s %q", replay.SessionID, replay.Data)
	}
	r.send(map[string]any{"type": "replay", "session_id": second})
	if replay := r.expect("replay"); replay.SessionID != second || string(replay.Data) != "ready\r\ngot:for second\r\n" {
		t.Fatalf("second replay = %s %q", replay.SessionID, replay.Data)
	}
	r.send(map[string]any{"type": "resize", "session_id": first, "cols": 100, "rows": 30})
	r.send(map[string]any{"type": "input", "session_id": first, "data": "size\n"})
	r.send(map[string]any{"type": "input", "session_id": second, "data": "size\n"})
	r.waitOutput(first, "size:30 100\r\n")
	r.waitOutput(second, "size:24 80\r\n")

	r.send(map[string]any{"type": "stop", "session_id": first})
	r.waitExit(first)
	if r.exits[second] {
		t.Fatal("stopping the first session ended the second")
	}
	for _, path := range []string{filepath.Dir(firstSpec.MCPEnv["PALINURUS_CTL"]), firstSpec.TempFiles[0]} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("stopped session's file remained: %v", err)
		}
	}
	for _, path := range []string{filepath.Dir(secondSpec.MCPEnv["PALINURUS_CTL"]), secondSpec.TempFiles[0]} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("running session's file was removed: %v", err)
		}
	}
	r.send(map[string]any{"type": "input", "session_id": first, "data": "late\n"})
	if reply := r.expect("error"); reply.Code != "unknown_session" {
		t.Fatalf("input to the stopped session = %+v", reply)
	}
	r.send(map[string]any{"type": "input", "session_id": second, "data": "still\n"})
	r.waitOutput(second, "got:still\r\n")
	r.send(map[string]any{"type": "hello", "version": version})
	hello = r.expect("hello")
	if len(hello.Sessions) != 1 || hello.Sessions[0].SessionID != second || hello.Session.SessionID != second {
		t.Fatalf("hello after stop = %+v %+v", hello.Session, hello.Sessions)
	}
}

func TestMessagesWithoutSessionIDAreRefused(t *testing.T) {
	r, workspaceID := multiSessionClient(t, nil)
	r.send(startMessage(workspaceID))
	current := r.expect("started").SessionID
	r.waitOutput(current, "ready\r\n")
	for _, req := range []map[string]any{
		{"type": "input", "data": "old panel\n"},
		{"type": "resize", "cols": 90, "rows": 30},
		{"type": "replay"},
		{"type": "stop"},
	} {
		r.send(req)
		if reply := r.expect("error"); reply.Code != "unknown_session" {
			t.Fatalf("%v without an id = %+v", req["type"], reply)
		}
	}
	if r.exits[current] || strings.Contains(r.text(current), "old panel") {
		t.Fatal("a message without an id reached the session")
	}
	r.send(map[string]any{"type": "hello", "version": version})
	if hello := r.expect("hello"); hello.Session == nil || hello.Session.SessionID != current {
		t.Fatalf("hello.session = %+v", hello.Session)
	}
}

func TestStartAtTheSessionCapIsRefused(t *testing.T) {
	r, workspaceID := multiSessionClient(t, nil)
	var ids []string
	for range session.MaxSessions {
		r.send(startMessage(workspaceID))
		ids = append(ids, r.expect("started").SessionID)
	}
	r.send(startMessage(workspaceID))
	refused := r.expect("error")
	if refused.Code != "session_limit" || !strings.Contains(refused.Message, "8개") {
		t.Fatalf("start at the cap = %+v", refused)
	}
	r.send(map[string]any{"type": "hello", "version": version})
	if hello := r.expect("hello"); len(hello.Sessions) != session.MaxSessions {
		t.Fatalf("sessions after a refused start = %d", len(hello.Sessions))
	}
	r.send(map[string]any{"type": "stop", "session_id": ids[3]})
	r.waitExit(ids[3])
	r.send(startMessage(workspaceID))
	r.expect("started")
}

func TestHelperExitEndsEverySession(t *testing.T) {
	launch := make(chan session.LaunchSpec, 3)
	r, workspaceID := multiSessionClient(t, launch)
	var specs []session.LaunchSpec
	for range 3 {
		r.send(startMessage(workspaceID))
		r.waitOutput(r.expect("started").SessionID, "ready\r\n")
		specs = append(specs, <-launch)
	}
	_ = r.in.Close()
	select {
	case err := <-r.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("helper did not shut down on stdin EOF")
	}
	for _, spec := range specs {
		for _, path := range []string{filepath.Dir(spec.MCPEnv["PALINURUS_CTL"]), spec.TempFiles[0]} {
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Fatalf("session file remained after helper exit: %v", err)
			}
		}
	}
}

func TestRemoveWorkspaceDataIsRefusedWhileAnyOfItsSessionsRuns(t *testing.T) {
	r, workspaceID := multiSessionClient(t, nil)
	r.send(startMessage(workspaceID))
	first := r.expect("started").SessionID
	r.send(startMessage(workspaceID))
	second := r.expect("started").SessionID
	r.send(map[string]any{"type": "stop", "session_id": second})
	r.waitExit(second)
	// The current session ended, but the older one still uses the workspace.
	r.send(map[string]any{"type": "remove_workspace", "workspace_id": workspaceID, "delete_data": true})
	if reply := r.expect("error"); reply.Code != "workspace_in_use" {
		t.Fatalf("remove with a running session = %+v", reply)
	}
	r.send(map[string]any{"type": "stop", "session_id": first})
	r.waitExit(first)
}

func TestAuditLinesNameTheirOwnSession(t *testing.T) {
	path := filepath.Join(t.TempDir(), "audit.jsonl")
	r, workspaceID := multiSessionClientWithAudit(t, nil, audit.New(path))
	r.send(startMessage(workspaceID))
	first := r.expect("started").SessionID
	r.send(startMessage(workspaceID))
	second := r.expect("started").SessionID
	r.send(map[string]any{"type": "stop", "session_id": first})
	r.waitExit(first)
	r.send(map[string]any{"type": "hello", "version": version}) // the exit line is written before the exit frame
	r.expect("hello")
	actions := map[string][]string{}
	for _, line := range auditLines(t, path) {
		id, _ := line["session_id"].(string)
		actions[id] = append(actions[id], line["action"].(string))
	}
	if got := strings.Join(actions[first], ","); got != "session_started,session_exited" {
		t.Fatalf("first session audit = %q", got)
	}
	if got := strings.Join(actions[second], ","); got != "session_started" {
		t.Fatalf("second session audit = %q", got)
	}
}

type sharedEnvPreset struct{ testPreset }

func (sharedEnvPreset) writesSharedSessionEnv() bool { return true }

func TestOnlyOneUnprotectedSharedEnvSessionAtATime(t *testing.T) {
	home, dir := t.TempDir(), t.TempDir()
	registry := workspace.NewStore(workspace.DefaultPath(home), home)
	registered, err := registry.Add(dir, "developer", "Shared")
	if err != nil {
		t.Fatal(err)
	}
	c := newTestClient(t, hostConfig{workspaces: registry, presets: []agentPreset{
		{id: "agy", adapter: sharedEnvPreset{testPreset{script: multiScript}}},
		{id: "fixture", adapter: testPreset{script: multiScript}},
	}})
	r := newSessionReader(c)
	start := func(agent string) {
		msg := startMessage(registered.ID)
		msg["agent"] = agent
		r.send(msg)
	}
	start("agy")
	first := r.expect("started").SessionID
	start("agy")
	refused := r.expect("error")
	if refused.Code != "unprotected_session_busy" || !strings.Contains(refused.Message, "한 번에 하나만") {
		t.Fatalf("second unprotected shared-env start = %+v", refused)
	}
	start("fixture")
	r.expect("started")
	r.send(map[string]any{"type": "stop", "session_id": first})
	r.waitExit(first)
	start("agy")
	r.expect("started")
}

func TestSharedSessionEnvIsOnlyForUnprotectedGenericSessions(t *testing.T) {
	root := t.TempDir()
	withMCP := sandbox.Build(nil, false, sandbox.SessionDirs{
		Root: root, Temp: filepath.Join(root, "t"), Config: filepath.Join(root, "c"), MCP: filepath.Join(root, "m"),
	}, sandbox.Denies{})
	withoutMCP := sandbox.Build(nil, false, sandbox.SessionDirs{Root: root, Temp: filepath.Join(root, "t")}, sandbox.Denies{})
	for _, tc := range []struct {
		name string
		cli  session.Adapter
		plan *sandbox.Plan
		want string
	}{
		{"generic without plan", adapter.GenericCLI{}, nil, sharedEnvKey},
		{"generic plan without MCP folder", adapter.GenericCLI{}, withoutMCP, sharedEnvKey},
		{"generic protected", adapter.GenericCLI{}, withMCP, ""},
		{"claude", adapter.Claude{}, nil, ""},
		{"codex", adapter.Codex{}, nil, ""},
		{"other", testPreset{}, nil, ""},
	} {
		if got := sharedSessionEnv(tc.cli, tc.plan); got != tc.want {
			t.Errorf("%s: %q; want %q", tc.name, got, tc.want)
		}
	}
}
