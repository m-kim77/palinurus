package memory

import (
	"errors"
	"testing"
)

func TestSensitive(t *testing.T) {
	home, r := fixture(t, "assistant")
	s := openStore(t, home, r)
	ctx := t.Context()
	for _, value := range []string{"card 4111 1111 1111 1111.", "card=5555-5555-5555-4444", "900101-1234567", "0001013123456", "PaSSword = test", "Authorization: bearer ABC-foo.abc", "token=abc", "https://example.org/?api_key=secret"} {
		if _, err := s.Log(ctx, Entry{Category: "note", Status: "ok", Summary: "safe", Details: value}); !errors.Is(err, ErrSensitive) {
			t.Error(value, err)
		}
		if _, err := s.Create(ctx, Task{Title: "safe", UserRequest: "safe", Status: "running", RelatedTabs: []Tab{{URL: value}}}); !errors.Is(err, ErrSensitive) {
			t.Error(value, err)
		}
	}
	entry, err := s.Log(ctx, Entry{Category: "note", Status: "ok", Summary: "4111 1111 1111 1112"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpdateEntry(ctx, entry.ID, EntryPatch{Summary: new("Bearer abcxyz")}); !errors.Is(err, ErrSensitive) {
		t.Fatal(err)
	}
	task, err := s.Create(ctx, Task{Title: "safe", UserRequest: "safe", Status: "running"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.EditTask(ctx, task.ID, func(task *Task) error { task.CompletedSteps = []Step{{Summary: "password=secret"}}; return nil })
	if !errors.Is(err, ErrSensitive) {
		t.Fatal(err)
	}
	if got, err := s.Task(ctx, task.ID); err != nil || len(got.CompletedSteps) != 0 {
		t.Fatal(got, err)
	}
}

func TestSensitiveCardWindows(t *testing.T) {
	tests := []struct {
		text string
		want bool
	}{
		{"4111 1111 1111 1111 12/26", true},
		{"4111 1111 1111 1111 123", true},
		{"4111-1111-1111-1111 123", true},
		{"4111.1111.1111.1111", true},
		{"4111  1111  1111  1111", true},
		{"card 4111111111111111, cvc 123", true},
		{"cvc 123 4111 1111 1111 1111", true},
		{"order 20261215-0042", false},
		{"phone 010-1234-5678", false},
		{"2026-12-15 14:30", false},
		{"invoice 1234567890123", false},
		{"version 1.2.3.4", false},
	}
	for _, tt := range tests {
		if got := sensitive(tt.text); got != tt.want {
			t.Errorf("sensitive(%q) = %v, want %v", tt.text, got, tt.want)
		}
	}
}
