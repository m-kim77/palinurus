package mcpserver

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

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

func TestBrowserTaskLifecycle(t *testing.T) {
	c, record := withWorkspace(t, "assistant")
	r, _, d := terminal(t, c, "hub")
	id := r.createTask()
	changed(t, d, id, "running")
	assertTask := func(status, request string) {
		t.Helper()
		var task memory.Task
		raw := r.ok("task_get", bridge.Message{"task_id": id})
		if err := json.Unmarshal([]byte(raw), &task); err != nil || task.Status != status || task.PendingRequestID != request {
			t.Fatal(raw, err)
		}
		body, err := os.ReadFile(filepath.Join(record.Path, "memory", "active.md"))
		if err != nil || !strings.Contains(string(body), status) {
			t.Fatal(err, string(body))
		}
	}
	r.ok("get_page", bridge.Message{})
	changed(t, d, id, "waiting_browser")
	waiting := event(t, d, "browser_waiting")
	assertTask("waiting_browser", waiting.RequestID)
	ws := panel(t, c)
	r.read()
	r.send(31, "tools/call", bridge.Message{"name": "wait_user", "arguments": bridge.Message{"request_id": waiting.RequestID}})
	var call bridge.Message
	if err := ws.ReadJSON(&call); err != nil {
		t.Fatal(err)
	}
	ws.WriteJSON(bridge.Message{"type": "result", "id": call["id"], "text": "ok"})
	r.result(31)
	changed(t, d, id, "running")
	event(t, d, "browser_resumed")
	assertTask("running", "")
	ws.WriteJSON(bridge.Message{"type": "tools", "tools": []bridge.Message{
		{"name": "ask_user_info", "description": "ask", "parameters": bridge.Message{}},
		{"name": "click", "description": "click", "parameters": bridge.Message{}},
	}})
	r.read()
	for i, status := range []string{"waiting_user_input", "waiting_approval"} {
		r.send(32+i, "tools/call", bridge.Message{"name": []string{"ask_user_info", "click"}[i]})
		if err := ws.ReadJSON(&call); err != nil {
			t.Fatal(err)
		}
		changed(t, d, id, status)
		assertTask(status, "")
		if i == 0 {
			ws.WriteJSON(bridge.Message{"type": "result", "id": call["id"], "text": "declined", "declined": true})
		} else {
			ws.Close()
		}
		r.result(32 + i)
		changed(t, d, id, "running")
		assertTask("running", "")
	}
}

func TestStartHintAndRecovery(t *testing.T) {
	c, record := withWorkspace(t, "assistant")
	db, err := memory.Open(os.Getenv("HOME"), record)
	if err != nil {
		t.Fatal(err)
	}
	orphan, err := db.Create(t.Context(), memory.Task{Title: "form", Status: "waiting_browser", PendingRequestID: "stale", UserRequest: "submit"})
	if err != nil {
		t.Fatal(err)
	}
	current, err := db.Create(t.Context(), memory.Task{Title: "form", Status: "running", UserRequest: "submit"})
	if err != nil {
		t.Fatal(err)
	}
	db.Close()
	c.task = current.ID
	r, _, d := terminal(t, c, "hub")
	changed(t, d, orphan.ID, "paused")
	changed(t, d, current.ID, "running")
	got := r.ok("task_get", bridge.Message{"task_id": orphan.ID})
	if strings.Contains(got, "stale") || !strings.Contains(got, "paused") {
		t.Fatal(got)
	}
	r.ok("click", bridge.Message{})
	changed(t, d, current.ID, "waiting_browser")
	first := event(t, d, "browser_waiting")
	next := r.createTask()
	changed(t, d, next, "running")
	r.ok("click", bridge.Message{})
	changed(t, d, next, "waiting_browser")
	event(t, d, "browser_waiting")
	ws := panel(t, c)
	r.read()
	r.ok("wait_user", bridge.Message{"request_id": first.RequestID})
	changed(t, d, current.ID, "running")
	event(t, d, "browser_resumed")
	if got := r.ok("task_get", bridge.Message{"task_id": next}); !strings.Contains(got, "waiting_browser") {
		t.Fatal(got)
	}
	ws.Close()
}

func TestTaskTimeout(t *testing.T) {
	c, _ := withWorkspace(t, "developer")
	c.timeout = 200 * time.Millisecond
	r, _, d := terminal(t, c, "hub")
	id := r.createTask()
	changed(t, d, id, "running")
	ws := panel(t, c)
	r.read()
	result := r.tool("click", bridge.Message{})
	if got := text(result); !strings.Contains(got, "Nothing was confirmed") || !strings.Contains(got, "get_page") {
		t.Fatal(result)
	}
	changed(t, d, id, "waiting_approval")
	changed(t, d, id, "running")
	if got := r.ok("task_get", bridge.Message{"task_id": id}); !strings.Contains(got, "running") {
		t.Fatal(got)
	}
	ws.Close()
}

func TestOverlappingBrowserWaits(t *testing.T) {
	c, _ := withWorkspace(t, "assistant")
	r, _, d := terminal(t, c, "hub")
	id := r.createTask()
	changed(t, d, id, "running")
	pending := func() string {
		r.ok("click", bridge.Message{})
		changed(t, d, id, "waiting_browser")
		return event(t, d, "browser_waiting").RequestID
	}
	first := pending()
	second := pending()
	panel(t, c)
	r.read()
	r.ok("wait_user", bridge.Message{"request_id": second})
	changed(t, d, id, "waiting_browser")
	event(t, d, "browser_resumed")
	if got := r.ok("task_get", bridge.Message{"task_id": id}); !strings.Contains(got, first) || strings.Contains(got, second) {
		t.Fatal(got)
	}
	r.ok("wait_user", bridge.Message{"request_id": first})
	changed(t, d, id, "running")
	event(t, d, "browser_resumed")
}

func TestStartupPausesAllWaitingStatuses(t *testing.T) {
	c, record := withWorkspace(t, "assistant")
	db, err := memory.Open(os.Getenv("HOME"), record)
	if err != nil {
		t.Fatal(err)
	}
	wantIDs := map[string]bool{}
	for _, status := range []string{"waiting_browser", "waiting_user_input", "waiting_approval"} {
		pending := ""
		if status == "waiting_browser" {
			pending = "req-" + status
		}
		task, err := db.Create(t.Context(), memory.Task{
			Title:            "form",
			Status:           status,
			PendingRequestID: pending,
			UserRequest:      "submit",
		})
		if err != nil {
			t.Fatal(err)
		}
		wantIDs[task.ID] = true
	}
	db.Close()

	r, _, d := terminal(t, c, "hub")
	seen := map[string]bool{}
	for range wantIDs {
		e := event(t, d, "task_changed")
		if !wantIDs[e.TaskID] || e.Status != "paused" {
			t.Fatalf("unexpected startup recovery event: %+v", e)
		}
		event(t, d, "audit")
		seen[e.TaskID] = true
	}
	if len(seen) != len(wantIDs) {
		t.Fatalf("recovered %d tasks; want %d", len(seen), len(wantIDs))
	}
	for id := range wantIDs {
		var task memory.Task
		if err := json.Unmarshal([]byte(r.ok("task_get", bridge.Message{"task_id": id})), &task); err != nil {
			t.Fatal(err)
		}
		if task.Status != "paused" || task.PendingRequestID != "" {
			t.Fatalf("task %s = %+v; want paused with empty pending_request_id", id, task)
		}
	}
	active, err := os.ReadFile(filepath.Join(record.Path, "memory", "active.md"))
	if err != nil || !strings.Contains(string(active), "paused") || strings.Contains(string(active), "waiting_") {
		t.Fatalf("active.md after startup recovery = %q, %v", active, err)
	}
}

func TestWaitingApprovalAndUserInputReturnToRunningOnSuccess(t *testing.T) {
	c, _ := withWorkspace(t, "assistant")
	r, _, d := terminal(t, c, "hub")
	id := r.createTask()
	changed(t, d, id, "running")

	// task_update must refuse direct writes to waiting_* statuses (owned by M's call lifecycle).
	for _, forbidden := range []string{"waiting_browser", "waiting_approval", "waiting_user_input"} {
		if got := r.tool("task_update", bridge.Message{"task_id": id, "status": forbidden}); got["isError"] != true {
			t.Fatalf("task_update accepted %s: %v", forbidden, got)
		}
	}

	ws := panel(t, c)
	r.read()
	ws.WriteJSON(bridge.Message{"type": "tools", "tools": []bridge.Message{
		{"name": "ask_user_info", "description": "ask", "parameters": bridge.Message{}},
		{"name": "click", "description": "click", "parameters": bridge.Message{}},
	}})
	r.read()

	for i, tc := range []struct{ tool, waitStatus, reply string }{
		{"ask_user_info", "waiting_user_input", `{"fields":[{"field_id":"f1"}]}`},
		{"click", "waiting_approval", "clicked"},
	} {
		r.send(50+i, "tools/call", bridge.Message{"name": tc.tool})
		var call bridge.Message
		if err := ws.ReadJSON(&call); err != nil {
			t.Fatal(err)
		}
		changed(t, d, id, tc.waitStatus)
		ws.WriteJSON(bridge.Message{"type": "result", "id": call["id"], "text": tc.reply})
		if got := text(r.result(50 + i)); got != tc.reply {
			t.Fatalf("%s reply = %q; want %q", tc.tool, got, tc.reply)
		}
		changed(t, d, id, "running")
	}

	// Once irreversible steps are verified, task_get and task_handoff omit the verification warning.
	r.ok("task_update", bridge.Message{
		"task_id": id,
		"completed_steps": []any{
			bridge.Message{"summary": "submitted", "irreversible": true, "verified": true},
		},
	})
	changed(t, d, id, "running")
	if got := r.ok("task_get", bridge.Message{"task_id": id}); strings.HasPrefix(got, "Verify") {
		t.Fatalf("task_get warned on verified irreversible step: %s", got)
	}
	if got := r.ok("task_handoff", bridge.Message{"task_id": id, "to_agent": "codex"}); strings.HasPrefix(got, "Verify") {
		t.Fatalf("task_handoff warned on verified irreversible step: %s", got)
	}
	changed(t, d, id, "running")
}

func TestHumanWaitTools(t *testing.T) {
	cases := map[string]string{
		"evaluate_js": "waiting_approval", "upload_file": "waiting_approval", "resend_request": "waiting_approval",
		"click": "waiting_approval", "press_key": "waiting_approval", "run_steps": "waiting_approval", "fill_form": "waiting_approval",
		"fill_saved": "waiting_approval", "fill_identity": "waiting_approval", "fill_personal": "waiting_approval",
		"ask_user_info": "waiting_user_input",
		"get_page":      "", "type": "", "list_personal": "", "compare_access": "", "wait_user": "",
	}
	for name, want := range cases {
		if got := humanWait(name); got != want {
			t.Errorf("humanWait(%q) = %q, want %q", name, got, want)
		}
	}
}

func TestStartHintAdoptsResumableTask(t *testing.T) {
	for _, status := range []string{"paused", "queued"} {
		t.Run(status, func(t *testing.T) {
			c, record := withWorkspace(t, "assistant")
			db, err := memory.Open(os.Getenv("HOME"), record)
			if err != nil {
				t.Fatal(err)
			}
			task, err := db.Create(t.Context(), memory.Task{Title: "form", Status: status, UserRequest: "submit", CompletedSteps: []memory.Step{{Summary: "paid", Irreversible: true}}})
			if err != nil {
				t.Fatal(err)
			}
			db.Close()
			c.task = task.ID
			r, _, d := terminal(t, c, "hub")
			changed(t, d, task.ID, "running")
			if got := r.ok("task_get", bridge.Message{"task_id": task.ID}); !strings.HasPrefix(got, verifyFirst) || !strings.Contains(got, `"status":"running"`) {
				t.Fatal(got)
			}
			if data, err := os.ReadFile(filepath.Join(record.Path, "memory", "active.md")); err != nil || !strings.Contains(string(data), "[running] "+task.ID) {
				t.Fatal("active.md not refreshed", err)
			}
			ws := panel(t, c)
			r.read()
			r.send(50, "tools/call", bridge.Message{"name": "click", "arguments": bridge.Message{}})
			var call bridge.Message
			if err := ws.ReadJSON(&call); err != nil {
				t.Fatal(err)
			}
			changed(t, d, task.ID, "waiting_approval")
			ws.WriteJSON(bridge.Message{"type": "result", "id": call["id"], "text": "ok"})
			r.result(50)
			changed(t, d, task.ID, "running")
		})
	}
}

func TestStartHintIgnoresFinishedAndMissingTasks(t *testing.T) {
	for _, kind := range []string{"completed", "failed", "missing"} {
		t.Run(kind, func(t *testing.T) {
			c, record := withWorkspace(t, "assistant")
			db, err := memory.Open(os.Getenv("HOME"), record)
			if err != nil {
				t.Fatal(err)
			}
			old, err := db.Create(t.Context(), memory.Task{Title: "form", Status: "completed", UserRequest: "submit"})
			if err != nil {
				t.Fatal(err)
			}
			if kind == "failed" {
				old, err = db.EditTask(t.Context(), old.ID, func(t *memory.Task) error { t.Status = kind; return nil })
			}
			db.Close()
			if err != nil {
				t.Fatal(err)
			}
			c.task = old.ID
			if kind == "missing" {
				c.task = "tsk_missing"
			}
			r, _, d := terminal(t, c, "hub")
			next := r.createTask()
			changed(t, d, next, "running")
			if got := r.ok("task_get", bridge.Message{"task_id": old.ID}); kind != "missing" && !strings.Contains(got, `"status":"`+kind+`"`) {
				t.Fatal(got)
			}
		})
	}
}
