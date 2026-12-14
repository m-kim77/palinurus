package mcpserver

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/m-kim77/palinurus/helper/bridge"
	"github.com/m-kim77/palinurus/helper/control"
	"github.com/m-kim77/palinurus/helper/memory"
	"github.com/m-kim77/palinurus/helper/workspace"
)

func withWorkspace(t *testing.T, mode string) (config, workspace.Record) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	registry := workspace.NewStore(workspace.DefaultPath(home), home)
	item, err := registry.Add(t.TempDir(), mode, "project")
	if err != nil {
		t.Fatal(err)
	}
	record, err := registry.Lookup(item.ID)
	if err != nil {
		t.Fatal(err)
	}
	c := testConfig(t)
	c.workspace = record.ID
	return c, record
}

func (r *rpcClient) tool(name string, args bridge.Message) bridge.Message {
	r.t.Helper()
	r.send(99, "tools/call", bridge.Message{"name": name, "arguments": args})
	return r.result(99)
}

func (r *rpcClient) ok(name string, args bridge.Message) string {
	r.t.Helper()
	got := r.tool(name, args)
	if got["isError"] == true {
		r.t.Fatal(name, text(got))
	}
	return text(got)
}

func (r *rpcClient) createTask() string {
	r.t.Helper()
	raw := r.ok("task_create", bridge.Message{"title": "form", "user_request": "submit", "next_step": "confirm"})
	var task memory.Task
	if err := json.Unmarshal([]byte(raw), &task); err != nil || task.ID == "" || task.Status != "running" {
		r.t.Fatal(raw, err)
	}
	return task.ID
}

func event(t *testing.T, d *json.Decoder, kind string) control.Event {
	t.Helper()
	var e control.Event
	if err := d.Decode(&e); err != nil || e.Type != kind {
		t.Fatal(e, err, kind)
	}
	return e
}

func changed(t *testing.T, d *json.Decoder, id, status string) {
	t.Helper()
	e := event(t, d, "task_changed")
	if e.TaskID != id || e.Status != status || e.Title != "form" {
		t.Fatal(e, status)
	}
	a := event(t, d, "audit")
	if a.Action == "" || !strings.Contains(string(a.Details), status) || !strings.Contains(string(a.Details), id) {
		t.Fatal(a)
	}
}

func TestHistoryTools(t *testing.T) {
	for _, mode := range []string{"assistant", "developer"} {
		t.Run(mode, func(t *testing.T) {
			c, record := withWorkspace(t, mode)
			r, _, d := terminal(t, c, "hub")
			id := r.createTask()
			changed(t, d, id, "running")
			path := filepath.Join(record.Path, "memory", "active.md")
			check := func() {
				if mode == "assistant" {
					body, err := os.ReadFile(path)
					if err != nil || !strings.Contains(string(body), id) {
						t.Fatal(string(body), err)
					}
					if err := os.Remove(path); err != nil {
						t.Fatal(err)
					}
				} else if files, err := os.ReadDir(record.Path); err != nil || len(files) > 0 {
					t.Fatal(files, err)
				}
			}
			check()
			args := bridge.Message{"task_id": id}
			r.ok("task_update", bridge.Message{"task_id": id, "status": "quota_exhausted", "completed_steps": []any{bridge.Message{"summary": "sent", "irreversible": true}}})
			changed(t, d, id, "quota_exhausted")
			check()
			for name, params := range map[string]bridge.Message{"task_get": args, "task_list": {"status": "quota_exhausted"}, "task_handoff": {"task_id": id, "to_agent": "codex"}} {
				got := r.ok(name, params)
				if !strings.Contains(got, id) || name != "task_list" && (!strings.HasPrefix(got, "Verify") || !strings.Contains(got, "sent") || !strings.Contains(got, "confirm")) {
					t.Fatal(name, got)
				}
				check()
			}
			changed(t, d, id, "quota_exhausted")
			var entry memory.Entry
			raw := r.ok("memory_log", bridge.Message{"task_id": id, "category": "note", "status": "done", "summary": "sent", "details": "contents"})
			if err := json.Unmarshal([]byte(raw), &entry); err != nil || entry.ID == "" {
				t.Fatal(raw, err)
			}
			event(t, d, "audit")
			if got := r.ok("memory_query", bridge.Message{"task_id": id, "category": "note", "text": "contents"}); !strings.Contains(got, entry.ID) || strings.Contains(got, "contents") {
				t.Fatal(got)
			}
			ref := bridge.Message{"id": entry.ID}
			if got := r.ok("memory_get", ref); !strings.Contains(got, "contents") {
				t.Fatal(got)
			}
			r.ok("memory_update", bridge.Message{"id": entry.ID, "summary": "changed"})
			event(t, d, "audit")
			if got := r.tool("memory_update", bridge.Message{"id": entry.ID, "details": "password=neverlog"}); got["isError"] != true || strings.Contains(text(got), "neverlog") {
				t.Fatal(got)
			}
			audit := event(t, d, "audit")
			if strings.Contains(string(audit.Details), "neverlog") || !strings.Contains(audit.Action, "rejected") {
				t.Fatal(audit)
			}
			r.ok("memory_delete", ref)
			event(t, d, "audit")
			if got := r.tool("memory_get", ref); got["isError"] != true {
				t.Fatal(got)
			}
			if mode == "developer" {
				check()
			}
		})
	}
}
