package sandbox

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestAssistantProtectedPathsListProtectedFilesAndConfigFolders(t *testing.T) {
	dir := outsideTemp(t)
	mkdir(t, filepath.Join(dir, "memory"))
	if err := os.WriteFile(filepath.Join(dir, "memory", "notes.db"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, p := range AssistantProtectedPaths(dir) {
		got = append(got, p.Path)
	}
	for _, rel := range []string{
		"AGENTS.md", "CLAUDE.md", "memory/active.md", "memory/history.db", "memory/history.db-wal",
		"memory/notes.db", ".claude", ".codex", ".opencode", ".agents", "opencode.json",
	} {
		if !slices.Contains(got, filepath.Join(dir, rel)) {
			t.Errorf("%s is not write-denied: %v", rel, got)
		}
	}
	if AssistantProtectedPaths("relative") != nil {
		t.Error("a relative folder has no protected paths")
	}
}

func TestAssistantProtectedPathsReachThePlanAsWriteDenies(t *testing.T) {
	env := newTestEnv(t)
	dir := mkdir(t, filepath.Join(env.home, "assistant"))
	env.ExtraWriteDenies = AssistantProtectedPaths(dir)
	plan, err := prepare(t, env.Env, FolderRight{Path: dir, Access: ReadWrite})
	if err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{"AGENTS.md", "memory/active.md", ".codex"} {
		if !slices.Contains(plan.WriteDenies(), filepath.Join(dir, rel)) {
			t.Errorf("%s is missing from the plan's write denies", rel)
		}
	}
}
