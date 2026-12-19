package template

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func writeRel(t *testing.T, dir, rel, content string) {
	t.Helper()
	path := filepath.Join(dir, rel)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestInitForOtherCLIWritesOnlyCommonFiles(t *testing.T) {
	for _, cli := range []string{"codex", "opencode", "agy"} {
		dir := t.TempDir()
		if err := Init(Options{Dir: dir, Mode: "assistant", CLI: cli, HelperPath: testHelperPath}); err != nil {
			t.Fatalf("%s: %v", cli, err)
		}
		for _, rel := range []string{"AGENTS.md", filepath.Join("memory", "preferences.md"), "tasks"} {
			if _, err := os.Stat(filepath.Join(dir, rel)); err != nil {
				t.Errorf("%s: missing %s: %v", cli, rel, err)
			}
		}
		for _, rel := range []string{".claude", "CLAUDE.md", ".codex", ".opencode", "opencode.json", ".agents"} {
			if _, err := os.Lstat(filepath.Join(dir, rel)); err == nil {
				t.Errorf("%s: %s must not be written into the workspace", cli, rel)
			}
		}
	}
}

func TestInitForClaudeStillWritesItsFiles(t *testing.T) {
	dir := t.TempDir()
	if err := Init(Options{Dir: dir, Mode: "assistant", CLI: "claude", HelperPath: testHelperPath}); err != nil {
		t.Fatal(err)
	}
	if err := Verify(dir, testHelperPath); err != nil {
		t.Fatal(err)
	}
	if _, err := VerifyCLI(dir, testHelperPath, "claude"); err != nil {
		t.Fatal(err)
	}
}

func TestVerifyCLIOtherCLIsNeedNothingFromAnEmptyFolder(t *testing.T) {
	for _, cli := range []string{"codex", "opencode", "agy", "fake-echo"} {
		warnings, err := VerifyCLI(t.TempDir(), testHelperPath, cli)
		if err != nil || len(warnings) != 0 {
			t.Errorf("%s: warnings=%v err=%v", cli, warnings, err)
		}
	}
}

func TestVerifyCLIClaudeStaysStrict(t *testing.T) {
	if _, err := VerifyCLI(t.TempDir(), testHelperPath, "claude"); !errors.Is(err, ErrNotProtected) {
		t.Fatalf("an empty folder is not a protected Claude folder: %v", err)
	}
}

func TestVerifyCLIWarnsForProjectSettingsAndRefusesCodeRunners(t *testing.T) {
	cases := []struct {
		name, cli, rel, content string
		warn, refuse            bool
	}{
		{"codex rules folder", "codex", ".codex/rules/x.rules", "", true, false},
		{"codex config without hooks", "codex", ".codex/config.toml", "model = \"x\"\n", true, false},
		{"codex hooks file", "codex", ".codex/hooks.json", "{}", false, true},
		{"codex hooks table", "codex", ".codex/config.toml", "[hooks]\n", false, true},
		{"opencode plain config", "opencode", "opencode.json", `{"theme":"x"}`, true, false},
		{"opencode plugin key", "opencode", "opencode.json", `{"plugin":["x"]}`, false, true},
		{"opencode local mcp", "opencode", "opencode.jsonc", "// c\n{\"mcp\":{}}", false, true},
		{"opencode plugin folder", "opencode", ".opencode/plugin/a.ts", "", false, true},
		{"opencode command folder", "opencode", ".opencode/command/a.md", "", true, false},
		{"agy rules", "agy", ".agents/rules/a.md", "", true, false},
		{"agy hooks", "agy", ".agents/hooks.json", "{}", false, true},
		{"agy nested plugin", "agy", ".agents/plugins/p/plugin.json", "{}", false, true},
	}
	for _, tc := range cases {
		dir := t.TempDir()
		writeRel(t, dir, tc.rel, tc.content)
		warnings, err := VerifyCLI(dir, testHelperPath, tc.cli)
		var runs *RunsHooksError
		gotRefuse := errors.As(err, &runs)
		if gotRefuse != tc.refuse || (err != nil && !gotRefuse) {
			t.Errorf("%s: refuse=%v err=%v", tc.name, gotRefuse, err)
		}
		if tc.warn != (len(warnings) > 0) {
			t.Errorf("%s: warnings=%v", tc.name, warnings)
		}
	}
}

func TestVerifyCLISettingsOfOtherCLIsAreNotChecked(t *testing.T) {
	dir := t.TempDir()
	writeRel(t, dir, ".codex/hooks.json", "{}")
	if warnings, err := VerifyCLI(dir, testHelperPath, "agy"); err != nil || len(warnings) != 0 {
		t.Fatalf("agy reads only .agents: warnings=%v err=%v", warnings, err)
	}
}

func TestVerifyCLIRefusesSymlinkedSettingsFolder(t *testing.T) {
	dir, elsewhere := t.TempDir(), t.TempDir()
	if err := os.Symlink(elsewhere, filepath.Join(dir, ".agents")); err != nil {
		t.Fatal(err)
	}
	var runs *RunsHooksError
	if _, err := VerifyCLI(dir, testHelperPath, "agy"); !errors.As(err, &runs) {
		t.Fatalf("a linked settings folder leads somewhere unknown: %v", err)
	}
}
