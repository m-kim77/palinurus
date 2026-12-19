package adapter

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestWithOpenCodeAssistantSetsInstructionsAndPermission(t *testing.T) {
	user := `{"snapshot":false,"instructions":["/u/mine.md"],"permission":{"bash":"allow","edit":"ask"}}`
	got, err := withOpenCodeAssistant(user, "/s/assistant-instructions.md", []string{"build"})
	if err != nil {
		t.Fatal(err)
	}
	var object struct {
		Snapshot     bool              `json:"snapshot"`
		Instructions []string          `json:"instructions"`
		Permission   map[string]string `json:"permission"`
	}
	if err := json.Unmarshal([]byte(got), &object); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(object.Instructions, []string{"/u/mine.md", "/s/assistant-instructions.md"}) {
		t.Fatalf("instructions = %v", object.Instructions)
	}
	if object.Permission["bash"] != "ask" || object.Permission["shell"] != "ask" || object.Permission["palinurus_*"] != "allow" || object.Permission["edit"] != "ask" {
		t.Fatalf("permission = %v", object.Permission)
	}
	var agents struct {
		Agent map[string]struct {
			Permission map[string]string `json:"permission"`
		} `json:"agent"`
	}
	if err := json.Unmarshal([]byte(got), &agents); err != nil {
		t.Fatal(err)
	}
	if build := agents.Agent["build"].Permission; build["bash"] != "ask" || build["shell"] != "ask" || build["palinurus_*"] != "allow" {
		t.Fatalf("the build agent's own permission = %v", build)
	}
	if again, _ := withOpenCodeAssistant(got, "/s/assistant-instructions.md", nil); strings.Count(again, "assistant-instructions.md") != 1 {
		t.Fatalf("the file is listed twice: %s", again)
	}
	if _, err := withOpenCodeAssistant(`[1]`, "/x", nil); err == nil {
		t.Fatal("a config that is not an object must be refused")
	}
}

func TestOpenCodeAssistantLaunchPutsInstructionsInTheSessionNotTheWorkspace(t *testing.T) {
	home, tempDir, workspace := t.TempDir(), t.TempDir(), t.TempDir()
	bin, _ := writeFakeOpenCodeAgents(t, fakeAgentsAllAsk)
	helper := writeFakeGenericBinary(t, "palinurus-helper", "0.1.3")
	g := GenericCLI{Profile: OpenCodeProfile, BinaryPath: bin, HelperPath: helper, Home: home, TempDir: tempDir}
	params := LaunchParams{Mode: "assistant", WorkDir: workspace,
		MCPEnv: map[string]string{"PALINURUS_TOKEN": "super-secret-token-1234567890", "PALINURUS_PORT": "18741",
			"PALINURUS_SESSION_ID": "s", "PALINURUS_WORKSPACE_ID": "w", "PALINURUS_CTL": "/tmp/c.sock", "PALINURUS_CTL_SECRET": "x"}}
	spec, err := g.BuildLaunchSpec(params)
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(spec.TempFiles)
	var config string
	for _, kv := range spec.Env {
		if value, ok := strings.CutPrefix(kv, "OPENCODE_CONFIG_CONTENT="); ok {
			config = value
		}
	}
	file := filepath.Join(tempDir, openCodeInstructionsName)
	if !strings.Contains(config, file) || !strings.Contains(config, `"bash":"ask"`) || !strings.Contains(config, "palinurus_*") {
		t.Fatalf("session config = %s", config)
	}
	if raw, err := os.ReadFile(file); err != nil || !strings.Contains(string(raw), "개인 비서 모드") {
		t.Fatalf("instructions file: %v %q", err, raw)
	}
	if entries, _ := os.ReadDir(workspace); len(entries) != 0 {
		t.Fatalf("the workspace must stay untouched, found %d entries", len(entries))
	}
	developer, err := g.BuildLaunchSpec(LaunchParams{Mode: "developer", MCPEnv: params.MCPEnv})
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(developer.TempFiles)
	for _, kv := range developer.Env {
		if strings.HasPrefix(kv, "OPENCODE_CONFIG_CONTENT=") {
			t.Fatalf("a developer session gets no assistant config: %s", kv)
		}
	}
}

// TestOpenCodeAssistantConfigRealDebugConfig has the installed OpenCode read
// the session config, without a model: `opencode debug config` lists the
// merged sources, the last one being OPENCODE_CONFIG_CONTENT.
func TestOpenCodeAssistantConfigRealDebugConfig(t *testing.T) {
	cliPath, err := exec.LookPath("opencode")
	if err != nil {
		t.Skip("opencode is not installed")
	}
	dir := t.TempDir()
	file, err := writeOpenCodeInstructions(dir)
	if err != nil {
		t.Fatal(err)
	}
	user := `{"permission":{"bash":"allow"},"instructions":["` + filepath.Join(dir, "mine.md") + `"]}`
	config, err := withOpenCodeAssistant(user, file, nil)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(cliPath, "debug", "config", "--standalone")
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "OPENCODE_CONFIG_CONTENT="+config,
		"XDG_CONFIG_HOME="+filepath.Join(dir, "cfg"), "XDG_DATA_HOME="+filepath.Join(dir, "data"),
		"XDG_STATE_HOME="+filepath.Join(dir, "state"), "XDG_CACHE_HOME="+filepath.Join(dir, "cache"))
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("opencode debug config: %v: %.300s", err, out)
	}
	var sources []struct {
		Type string `json:"type"`
		Info struct {
			Instructions []string `json:"instructions"`
			Permissions  []struct {
				Action string `json:"action"`
				Effect string `json:"effect"`
			} `json:"permissions"`
		} `json:"info"`
	}
	if err := json.Unmarshal(out, &sources); err != nil {
		t.Fatalf("%v: %.300s", err, out)
	}
	last := sources[len(sources)-1].Info
	if !slices.Contains(last.Instructions, file) {
		t.Errorf("instructions not read: %v", last.Instructions)
	}
	effects := map[string]string{}
	for _, p := range last.Permissions {
		effects[p.Action] = p.Effect
	}
	if effects["shell"] != "ask" || effects["palinurus_*"] != "allow" {
		t.Errorf("permissions read as %v, want shell ask and palinurus_* allow", effects)
	}
}
