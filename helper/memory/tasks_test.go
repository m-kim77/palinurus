package memory

import (
	"database/sql"
	"errors"
	"testing"

	"github.com/google/uuid"
)

func TestTaskStates(t *testing.T) {
	home, r := fixture(t, "assistant")
	s := openStore(t, home, r)
	ctx := t.Context()
	for _, status := range []string{"waiting_browser", "waiting_user_input", "waiting_approval", "running", "queued", "quota_exhausted", "failed", "completed"} {
		task, err := s.Create(ctx, Task{Title: "trip", UserRequest: "book a room", Status: "running"})
		if err != nil || uuid.MustParse(task.ID).Version() != 7 || task.WorkspaceID != r.ID || task.WorkspaceMode != r.Mode {
			t.Fatal(task, err)
		}
		_, err = s.EditTask(ctx, task.ID, func(item *Task) error {
			item.Status = status
			if status == "waiting_browser" {
				item.PendingRequestID = "r-1"
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.Create(ctx, Task{Title: "bad", UserRequest: "bad", Status: "unknown"}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	other := openStore(t, home, r)
	recovered, err := other.PauseWaiting(ctx)
	if err != nil || len(recovered) != 3 {
		t.Fatal(recovered, err)
	}
	for _, item := range recovered {
		if item.Status != "paused" || item.PendingRequestID != "" {
			t.Fatal(item)
		}
	}
	if paused, err := s.Tasks(ctx, "paused"); err != nil || len(paused) != 3 {
		t.Fatal(paused, err)
	}
	if again, err := other.PauseWaiting(ctx); err != nil || len(again) != 0 {
		t.Fatal(again, err)
	}
}

func TestHandoff(t *testing.T) {
	home, r := fixture(t, "developer")
	s := openStore(t, home, r)
	ctx := t.Context()
	task, err := s.Create(ctx, Task{Title: "delivery", UserRequest: "send", Status: "running", NextStep: "check inbox",
		CompletedSteps: []Step{{Summary: "paid", Irreversible: true}, {Summary: "sent", Irreversible: true, Verified: true}, {Summary: "a"}, {Summary: "b"}, {Summary: "c"}},
		AgentSessions:  map[string]string{"claude": "c"}, RelatedTabs: []Tab{{URL: "https://example.com", Title: "mail"}}, Artifacts: []string{"receipt"}})
	if err != nil {
		t.Fatal(err)
	}
	got, err := s.Task(ctx, task.ID)
	if err != nil || got.AgentSessions["claude"] != "c" || got.RelatedTabs[0].Title != "mail" || got.Artifacts[0] != "receipt" || got.CompletedSteps[0].At == "" {
		t.Fatal(got, err)
	}
	h := got.Handoff("codex")
	if len(h.Unverified) != 1 || h.Unverified[0].Summary != "paid" || len(h.Recent) != 3 || h.Recent[2].Summary != "c" || h.NextStep != task.NextStep || h.ToAgent != "codex" {
		t.Fatal(h)
	}
	if _, err = s.Log(ctx, Entry{Category: "note", Summary: "a", Status: "done", TaskID: task.ID}); err != nil {
		t.Fatal(err)
	}
	if rows, err := s.Query(ctx, Query{TaskID: task.ID, Category: "note", Text: "a"}); err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	_, r2 := fixture(t, "developer")
	other := openStore(t, home, r2)
	if _, err := other.Task(ctx, task.ID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal(err)
	}
	if rows, err := other.Query(ctx, Query{}); err != nil || len(rows) != 0 {
		t.Fatal(rows, err)
	}
}
