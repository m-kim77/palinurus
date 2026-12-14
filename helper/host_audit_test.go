package main

import (
	"bufio"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/audit"
	"github.com/m-kim77/palinurus/helper/session"
	"github.com/m-kim77/palinurus/helper/workspace"
)

func auditLines(t *testing.T, path string) []map[string]any {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		var out []map[string]any
		if f, err := os.Open(path); err == nil {
			s := bufio.NewScanner(f)
			for s.Scan() {
				var m map[string]any
				_ = json.Unmarshal(s.Bytes(), &m)
				out = append(out, m)
			}
			f.Close()
		}
		if len(out) > 0 || time.Now().After(deadline) {
			return out
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestExtensionAuditIsRecorded(t *testing.T) {
	path := filepath.Join(t.TempDir(), "audit.jsonl")
	c := newTestClient(t, hostConfig{audit: audit.New(path)})
	c.send(map[string]any{"type": "audit", "action": "fill_personal", "session_id": "s1", "workspace_id": "w1",
		"details": map[string]any{"item_id": "email", "site": "a.com", "value": "secret-value"}})
	lines := auditLines(t, path)
	if len(lines) != 1 || lines[0]["source"] != "E" || lines[0]["action"] != "fill_personal" || lines[0]["session_id"] != "s1" {
		t.Fatalf("unexpected %v", lines)
	}
	if d := lines[0]["details"].(map[string]any); d["value"] != nil || d["item_id"] != "email" {
		t.Fatalf("details %v", d)
	}
}

func TestMCPAuditViaControlSocketIsRecorded(t *testing.T) {
	home := t.TempDir()
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(t.TempDir(), "developer", "project")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "audit.jsonl")
	launch := make(chan session.LaunchSpec, 1)
	preset := capturePreset{testPreset{script: "exec /bin/sleep 30"}, launch}
	c := newTestClient(t, hostConfig{workspaces: store, audit: audit.New(path), presets: []agentPreset{{id: "test", adapter: preset}}})
	c.send(map[string]any{"type": "start", "workspace_id": record.ID, "agent": "test", "mcp": map[string]any{"port": 18747, "token": "pair"}})
	id := c.receive("started").SessionID
	env := (<-launch).MCPEnv
	conn, err := net.Dial("unix", env["PALINURUS_CTL"])
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	enc := json.NewEncoder(conn)
	enc.Encode(map[string]string{"type": "hello", "version": version, "role": "hub", "secret": env["PALINURUS_CTL_SECRET"]})
	enc.Encode(map[string]any{"type": "audit", "action": "task_changed", "details": map[string]string{"task_id": "7", "status": "paused", "token": "x"}})
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		for _, l := range auditLines(t, path) {
			if l["source"] == "M" {
				if l["session_id"] != id || l["workspace_id"] != record.ID || l["details"].(map[string]any)["token"] != nil {
					t.Fatalf("unexpected %v", l)
				}
				return
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("no M audit line")
}
