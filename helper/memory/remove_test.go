package memory

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/m-kim77/palinurus/helper/workspace"
)

func TestRemoveDeveloperDataRefusesIDsThatEscapeTheDataRoot(t *testing.T) {
	home := t.TempDir()
	root := filepath.Dir(workspace.DefaultPath(home))
	sibling := filepath.Join(root, "device.id")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sibling, []byte("id"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"..", "../..", "a/b", ".", ""} {
		err := RemoveDeveloperData(home, workspace.Record{Summary: workspace.Summary{ID: id, Mode: "developer"}})
		if err == nil {
			t.Fatalf("id %q was accepted", id)
		}
	}
	if _, err := os.Stat(sibling); err != nil {
		t.Fatalf("sibling removed: %v", err)
	}
}

func TestRemoveDeveloperDataRemovesOnlyThatWorkspacesFolder(t *testing.T) {
	home := t.TempDir()
	root := filepath.Dir(workspace.DefaultPath(home))
	mine, other := filepath.Join(root, "workspaces", "AAA"), filepath.Join(root, "workspaces", "BBB")
	for _, dir := range []string{mine, other} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := RemoveDeveloperData(home, workspace.Record{Summary: workspace.Summary{ID: "AAA", Mode: "developer"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(mine); !os.IsNotExist(err) {
		t.Fatalf("own folder remains: %v", err)
	}
	if _, err := os.Stat(other); err != nil {
		t.Fatalf("other folder removed: %v", err)
	}
}
