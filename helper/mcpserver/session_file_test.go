package mcpserver

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestLoadAncestorSessionEnvFindsGrandparentHelper(t *testing.T) {
	tempDir := t.TempDir()
	helperDir := filepath.Join(tempDir, "palinurus-helper-4200-abc")
	if err := os.Mkdir(helperDir, 0o700); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"PALINURUS_TOKEN":        "secret-token-1234567890",
		"PALINURUS_PORT":         "18742",
		"PALINURUS_SESSION_ID":   "sess-agy-1",
		"PALINURUS_WORKSPACE_ID": "ws-agy-1",
		"PALINURUS_CTL":          "/tmp/ctl.sock",
		"PALINURUS_CTL_SECRET":   "ctl-secret",
	}
	raw, _ := json.Marshal(want)
	if err := os.WriteFile(filepath.Join(helperDir, sessionEnvFileName), raw, 0o600); err != nil {
		t.Fatal(err)
	}

	parents := map[int]int{
		5000: 4200, // agy (5000) -> palinurus-helper (4200)
		4200: 1,
	}
	got := loadAncestorSessionEnv(tempDir, 5000, func(pid int) (int, error) {
		return parents[pid], nil
	})
	for k, v := range want {
		if got[k] != v {
			t.Fatalf("got[%q] = %q, want %q", k, got[k], v)
		}
	}
}

func TestLoadAncestorSessionEnvRejectsWorldReadableAndSymlink(t *testing.T) {
	tempDir := t.TempDir()
	// World-readable dir must be ignored.
	badDir := filepath.Join(tempDir, "palinurus-helper-4300-bad")
	if err := os.Mkdir(badDir, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(badDir, 0o755)
	if err := os.WriteFile(filepath.Join(badDir, sessionEnvFileName), []byte(`{"PALINURUS_TOKEN":"bad"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := loadAncestorSessionEnv(tempDir, 4300, func(int) (int, error) { return 1, nil }); got != nil {
		t.Fatalf("expected nil for 0755 dir, got %v", got)
	}

	// Group-readable session file must be ignored.
	goodDir := filepath.Join(tempDir, "palinurus-helper-4400-ok")
	if err := os.Mkdir(goodDir, 0o700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(goodDir, sessionEnvFileName)
	if err := os.WriteFile(file, []byte(`{"PALINURUS_TOKEN":"bad"}`), 0o640); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(file, 0o640)
	if got := loadAncestorSessionEnv(tempDir, 4400, func(int) (int, error) { return 1, nil }); got != nil {
		t.Fatalf("expected nil for 0640 file, got %v", got)
	}
}

func TestLoadAncestorSessionEnvIgnoresUnrelatedProcess(t *testing.T) {
	tempDir := t.TempDir()
	helperDir := filepath.Join(tempDir, "palinurus-helper-9999-xyz")
	if err := os.Mkdir(helperDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(helperDir, sessionEnvFileName), []byte(`{"PALINURUS_TOKEN":"secret"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	// External agy (PID 7000 -> zsh 6000 -> 1) must not see PID 9999's secrets.
	parents := map[int]int{7000: 6000, 6000: 1}
	if got := loadAncestorSessionEnv(tempDir, 7000, func(pid int) (int, error) {
		return parents[pid], nil
	}); got != nil {
		t.Fatalf("expected nil for unrelated process, got %v", got)
	}
}

func TestConfigFromLookupOverridesPortAndToken(t *testing.T) {
	c := configFromLookup(func(key string) string {
		switch key {
		case "PALINURUS_TOKEN":
			return "tok"
		case "PALINURUS_PORT":
			return "19000"
		case "PALINURUS_SESSION_ID":
			return "s1"
		default:
			return ""
		}
	})
	if c.token != "tok" || c.port != 19000 || c.session != "s1" {
		t.Fatalf("unexpected config: %+v", c)
	}
}
