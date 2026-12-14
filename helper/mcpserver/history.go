package mcpserver

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"strings"
	"sync"

	"github.com/m-kim77/palinurus/helper/bridge"
	"github.com/m-kim77/palinurus/helper/control"
	"github.com/m-kim77/palinurus/helper/memory"
	"github.com/m-kim77/palinurus/helper/workspace"
)

// The active task is local to this MCP process. The startup hint must not
// reactivate an old task after a task_create in the same terminal.
type history struct {
	waits  map[string][]*taskWait
	mu     sync.Mutex
	store  memory.MemoryStore
	ctl    *control.Client
	active string
}

func (s *server) openHistory(c *control.Client) (*history, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	registry := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := registry.Lookup(s.workspace)
	if err != nil {
		return nil, err
	}
	store, err := memory.Open(home, record)
	if err != nil {
		return nil, err
	}
	h := &history{store: store, ctl: c}
	paused, err := store.PauseWaiting(s.ctx)
	if err != nil {
		store.Close()
		return nil, err
	}
	for _, t := range paused {
		h.changed(t)
	}
	if err := store.Refresh(s.ctx); err != nil {
		log("could not refresh active tasks")
	}
	h.adopt(s.ctx, s.task)
	return h, nil
}

// adopt makes the task named by PALINURUS_TASK active. A paused or queued
// task is set running the same way task_update would, so wait transitions
// work. Finished, missing or deleted tasks are ignored.
func (h *history) adopt(ctx context.Context, id string) {
	if id == "" {
		return
	}
	t, err := h.store.Task(ctx, id)
	if err != nil || t.Status == "completed" || t.Status == "failed" {
		return
	}
	if t.Status == "paused" || t.Status == "queued" {
		t, err = h.store.EditTask(ctx, id, func(t *memory.Task) error {
			t.Status, t.PendingRequestID = "running", ""
			return nil
		})
		if err != nil {
			log("could not resume the task named by PALINURUS_TASK")
			return
		}
		if err := h.store.Refresh(ctx); err != nil {
			log("could not refresh active tasks")
		}
	}
	h.active = t.ID
	h.changed(t)
}

func (s *server) history(ctx context.Context) *history {
	if s.terminal == nil {
		return nil
	}
	select {
	case <-s.terminal.ready:
		return s.terminal.history
	case <-ctx.Done():
		return nil
	case <-s.ctx.Done():
		return nil
	}
}

func (h *history) audit(action string, details map[string]string) {
	data, _ := json.Marshal(details)
	if err := h.ctl.Send(control.Event{Type: "audit", Action: action, Details: data}); err != nil {
		log("could not send audit event")
	}
}

func (h *history) changed(t memory.Task) {
	if err := h.ctl.Send(control.Event{Type: "task_changed", TaskID: t.ID, Title: t.Title, Status: t.Status}); err != nil {
		log("could not send task change")
	}
	h.audit("task_changed", map[string]string{"task_id": t.ID, "status": t.Status})
}

type taskFields struct {
	Title          *string           `json:"title"`
	UserRequest    *string           `json:"user_request"`
	NextStep       *string           `json:"next_step"`
	Status         *string           `json:"status"`
	CurrentAgent   *string           `json:"current_agent"`
	AgentSessions  map[string]string `json:"agent_sessions"`
	CompletedSteps []memory.Step     `json:"completed_steps"`
	RelatedTabs    []memory.Tab      `json:"related_tabs"`
	Artifacts      []string          `json:"artifacts"`
}

func (p taskFields) apply(t *memory.Task) error {
	for target, field := range map[*string]*string{&t.Title: p.Title, &t.UserRequest: p.UserRequest, &t.NextStep: p.NextStep, &t.CurrentAgent: p.CurrentAgent} {
		if field != nil {
			*target = *field
		}
	}
	if p.Status != nil {
		if strings.HasPrefix(*p.Status, "waiting_") {
			return memory.ErrInvalid
		}
		t.Status = *p.Status
		t.PendingRequestID = ""
	}
	if p.AgentSessions != nil {
		if t.AgentSessions == nil {
			t.AgentSessions = map[string]string{}
		}
		maps.Copy(t.AgentSessions, p.AgentSessions)
	}
	if p.CompletedSteps != nil {
		t.CompletedSteps = p.CompletedSteps
	}
	if p.RelatedTabs != nil {
		t.RelatedTabs = p.RelatedTabs
	}
	if p.Artifacts != nil {
		t.Artifacts = p.Artifacts
	}
	return nil
}

const verifyFirst = "Verify whether the following irreversible steps already happened before retrying them.\n"

func (h *history) call(ctx context.Context, name, client string, raw json.RawMessage) bridge.Message {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(raw) == 0 {
		raw = json.RawMessage("{}")
	}
	value, err := h.execute(ctx, name, client, raw)
	if err != nil {
		switch {
		case errors.Is(err, memory.ErrSensitive):
			h.audit("memory_rejected", map[string]string{"tool": name})
			return bridge.Failure(memory.ErrSensitive.Error())
		case errors.Is(err, sql.ErrNoRows):
			return bridge.Failure("No matching record in this workspace.")
		case errors.Is(err, memory.ErrInvalid):
			return bridge.Failure(memory.ErrInvalid.Error())
		default:
			return bridge.Failure("Could not access workspace history.")
		}
	}
	var note string
	if strings.HasPrefix(name, "task_") {
		if err := h.store.Refresh(context.WithoutCancel(ctx)); err != nil {
			note = "Could not refresh memory/active.md. Use task_list for current records.\n"
		}
	}
	switch v := value.(type) {
	case memory.Task:
		if len(v.Handoff("").Unverified) > 0 {
			note = verifyFirst + note
		}
	case memory.Handoff:
		if len(v.Unverified) > 0 {
			note = verifyFirst + note
		}
	}
	data, _ := json.Marshal(value)
	return bridge.Message{"text": note + string(data)}
}

func (h *history) execute(ctx context.Context, name, client string, raw json.RawMessage) (any, error) {
	decode := func(v any) error {
		d := json.NewDecoder(bytes.NewReader(raw))
		d.DisallowUnknownFields()
		if d.Decode(v) != nil {
			return memory.ErrInvalid
		}
		return nil
	}
	switch name {
	case "task_create":
		var fields taskFields
		if err := decode(&fields); err != nil {
			return nil, err
		}
		t := memory.Task{Status: "running", CurrentAgent: client}
		if err := fields.apply(&t); err != nil {
			return nil, err
		}
		task, err := h.store.Create(ctx, t)
		if err == nil {
			h.active = task.ID
			h.changed(task)
		}
		return task, err
	case "task_list":
		var q struct {
			Status string `json:"status"`
		}
		if err := decode(&q); err != nil {
			return nil, err
		}
		return h.store.Tasks(ctx, q.Status)
	case "task_get":
		var q struct {
			TaskID string `json:"task_id"`
		}
		if err := decode(&q); err != nil {
			return nil, err
		}
		return h.store.Task(ctx, q.TaskID)
	case "task_update":
		var p struct {
			TaskID string `json:"task_id"`
			taskFields
		}
		if err := decode(&p); err != nil {
			return nil, err
		}
		task, err := h.store.EditTask(ctx, p.TaskID, p.apply)
		if err == nil {
			if p.Status != nil {
				delete(h.waits, task.ID)
			}
			if task.Status == "running" {
				h.active = task.ID
			}
			h.changed(task)
		}
		return task, err
	case "task_handoff":
		var p struct {
			TaskID string `json:"task_id"`
			To     string `json:"to_agent"`
		}
		if err := decode(&p); err != nil || strings.TrimSpace(p.To) == "" {
			return nil, memory.ErrInvalid
		}
		task, err := h.store.EditTask(ctx, p.TaskID, func(t *memory.Task) error { t.CurrentAgent = p.To; return nil })
		if err != nil {
			return nil, err
		}
		h.changed(task)
		return task.Handoff(p.To), nil
	case "memory_log":
		var e memory.Entry
		if err := decode(&e); err != nil {
			return nil, err
		}
		entry, err := h.store.Log(ctx, e)
		if err == nil {
			h.audit(name, map[string]string{"id": entry.ID})
		}
		return entry, err
	case "memory_query":
		var q memory.Query
		if err := decode(&q); err != nil {
			return nil, err
		}
		return h.store.Query(ctx, q)
	case "memory_update":
		var p struct {
			ID string `json:"id"`
			memory.EntryPatch
		}
		if err := decode(&p); err != nil {
			return nil, err
		}
		e, err := h.store.UpdateEntry(ctx, p.ID, p.EntryPatch)
		if err == nil {
			h.audit(name, map[string]string{"id": e.ID})
		}
		return e, err
	case "memory_get", "memory_delete":
		var q struct {
			ID string `json:"id"`
		}
		if err := decode(&q); err != nil {
			return nil, err
		}
		if name == "memory_get" {
			return h.store.Get(ctx, q.ID)
		}
		if err := h.store.Delete(ctx, q.ID); err != nil {
			return nil, err
		}
		h.audit(name, map[string]string{"id": q.ID})
		return bridge.Message{"id": q.ID, "deleted": true}, nil
	}
	return nil, memory.ErrInvalid
}
