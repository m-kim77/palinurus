package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"strings"
	"time"
)

type Task struct {
	Record
	WorkspaceID      string            `json:"workspace_id"`
	WorkspaceMode    string            `json:"workspace_mode"`
	Title            string            `json:"title"`
	UserRequest      string            `json:"user_request"`
	Status           string            `json:"status"`
	CurrentAgent     string            `json:"current_agent,omitempty"`
	AgentSessions    map[string]string `json:"agent_sessions,omitempty"`
	CompletedSteps   []Step            `json:"completed_steps"`
	NextStep         string            `json:"next_step"`
	RelatedTabs      []Tab             `json:"related_tabs,omitempty"`
	PendingRequestID string            `json:"pending_request_id,omitempty"`
	Artifacts        []string          `json:"artifacts,omitempty"`
}

type Tab struct {
	URL   string `json:"url"`
	Title string `json:"title"`
}

type Step struct {
	At           string `json:"at"`
	Summary      string `json:"summary"`
	Irreversible bool   `json:"irreversible,omitempty"`
	Verified     bool   `json:"verified,omitempty"`
}

type Handoff struct {
	Unverified []Step `json:"unverified_irreversible_steps"`
	TaskID     string `json:"task_id"`
	Title      string `json:"title"`
	ToAgent    string `json:"to_agent"`
	Recent     []Step `json:"recent_steps"`
	NextStep   string `json:"next_step"`
}

func (t Task) Handoff(to string) Handoff {
	unverified := []Step{}
	for _, step := range t.CompletedSteps {
		if step.Irreversible && !step.Verified {
			unverified = append(unverified, step)
		}
	}
	return Handoff{TaskID: t.ID, Title: t.Title, ToAgent: to, NextStep: t.NextStep, Unverified: unverified, Recent: t.CompletedSteps[max(0, len(t.CompletedSteps)-3):]}
}

var Statuses = []string{"queued", "running", "waiting_user_input", "waiting_approval", "waiting_browser", "quota_exhausted", "paused", "failed", "completed"}

func (t *Task) prepare() error {
	if t.containsSensitive() {
		return ErrSensitive
	}
	if !slices.Contains(Statuses, t.Status) || strings.TrimSpace(t.Title) == "" || strings.TrimSpace(t.UserRequest) == "" || len(t.Title) > 4096 {
		return ErrInvalid
	}
	if (t.Status == "waiting_browser") != (t.PendingRequestID != "") {
		return ErrInvalid
	}
	if t.CompletedSteps == nil {
		t.CompletedSteps = []Step{}
	}
	for i, step := range t.CompletedSteps {
		if strings.TrimSpace(step.Summary) == "" {
			return ErrInvalid
		}
		if step.At == "" {
			t.CompletedSteps[i].At = t.UpdatedAt
		} else if _, err := time.Parse(time.RFC3339Nano, step.At); err != nil {
			return ErrInvalid
		}
	}
	return nil
}

const taskColumns = `id,created_at,updated_at,device_id,workspace_id,workspace_mode,title,user_request,status,
 COALESCE(current_agent,''),COALESCE(agent_sessions,'{}'),COALESCE(completed_steps,'[]'),
 COALESCE(next_step,''),COALESCE(related_tabs,'[]'),COALESCE(pending_request_id,''),COALESCE(artifacts,'[]')`
const selectTasks = "SELECT " + taskColumns + " FROM tasks WHERE workspace_id=? AND deleted_at IS NULL"
const getTask = selectTasks + " AND id=?"

func scanTask(row scanner) (Task, error) {
	var t Task
	var sessions, steps, tabs, artifacts string
	if err := row.Scan(&t.ID, &t.CreatedAt, &t.UpdatedAt, &t.DeviceID, &t.WorkspaceID, &t.WorkspaceMode, &t.Title, &t.UserRequest, &t.Status, &t.CurrentAgent, &sessions, &steps, &t.NextStep, &tabs, &t.PendingRequestID, &artifacts); err != nil {
		return Task{}, err
	}
	for _, field := range []struct {
		raw  string
		dest any
	}{{sessions, &t.AgentSessions}, {steps, &t.CompletedSteps}, {tabs, &t.RelatedTabs}, {artifacts, &t.Artifacts}} {
		if err := json.Unmarshal([]byte(field.raw), field.dest); err != nil {
			return Task{}, err
		}
	}
	return t, nil
}

func taskRows(rows *sql.Rows) ([]Task, error) {
	defer rows.Close()
	tasks := []Task{}
	for rows.Next() {
		t, err := scanTask(rows)
		if err != nil {
			return nil, err
		}
		tasks = append(tasks, t)
	}
	return tasks, rows.Err()
}

func (s *SQLite) Task(ctx context.Context, id string) (Task, error) {
	return scanTask(s.db.QueryRowContext(ctx, getTask, s.record.ID, id))
}

func (s *SQLite) Tasks(ctx context.Context, status string) ([]Task, error) {
	query := selectTasks
	args := []any{s.record.ID}
	if status != "" {
		if !slices.Contains(Statuses, status) {
			return nil, ErrInvalid
		}
		query += " AND status=?"
		args = append(args, status)
	}
	rows, err := s.db.QueryContext(ctx, query+" ORDER BY updated_at DESC,id DESC", args...)
	if err != nil {
		return nil, err
	}
	return taskRows(rows)
}

// The four JSON columns are typed string collections with no fallible values.
func (t Task) fields() []any {
	sessions, _ := json.Marshal(t.AgentSessions)
	steps, _ := json.Marshal(t.CompletedSteps)
	tabs, _ := json.Marshal(t.RelatedTabs)
	artifacts, _ := json.Marshal(t.Artifacts)
	return []any{t.UpdatedAt, t.Title, t.UserRequest, t.Status, t.CurrentAgent, string(sessions), string(steps), t.NextStep, string(tabs), t.PendingRequestID, string(artifacts)}
}

func (s *SQLite) Create(ctx context.Context, t Task) (Task, error) {
	record, err := s.newRecord()
	if err != nil {
		return Task{}, err
	}
	t.Record = record
	t.WorkspaceID, t.WorkspaceMode = s.record.ID, s.record.Mode
	if err := t.prepare(); err != nil {
		return Task{}, err
	}
	args := append(t.fields(), t.ID, t.CreatedAt, t.DeviceID, t.WorkspaceID, t.WorkspaceMode)
	_, err = s.db.ExecContext(ctx, `INSERT INTO tasks
 (updated_at,title,user_request,status,current_agent,agent_sessions,completed_steps,next_step,related_tabs,pending_request_id,artifacts,
 id,created_at,device_id,workspace_id,workspace_mode)
 VALUES(?,?,?,?,?,?,?,?,?,NULLIF(?,''),?,?,?,?,?,?)`, args...)
	return t, err
}

// The immediate transaction protects a read-modify-write across MCP processes.
func (s *SQLite) EditTask(ctx context.Context, id string, edit func(*Task) error) (Task, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Task{}, err
	}
	defer tx.Rollback()
	t, err := scanTask(tx.QueryRowContext(ctx, getTask, s.record.ID, id))
	if err != nil {
		return Task{}, err
	}
	if err := edit(&t); err != nil {
		return Task{}, err
	}
	t.UpdatedAt = stamp(time.Now())
	if err := t.prepare(); err != nil {
		return Task{}, err
	}
	_, err = tx.ExecContext(ctx, `UPDATE tasks SET updated_at=?,title=?,user_request=?,status=?,current_agent=?,
 agent_sessions=?,completed_steps=?,next_step=?,related_tabs=?,pending_request_id=NULLIF(?,''),artifacts=? WHERE id=?`, append(t.fields(), id)...)
	if err != nil {
		return Task{}, err
	}
	return t, tx.Commit()
}

func (s *SQLite) PauseWaiting(ctx context.Context) ([]Task, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	const stale = "workspace_id=? AND deleted_at IS NULL AND status IN ('waiting_approval','waiting_user_input','waiting_browser')"
	rows, err := tx.QueryContext(ctx, "SELECT "+taskColumns+" FROM tasks WHERE "+stale, s.record.ID)
	if err != nil {
		return nil, err
	}
	tasks, err := taskRows(rows)
	if err != nil {
		return nil, err
	}
	now := stamp(time.Now())
	if _, err = tx.ExecContext(ctx, "UPDATE tasks SET status='paused',pending_request_id=NULL,updated_at=? WHERE "+stale, now, s.record.ID); err != nil {
		return nil, err
	}
	for i := range tasks {
		tasks[i].Status = "paused"
		tasks[i].UpdatedAt = now
		tasks[i].PendingRequestID = ""
	}
	return tasks, tx.Commit()
}
