package adapter

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// fakeAgentsAllAsk is `opencode debug agents` output where every agent's
// last shell rule asks.
const fakeAgentsAllAsk = `[
 {"id":"build","permissions":[{"action":"*","resource":"*","effect":"allow"},{"action":"shell","resource":"*","effect":"ask"},{"action":"palinurus_*","resource":"*","effect":"allow"}]},
 {"id":"plan","permissions":[{"action":"*","resource":"*","effect":"allow"},{"action":"shell","resource":"*","effect":"deny"}]}
]`

// fakeAgentsBuildAllows has the build agent's own rule allow the shell.
const fakeAgentsBuildAllows = `[
 {"id":"build","permissions":[{"action":"shell","resource":"*","effect":"ask"},{"action":"*","resource":"*","effect":"allow"}]}
]`

// writeFakeOpenCodeAgents writes a stand-in opencode that prints agents for
// `debug agents` (and its version otherwise) and logs each config it got.
func writeFakeOpenCodeAgents(t *testing.T, agents string) (bin, configLog string) {
	t.Helper()
	dir := t.TempDir()
	listing := filepath.Join(dir, "agents.json")
	if err := os.WriteFile(listing, []byte(agents), 0o600); err != nil {
		t.Fatal(err)
	}
	configLog = filepath.Join(dir, "configs.log")
	bin = writeFakeCLI(t, dir, "opencode", `if [ "$1" = debug ] && [ "$2" = agents ]; then
  printf '%s\n' "$OPENCODE_CONFIG_CONTENT" >> '`+configLog+`'
  cat '`+listing+`'
  exit 0
fi
echo 2.5.1`)
	return bin, configLog
}

func TestOpenCodeWildcard(t *testing.T) {
	cases := []struct {
		pattern, name string
		want          bool
	}{
		{"*", "shell", true}, {"shell", "shell", true}, {"sh*", "shell", true}, {"s?ell", "shell", true},
		{"palinurus_*", "shell", false}, {"bash", "shell", false}, {"shell.x", "shellAx", false},
	}
	for _, c := range cases {
		if got := openCodeWildcard(c.pattern, c.name); got != c.want {
			t.Errorf("openCodeWildcard(%q, %q) = %v, want %v", c.pattern, c.name, got, c.want)
		}
	}
}

func TestCheckOpenCodeShellAsksUsesTheLastMatchingRule(t *testing.T) {
	asks, err := parseOpenCodeAgents([]byte(fakeAgentsAllAsk))
	if err != nil {
		t.Fatal(err)
	}
	if err := checkOpenCodeShellAsks(asks); err != nil {
		t.Fatalf("ask and deny must pass: %v", err)
	}
	cases := map[string][]openCodeRule{
		"a later * allow":            {{"shell", "*", "ask"}, {"*", "*", "allow"}},
		"the agent's own allow":      {{"shell", "*", "ask"}, {"shell", "*", "allow"}},
		"a last ask for one command": {{"*", "*", "allow"}, {"shell", "git *", "ask"}},
		"no shell rule at all":       {{"palinurus_*", "*", "allow"}},
	}
	for name, rules := range cases {
		err := checkOpenCodeShellAsks([]openCodeAgent{{ID: "mine", Permissions: rules}})
		if got := userErrorCode(t, err); got != "assistant_shell_not_asking" {
			t.Errorf("%s: code = %q", name, got)
		}
	}
}

func TestParseOpenCodeAgentsRefusesWhatItCannotRead(t *testing.T) {
	for _, raw := range []string{"", "not json", "[]", `[{"id":""}]`, `{"id":"build"}`} {
		if _, err := parseOpenCodeAgents([]byte(raw)); err == nil {
			t.Errorf("%q must be refused", raw)
		}
	}
}

func TestSettleOpenCodeAssistantCoversTheUsersOwnAgents(t *testing.T) {
	var seen []string
	list := func(config string) ([]byte, error) {
		seen = append(seen, config)
		// Like OpenCode: an agent not covered keeps the user's allow.
		mine := `{"id":"mine","permissions":[{"action":"shell","resource":"*","effect":"allow"}]}`
		if strings.Contains(config, `"mine":`) {
			mine = `{"id":"mine","permissions":[{"action":"shell","resource":"*","effect":"allow"},{"action":"shell","resource":"*","effect":"ask"}]}`
		}
		return []byte(`[{"id":"build","permissions":[{"action":"shell","resource":"*","effect":"ask"}]},` + mine + `]`), nil
	}
	config, err := settleOpenCodeAssistant(`{}`, "/s/i.md", list)
	if err != nil {
		t.Fatal(err)
	}
	if len(seen) != 2 {
		t.Fatalf("agents read %d times, want 2", len(seen))
	}
	var object struct {
		Agent map[string]struct {
			Permission map[string]string `json:"permission"`
		} `json:"agent"`
	}
	if err := json.Unmarshal([]byte(config), &object); err != nil {
		t.Fatal(err)
	}
	for _, name := range append(slices.Clone(openCodeBuiltinAgents), "mine") {
		if object.Agent[name].Permission["bash"] != "ask" {
			t.Errorf("agent %s is not covered: %v", name, object.Agent[name].Permission)
		}
	}
}

func TestSettleOpenCodeAssistantRefuses(t *testing.T) {
	cases := map[string]struct {
		list listOpenCodeAgents
		code string
	}{
		"the CLI fails":         {func(string) ([]byte, error) { return nil, errors.New("exit 1") }, "assistant_permission_unverified"},
		"unreadable":            {func(string) ([]byte, error) { return []byte("Usage: opencode"), nil }, "assistant_permission_unverified"},
		"shell allowed":         {func(string) ([]byte, error) { return []byte(fakeAgentsBuildAllows), nil }, "assistant_shell_not_asking"},
		"agents keep appearing": {newAgentEachRead(), "assistant_permission_unverified"},
	}
	for name, c := range cases {
		_, err := settleOpenCodeAssistant(`{}`, "/s/i.md", c.list)
		if got := userErrorCode(t, err); got != c.code {
			t.Errorf("%s: code = %q, want %q", name, got, c.code)
		}
	}
}

// newAgentEachRead lists one agent never seen before on every read.
func newAgentEachRead() listOpenCodeAgents {
	reads := 0
	return func(string) ([]byte, error) {
		reads++
		return []byte(`[{"id":"agent` + strings.Repeat("x", reads) + `","permissions":[]}]`), nil
	}
}

func TestOpenCodeAssistantCheckRunsWithPalinurusMCPOff(t *testing.T) {
	bin, configLog := writeFakeOpenCodeAgents(t, fakeAgentsAllAsk)
	g := GenericCLI{Profile: OpenCodeProfile, BinaryPath: bin, HelperPath: writeFakeGenericBinary(t, "palinurus-helper", "0.1.3"),
		Home: t.TempDir(), TempDir: t.TempDir()}
	spec, err := g.BuildLaunchSpec(LaunchParams{Mode: "assistant", WorkDir: t.TempDir(),
		MCPEnv: map[string]string{"PALINURUS_TOKEN": "tok", "PALINURUS_PORT": "18741"}})
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(spec.TempFiles)
	raw, err := os.ReadFile(configLog)
	if err != nil {
		t.Fatal(err)
	}
	var checked struct {
		MCP map[string]struct {
			Enabled *bool `json:"enabled"`
		} `json:"mcp"`
	}
	if err := json.Unmarshal([]byte(strings.SplitN(string(raw), "\n", 2)[0]), &checked); err != nil {
		t.Fatal(err)
	}
	if entry := checked.MCP[genericServerName]; entry.Enabled == nil || *entry.Enabled {
		t.Fatalf("the check must switch the Palinurus MCP server off: %s", raw)
	}
	session := envValue(spec.Env, "OPENCODE_CONFIG_CONTENT")
	if strings.Contains(session, "/usr/bin/false") || !strings.Contains(session, `"bash":"ask"`) {
		t.Fatalf("the session gets the settled config, not the check's: %s", session)
	}
}

func TestOpenCodeAssistantLaunchRefusesWhenAnAgentAllowsTheShell(t *testing.T) {
	bin, _ := writeFakeOpenCodeAgents(t, fakeAgentsBuildAllows)
	tempDir := t.TempDir()
	g := GenericCLI{Profile: OpenCodeProfile, BinaryPath: bin, HelperPath: writeFakeGenericBinary(t, "palinurus-helper", "0.1.3"),
		Home: t.TempDir(), TempDir: tempDir}
	_, err := g.BuildLaunchSpec(LaunchParams{Mode: "assistant", WorkDir: t.TempDir(),
		MCPEnv: map[string]string{"PALINURUS_TOKEN": "tok", "PALINURUS_PORT": "18741"}})
	if got := userErrorCode(t, err); got != "assistant_shell_not_asking" {
		t.Fatalf("code = %q", got)
	}
	if entries, _ := os.ReadDir(tempDir); len(entries) != 0 {
		names := []string{}
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("a refused start leaves no session files, found %v", names)
	}
}

// Decision 2-1: a CLI offers assistant mode only once its conditions are
// verified. OpenCode's are (instructions, approvals, every agent asking);
// agy's instructions cannot be checked without a model call, and omp has
// none of it.
func TestGenericCLIModesFollowVerifiedConditions(t *testing.T) {
	want := map[string][]string{
		OpenCodeProfile.ID: {"developer", "assistant"},
		AgyProfile.ID:      {"developer"},
		OmpProfile.ID:      {"developer"},
	}
	for _, profile := range GenericProfiles() {
		caps := GenericCLI{Profile: profile}.Capabilities()
		if caps.Tier != "experimental" || !slices.Equal(caps.Modes, want[profile.ID]) {
			t.Errorf("%s: tier %q modes %v, want experimental %v", profile.ID, caps.Tier, caps.Modes, want[profile.ID])
		}
	}
}
