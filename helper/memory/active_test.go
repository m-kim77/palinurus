package memory

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestActive(t *testing.T) {
	for _, mode := range []string{"assistant", "developer"} {
		t.Run(mode, func(t *testing.T) {
			home, r := fixture(t, mode)
			s := openStore(t, home, r)
			ctx := t.Context()
			for _, status := range []string{"running", "waiting_approval", "paused", "completed", "failed"} {
				if _, err := s.Create(ctx, Task{Title: "Task-" + status, UserRequest: "private", Status: status, NextStep: "review\n# Injected", CompletedSteps: []Step{{Summary: "send", Irreversible: true}}}); err != nil {
					t.Fatal(err)
				}
			}
			if err := s.Refresh(ctx); err != nil {
				t.Fatal(err)
			}
			if mode == "developer" {
				if files, err := os.ReadDir(r.Path); err != nil || len(files) > 0 {
					t.Fatal(files, err)
				}
				return
			}
			path := filepath.Join(r.Path, "memory", "active.md")
			content, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			for _, word := range []string{"Task-running", "Task-waiting_approval", "Task-paused", "review", "send"} {
				if !strings.Contains(string(content), word) {
					t.Error(word, string(content))
				}
			}
			for _, word := range []string{"Task-completed", "Task-failed", "private", "\n# Injected"} {
				if strings.Contains(string(content), word) {
					t.Error(word)
				}
			}
			if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0400 {
				t.Fatal(info, err)
			}
		})
	}
}
