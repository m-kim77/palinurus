package template

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func initedWorkspace(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := Init(Options{Dir: dir, Mode: "assistant", HelperPath: "/opt/palinurus-helper"}); err != nil {
		t.Fatal(err)
	}
	return dir
}

func writeSettings(t *testing.T, dir, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, ".claude", "settings.json"), []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestVerifyAcceptsFreshTemplateAndExtraUserRules(t *testing.T) {
	dir := initedWorkspace(t)
	if err := Verify(dir); err != nil {
		t.Fatalf("fresh template: %v", err)
	}
	raw, _ := os.ReadFile(filepath.Join(dir, ".claude", "settings.json"))
	extended := strings.Replace(string(raw), `"deny": [`, `"deny": [
      "Read(~/.ssh/**)",`, 1)
	writeSettings(t, dir, extended)
	if err := Verify(dir); err != nil {
		t.Fatalf("extra user deny rule: %v", err)
	}
}

func TestVerifyRefusesForeignOrWeakenedSettings(t *testing.T) {
	good := func(t *testing.T, dir string) string {
		raw, err := os.ReadFile(filepath.Join(dir, ".claude", "settings.json"))
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	cases := map[string]func(t *testing.T, dir string){
		"foreign settings": func(t *testing.T, dir string) { writeSettings(t, dir, "{\"custom\":true}\n") },
		"invalid json":     func(t *testing.T, dir string) { writeSettings(t, dir, "{not json") },
		"missing hook": func(t *testing.T, dir string) {
			writeSettings(t, dir, strings.Replace(good(t, dir), "/.claude/hooks/guard", "/other", 1))
		},
		"missing deny rule": func(t *testing.T, dir string) {
			writeSettings(t, dir, strings.Replace(good(t, dir), `"Edit(.claude/**)"`, `"Edit(other)"`, 1))
		},
		"hooks disabled": func(t *testing.T, dir string) {
			writeSettings(t, dir, strings.Replace(good(t, dir), "{", "{\"disableAllHooks\": true,", 1))
		},
		"settings missing":     func(t *testing.T, dir string) { _ = os.Remove(filepath.Join(dir, ".claude", "settings.json")) },
		"guard missing":        func(t *testing.T, dir string) { _ = os.Remove(filepath.Join(dir, ".claude", "hooks", "guard")) },
		"guard not executable": func(t *testing.T, dir string) { _ = os.Chmod(filepath.Join(dir, ".claude", "hooks", "guard"), 0600) },
		"settings is a symlink": func(t *testing.T, dir string) {
			target := filepath.Join(dir, "elsewhere.json")
			if err := os.Rename(filepath.Join(dir, ".claude", "settings.json"), target); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(target, filepath.Join(dir, ".claude", "settings.json")); err != nil {
				t.Fatal(err)
			}
		},
	}
	for name, damage := range cases {
		t.Run(name, func(t *testing.T) {
			dir := initedWorkspace(t)
			damage(t, dir)
			if err := Verify(dir); !errors.Is(err, ErrNotProtected) {
				t.Fatalf("err = %v; want ErrNotProtected", err)
			}
		})
	}
}

func TestInitReportsFailureWhenExistingSettingsLackProtection(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, ".claude"), 0700); err != nil {
		t.Fatal(err)
	}
	custom := "{\"custom\":true}\n"
	writeSettings(t, dir, custom)
	err := Init(Options{Dir: dir, Mode: "assistant", HelperPath: "/opt/palinurus-helper"})
	if !errors.Is(err, ErrNotProtected) {
		t.Fatalf("err = %v; want ErrNotProtected", err)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, ".claude", "settings.json")); string(got) != custom {
		t.Fatalf("existing settings were modified: %q", got)
	}
}
