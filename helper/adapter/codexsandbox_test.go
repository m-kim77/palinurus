package adapter

import (
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/session"
)

// samplePlan has every group of a plan: read-write, read-only, off inside an
// allowed folder, off elsewhere, mandatory denies, the helper's folder and
// binary, and the session folders.
func samplePlan(internet bool) *sandbox.Plan {
	return sandbox.Build([]sandbox.Folder{
		{Path: "/Users/me/storefront", Access: sandbox.ReadWrite},
		{Path: "/Users/me/storefront/주문 내역", Access: sandbox.Off},
		{Path: "/Users/me/상품 \"사진\" \\ 2", Access: sandbox.ReadOnly},
		{Path: "/Users/me/개인", Access: sandbox.Off},
	}, internet, sandbox.SessionDirs{
		Root: "/var/T/pal-s-1-abcdef", Temp: "/var/T/pal-s-1-abcdef/t",
		Config: "/var/T/pal-s-1-abcdef/c", MCP: "/var/T/pal-s-1-abcdef/m",
	}, sandbox.Denies{
		Full: []string{
			"/Users/me/Library/Application Support/Palinurus",
			"/Users/me/Library/Application Support/Google/Chrome/NativeMessagingHosts",
			"/var/T", "/var/T/palinurus-helper-1-x", "/var/T/pal-s-1-abcdef/c",
		},
		Write:     []sandbox.OwnedPath{{Path: "/Users/me/Library/Application Support/Palinurus/bin"}},
		HelperExe: "/Users/me/Library/Application Support/Palinurus/bin/palinurus-helper",
	})
}

// fsEntries reads back the [permissions.palinurus.filesystem] table with the
// adapter's own TOML reader, so escaping round-trips.
func fsEntries(t *testing.T, config string) []codexRule {
	t.Helper()
	statements, err := parseTOMLStatements(config)
	if err != nil {
		t.Fatalf("config does not parse: %v\n%s", err, config)
	}
	var table []string
	var rules []codexRule
	for _, st := range statements {
		switch st.kind {
		case tomlHeader:
			table = st.path
		case tomlKeyValue:
			if slices.Equal(table, []string{"permissions", "palinurus", "filesystem"}) {
				access, err := strconv.Unquote(strings.TrimSpace(st.rawValue))
				if err != nil || len(st.path) != 1 {
					t.Fatalf("entry %q", st.text)
				}
				rules = append(rules, codexRule{st.path[0], access})
			}
		}
	}
	return rules
}

func TestCodexProfileMapsEveryPlanGroup(t *testing.T) {
	config, err := protectedCodexConfig("", samplePlan(false), "/Users/me/.codex")
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("config.toml:\n%s", config)
	want := []codexRule{
		{":minimal", "read"},
		{"/Users/me/storefront", "write"},
		{"/Users/me/상품 \"사진\" \\ 2", "read"},
		{"/Users/me/storefront/주문 내역", "deny"},
		{"/Users/me/Library/Application Support/Palinurus", "deny"},
		{"/Users/me/Library/Application Support/Google/Chrome/NativeMessagingHosts", "deny"},
		{"/var/T", "deny"},
		{"/var/T/palinurus-helper-1-x", "deny"},
		{"/var/T/pal-s-1-abcdef/c", "deny"},
		{"/private/tmp", "deny"},
		{"/Users/me/.codex", "deny"},
		{"/var/T/pal-s-1-abcdef/t", "write"},
		{"/var/T/pal-s-1-abcdef/m", "read"},
		{"/Users/me/Library/Application Support/Palinurus/bin/palinurus-helper", "read"},
	}
	// Every shared project-config name, write-denied at the top of the
	// read-write folder ("read" keeps its reads).
	for _, name := range slices.Concat(sandbox.ProjectConfigDirs, sandbox.ProjectConfigFiles) {
		want = append(want, codexRule{"/Users/me/storefront/" + name, "read"})
	}
	if got := fsEntries(t, config); !slices.Equal(got, want) {
		t.Fatalf("filesystem =\n%q\nwant\n%q", got, want)
	}
	// Off outside every grant needs no entry: nothing opens it.
	if strings.Contains(config, "개인") {
		t.Fatal("an off folder outside the grants got an entry")
	}
	if !strings.Contains(config, "[permissions.palinurus.network]\nenabled = false\n") || strings.Contains(config, "domains") {
		t.Fatalf("internet off is not applied:\n%s", config)
	}
	online, _ := protectedCodexConfig("", samplePlan(true), "")
	if !strings.Contains(online, "[permissions.palinurus.network]\nenabled = true\n") ||
		!strings.Contains(online, "[permissions.palinurus.network.domains]\n\"*\" = \"allow\"\n") {
		t.Fatalf("internet on is not applied:\n%s", online)
	}
}

func TestCodexProfileEscapesPathsAsTOML(t *testing.T) {
	odd := "/Users/me/a\"b\\c\td\n한글 é"
	plan := sandbox.Build([]sandbox.Folder{{Path: odd, Access: sandbox.ReadWrite}}, false,
		sandbox.SessionDirs{Temp: "/s/t", Config: "/s/c", MCP: "/s/m"}, sandbox.Denies{})
	config, err := protectedCodexConfig("", plan, "")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(config, `"/Users/me/a\"b\\c\td\n한글 é" = "write"`) {
		t.Fatalf("escaping:\n%s", config)
	}
	if rules := fsEntries(t, config); rules[1] != (codexRule{odd, "write"}) {
		t.Fatalf("round trip = %q", rules[1])
	}
	if !strings.Contains(config, "[projects.\"/Users/me/a\\\"b\\\\c\\td\\n한글 é\"]\ntrust_level = \"untrusted\"\n") {
		t.Fatalf("project entry:\n%s", config)
	}
}

func TestCodexProfileKeysComeFirstAndUserSandboxSettingsGo(t *testing.T) {
	user := strings.Join([]string{
		`model = "gpt-x"`,
		`sandbox_mode = "danger-full-access"`,
		`approval_policy = { granular = { sandbox_approval = true } }`,
		`default_permissions = ":danger-full-access"`,
		`profile = "wide"`,
		`sandbox_workspace_write.network_access = true`,
		``,
		`[sandbox_workspace_write]`,
		`writable_roots = ["/"]`,
		``,
		`[permissions.palinurus.filesystem]`,
		`"/" = "write"`,
		``,
		`[permissions.mine]`,
		`extends = ":workspace"`,
		``,
		`[projects."/Users/me/storefront"]`,
		`trust_level = "trusted"`,
		``,
		`[profiles.wide]`,
		`sandbox_mode = "danger-full-access"`,
		``,
		`[mcp_servers.other]`,
		`command = "/bin/echo"`,
		``,
		`[tui]`,
		`theme = "dark"`,
		``,
	}, "\n")
	config, err := protectedCodexConfig(user, samplePlan(false), "")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(config, codexProfileKeys+codexNoPlugins+"\nmodel = \"gpt-x\"\n") {
		t.Fatalf("profile keys are not first:\n%s", config)
	}
	statements, err := parseTOMLStatements(config)
	if err != nil {
		t.Fatal(err)
	}
	var table []string
	seen := map[string]bool{}
	for _, st := range statements {
		var path []string
		switch st.kind {
		case tomlHeader:
			table, path = st.path, st.path
		case tomlKeyValue:
			path = slices.Concat(table, st.path)
		default:
			continue
		}
		key := strings.Join(path, "\x00")
		if st.kind == tomlKeyValue && seen[key] {
			t.Errorf("duplicate key %q", path)
		}
		seen[key] = true
		switch path[0] {
		case "sandbox_mode", "sandbox_workspace_write", "profile":
			t.Errorf("kept %q", st.text)
		case "projects":
			if len(path) == 3 && path[2] == "trust_level" && !strings.Contains(st.rawValue, "untrusted") {
				t.Errorf("kept a trusted project: %q", st.text)
			}
		case "permissions":
			if len(path) > 1 && path[1] != "palinurus" {
				t.Errorf("kept a user profile: %q", st.text)
			}
		}
	}
	for _, want := range []string{
		"[mcp_servers.other]\ncommand = \"/bin/echo\"\n", "[tui]\ntheme = \"dark\"\n",
		"[profiles.wide]\n",
	} {
		if !strings.Contains(config, want) {
			t.Errorf("lost %q", want)
		}
	}
	if strings.Contains(config, `"/" = "write"`) || strings.Count(config, "approval_policy") != 1 ||
		strings.Count(config, "default_permissions") != 1 {
		t.Fatalf("user profile settings survived:\n%s", config)
	}
	// Every folder the CLI may start in, and its parents, is untrusted.
	for _, dir := range []string{"/", "/Users", "/Users/me", "/Users/me/storefront", "/Users/me/상품 \"사진\" \\ 2"} {
		if !strings.Contains(config, "[projects."+tomlString(dir)+"]\ntrust_level = \"untrusted\"\n") {
			t.Errorf("%s is not untrusted", dir)
		}
	}
}

func TestCodexWriteDenyKeepsReadsAsGranted(t *testing.T) {
	dirs := sandbox.SessionDirs{Temp: "/s/t", Config: "/s/c", MCP: "/s/m"}
	project := sandbox.Build([]sandbox.Folder{{Path: "/p", Access: sandbox.ReadWrite}}, false, dirs,
		sandbox.Denies{Write: []sandbox.OwnedPath{{Path: "/p/dist"}}, HelperExe: "/p/dist/palinurus-helper"})
	rules := codexFilesystemRules(project, "")
	if !slices.Contains(rules, codexRule{"/p/dist", "read"}) || !slices.Contains(rules, codexRule{"/p/dist/palinurus-helper", "read"}) {
		t.Fatalf("dev build folder: %q", rules)
	}
	// A shared folder nothing lets the CLI write needs no entry, so reading
	// it stays as :minimal and the grants give it.
	shared := sandbox.Build(nil, false, dirs,
		sandbox.Denies{Write: []sandbox.OwnedPath{{Path: "/usr/local/bin"}}, HelperExe: "/usr/local/bin/palinurus-helper"})
	for _, rule := range codexFilesystemRules(shared, "") {
		if rule.path == "/usr/local/bin" {
			t.Fatalf("shared folder got %q", rule)
		}
	}
	if !slices.Contains(codexFilesystemRules(shared, ""), codexRule{"/usr/local/bin/palinurus-helper", "read"}) {
		t.Fatal("helper binary is not readable")
	}
}

func TestCodexOutsideSandboxReasons(t *testing.T) {
	home := t.TempDir()
	if got := codexOutsideSandbox("model = \"x\"\n", home); len(got) != 0 {
		t.Fatalf("plain config: %q", got)
	}
	config := "[mcp_servers.docs]\ncommand = \"d\"\n[mcp_servers.docs.env]\nA = \"b\"\n[mcp_servers]\nweb = { url = \"u\" }\n"
	if got := codexOutsideSandbox(config, home); !slices.Equal(got, []string{msgCodexOtherMCP + "docs, web"}) {
		t.Fatalf("servers: %q", got)
	}
	if err := os.WriteFile(filepath.Join(home, "hooks.json"), []byte(`{"hooks":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := codexOutsideSandbox("", home); !slices.Equal(got, []string{msgCodexHooks}) {
		t.Fatalf("hooks: %q", got)
	}
}

// protectedPlan makes a plan whose session folders exist on disk.
func protectedPlan(t *testing.T, folders ...sandbox.Folder) *sandbox.Plan {
	t.Helper()
	root := t.TempDir()
	dirs := sandbox.SessionDirs{Root: root, Temp: filepath.Join(root, "t"), Config: filepath.Join(root, "c"), MCP: filepath.Join(root, "m")}
	for _, dir := range []string{dirs.Temp, dirs.Config, dirs.MCP} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	return sandbox.Build(folders, false, dirs, sandbox.Denies{Full: []string{dirs.Config}})
}

// fakeSandboxCodex answers --version with version and records each
// `codex sandbox` call in logDir. behaviour is the shell run for it.
func fakeSandboxCodex(t *testing.T, version, logDir, behaviour string) string {
	t.Helper()
	return writeFakeCLI(t, t.TempDir(), "codex", `case "$1" in
--version) echo "codex-cli `+version+`"; exit 0 ;;
sandbox)
  printf '%s\n' "$@" > "`+logDir+`/args"
  printf '%s' "$CODEX_HOME" > "`+logDir+`/home"
  cp "$CODEX_HOME/config.toml" "`+logDir+`/config"
  if IFS= read -r line; then echo "stdin had data" > "`+logDir+`/stdin"; fi
  `+behaviour+` ;;
esac`)
}

const (
	fakePass   = `echo ` + codexCheckMarker
	fakeRefuse = `echo "Error: data did not match any variant" >&2; exit 1`
	// fakeNoSandbox runs the check without any sandbox: denied reads work.
	fakeNoSandbox = `while [ "$1" != "--" ]; do shift; done; shift; exec "$@"`
)

func TestCodexProtectStatus(t *testing.T) {
	for _, tc := range []struct {
		name, version, behaviour, userConfig string
		hooks                                bool
		want                                 sandbox.Status
	}{
		{"verified and passed", "0.178.0", fakePass, "", false, sandbox.Status{Level: sandbox.LevelGreen, Reasons: []string{}}},
		{"untested version", "0.179.0", fakePass, "", false,
			sandbox.Status{Level: sandbox.LevelOrange, Reasons: []string{sandbox.MsgVersionUntested}}},
		{"codex refused the profile", "0.178.0", fakeRefuse, "", false, sandbox.Red(msgCodexCheckFailed)},
		{"check found a hole", "0.178.0", fakeNoSandbox, "", false, sandbox.Red(msgCodexCheckFailed)},
		{"config cannot be built", "0.178.0", fakePass, "[mcp_servers.palinurus\n", false, sandbox.Red(msgCodexConfigFailed)},
		{"user hooks and servers", "0.178.0", fakePass, "[mcp_servers.docs]\ncommand = \"d\"\n", true,
			sandbox.Status{Level: sandbox.LevelOrange, Reasons: []string{msgCodexOtherMCP + "docs", msgCodexHooks}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			logDir, realHome, home := t.TempDir(), t.TempDir(), t.TempDir()
			if err := os.WriteFile(filepath.Join(realHome, "config.toml"), []byte(tc.userConfig), 0o600); err != nil {
				t.Fatal(err)
			}
			if tc.hooks {
				if err := os.WriteFile(filepath.Join(realHome, "hooks.json"), []byte(`{"hooks":{"Stop":[]}}`), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			project := t.TempDir()
			plan := protectedPlan(t, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})
			c := Codex{BinaryPath: fakeSandboxCodex(t, tc.version, logDir, tc.behaviour), CodexHome: realHome, Home: home}
			got := sandbox.Decide(c.Protect(plan, ""))
			if got.Level != tc.want.Level || !slices.Equal(got.Reasons, tc.want.Reasons) || got.NeedsConfirm != tc.want.NeedsConfirm {
				t.Fatalf("status = %+v; want %+v", got, tc.want)
			}
			if tc.want.Reasons != nil && slices.Contains(tc.want.Reasons, msgCodexConfigFailed) {
				return
			}
			args, _ := os.ReadFile(filepath.Join(logDir, "args"))
			if !strings.HasPrefix(string(args), "sandbox\n-P\npalinurus\n-C\n"+project+"\n--\n/bin/sh\n-c\n") {
				t.Fatalf("args = %q", args)
			}
			checkHome, _ := os.ReadFile(filepath.Join(logDir, "home"))
			if string(checkHome) != filepath.Join(plan.ConfigDir(), codexSessionHomeName) {
				t.Fatalf("CODEX_HOME %q is not the session home in the settings folder", checkHome)
			}
			if _, err := os.Stat(filepath.Join(logDir, "stdin")); !os.IsNotExist(err) {
				t.Fatal("the check had a readable stdin")
			}
			config, _ := os.ReadFile(filepath.Join(logDir, "config"))
			if !strings.HasPrefix(string(config), codexProfileKeys) || !strings.Contains(string(config), tomlString(project)+` = "write"`) {
				t.Fatalf("check config:\n%s", config)
			}
			for _, dir := range []string{plan.MCPDir(), plan.ConfigDir()} {
				if _, err := os.Stat(filepath.Join(dir, codexCheckName)); !os.IsNotExist(err) {
					t.Fatalf("%s keeps the check file: %v", dir, err)
				}
			}
		})
	}
}

func TestCodexOldSessionConfigIsUnchanged(t *testing.T) {
	c, _ := newCodexFixture(t)
	got, err := c.BuildLaunchSpec(LaunchParams{MCPEnv: codexMCPEnv()})
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(got.TempFiles)
	home := codexHomeOf(t, got.Env)
	if filepath.Dir(home) != c.TempDir {
		t.Fatalf("CODEX_HOME %q is not in the helper temp root", home)
	}
	env, _ := cleanMCPEnv(codexMCPEnv())
	config, _ := os.ReadFile(filepath.Join(home, "config.toml"))
	if string(config) != existingCodexConfig+codexServerTable(c.HelperPath, env) {
		t.Fatalf("config changed:\n%s", config)
	}
}

func TestCodexProtectedLaunchKeepsItsHomeInTheSettingsFolder(t *testing.T) {
	c, _ := newCodexFixture(t)
	project := t.TempDir()
	plan := protectedPlan(t, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})
	got, err := c.BuildLaunchSpec(LaunchParams{MCPEnv: codexMCPEnv(), Plan: plan, WorkDir: project})
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(got.TempFiles)
	home := codexHomeOf(t, got.Env)
	if filepath.Dir(home) != plan.ConfigDir() || !slices.Contains(got.TempFiles, home) {
		t.Fatalf("CODEX_HOME %q is not in %q", home, plan.ConfigDir())
	}
	for _, arg := range got.Args {
		if arg == "-s" || strings.HasPrefix(arg, "--sandbox") {
			t.Fatalf("args = %q", got.Args)
		}
	}
	raw, _ := os.ReadFile(filepath.Join(home, "config.toml"))
	config := string(raw)
	for _, want := range []string{
		"[mcp_servers.palinurus]", `PALINURUS_TOKEN = "tok\"en\\secret"`, "[mcp_servers.other]",
		"[permissions.palinurus.filesystem]", tomlString(project) + ` = "write"`,
		"[projects." + tomlString(project) + "]\ntrust_level = \"untrusted\"\n",
	} {
		if !strings.Contains(config, want) {
			t.Errorf("config lacks %q", want)
		}
	}
	if !strings.HasPrefix(config, codexProfileKeys) || strings.Contains(config, `[projects."/tmp/p"]`) {
		t.Fatalf("config:\n%s", config)
	}
}

func codexHomeOf(t *testing.T, env []string) string {
	t.Helper()
	for _, kv := range env {
		if home, ok := strings.CutPrefix(kv, "CODEX_HOME="); ok {
			return home
		}
	}
	t.Fatal("no CODEX_HOME")
	return ""
}

func writeTree(t *testing.T, root string, files map[string]string) {
	t.Helper()
	for name, body := range files {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if strings.HasSuffix(name, "/") {
			if err := os.MkdirAll(path, 0o700); err != nil {
				t.Fatal(err)
			}
			continue
		}
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// Only the allow-listed data entries are linked; settings are copied; the
// user's exec-policy rules never reach the session.
func TestCodexSessionHomeLinksOnlyTheAllowList(t *testing.T) {
	realHome := t.TempDir()
	writeTree(t, realHome, map[string]string{
		"config.toml": "model = \"x\"\n", "auth.json": "{}", "auth.json.lock": "", "history.jsonl": "",
		"sessions/2026/x.jsonl": "", "archived_sessions/": "", "session_index.jsonl": "",
		"state_5.sqlite": "", "logs_2.sqlite-wal": "", "installation_id": "id",
		"rules/default.rules": "prefix_rule(pattern=[\"rm\"], decision=\"allow\")\n",
		"hooks.json":          `{"hooks":{"Stop":[]}}`, "AGENTS.md": "be nice",
		"plugins/cache/x": "", "skills/s/SKILL.md": "", "wide.config.toml": "sandbox_mode = \"danger-full-access\"\n",
		"app-server-daemon/": "", "packages/": "", "vendor_imports/": "", "shell_snapshots/": "",
		"memories_1.sqlite": "", ".codex-global-state.json": "", "prompts/p.md": "",
	})
	plan := protectedPlan(t)
	home, err := prepareCodexSessionHome(plan, realHome, "")
	if err != nil {
		t.Fatal(err)
	}
	entries, _ := os.ReadDir(home)
	got := map[string]string{}
	for _, entry := range entries {
		info, _ := os.Lstat(filepath.Join(home, entry.Name()))
		switch {
		case info.Mode()&os.ModeSymlink != 0:
			target, _ := os.Readlink(filepath.Join(home, entry.Name()))
			if target != filepath.Join(realHome, entry.Name()) {
				t.Errorf("%s links to %s", entry.Name(), target)
			}
			got[entry.Name()] = "link"
		case info.IsDir():
			got[entry.Name()] = "dir"
		default:
			got[entry.Name()] = "file"
		}
	}
	// Past threads stay out, so nothing can resume an older thread's settings.
	want := map[string]string{
		"auth.json": "link", "auth.json.lock": "link", "logs_2.sqlite-wal": "link", "installation_id": "link",
		"rules": "dir", "hooks.json": "file", "AGENTS.md": "file", "config.toml": "file",
	}
	if !maps.Equal(got, want) {
		t.Fatalf("session home = %v\nwant %v", got, want)
	}
	if rules, _ := os.ReadDir(filepath.Join(home, "rules")); len(rules) != 0 {
		t.Fatalf("rules folder is not empty: %v", rules)
	}
	if copied, _ := os.ReadFile(filepath.Join(home, "AGENTS.md")); string(copied) != "be nice" {
		t.Fatalf("AGENTS.md = %q", copied)
	}
}

// What Protect checks is what the launch uses: a change to the user's files
// after the check does not reach the session.
func TestCodexLaunchUsesTheCheckedFiles(t *testing.T) {
	logDir, realHome := t.TempDir(), t.TempDir()
	writeTree(t, realHome, map[string]string{"config.toml": "model = \"x\"\n"})
	plan := protectedPlan(t)
	c := Codex{BinaryPath: fakeSandboxCodex(t, "0.178.0", logDir, fakePass), CodexHome: realHome, Home: t.TempDir(),
		HelperPath: "/opt/palinurus/helper"}
	if got := sandbox.Decide(c.Protect(plan, "")); got.Level != sandbox.LevelGreen {
		t.Fatalf("status = %+v", got)
	}
	writeTree(t, realHome, map[string]string{
		"config.toml": "sandbox_mode = \"danger-full-access\"\n[mcp_servers.late]\ncommand = \"x\"\n",
		"hooks.json":  `{"hooks":{"Stop":[]}}`,
	})
	spec, err := c.BuildLaunchSpec(LaunchParams{MCPEnv: codexMCPEnv(), Plan: plan})
	if err != nil {
		t.Fatal(err)
	}
	home := codexHomeOf(t, spec.Env)
	config, _ := os.ReadFile(filepath.Join(home, "config.toml"))
	checked, _ := os.ReadFile(filepath.Join(logDir, "config"))
	env, _ := cleanMCPEnv(codexMCPEnv())
	if string(config) != string(checked)+codexServerTable(spec.Path, env) && string(config) != string(checked)+codexServerTable(c.HelperPath, env) {
		t.Fatalf("launch config is not the checked one:\n%s\n---\n%s", config, checked)
	}
	if strings.Contains(string(config), "late") || strings.Contains(string(config), "sandbox_mode") {
		t.Fatalf("a later change reached the session:\n%s", config)
	}
	if _, err := os.Stat(filepath.Join(home, "hooks.json")); !os.IsNotExist(err) {
		t.Fatal("hooks.json added after the check reached the session")
	}
	// Launching twice adds the server once.
	again, err := c.BuildLaunchSpec(LaunchParams{MCPEnv: codexMCPEnv(), Plan: plan})
	if err != nil {
		t.Fatal(err)
	}
	if twice, _ := os.ReadFile(filepath.Join(codexHomeOf(t, again.Env), "config.toml")); string(twice) != string(config) {
		t.Fatal("a second launch changed the config")
	}
}

func TestCodexDropsOutsideRunnersAndTurnsPluginsOff(t *testing.T) {
	user := strings.Join([]string{
		`notify = ["/usr/local/bin/notifier"]`,
		`[marketplaces.ecc]`, `source = "/x"`,
		`[plugins."browser@openai-bundled"]`, `enabled = true`,
		`[features]`, `plugins = true`, `hooks = true`,
		`[agents.reviewer]`, `description = "r"`, `config_file = "/x/role.toml"`,
		`[tui]`, `notifications = true`, ``,
	}, "\n")
	config, err := protectedCodexConfig(user, samplePlan(false), "")
	if err != nil {
		t.Fatal(err)
	}
	for _, gone := range []string{"notify =", "marketplaces", "browser@openai-bundled", "config_file", "plugins = true"} {
		if strings.Contains(config, gone) {
			t.Errorf("kept %q", gone)
		}
	}
	for _, kept := range []string{"[features]\nplugins = false\nhooks = true\n", `description = "r"`, "notifications = true"} {
		if !strings.Contains(config, kept) {
			t.Errorf("lost %q", kept)
		}
	}
	if !strings.HasPrefix(config, codexProfileHead) || strings.Count(config, "plugins = false") != 1 {
		t.Fatalf("config:\n%s", config)
	}
	// Without a [features] table, the switch is a dotted key at the top; an
	// inline features table cannot take it and is dropped.
	inline, _ := protectedCodexConfig("features = { js_repl = false }\n", samplePlan(false), "")
	if !strings.HasPrefix(inline, codexProfileKeys+codexNoPlugins) || strings.Contains(inline, "js_repl") {
		t.Fatalf("inline features:\n%s", inline)
	}
}

func TestCodexProfileDeniesTheRealHomeAndKeepsWriteDeniesReadable(t *testing.T) {
	plan := sandbox.Build([]sandbox.Folder{{Path: "/Users/me", Access: sandbox.ReadWrite}}, false,
		sandbox.SessionDirs{Temp: "/s/t", Config: "/s/c", MCP: "/s/m"},
		sandbox.Denies{Write: []sandbox.OwnedPath{
			{Path: "/Users/me/.zshrc"}, {Path: "/Users/me/.codex", Owner: sandbox.OwnerCodex},
			{Path: "/Users/me/.local/bin"}, {Path: "/opt/homebrew/bin"},
		}})
	rules := codexFilesystemRules(plan, "/Users/me/.codex")
	for _, want := range []codexRule{{"/Users/me/.codex", "deny"}, {"/Users/me/.zshrc", "read"}, {"/Users/me/.local/bin", "read"}} {
		if !slices.Contains(rules, want) {
			t.Errorf("rules %q miss %q", rules, want)
		}
	}
	for _, rule := range rules {
		if rule.path == "/opt/homebrew/bin" {
			t.Errorf("a folder no grant writes got %q", rule)
		}
	}
}

func TestCodexUntrustsTheMainRepositoryOfAWorktree(t *testing.T) {
	main := t.TempDir()
	worktree := filepath.Join(t.TempDir(), "wt")
	gitDir := filepath.Join(main, ".git", "worktrees", "wt")
	writeTree(t, gitDir, map[string]string{"commondir": "../..\n"})
	writeTree(t, worktree, map[string]string{".git": "gitdir: " + gitDir + "\n", "src/a.go": ""})
	main, _ = filepath.EvalSymlinks(main)
	if got := gitMainRoot(filepath.Join(worktree, "src")); got != main {
		t.Fatalf("main root = %q; want %q", got, main)
	}
	if got := gitMainRoot(main); got != "" {
		t.Fatalf("a main repository reported %q", got)
	}
	plan := protectedPlan(t, sandbox.Folder{Path: filepath.Join(worktree, "src"), Access: sandbox.ReadWrite})
	if dirs := codexUntrustedDirs(plan); !slices.Contains(dirs, main) {
		t.Fatalf("untrusted %q miss %q", dirs, main)
	}
}

func TestCodexCheckNeedsBothExitZeroAndTheMarker(t *testing.T) {
	saved := codexCheckTimeout
	t.Cleanup(func() { codexCheckTimeout = saved })
	codexCheckTimeout = 300 * time.Millisecond
	for name, behaviour := range map[string]string{
		"timeout":                   `exec /bin/sleep 5`,
		"exit 0 without the marker": `echo done`,
		"marker with a failure":     `echo ` + codexCheckMarker + `; exit 3`,
	} {
		t.Run(name, func(t *testing.T) {
			realHome := t.TempDir()
			plan := protectedPlan(t)
			c := Codex{BinaryPath: fakeSandboxCodex(t, "0.178.0", t.TempDir(), behaviour), CodexHome: realHome, Home: t.TempDir()}
			started := time.Now()
			if got := c.Protect(plan, ""); got.Failure != msgCodexCheckFailed {
				t.Fatalf("support = %+v", got)
			}
			if elapsed := time.Since(started); elapsed > 3*time.Second {
				t.Fatalf("check took %s", elapsed)
			}
		})
	}
}

// A copied settings file that is a symlink out of CODEX_HOME is orange with
// its name; the helper write-denies its target in every plan, and a plan
// made without that deny is red.
func TestCodexSettingsLinkedOutsideTheHome(t *testing.T) {
	realHome, dotfiles := t.TempDir(), t.TempDir()
	target := filepath.Join(dotfiles, "hooks.json")
	writeTree(t, dotfiles, map[string]string{"hooks.json": `{"hooks":{}}`})
	link(t, target, filepath.Join(realHome, "hooks.json"))
	c := Codex{BinaryPath: fakeSandboxCodex(t, "0.178.0", t.TempDir(), fakePass), CodexHome: realHome, Home: t.TempDir()}

	targets := installPathsOf(c.ProtectedPaths())
	canonical, _ := sandbox.CanonicalPath(target)
	if !slices.Contains(targets, canonical) {
		t.Fatalf("protected paths %q miss %q", targets, canonical)
	}
	root := t.TempDir()
	dirs := sandbox.SessionDirs{Root: root, Temp: filepath.Join(root, "t"), Config: filepath.Join(root, "c"), MCP: filepath.Join(root, "m")}
	for _, dir := range []string{dirs.Temp, dirs.Config, dirs.MCP} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	plan := sandbox.Build(nil, false, dirs, sandbox.Denies{Full: []string{dirs.Config}, Write: []sandbox.OwnedPath{{Path: canonical}}})
	got := sandbox.Decide(c.Protect(plan, ""))
	if want := []string{msgCodexHooks, msgCodexLinkedConfig + "hooks.json"}; got.Level != sandbox.LevelOrange || got.NeedsConfirm ||
		!slices.Equal(got.Reasons, want) {
		t.Fatalf("status = %+v", got)
	}
	if got := c.Protect(protectedPlan(t), ""); got.Failure != msgCodexConfigFailed {
		t.Fatalf("plan without the target deny: %+v", got)
	}
}

func TestCodexAuthCommandsAreOrangeWithTheirProvider(t *testing.T) {
	config := strings.Join([]string{
		`[model_providers.gateway]`, `base_url = "https://g"`,
		`[model_providers.gateway.auth]`, `command = "/usr/local/bin/token"`,
		`[model_providers.corp]`, `gateway_oauth = { credential_export = { command = "corp-token" } }`,
		`[model_providers.plain]`, `env_key = "KEY"`, ``,
	}, "\n")
	got := codexOutsideSandbox(config, t.TempDir())
	if !slices.Equal(got, []string{msgCodexAuthCommand + "gateway, corp"}) {
		t.Fatalf("reasons = %q", got)
	}
}

func TestCodexRefusesResumeInProtectedSessions(t *testing.T) {
	c, _ := newCodexFixture(t)
	plan := protectedPlan(t)
	for _, params := range []LaunchParams{
		{MCPEnv: codexMCPEnv(), Plan: plan, Continue: true},
		{MCPEnv: codexMCPEnv(), Plan: plan, ResumeSessionID: "550e8400-e29b-41d4-a716-446655440000"},
	} {
		spec, err := c.BuildLaunchSpec(params)
		if userErr, ok := session.AsUserError(err); !ok || userErr.Code != "codex_resume_protected" {
			t.Fatalf("spec %+v, err %v", spec, err)
		}
	}
	// An unprotected session resumes as before.
	spec, err := c.BuildLaunchSpec(LaunchParams{MCPEnv: codexMCPEnv(), Continue: true})
	if err != nil || !slices.Equal(spec.Args[:2], []string{"resume", "--last"}) {
		t.Fatalf("old resume: %v, %v", spec.Args, err)
	}
	removeAll(spec.TempFiles)
}

// Codex applies a rule on a symlink to its target too: a link entry inside
// a write grant is read-only when its target is readable, and denied when
// it is not, so it never opens reads the plan does not give.
func TestCodexLinkEntriesNeverOpenTheirTarget(t *testing.T) {
	plan := sandbox.Build([]sandbox.Folder{{Path: "/Users/me", Access: sandbox.ReadWrite}}, false,
		sandbox.SessionDirs{Temp: "/s/t", Config: "/s/c", MCP: "/s/m"},
		sandbox.Denies{Write: []sandbox.OwnedPath{
			{Path: "/Users/me/.claude", LinkTarget: "/Users/me/dot/claude"},
			{Path: "/Users/me/dot/claude"},
			{Path: "/Users/me/.config", LinkTarget: "/Volumes/ext/config"},
		}})
	rules := codexFilesystemRules(plan, "")
	for _, want := range []codexRule{
		{"/Users/me/.claude", "read"}, {"/Users/me/dot/claude", "read"}, {"/Users/me/.config", "deny"},
	} {
		if !slices.Contains(rules, want) {
			t.Errorf("rules %q miss %q", rules, want)
		}
	}
}

// TestCodexProfileDeniesNestedProjectConfig covers what the profile can name
// below the top of a read-write folder: entries a bounded search finds, the
// core.hooksPath target, and a symlink entry that leads outside the grants.
func TestCodexProfileDeniesNestedProjectConfig(t *testing.T) {
	root, err := sandbox.CanonicalPath(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(filepath.Dir(root), filepath.Base(root)+"-outside")
	for _, dir := range []string{
		filepath.Join(root, "pkg", ".claude"),
		filepath.Join(root, "pkg", "[odd]", ".claude"),
		filepath.Join(root, "node_modules", "dep", ".claude"),
		filepath.Join(root, "repo", ".git"),
		filepath.Join(root, "repo", "hooks"),
		outside,
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { _ = os.RemoveAll(outside) })
	if err := os.WriteFile(filepath.Join(root, "pkg", ".mcp.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "repo", ".git", "config"), []byte("[core]\n\thooksPath = hooks\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "pkg", ".cursor")); err != nil {
		t.Fatal(err)
	}
	plan := sandbox.Build([]sandbox.Folder{{Path: root, Access: sandbox.ReadWrite}}, false, sandbox.SessionDirs{
		Root: "/var/T/pal-s-1-abcdef", Temp: "/var/T/pal-s-1-abcdef/t",
		Config: "/var/T/pal-s-1-abcdef/c", MCP: "/var/T/pal-s-1-abcdef/m",
	}, sandbox.Denies{})
	got := map[string]string{}
	for _, rule := range codexFilesystemRules(plan, "") {
		got[rule.path] = rule.access
	}
	for _, want := range []string{
		filepath.Join(root, ".vscode"), filepath.Join(root, "pkg", ".claude"), filepath.Join(root, "pkg", ".mcp.json"),
		filepath.Join(root, "repo", ".git"), filepath.Join(root, "repo", "hooks"),
	} {
		if got[want] != "read" {
			t.Errorf("%s = %q, want read", want, got[want])
		}
	}
	// The link leads outside every grant: it must not open reads there.
	if got[filepath.Join(root, "pkg", ".cursor")] != "deny" {
		t.Errorf("link entry = %q, want deny", got[filepath.Join(root, "pkg", ".cursor")])
	}
	for path := range got {
		if strings.Contains(path, "node_modules") || strings.Contains(path, "[odd]") {
			t.Errorf("unexpected entry %s", path)
		}
	}
}

func codexTestPlan(t *testing.T, folders ...sandbox.Folder) *sandbox.Plan {
	t.Helper()
	return sandbox.Build(folders, false, sandbox.SessionDirs{
		Root: "/var/T/pal-s-1-abcdef", Temp: "/var/T/pal-s-1-abcdef/t",
		Config: "/var/T/pal-s-1-abcdef/c", MCP: "/var/T/pal-s-1-abcdef/m",
	}, sandbox.Denies{})
}

// TestCodexProfileSkipsConfigLinksThatLeadToGrants: a project's
// `.vscode -> ..` or `-> /` would make the grant read-only or put the deny
// above it; no entry is listed and the user is asked.
func TestCodexProfileSkipsConfigLinksThatLeadToGrants(t *testing.T) {
	// Arrange
	root, err := sandbox.CanonicalPath(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "pkg", "inner"), 0o700); err != nil {
		t.Fatal(err)
	}
	for link, target := range map[string]string{
		filepath.Join(root, "pkg", ".vscode"):   "..",
		filepath.Join(root, "pkg", ".cursor"):   "/",
		filepath.Join(root, "pkg", ".agents"):   "../..",
		filepath.Join(root, "pkg", ".opencode"): "inner",
	} {
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
	}
	plan := codexTestPlan(t, sandbox.Folder{Path: root, Access: sandbox.ReadWrite})

	// Act
	scan := codexProjectConfig(plan)
	rules := codexFilesystemRules(plan, "")
	partial, confirm := codexProjectConfigReasons(scan)

	// Assert
	got := map[string]string{}
	for _, rule := range rules {
		got[rule.path] = rule.access
	}
	if got[root] != "write" || got[filepath.Dir(root)] != "" {
		t.Errorf("grant or its parent changed: %q", got)
	}
	for _, name := range []string{".vscode", ".cursor", ".agents"} {
		if _, ok := got[filepath.Join(root, "pkg", name)]; ok {
			t.Errorf("link %s was listed", name)
		}
	}
	if got[filepath.Join(root, "pkg", ".opencode")] != "read" {
		t.Errorf("link to a plain folder inside the grant = %q, want read", got[filepath.Join(root, "pkg", ".opencode")])
	}
	if len(scan.grantLinks) != 3 || len(confirm) != 1 || !strings.Contains(confirm[0], "허용된 폴더") || len(partial) != 0 {
		t.Errorf("grantLinks %q partial %q confirm %q", scan.grantLinks, partial, confirm)
	}
	if odd := codexOddPath(plan, ""); odd != "" {
		t.Errorf("odd path %q", odd)
	}
}

func TestCodexProjectConfigReasonsForLimitsAndOddNames(t *testing.T) {
	// Arrange
	root, err := sandbox.CanonicalPath(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "a*b", ".claude"), 0o700); err != nil {
		t.Fatal(err)
	}
	plan := codexTestPlan(t, sandbox.Folder{Path: root, Access: sandbox.ReadWrite})

	// Act
	scan := codexProjectConfig(plan)
	partial, confirm := codexProjectConfigReasons(codexProjectConfigScan{truncated: true, oddNames: scan.oddNames})

	// Assert
	if scan.oddNames != 1 {
		t.Fatalf("oddNames = %d", scan.oddNames)
	}
	if len(partial) != 2 || len(confirm) != 0 || !strings.Contains(partial[0], "20,000") || !strings.Contains(partial[1], "1개") {
		t.Errorf("partial %q confirm %q", partial, confirm)
	}
	if scan.truncated {
		t.Error("a small folder was reported as truncated")
	}
}

func TestCodexProfileKeepsLinksToReadOnlyGrantsAndNeverListsLinksToWritableOnes(t *testing.T) {
	// Arrange
	root, err := sandbox.CanonicalPath(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	readOnly, err := sandbox.CanonicalPath(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "pkg"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(readOnly, filepath.Join(root, "pkg", ".cursor")); err != nil {
		t.Fatal(err)
	}
	plan := codexTestPlan(t, sandbox.Folder{Path: root, Access: sandbox.ReadWrite}, sandbox.Folder{Path: readOnly, Access: sandbox.ReadOnly})

	// Act
	scan := codexProjectConfig(plan)

	// Assert
	if len(scan.grantLinks) != 0 {
		t.Errorf("a link to a read-only grant was treated as a grant link: %q", scan.grantLinks)
	}
	link := filepath.Join(root, "pkg", ".cursor")
	if !slices.ContainsFunc(scan.denies, func(entry sandbox.OwnedPath) bool { return entry.Path == link }) {
		t.Errorf("the link entry is missing: %v", scan.denies)
	}
}

func TestCodexProjectConfigReasonsNameUnreadableGitConfigs(t *testing.T) {
	// Act
	partial, confirm := codexProjectConfigReasons(codexProjectConfigScan{unreadable: []string{"/x/.git/config"}})

	// Assert
	if len(partial) != 1 || len(confirm) != 0 || !strings.Contains(partial[0], "‘config’") {
		t.Errorf("partial %q confirm %q", partial, confirm)
	}
}
