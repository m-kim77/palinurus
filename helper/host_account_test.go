package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/adapter"
	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/session"
	"github.com/m-kim77/palinurus/helper/workspace"
)

func accountHost(t *testing.T) (*host, string) {
	t.Helper()
	home := t.TempDir()
	// The helper's temp folders are inside the home here, so the folder check
	// is what refuses them, not the home rule.
	parent := filepath.Join(home, "tmp-parent")
	return &host{hostConfig: hostConfig{home: home, tempRoot: filepath.Join(parent, "palinurus-helper-1-abc"), tempParent: parent}}, home
}

func TestValidateProfileEnvChecksKeysValuesAndFolders(t *testing.T) {
	h, home := accountHost(t)
	inside := filepath.Join(home, ".codex-work")
	if err := os.WriteFile(filepath.Join(home, "afile"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	// A CLI that searches ~/mytools and one that searches the home itself:
	// only the first overlaps an account; the second would cover them all.
	h.presets = []agentPreset{
		{id: "codex", adapter: adapter.Codex{Home: home, SearchDirs: []string{filepath.Join(home, "mytools"), home}}},
	}
	if err := os.MkdirAll(inside, 0o700); err != nil {
		t.Fatal(err)
	}
	// A folder that is a link out of the home.
	outside := t.TempDir()
	link := filepath.Join(home, "escape")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	canonicalInside, _ := sandbox.CanonicalPath(inside)
	canonicalHome, _ := sandbox.CanonicalPath(home)
	pal := filepath.Join(home, "Library", "Application Support", "Palinurus")
	helperFolder := filepath.Join(h.tempParent, "pal-s-1-abc", "t")

	for _, name := range broadHomeFolders {
		path := filepath.Join(home, name)
		if strings.HasPrefix(name, ".z") || strings.HasPrefix(name, ".b") && strings.Contains(name, "rc") || name == ".profile" {
			// As a folder, and as a file the way the shell writes them.
			_ = os.Mkdir(path, 0o700)
		}
		for _, agent := range []struct{ id, key string }{{"codex", "CODEX_HOME"}, {"claude", "CLAUDE_CONFIG_DIR"}, {"agy", "HOME"}} {
			if _, err := h.validateProfileEnv(agent.id, map[string]any{agent.key: path}); err == nil {
				t.Errorf("%s was accepted as %s for %s", name, agent.key, agent.id)
			}
		}
	}
	for _, tc := range []struct {
		name  string
		agent string
		env   map[string]any
		code  string
		want  map[string]string
	}{
		{"nothing", "codex", nil, "", nil},
		{"codex home", "codex", map[string]any{"CODEX_HOME": inside}, "", map[string]string{"CODEX_HOME": canonicalInside}},
		{"unclean path is cleaned", "codex", map[string]any{"CODEX_HOME": inside + "/./"}, "", map[string]string{"CODEX_HOME": canonicalInside}},
		{"agy flag", "agy", map[string]any{"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1"}, "", map[string]string{"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1"}},
		{"agy flag true is not the panel's", "agy", map[string]any{"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "true"}, "invalid_profile_env", nil},
		{"PATH", "codex", map[string]any{"PATH": "/tmp/evil"}, "invalid_profile_env", nil},
		{"LD_PRELOAD", "claude", map[string]any{"LD_PRELOAD": "/tmp/evil.dylib"}, "invalid_profile_env", nil},
		{"PALINURUS_TOKEN", "codex", map[string]any{"PALINURUS_TOKEN": "x"}, "invalid_profile_env", nil},
		{"TMPDIR", "codex", map[string]any{"TMPDIR": inside}, "invalid_profile_env", nil},
		{"one bad key refuses all", "codex", map[string]any{"CODEX_HOME": inside, "PATH": "/x"}, "invalid_profile_env", nil},
		{"key of another CLI", "codex", map[string]any{"CLAUDE_CONFIG_DIR": inside}, "profile_env_not_for_agent", nil},
		{"HOME for claude", "claude", map[string]any{"HOME": inside}, "profile_env_not_for_agent", nil},
		{"opencode takes none", "opencode", map[string]any{"HOME": inside}, "profile_env_not_for_agent", nil},
		{"not a string", "codex", map[string]any{"CODEX_HOME": 7}, "invalid_profile_env", nil},
		{"relative", "codex", map[string]any{"CODEX_HOME": "work/.codex"}, "invalid_profile_env", nil},
		{"dot dot", "codex", map[string]any{"CODEX_HOME": inside + "/../../.."}, "invalid_profile_env", nil},
		{"control character", "codex", map[string]any{"CODEX_HOME": inside + "\n"}, "invalid_profile_env", nil},
		{"empty", "codex", map[string]any{"CODEX_HOME": ""}, "invalid_profile_env", nil},
		{"too long", "codex", map[string]any{"CODEX_HOME": home + "/" + strings.Repeat("a", 1100)}, "invalid_profile_env", nil},
		{"outside the home", "codex", map[string]any{"CODEX_HOME": outside}, "profile_env_folder_refused", nil},
		{"the home itself", "agy", map[string]any{"HOME": home}, "profile_env_folder_refused", nil},
		{"a link out of the home", "codex", map[string]any{"CODEX_HOME": link}, "profile_env_folder_refused", nil},
		{"root", "codex", map[string]any{"CODEX_HOME": "/"}, "profile_env_folder_refused", nil},
		{"palinurus state", "codex", map[string]any{"CODEX_HOME": pal}, "profile_env_folder_refused", nil},
		{"inside palinurus state", "codex", map[string]any{"CODEX_HOME": filepath.Join(pal, "x")}, "profile_env_folder_refused", nil},
		{"keychains", "codex", map[string]any{"CODEX_HOME": filepath.Join(home, "Library", "Keychains")}, "profile_env_folder_refused", nil},
		{"above a mandatory deny", "codex", map[string]any{"CODEX_HOME": filepath.Join(home, "Library")}, "profile_env_folder_refused", nil},
		{"helper temp root", "codex", map[string]any{"CODEX_HOME": filepath.Join(h.tempRoot, "x")}, "profile_env_folder_refused", nil},
		{"the temp parent itself", "codex", map[string]any{"CODEX_HOME": h.tempParent}, "profile_env_folder_refused", nil},
		{"a folder holding the temp parent", "codex", map[string]any{"CODEX_HOME": home}, "profile_env_folder_refused", nil},
		{"a folder nested in the temp parent", "codex", map[string]any{"CODEX_HOME": filepath.Join(h.tempParent, "mine")}, "profile_env_folder_refused", nil},
		{"two levels under the home", "codex", map[string]any{"CODEX_HOME": filepath.Join(home, "work", ".codex")}, "profile_env_folder_refused", nil},
		{"agy HOME two levels down", "agy", map[string]any{"HOME": filepath.Join(inside, "agy")}, "profile_env_folder_refused", nil},
		{"a plain folder of the home", "agy", map[string]any{"HOME": filepath.Join(home, "agy-second")}, "", map[string]string{"HOME": filepath.Join(canonicalHome, "agy-second")}},
		{"the default Codex folder is the default account", "codex", map[string]any{"CODEX_HOME": filepath.Join(home, ".codex")}, "", nil},
		{"the default Claude folder is the default account", "claude", map[string]any{"CLAUDE_CONFIG_DIR": filepath.Join(home, ".claude")}, "", nil},
		{"a file where a folder belongs", "codex", map[string]any{"CODEX_HOME": filepath.Join(home, "afile")}, "profile_env_folder_refused", nil},
		{"a shell startup name", "agy", map[string]any{"HOME": filepath.Join(home, ".zshrc")}, "profile_env_folder_refused", nil},
		{"claude.json", "claude", map[string]any{"CLAUDE_CONFIG_DIR": filepath.Join(home, ".claude.json")}, "profile_env_folder_refused", nil},
		{"a CLI search folder", "codex", map[string]any{"CODEX_HOME": filepath.Join(home, "mytools")}, "profile_env_folder_refused", nil},
		{"the default Codex folder for Claude", "claude", map[string]any{"CLAUDE_CONFIG_DIR": filepath.Join(home, ".codex")}, "profile_env_folder_refused", nil},
		{"the default Claude folder as agy HOME", "agy", map[string]any{"HOME": filepath.Join(home, ".claude")}, "profile_env_folder_refused", nil},
		{"agy's own state folder", "agy", map[string]any{"HOME": filepath.Join(home, ".gemini")}, "profile_env_folder_refused", nil},
		{"line separator", "codex", map[string]any{"CODEX_HOME": inside + "\u2028x"}, "invalid_profile_env", nil},
		{"paragraph separator", "codex", map[string]any{"CODEX_HOME": inside + "\u2029x"}, "invalid_profile_env", nil},
		{"helper session folder", "codex", map[string]any{"CODEX_HOME": helperFolder}, "profile_env_folder_refused", nil},
	} {
		got, err := h.validateProfileEnv(tc.agent, tc.env)
		if tc.code == "" {
			if err != nil || !equalMaps(got, tc.want) {
				t.Errorf("%s: got %v, %v; want %v", tc.name, got, err, tc.want)
			}
			continue
		}
		user, ok := session.AsUserError(err)
		if !ok || user.Code != tc.code || got != nil {
			t.Errorf("%s: got %v, %v; want code %s", tc.name, got, err, tc.code)
			continue
		}
		// A refusal never repeats what it refused.
		for _, value := range tc.env {
			if text, ok := value.(string); ok && len(text) > 3 && strings.Contains(user.Message, text) {
				t.Errorf("%s: message repeats the value: %q", tc.name, user.Message)
			}
		}
	}
}

func equalMaps(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if b[k] != v {
			return false
		}
	}
	return true
}

type accountStartFixture struct {
	client            testClient
	id                string
	home, account     string
	capture, defaults string
}

// newCodexAccountFixture starts a fake codex that writes down the config.toml
// of its CODEX_HOME and its arguments.
func newCodexAccountFixture(t *testing.T) accountStartFixture {
	t.Helper()
	bin, capture, defaults, home := t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	fake := filepath.Join(bin, "codex")
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.177.1"; exit 0; fi
if [ "$1" = "--help" ]; then exit 0; fi
cp "$CODEX_HOME/config.toml" "` + capture + `/config.toml"
printf '%s\n' "$@" > "` + capture + `/args.tmp"
mv "` + capture + `/args.tmp" "` + capture + `/args"
exec /bin/sleep 30
`
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.WriteFile(fake, []byte(script), 0o755))
	helperBin := filepath.Join(bin, "palinurus-helper")
	must(os.WriteFile(helperBin, []byte("#!/bin/sh\n"), 0o755))
	account := filepath.Join(home, "codex-work")
	must(os.MkdirAll(account, 0o700))
	must(os.WriteFile(filepath.Join(account, "config.toml"), []byte("model = \"work\"\n"), 0o600))
	must(os.WriteFile(filepath.Join(defaults, "config.toml"), []byte("model = \"default\"\n"), 0o600))

	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(t.TempDir(), "developer", "project")
	must(err)
	c := newTestClient(t, hostConfig{workspaces: store, home: home, presets: []agentPreset{
		{id: "codex", name: adapter.CodexName, adapter: adapter.Codex{
			BinaryPath: fake, HelperPath: helperBin, CodexHome: defaults, TempDir: t.TempDir(),
		}},
	}})
	return accountStartFixture{client: c, id: record.ID, home: home, account: account, capture: capture, defaults: defaults}
}

func (f accountStartFixture) start(extra map[string]any) {
	message := map[string]any{
		"type": "start", "workspace_id": f.id, "agent": "codex", "cols": 80, "rows": 24,
		"mcp": map[string]any{"port": 18749, "token": "host-test-token"},
	}
	for k, v := range extra {
		message[k] = v
	}
	f.client.send(message)
}

func TestStartWithAnAccountUsesItsCodexHomeAndTheEffort(t *testing.T) {
	f := newCodexAccountFixture(t)
	f.start(map[string]any{"profile_env": map[string]any{"CODEX_HOME": f.account}, "effort": "high"})
	started := f.client.receive("started")

	config := string(waitForFile(t, filepath.Join(f.capture, "config.toml")))
	if !strings.Contains(config, `model = "work"`) || strings.Contains(config, `model = "default"`) {
		t.Fatalf("the CLI did not get the account's config:\n%s", config)
	}
	args := string(waitForFile(t, filepath.Join(f.capture, "args")))
	if !strings.Contains(args, "-c\nmodel_reasoning_effort=\"high\"") {
		t.Fatalf("args = %q", args)
	}
	f.client.send(map[string]any{"type": "stop", "session_id": started.SessionID})
}

func TestStartWithoutAnAccountKeepsTheDefaultHomeAndNoEffortFlag(t *testing.T) {
	f := newCodexAccountFixture(t)
	f.start(nil)
	f.client.receive("started")
	config := string(waitForFile(t, filepath.Join(f.capture, "config.toml")))
	if !strings.Contains(config, `model = "default"`) {
		t.Fatalf("config:\n%s", config)
	}
	if args, _ := os.ReadFile(filepath.Join(f.capture, "args")); strings.Contains(string(args), "model_reasoning_effort") {
		t.Fatalf("args = %q", args)
	}
}

func TestStartRefusesABadProfileEnvOrEffortWithoutStartingTheCLI(t *testing.T) {
	f := newCodexAccountFixture(t)
	for _, tc := range []struct {
		name  string
		extra map[string]any
		code  string
	}{
		{"key outside the list", map[string]any{"profile_env": map[string]any{"PATH": "/tmp"}}, "invalid_profile_env"},
		{"folder outside the home", map[string]any{"profile_env": map[string]any{"CODEX_HOME": t.TempDir()}}, "profile_env_folder_refused"},
		{"not an object value", map[string]any{"profile_env": map[string]any{"CODEX_HOME": []string{"x"}}}, "invalid_profile_env"},
		{"bad effort", map[string]any{"effort": "extreme"}, "invalid_effort"},
		{"effort for a CLI without one", map[string]any{"agent": "fixture", "effort": "high"}, "unknown_agent"},
	} {
		f.start(tc.extra)
		if got := f.client.receive("error").Code; got != tc.code {
			t.Errorf("%s: code = %q, want %q", tc.name, got, tc.code)
		}
	}
	time.Sleep(50 * time.Millisecond)
	if _, err := os.Stat(filepath.Join(f.capture, "config.toml")); err == nil {
		t.Fatal("the CLI started after a refused start")
	}
}

func TestStartRefusesEffortForACLIWithoutOne(t *testing.T) {
	home := t.TempDir()
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(t.TempDir(), "developer", "project")
	if err != nil {
		t.Fatal(err)
	}
	c := newTestClient(t, hostConfig{workspaces: store, home: home, presets: []agentPreset{
		{id: "opencode", adapter: testPreset{script: "exec /bin/sleep 30"}},
	}})
	c.send(map[string]any{"type": "start", "workspace_id": record.ID, "agent": "opencode", "effort": "high"})
	if got := c.receive("error").Code; got != "effort_unsupported" {
		t.Fatalf("code = %q", got)
	}
	// An adapter that cannot run an account refuses one instead of ignoring it.
	c.send(map[string]any{"type": "start", "workspace_id": record.ID, "agent": "opencode",
		"profile_env": map[string]any{"HOME": filepath.Join(home, "x")}})
	if got := c.receive("error").Code; got != "profile_env_not_for_agent" {
		t.Fatalf("code = %q", got)
	}
}

func TestAccountFoldersJoinTheWriteDeniesOfEveryLaterPlan(t *testing.T) {
	h, home := accountHost(t)
	moved := filepath.Join(home, "claude-work")
	h.presets = []agentPreset{{id: "claude", adapter: adapter.Claude{Home: home}}}
	account := agentPreset{id: "claude", adapter: adapter.Claude{Home: home}}

	cli, paths, err := h.withProfileEnv(account, map[string]string{"CLAUDE_CONFIG_DIR": moved}, false)
	if err != nil || cli.(adapter.Claude).ConfigDir != moved {
		t.Fatalf("account adapter = %v, %v", cli, err)
	}
	if !hasPath(h.sandboxEnv(paths, nil).ExtraWriteDenies, moved) {
		t.Fatalf("this start's plan misses the account folder: %v", h.sandboxEnv(paths, nil).ExtraWriteDenies)
	}
	if hasPath(h.sandboxEnv(nil, nil).ExtraWriteDenies, moved) {
		t.Fatal("an account folder is denied before any start named it")
	}
	h.rememberAccountPaths(paths)
	h.rememberAccountPaths(paths)
	denies := h.sandboxEnv(nil, nil).ExtraWriteDenies
	if !hasPath(denies, moved) {
		t.Fatalf("a later plan misses the remembered account folder: %v", denies)
	}
	count := 0
	for _, d := range denies {
		if d.Path == moved {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("the remembered folder is listed %d times", count)
	}
	// No account, no change; a fixture adapter cannot run one.
	same, none, err := h.withProfileEnv(account, nil, true)
	if err != nil || none != nil || same.(adapter.Claude).ConfigDir != "" {
		t.Fatalf("no account: %v, %v, %v", same, none, err)
	}
	if _, _, err := h.withProfileEnv(agentPreset{id: "fixture", adapter: testPreset{}}, map[string]string{"HOME": home}, false); err == nil {
		t.Fatal("a fake adapter took an account")
	}
}

func hasPath(paths []sandbox.OwnedPath, want string) bool {
	for _, p := range paths {
		if p.Path == want {
			return true
		}
	}
	return false
}

func TestAgyAccountOfProfileKeysOnTheAccountsVariables(t *testing.T) {
	if key, env := agyAccountOfProfile(&session.Session{}); key != "" || env != nil {
		t.Fatalf("default account: %q, %v", key, env)
	}
	work := &session.Session{StartRequest: session.StartRequest{ProfileEnv: map[string]string{"HOME": "/Users/x/work", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1"}}}
	other := &session.Session{StartRequest: session.StartRequest{ProfileEnv: map[string]string{"HOME": "/Users/x/other"}}}
	keyWork, env := agyAccountOfProfile(work)
	keyOther, _ := agyAccountOfProfile(other)
	if keyWork == "" || keyWork == keyOther {
		t.Fatalf("keys %q and %q must differ and not be the default's", keyWork, keyOther)
	}
	if len(env) != 2 || env[0] != "HOME=/Users/x/work" || env[1] != "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1" {
		t.Fatalf("env = %v", env)
	}
}

func TestAgyUsageGetsTheAccountsEnvironment(t *testing.T) {
	runs := make(chan []string, 1)
	m := newLimitsMonitor(&host{hostConfig: hostConfig{limitsCfg: limitsConfig{
		runAgy: func(_ context.Context, _ string, _ string, env []string) ([]byte, error) {
			runs <- env
			return nil, errors.New("no")
		},
	}}})
	_, _ = m.agyUsage(context.Background(), "agy", "key", []string{"PATH=/bin", "HOME=/Users/x/work"})
	if got := <-runs; got[len(got)-1] != "HOME=/Users/x/work" {
		t.Fatalf("env = %v", got)
	}
}

func TestCodexLimitsFollowTheAccountsHome(t *testing.T) {
	account, other := t.TempDir(), t.TempDir()
	h := &host{hostConfig: hostConfig{
		home:    t.TempDir(),
		presets: []agentPreset{{id: "codex", adapter: adapter.Codex{CodexHome: other}}},
	}}
	m := newLimitsMonitor(h)
	s := &session.Session{StartRequest: session.StartRequest{ProfileEnv: map[string]string{"CODEX_HOME": account}}}
	if got := m.codexHomes(s); len(got) != 1 || got[0] != account {
		t.Fatalf("homes = %v, want only the account's %q", got, account)
	}
}

func TestAccountFoldersAreCheckedAndTheBadOnesDropped(t *testing.T) {
	h, home := accountHost(t)
	canonicalHome, _ := sandbox.CanonicalPath(home)
	outside := t.TempDir()
	link := filepath.Join(home, ".linked")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	got := h.validAccountFolders([]string{
		filepath.Join(home, ".agy-second"), filepath.Join(home, ".agy-second"), // twice
		filepath.Join(home, ".codex-work"),
		filepath.Join(home, "a", "b"), outside, link, "relative", filepath.Join(home, "Documents"),
		filepath.Join(home, ".config"), filepath.Join(home, ".codex"), filepath.Join(home, "x y"),
	})
	want := []string{filepath.Join(canonicalHome, ".agy-second"), filepath.Join(canonicalHome, ".codex-work")}
	if len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("folders = %v, want %v", got, want)
	}
	many := make([]string, 0, 40)
	for i := range 40 {
		many = append(many, filepath.Join(home, ".acct"+strings.Repeat("a", i+1)))
	}
	if got := h.validAccountFolders(many); len(got) != maxAccountFolders {
		t.Fatalf("%d folders kept, want the first %d", len(got), maxAccountFolders)
	}
}

func TestEveryStartDeniesTheSavedAccountsFolders(t *testing.T) {
	f := newCodexAccountFixture(t)
	other := filepath.Join(f.home, ".agy-second")
	if err := os.MkdirAll(filepath.Join(other, ".gemini"), 0o700); err != nil {
		t.Fatal(err)
	}
	// A plain start (no account of its own) still gets the other accounts denied.
	h := &host{hostConfig: hostConfig{home: f.home}}
	cli, paths := h.withAccountFolders(adapter.GenericCLI{Profile: adapter.AgyProfile}, nil, []string{other})
	if !hasPath(h.sandboxEnv(paths, nil).ExtraWriteDenies, other) {
		t.Fatalf("the plan does not deny %s: %v", other, h.sandboxEnv(paths, nil).ExtraWriteDenies)
	}
	if hidden := cli.(adapter.GenericCLI).HiddenHomes; len(hidden) != 1 || hidden[0] != other {
		t.Fatalf("agy hides %v", hidden)
	}
	// A CLI without its own profile gets the write deny only.
	codex, paths := h.withAccountFolders(adapter.Codex{}, nil, []string{other})
	if _, ok := codex.(adapter.Codex); !ok || !hasPath(paths, other) {
		t.Fatalf("codex: %v, %v", codex, paths)
	}
	// An entry that names its CLI wins over the bare one for the same folder.
	owned := []sandbox.OwnedPath{{Path: other, Owner: sandbox.OwnerCodex}}
	_, paths = h.withAccountFolders(adapter.Codex{}, owned, []string{other})
	for _, d := range h.sandboxEnv(paths, nil).ExtraWriteDenies {
		if d.Path == other && d.Owner != sandbox.OwnerCodex {
			t.Fatalf("the own entry lost: %+v", d)
		}
	}

	// The wire: a start with account_folders reaches the plan Prepare builds.
	seen := make(chan sandbox.Env, 1)
	var fixtureHome string
	c := newProtectionFixture(t, func(c *hostConfig) {
		fixtureHome = c.home
		c.prepare = func(_ sandbox.Rights, env sandbox.Env) (*sandbox.Plan, error) {
			seen <- env
			return nil, errors.New("stop here")
		}
	})
	account := filepath.Join(fixtureHome, ".agy-second")
	c.start(map[string]any{"rights": map[string]any{"folders": []any{}, "internet": false}, "account_folders": []string{account, "/tmp/not-under-home"}})
	env := <-seen
	if !hasPath(env.ExtraWriteDenies, mustCanonical(t, account)) || hasPath(env.ExtraWriteDenies, "/tmp/not-under-home") {
		t.Fatalf("denies = %v", env.ExtraWriteDenies)
	}
	// With no account of its own, the saved account's folder is also read-denied.
	if !slices.Contains(env.ExtraFullDenies, mustCanonical(t, account)) || len(env.ExtraFullDenies) != 1 {
		t.Fatalf("full denies = %v", env.ExtraFullDenies)
	}
}

func TestOwnAccountFolderIsNotReadDenied(t *testing.T) {
	own, other := "/home/u/.codex-a", "/home/u/.claude-b"
	profile := map[string]string{adapter.EnvCodexHome: own}
	got := foldersWithout([]string{own, other}, ownAccountFolders("codex", profile))
	if !slices.Equal(got, []string{other}) {
		t.Fatalf("other accounts = %v", got)
	}
	// A flag is not a folder, and an agent without a folder variable owns none.
	if own := ownAccountFolders("agy", map[string]string{adapter.EnvAgyFileAuth: "1"}); len(own) != 0 {
		t.Fatalf("own = %v", own)
	}
	if got := foldersWithout([]string{own, other}, nil); len(got) != 2 {
		t.Fatalf("no profile: %v", got)
	}
}

func mustCanonical(t *testing.T, path string) string {
	t.Helper()
	c, err := sandbox.CanonicalPath(path)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// protectedSession builds a plan that write-denies the given paths, records it
// as a start does, and starts a session under it.
func protectedSession(t *testing.T, h *host, denies ...string) *session.Session {
	t.Helper()
	root := filepath.Join(t.TempDir(), "pal-s-1-abcdef")
	dirs := sandbox.SessionDirs{Root: root, Temp: filepath.Join(root, "t"), Config: filepath.Join(root, "c")}
	for _, dir := range []string{dirs.Temp, dirs.Config} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	var write []sandbox.OwnedPath
	for _, d := range denies {
		write = append(write, sandbox.OwnedPath{Path: d})
	}
	plan := sandbox.Build(nil, false, dirs, sandbox.Denies{Write: write})
	h.recordPlan(plan)
	active, err := h.sessions.Start(session.StartRequest{Dir: t.TempDir(), Plan: plan}, testPreset{script: "exec /bin/sleep 30"})
	if err != nil {
		t.Fatal(err)
	}
	return active
}

func TestLimitsNeedEveryProtectedPlanToDenyTheAccountFolder(t *testing.T) {
	h := &host{}
	t.Cleanup(h.sessions.Close)
	account := "/Users/x/.agy-second"
	if !h.protectedPlansDeny(account) {
		t.Fatal("with no plan there is nothing that could write it")
	}
	// An unprotected session (no plan) is outside the sandbox anyway.
	if _, err := h.sessions.Start(session.StartRequest{Dir: t.TempDir()}, testPreset{script: "exec /bin/sleep 30"}); err != nil {
		t.Fatal(err)
	}
	h.recordPlan(nil)
	protectedSession(t, h, "/Users/x/.agy-second")
	if !h.protectedPlansDeny(account) {
		t.Fatal("every protected plan denies it")
	}
	// A parent also covers it.
	protectedSession(t, h, "/Users/x")
	if !h.protectedPlansDeny(account) {
		t.Fatal("a plan that denies a parent covers it")
	}
	// A plan that denies only a sibling, or the folder's .gemini, does not.
	protectedSession(t, h, "/Users/x/.agy-second/.gemini", "/Users/x/.agy-other")
	if h.protectedPlansDeny(account) {
		t.Fatal("a plan that does not deny the whole folder was accepted")
	}
}

// The attack: a protected session started before the account existed plants a
// file in it and ends. The plan is remembered, so the limits still skip.
func TestAnEndedSessionWhosePlanLackedTheFolderStillBlocksLimits(t *testing.T) {
	h := &host{}
	t.Cleanup(h.sessions.Close)
	account := "/Users/x/.agy-second"
	early := protectedSession(t, h, "/Users/x/.codex")
	if err := early.RequestStop(); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(5 * time.Second); h.sessions.Find(early.ID) != nil; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the session did not end")
		}
	}
	if list, _ := h.sessions.Snapshot(); len(list) != 0 {
		t.Fatalf("%d sessions still run", len(list))
	}
	if h.protectedPlansDeny(account) {
		t.Fatal("the ended session's plan was forgotten")
	}
	// The follower of that account skips, as before.
	w := &limitWatch{cancel: func() {}, safe: func() bool { return h.protectedPlansDeny(account) }}
	if w.allowed() || !w.skipped.Load() {
		t.Fatal("the limits follower still reads the account")
	}
}

func TestAgyUsageIsSkippedWhileAProtectedPlanCouldWriteTheAccount(t *testing.T) {
	runs := make(chan struct{}, 8)
	m := newLimitsMonitor(&host{hostConfig: hostConfig{limitsCfg: limitsConfig{
		agyInterval: 10 * time.Millisecond,
		runAgy: func(context.Context, string, string, []string) ([]byte, error) {
			runs <- struct{}{}
			return nil, errors.New("no output")
		},
	}}})
	ctx, cancel := context.WithCancel(context.Background())
	unsafe := &limitWatch{cancel: cancel, safe: func() bool { return false }}
	done := make(chan struct{})
	go func() { m.followAgy(ctx, unsafe, "s1", "agy", "k", nil); close(done) }()
	time.Sleep(100 * time.Millisecond)
	cancel()
	<-done
	if len(runs) != 0 {
		t.Fatalf("agy usage ran %d times on an unsafe folder", len(runs))
	}
	if !unsafe.skipped.Load() {
		t.Fatal("the skip was not noted")
	}

	// The same watch runs once it is safe.
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()
	ok := &limitWatch{cancel: cancel2, safe: func() bool { return true }}
	go m.followAgy(ctx2, ok, "s2", "agy", "k2", nil)
	select {
	case <-runs:
	case <-time.After(2 * time.Second):
		t.Fatal("agy usage did not run on a safe folder")
	}
}

func TestCodexLimitsAreNotReadFromAnUnsafeAccountFolder(t *testing.T) {
	account := t.TempDir()
	m := newLimitsMonitor(&host{hostConfig: hostConfig{home: t.TempDir(), limitsCfg: limitsConfig{codexPoll: 10 * time.Millisecond}}})
	path := makeRollout(t, account)
	appendTo(t, path, codexLine(40, 40, time.Now().Add(time.Hour)))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	w := &limitWatch{cancel: cancel, safe: func() bool { return false }}
	go m.followCodex(ctx, w, "s1", []string{account}, time.Now().Add(-time.Hour))
	time.Sleep(150 * time.Millisecond)
	w.mu.Lock()
	published := w.sent
	w.mu.Unlock()
	if published {
		t.Fatal("limits were read from an unsafe folder")
	}
}

// A start that fails after its plan was recorded forgets it: no CLI ran under that plan, and
// its write denies must not stay to make the limits of a later account folder skip.
func TestAFailedStartForgetsItsPlanButAnotherPlanStays(t *testing.T) {
	h := &host{}
	t.Cleanup(h.sessions.Close)
	account := "/Users/x/.agy-second"
	kept := sandbox.Build(nil, false, sandbox.SessionDirs{}, sandbox.Denies{Write: []sandbox.OwnedPath{{Path: account}}})
	failed := sandbox.Build(nil, false, sandbox.SessionDirs{}, sandbox.Denies{Write: []sandbox.OwnedPath{{Path: "/Users/x/.codex"}}})
	h.recordPlan(kept)
	forget := h.recordPlan(failed)
	if h.protectedPlansDeny(account) {
		t.Fatal("a recorded plan that lacks the folder must block the limits")
	}
	forget()
	forget() // forgetting twice is harmless
	if !h.protectedPlansDeny(account) {
		t.Fatal("the failed start's plan was still counted")
	}
	if len(h.planDenies) != 1 {
		t.Fatalf("%d plans recorded, want the one that stayed", len(h.planDenies))
	}
	h.recordPlan(nil)()
}
