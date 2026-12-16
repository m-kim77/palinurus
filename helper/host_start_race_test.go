package main

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/transport"
	"github.com/m-kim77/palinurus/helper/workspace"
)

// receiveSkippingActivity waits for a reply of the given type, ignoring the
// activity and exit notices a running session sends in between.
func receiveSkippingActivity(c testClient, kind string) wireReply {
	c.Helper()
	for {
		frame, err := transport.Read(c.out)
		if err != nil {
			c.Fatal(err)
		}
		var envelope struct{ Type string }
		if err := json.Unmarshal(frame, &envelope); err != nil {
			c.Fatalf("reply = %s, %v", frame, err)
		}
		if envelope.Type == "activity" || envelope.Type == "exit" {
			continue
		}
		var reply wireReply
		if err := json.Unmarshal(frame, &reply); err != nil || reply.Type != kind {
			c.Fatalf("reply = %s, %v; want %q", frame, err, kind)
		}
		return reply
	}
}

func slowStartClient(t *testing.T) (testClient, slowDetectPreset, string) {
	t.Helper()
	home, dir := t.TempDir(), t.TempDir()
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(dir, "developer", "race")
	if err != nil {
		t.Fatal(err)
	}
	slow := slowDetectPreset{testPreset{script: "exec /bin/sleep 30"}, make(chan struct{})}
	fast := testPreset{script: "exec /bin/sleep 30"}
	c := newTestClient(t, hostConfig{workspaces: store, presets: []agentPreset{
		{id: "slow", name: "Slow", adapter: slow},
		{id: "fast", name: "Fast", adapter: fast},
	}})
	return c, slow, record.ID
}

func TestSecondStartWhileOneIsPreparingIsRefusedAndChangesNothing(t *testing.T) {
	c, slow, workspaceID := slowStartClient(t)
	c.send(map[string]any{"type": "start", "workspace_id": workspaceID, "agent": "slow", "cols": 80, "rows": 24})
	c.flood(64) // the loop moves on while the first start is still preparing
	c.send(map[string]any{"type": "start", "workspace_id": workspaceID, "agent": "fast", "cols": 80, "rows": 24})
	busy := receiveSkippingActivity(c, "error")
	if busy.Code != "start_in_progress" || busy.Message == "" {
		t.Fatalf("second start reply = %+v", busy)
	}
	close(slow.release)
	first := receiveSkippingActivity(c, "started")
	if first.WorkspaceID != workspaceID {
		t.Fatalf("started = %+v", first)
	}
	c.send(map[string]any{"type": "hello", "version": version})
	hello := receiveSkippingActivity(c, "hello")
	if hello.Session == nil || hello.Session.SessionID != first.SessionID || hello.Session.Agent != "slow" {
		t.Fatalf("hello session = %+v; want the slow one that started", hello.Session)
	}
}

func TestStartIsAllowedAgainAfterTheFirstOneFinishes(t *testing.T) {
	c, slow, workspaceID := slowStartClient(t)
	close(slow.release)
	for range 2 {
		c.send(map[string]any{"type": "start", "workspace_id": workspaceID, "agent": "slow", "cols": 80, "rows": 24})
		receiveSkippingActivity(c, "started")
	}
}

func TestHelloSentAfterStartedReportsTheRunningSession(t *testing.T) {
	c, slow, workspaceID := slowStartClient(t)
	c.send(map[string]any{"type": "hello", "version": version}) // detection of "slow" blocks
	c.send(map[string]any{"type": "start", "workspace_id": workspaceID, "agent": "fast", "cols": 80, "rows": 24})
	started := receiveSkippingActivity(c, "started")
	close(slow.release)
	hello := receiveSkippingActivity(c, "hello")
	if hello.Session == nil || hello.Session.SessionID != started.SessionID {
		t.Fatalf("hello session = %+v; want %s", hello.Session, started.SessionID)
	}
}

func TestClosingInputDuringASlowStartDoesNotHang(t *testing.T) {
	c, _, workspaceID := slowStartClient(t)
	c.send(map[string]any{"type": "start", "workspace_id": workspaceID, "agent": "slow", "cols": 80, "rows": 24})
	c.flood(8)
	_ = c.in.Close()
	select {
	case <-c.done:
	case <-time.After(3 * time.Second):
		t.Fatal("serve did not return after stdin closed during a slow start")
	}
}
