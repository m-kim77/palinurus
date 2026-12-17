package sandbox

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func writeConfig(t *testing.T, dir, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, ".git"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".git", "config"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func rwPlan(t *testing.T, root string) *Plan {
	t.Helper()
	env := newTestEnv(t)
	plan, err := prepare(t, env.Env, FolderRight{Path: root, Access: ReadWrite})
	if err != nil {
		t.Fatal(err)
	}
	return plan
}

func TestHooksPathTargetsFollowRepositoryAndNestedConfigs(t *testing.T) {
	// Arrange
	root := outsideTemp(t)
	writeConfig(t, root, "[core]\n\trepositoryformatversion = 0\n\thooksPath = .husky\n[remote \"o\"]\n\turl = x\n")
	writeConfig(t, filepath.Join(root, "apps", "web"), "[core]\n\thooksPath = \"tools/hooks\"\n")
	writeConfig(t, filepath.Join(root, "apps", "plain"), "[core]\n\tbare = false\n")
	outside := outsideTemp(t)
	writeConfig(t, filepath.Join(root, "apps", "away"), "[core]\n\thooksPath = "+outside+"/hooks\n")
	plan := rwPlan(t, root)

	// Act
	got := HooksPathTargets(plan, "")

	// Assert
	want := []string{filepath.Join(root, ".husky"), filepath.Join(root, "apps", "web", "tools", "hooks")}
	for _, path := range want {
		if !slices.Contains(got, path) {
			t.Errorf("targets lack %s: %q", path, got)
		}
	}
	if len(got) != len(want) {
		t.Errorf("targets = %q; want only %q", got, want)
	}
}

func TestHooksPathTargetsReadTheGlobalConfigForReposWithoutTheirOwn(t *testing.T) {
	// Arrange
	root := outsideTemp(t)
	writeConfig(t, root, "[core]\n\tbare = false\n")
	global := filepath.Join(outsideTemp(t), "gitconfig")
	if err := os.WriteFile(global, []byte("[core]\n\thooksPath = "+root+"/.githooks\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	plan := rwPlan(t, root)

	// Act
	got := HooksPathTargets(plan, global)

	// Assert
	if !slices.Equal(got, []string{filepath.Join(root, ".githooks")}) {
		t.Fatalf("targets = %q", got)
	}
}

func TestHooksPathTargetsNeverDenyTheWholeFolder(t *testing.T) {
	// Arrange
	root := outsideTemp(t)
	writeConfig(t, root, "[core]\n\thooksPath = .\n")
	plan := rwPlan(t, root)

	// Act
	got := HooksPathTargets(plan, "")

	// Assert
	if len(got) != 0 {
		t.Fatalf("targets = %q", got)
	}
}

func TestProjectConfigListCoversEveryCLIsProjectSettings(t *testing.T) {
	for _, name := range []string{".git", ".agents", ".gemini", ".claude", ".codex", ".opencode", ".omp", ".cursor", ".vscode", ".antigravity"} {
		if !slices.Contains(ProjectConfigDirs, name) {
			t.Errorf("dirs lack %s", name)
		}
	}
	for _, name := range []string{".mcp.json", "opencode.json", "opencode.jsonc", ".envrc"} {
		if !slices.Contains(ProjectConfigFiles, name) {
			t.Errorf("files lack %s", name)
		}
	}
}
