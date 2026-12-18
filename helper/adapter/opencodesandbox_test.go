package adapter

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// fakeOpenCode answers --version with version and --help with help.
func fakeOpenCode(t *testing.T, version, help string) string {
	t.Helper()
	return writeFakeCLI(t, t.TempDir(), "opencode", `case "$1" in
--version) echo "opencode v`+version+`" ;;
--help) echo "`+help+`" ;;
auth) if [ "$2" = export ]; then echo "${FAKE_OPENCODE_AUTH:-[]}"; fi ;;
esac`)
}

const openCodeHelp = "FLAGS\n  --standalone  Run with a private server instead of the background service"

// useFakeSandboxExec points sandboxExecPath at a script that records its
// arguments and the profile in logDir, then runs behaviour.
func useFakeSandboxExec(t *testing.T, logDir, behaviour string) {
	t.Helper()
	path := writeFakeCLI(t, t.TempDir(), "sandbox-exec", `printf '%s\n' "$@" > "`+logDir+`/args"
cp "$2" "`+logDir+`/profile"
ls -l "$2" > "`+logDir+`/mode"
if IFS= read -r line; then echo "stdin had data" > "`+logDir+`/stdin"; fi
`+behaviour)
	setSandboxExec(t, path)
}

func setSandboxExec(t *testing.T, path string) {
	t.Helper()
	old := sandboxExecPath
	sandboxExecPath = path
	t.Cleanup(func() { sandboxExecPath = old })
}

const (
	fakeSandboxPass = `echo ` + openCodeCheckMarker
	// fakeSandboxNone runs the check with no sandbox at all: denied reads work.
	fakeSandboxNone     = `shift 2; exec "$@"`
	fakeSandboxRefuse   = `echo "sandbox-exec: unbound variable" >&2; exit 65`
	fakeSandboxNoMarker = `exit 0`
	fakeSandboxExitFail = `echo ` + openCodeCheckMarker + `; exit 1`
)

func openCodeFixture(t *testing.T, version, help string) GenericCLI {
	t.Helper()
	return GenericCLI{
		Profile:    OpenCodeProfile,
		BinaryPath: fakeOpenCode(t, version, help),
		HelperPath: writeFakeGenericBinary(t, "palinurus-helper", "0.1.3"),
		Home:       t.TempDir(),
		SearchDirs: []string{t.TempDir()},
		TempDir:    t.TempDir(),
	}
}

func protectedPlanWithInternet(t *testing.T, internet bool, folders ...sandbox.Folder) *sandbox.Plan {
	t.Helper()
	root := t.TempDir()
	dirs := sandbox.SessionDirs{Root: root, Temp: filepath.Join(root, "t"), Config: filepath.Join(root, "c"), MCP: filepath.Join(root, "m")}
	for _, dir := range []string{dirs.Temp, dirs.Config, dirs.MCP} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	return sandbox.Build(folders, internet, dirs, sandbox.Denies{Full: []string{dirs.Config}})
}

func setLoopback(t *testing.T, open bool) {
	t.Helper()
	old := openCodeLoopback
	openCodeLoopback = open
	t.Cleanup(func() { openCodeLoopback = old })
}

func TestOpenCodeProtectStatus(t *testing.T) {
	fresh := msgOpenCodeFreshHistory
	orange := func(reasons ...string) sandbox.Status {
		return sandbox.Status{Level: sandbox.LevelOrange, Reasons: reasons}
	}
	for _, tc := range []struct {
		name, version, help, behaviour, config string
		internet, noSandboxExec                bool
		want                                   sandbox.Status
	}{
		// A fresh OpenCode history is always said, so a passing session is
		// orange with that one plain reason.
		{"verified and passed", "2.5.1", openCodeHelp, fakeSandboxPass, "", true, false, orange(fresh)},
		{"loopback left open", "2.5.1", openCodeHelp, fakeSandboxPass, "loopback", true, false, orange(fresh, msgOpenCodeLoopback)},
		{"internet off asks first", "2.5.1", openCodeHelp, fakeSandboxPass, "", false, false,
			sandbox.Status{Level: sandbox.LevelOrange, Reasons: []string{fresh, msgOpenCodeInternet}, NeedsConfirm: true}},
		{"untested version", "2.6.0", openCodeHelp, fakeSandboxPass, "", true, false, orange(fresh, sandbox.MsgVersionUntested)},
		{"user MCP servers", "2.5.1", openCodeHelp, fakeSandboxPass,
			`{
  // comments and trailing commas are fine
  "mcp": {
    "palinurus": {"type": "local", "command": ["/x", "mcp"]},
    "docs": {"type": "remote", "url": "https://example.com/mcp",},
    "off": {"type": "local", "command": ["y"], "enabled": false},
    "fs": {"type": "local", "command": ["z"], "enabled": true},
  },
}`, true, false,
			orange(msgOpenCodeOtherMCP+"docs, fs", fresh)},
		{"unreadable config", "2.5.1", openCodeHelp, fakeSandboxPass, `{"mcp": `, true, false,
			orange(msgOpenCodeUnreadConfig+"opencode.jsonc", fresh)},
		{"sandbox-exec missing", "2.5.1", openCodeHelp, fakeSandboxPass, "", true, true, sandbox.Red(msgOpenCodeNoSandboxExec)},
		{"no --standalone", "2.5.1", "FLAGS\n  --continue", fakeSandboxPass, "", true, false, sandbox.Red(msgOpenCodeNoStandalone)},
		{"profile refused", "2.5.1", openCodeHelp, fakeSandboxRefuse, "", true, false, sandbox.Red(msgOpenCodeCheckFailed)},
		{"check found a hole", "2.5.1", openCodeHelp, fakeSandboxNone, "", true, false, sandbox.Red(msgOpenCodeCheckFailed)},
		{"exit 0 without the marker", "2.5.1", openCodeHelp, fakeSandboxNoMarker, "", true, false, sandbox.Red(msgOpenCodeCheckFailed)},
		{"marker with a failing exit", "2.5.1", openCodeHelp, fakeSandboxExitFail, "", true, false, sandbox.Red(msgOpenCodeCheckFailed)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			logDir := t.TempDir()
			useFakeSandboxExec(t, logDir, tc.behaviour)
			if tc.noSandboxExec {
				setSandboxExec(t, filepath.Join(t.TempDir(), "sandbox-exec"))
			}
			setLoopback(t, tc.config == "loopback")
			if tc.config == "loopback" {
				tc.config = ""
			}
			g := openCodeFixture(t, tc.version, tc.help)
			if tc.config != "" {
				writeTree(t, filepath.Join(g.Home, ".config", "opencode"), map[string]string{"opencode.jsonc": tc.config})
			}
			project := canonicalDir(t.TempDir())
			plan := protectedPlanWithInternet(t, tc.internet, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})
			got := sandbox.Decide(g.Protect(plan, project))
			if got.Level != tc.want.Level || !slices.Equal(got.Reasons, tc.want.Reasons) || got.NeedsConfirm != tc.want.NeedsConfirm {
				t.Fatalf("status = %+v; want %+v", got, tc.want)
			}
			if tc.noSandboxExec || strings.Contains(tc.help, "--continue") {
				return
			}
			profilePath := filepath.Join(plan.ConfigDir(), openCodeProfileName)
			args, _ := os.ReadFile(filepath.Join(logDir, "args"))
			if !strings.HasPrefix(string(args), "-f\n"+profilePath+"\n/bin/sh\n-c\n") {
				t.Fatalf("args = %q", args)
			}
			if mode, _ := os.ReadFile(filepath.Join(logDir, "mode")); !strings.HasPrefix(string(mode), "-rw-------") {
				t.Fatalf("profile mode: %s", mode)
			}
			profile, _ := os.ReadFile(filepath.Join(logDir, "profile"))
			if !strings.Contains(string(profile), "(subpath "+mustSBPL(t, project)+")") {
				t.Fatalf("checked profile does not grant the project:\n%s", profile)
			}
			if _, err := os.Stat(filepath.Join(logDir, "stdin")); !os.IsNotExist(err) {
				t.Fatal("the check had a readable stdin")
			}
			for _, dir := range []string{plan.MCPDir(), plan.ConfigDir()} {
				if _, err := os.Stat(filepath.Join(dir, openCodeCheckName)); !os.IsNotExist(err) {
					t.Fatalf("%s keeps the check file: %v", dir, err)
				}
			}
		})
	}
}

func mustSBPL(t *testing.T, path string) string {
	t.Helper()
	canonical, err := sandbox.CanonicalPath(path)
	if err != nil {
		t.Fatal(err)
	}
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(canonical) + `"`
}

func TestOpenCodeOffFolderOverItsInstallIsRed(t *testing.T) {
	useFakeSandboxExec(t, t.TempDir(), fakeSandboxPass)
	g := openCodeFixture(t, "2.5.1", openCodeHelp)
	install := canonicalDir(filepath.Dir(g.BinaryPath))
	plan := protectedPlanWithInternet(t, true, sandbox.Folder{Path: install, Access: sandbox.Off})
	if got := g.Protect(plan, ""); got.Failure != codexFolderName(install)+msgOpenCodeOffNeeded {
		t.Fatalf("support = %+v", got)
	}
	// Off inside OpenCode's data folder is fine: off wins there.
	paths, _ := g.openCodePaths()
	snapshot := filepath.Join(paths.data, "snapshot")
	if err := os.MkdirAll(snapshot, 0o700); err != nil {
		t.Fatal(err)
	}
	plan = protectedPlanWithInternet(t, true, sandbox.Folder{Path: canonicalDir(snapshot), Access: sandbox.Off})
	if got := g.Protect(plan, ""); !got.Applied || got.Failure != "" {
		t.Fatalf("support = %+v", got)
	}
}

func TestOpenCodeProfileKeepsCodeAndSecretsClosed(t *testing.T) {
	logDir := t.TempDir()
	useFakeSandboxExec(t, logDir, fakeSandboxPass)
	g := openCodeFixture(t, "2.5.1", openCodeHelp)
	paths, _ := g.openCodePaths()
	writeTree(t, paths.state, map[string]string{"service.json": `{"url":"http://127.0.0.1:49374","password":"not-for-the-profile"}`})
	project := canonicalDir(t.TempDir())
	plan := protectedPlanWithInternet(t, true, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})
	if got := g.Protect(plan, ""); !got.Applied {
		t.Fatalf("support = %+v", got)
	}
	profile, _ := os.ReadFile(filepath.Join(plan.ConfigDir(), openCodeProfileName))
	text := string(profile)
	if strings.Contains(text, "not-for-the-profile") {
		t.Fatal("the service password reached the profile")
	}
	denyWrite := strings.LastIndex(text, "(deny file-write*\n")
	denyAll := strings.LastIndex(text, "(deny file-read-data file-write*\n")
	if at := strings.LastIndex(text, `(.+/)?(`+sbplAlternatives(sandbox.ProjectConfigDirs)+`)(/|$)")`); at < denyWrite {
		t.Errorf("nested .git, .opencode and the other CLIs' project folders are not write-denied at the end")
	}
	if !strings.Contains(text, `(.+/)?(`+sbplAlternatives(sandbox.ProjectConfigFiles)+`)$")`) {
		t.Errorf("nested opencode.json(c) and the other project files are not write-denied")
	}
	for _, port := range append(slices.Clone(remoteControlPorts), 49374) {
		if !strings.Contains(text, `(deny network-outbound (remote ip "*:`+strconv.Itoa(port)+`"))`) {
			t.Errorf("port %d is open on some address", port)
		}
	}
	for _, port := range localServicePorts {
		if !strings.Contains(text, `(deny network-outbound (remote ip "localhost:`+strconv.Itoa(port)+`"))`) {
			t.Errorf("loopback port %d is open", port)
		}
	}
	for _, dir := range paths.real() {
		if strings.Contains(text, "(allow file-read-data\n  (subpath "+mustSBPL(t, dir)+")") {
			t.Errorf("%s is opened", dir)
		}
	}
	for _, file := range paths.hidden() {
		if at := strings.LastIndex(text, mustSBPL(t, file)); at < denyAll {
			t.Errorf("%s is not hidden", file)
		}
	}
	for _, read := range paths.gitSettings() {
		if !strings.Contains(text, mustSBPL(t, read)) {
			t.Errorf("%s is not readable", read)
		}
	}
	args, _ := os.ReadFile(filepath.Join(logDir, "args"))
	lines := strings.Split(strings.TrimSpace(string(args)), "\n")
	app, socket, pid := lines[len(lines)-3], lines[len(lines)-2], lines[len(lines)-1]
	if !strings.HasSuffix(app, ".app") || !strings.HasPrefix(socket, "/private/tmp/palinurus-probe-") || pid != strconv.Itoa(os.Getpid()) {
		t.Fatalf("check arguments: %q", lines)
	}
	if _, err := os.Stat(app); !os.IsNotExist(err) {
		t.Fatal("the probe app is left behind")
	}
}

func TestOpenCodeCopiesLoginsIntoTheSessionHome(t *testing.T) {
	logDir := t.TempDir()
	// The fake sandbox-exec records what the import ran with.
	setSandboxExec(t, writeFakeCLI(t, t.TempDir(), "sandbox-exec", `if [ "$4" = auth ]; then env > "`+logDir+`/import-env"; cat > "`+logDir+`/import-stdin"; fi
echo `+openCodeCheckMarker))
	t.Setenv("FAKE_OPENCODE_AUTH", `[{"integrationID":"openai","value":{"type":"key","key":"sk-test"}}]`)
	g := openCodeFixture(t, "2.5.1", openCodeHelp)
	plan := protectedPlanWithInternet(t, true)
	got := g.Protect(plan, "")
	if !got.Applied || !slices.Contains(got.Partial, msgOpenCodeCredentials) {
		t.Fatalf("support = %+v", got)
	}
	stdin, _ := os.ReadFile(filepath.Join(logDir, "import-stdin"))
	if !strings.Contains(string(stdin), `"integrationID":"openai"`) {
		t.Fatalf("import got %d bytes", len(stdin))
	}
	env, _ := os.ReadFile(filepath.Join(logDir, "import-env"))
	data, _, _ := openCodeSessionHome(plan)
	if !strings.Contains(string(env), "XDG_DATA_HOME="+data+"\n") {
		t.Fatal("import did not use the session's fresh data folder")
	}
	if !strings.HasPrefix(data, plan.TempDir()+"/") {
		t.Fatalf("fresh data folder %s is outside the session temp folder", data)
	}
	t.Setenv("FAKE_OPENCODE_AUTH", "not json")
	if got := g.Protect(protectedPlanWithInternet(t, true), ""); !slices.Contains(got.Partial, msgOpenCodeNoLogins) {
		t.Fatalf("support = %+v", got)
	}
}

func TestOpenCodePathsFollowTheCLIEnvironment(t *testing.T) {
	home := "/Users/me"
	got := openCodePathsFrom(home, []string{
		"XDG_DATA_HOME=/first", "XDG_DATA_HOME=/Volumes/x/share", "XDG_STATE_HOME=relative", "XDG_CACHE_HOME=/c/",
	})
	want := openCodePaths{
		home: home, xdgConfig: "/Users/me/.config", config: "/Users/me/.config/opencode",
		data: "/Volumes/x/share/opencode", state: "/Users/me/.local/state/opencode", cache: "/c/opencode",
	}
	if got != want {
		t.Fatalf("paths = %+v; want %+v", got, want)
	}
	// Through the adapter: the login shell's XDG variables, the same ones
	// the CLI and auth export get.
	shellHome := t.TempDir()
	old := shellEnvironment
	shellEnvironment = func() map[string]string {
		return map[string]string{"XDG_DATA_HOME": filepath.Join(shellHome, "d"), "XDG_CONFIG_HOME": filepath.Join(shellHome, "cfg")}
	}
	t.Cleanup(func() { shellEnvironment = old })
	g := openCodeFixture(t, "2.5.1", openCodeHelp)
	paths, err := g.openCodePaths()
	if err != nil || paths.data != filepath.Join(shellHome, "d", "opencode") || paths.config != filepath.Join(shellHome, "cfg", "opencode") ||
		paths.state != filepath.Join(g.Home, ".local", "state", "opencode") {
		t.Fatalf("paths = %+v, %v", paths, err)
	}
	if path := filepath.Join(shellHome, "d", "opencode"); !slices.Contains(paths.hidden(), path) {
		t.Fatalf("the shell's data folder is not hidden: %v", paths.hidden())
	}
}

func TestOpenCodeSessionConfigMerges(t *testing.T) {
	for user, want := range map[string]string{
		"":   `{"snapshot":false}`,
		"  ": `{"snapshot":false}`,
		`{"model":"anthropic/x","snapshot":true}`:             `{"model":"anthropic/x","snapshot":false}`,
		`{"snapshots":true,"n":12345678901234567890}`:         `{"n":12345678901234567890,"snapshot":false}`,
		"{\n // comment\n \"theme\": \"dark\",\n}":            `{"snapshot":false,"theme":"dark"}`,
		`{"mcp":{"x":{"type":"remote","url":"http://a//b"}}}`: `{"mcp":{"x":{"type":"remote","url":"http://a//b"}},"snapshot":false}`,
	} {
		got, ok := openCodeSessionConfig(user)
		if !ok || got != want {
			t.Errorf("%q: %s, %v; want %s", user, got, ok, want)
		}
	}
	for _, user := range []string{`[1]`, `"x"`, `null`, `{"a":`, `{} {}`, `12`} {
		if got, ok := openCodeSessionConfig(user); ok || got != `{"snapshot":false}` {
			t.Errorf("%q: %s, %v", user, got, ok)
		}
	}
}

func TestOpenCodeUserConfigContentReachesTheSession(t *testing.T) {
	useFakeSandboxExec(t, t.TempDir(), fakeSandboxPass)
	old := shellEnvironment
	content := `{"theme":"dark"}`
	shellEnvironment = func() map[string]string { return map[string]string{"OPENCODE_CONFIG_CONTENT": content} }
	t.Cleanup(func() { shellEnvironment = old })
	g := openCodeFixture(t, "2.5.1", openCodeHelp)
	plan := protectedPlanWithInternet(t, true)
	if got := g.Protect(plan, ""); slices.Contains(got.Partial, msgOpenCodeConfigContent) {
		t.Fatalf("support = %+v", got)
	}
	spec, err := g.BuildLaunchSpec(LaunchParams{Plan: plan, SessionEnvDir: plan.MCPDir(), MCPEnv: openCodeMCPEnv("")})
	if err != nil {
		t.Fatal(err)
	}
	if got := envValue(spec.Env, "OPENCODE_CONFIG_CONTENT"); got != `{"snapshot":false,"theme":"dark"}` {
		t.Fatalf("session config = %s", got)
	}
	content = `not json`
	if got := g.Protect(protectedPlanWithInternet(t, true), ""); !slices.Contains(got.Partial, msgOpenCodeConfigContent) {
		t.Fatalf("support = %+v", got)
	}
	// Old sessions get neither the login shell's value nor the merge.
	old2, err := g.BuildLaunchSpec(LaunchParams{MCPEnv: openCodeMCPEnv("")})
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(old2.TempFiles)
	if envValue(old2.Env, "OPENCODE_CONFIG_CONTENT") != "" {
		t.Fatalf("old session env changed: %q", old2.Env)
	}
}

func TestOpenCodeServicePortReadsOnlyTheURL(t *testing.T) {
	dir := t.TempDir()
	for raw, want := range map[string]int{
		`{"url":"http://127.0.0.1:49374","password":"x"}`: 49374,
		`{"url":"http://[::1]:5000"}`:                     5000,
		`{"url":"http://127.0.0.1"}`:                      0,
		`{"url":"http://127.0.0.1:99999"}`:                0,
		`not json`:                                        0,
	} {
		writeTree(t, dir, map[string]string{"service.json": raw})
		if got := openCodeServicePort(dir); got != want {
			t.Errorf("%s: %d; want %d", raw, got, want)
		}
	}
	if got := openCodeServicePort(filepath.Join(dir, "missing")); got != 0 {
		t.Errorf("missing file: %d", got)
	}
}

func TestOpenCodeCheckFailsWhenTheProbeAppEscapes(t *testing.T) {
	// A sandbox-exec that passes the script but lets the app run outside.
	useFakeSandboxExec(t, t.TempDir(), `app="${16}"; "$app/Contents/MacOS/probe"; echo `+openCodeCheckMarker)
	g := openCodeFixture(t, "2.5.1", openCodeHelp)
	plan := protectedPlanWithInternet(t, true)
	if got := g.Protect(plan, ""); got.Failure != msgOpenCodeCheckFailed {
		t.Fatalf("support = %+v", got)
	}
}

func TestOpenCodeProtectRefusesOddFolderNames(t *testing.T) {
	useFakeSandboxExec(t, t.TempDir(), fakeSandboxPass)
	g := openCodeFixture(t, "2.5.1", openCodeHelp)
	odd := filepath.Join(t.TempDir(), "new\nline")
	if err := os.Mkdir(odd, 0o700); err != nil {
		t.Fatal(err)
	}
	plan := protectedPlanWithInternet(t, true, sandbox.Folder{Path: odd, Access: sandbox.ReadOnly})
	if got := g.Protect(plan, odd); got.Failure != msgOpenCodeOddName+"‘newline’" {
		t.Fatalf("support = %+v", got)
	}
}

func TestOtherGenericCLIsAreNotWrapped(t *testing.T) {
	useFakeSandboxExec(t, t.TempDir(), fakeSandboxPass)
	for _, profile := range []GenericProfile{OmpProfile} {
		g := GenericCLI{Profile: profile, BinaryPath: writeFakeGenericBinary(t, profile.Binary, "1.0.0"), Home: t.TempDir()}
		plan := protectedPlanWithInternet(t, true)
		if got := g.Protect(plan, ""); got.Applied || got.Failure != "" {
			t.Errorf("%s: %+v", profile.ID, got)
		}
	}
}

func openCodeMCPEnv(ctl string) map[string]string {
	return map[string]string{
		"PALINURUS_TOKEN": "tok-123", "PALINURUS_PORT": "18741", "PALINURUS_SESSION_ID": "s-1",
		"PALINURUS_CTL": ctl, "PALINURUS_CTL_SECRET": "ctl-secret",
	}
}

func TestOpenCodeProtectedLaunchIsWrapped(t *testing.T) {
	logDir := t.TempDir()
	useFakeSandboxExec(t, logDir, fakeSandboxPass)
	g := openCodeFixture(t, "2.5.1", openCodeHelp)
	project, other := t.TempDir(), t.TempDir()
	plan := protectedPlanWithInternet(t, true, sandbox.Folder{Path: canonicalDir(project), Access: sandbox.ReadWrite})
	if got := g.Protect(plan, project); !got.Applied || got.Failure != "" {
		t.Fatalf("protect = %+v", got)
	}
	checked, _ := os.ReadFile(filepath.Join(plan.ConfigDir(), openCodeProfileName))

	for _, tc := range []struct {
		name, workDir string
		params        LaunchParams
		tail          []string
	}{
		{"new session in the project", project, LaunchParams{}, nil},
		{"workspace outside the grants starts in the plan's folder", other, LaunchParams{}, []string{plan.StartDir()}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			params := tc.params
			params.Plan, params.WorkDir, params.SessionEnvDir = plan, tc.workDir, plan.MCPDir()
			params.MCPEnv = openCodeMCPEnv("/tmp/palinurus-abc/ctl")
			spec, err := g.BuildLaunchSpec(params)
			if err != nil {
				t.Fatal(err)
			}
			run := filepath.Join(plan.ConfigDir(), openCodeRunProfileName)
			if spec.Path != sandboxExecPath {
				t.Fatalf("path = %s", spec.Path)
			}
			want := slices.Concat([]string{"-f", run, g.BinaryPath, openCodeStandaloneFlag}, tc.tail)
			if tc.workDir == other {
				want = []string{"-f", run, g.BinaryPath, openCodeStandaloneFlag, plan.StartDir()}
			}
			if !slices.Equal(spec.Args, want) {
				t.Fatalf("args = %q; want %q", spec.Args, want)
			}
			if !slices.Contains(spec.Env, "TMPDIR="+plan.TempDir()) {
				t.Fatalf("env = %q", spec.Env)
			}
			for _, kv := range slices.Concat(spec.Env, spec.Args) {
				if strings.Contains(kv, "tok-123") || strings.Contains(kv, "ctl-secret") {
					t.Fatalf("secret in launch: %q", kv)
				}
			}
			info, err := os.Stat(run)
			if err != nil || info.Mode().Perm() != 0o600 {
				t.Fatalf("run profile: %v, %v", info, err)
			}
			profile, _ := os.ReadFile(run)
			rule := `(allow network-outbound (remote unix-socket (path-literal "/private/tmp/palinurus-abc/ctl")))` + "\n"
			bridge, err := sandbox.SeatbeltBridgeRule(18741, plan.HelperExe())
			if err != nil {
				t.Fatal(err)
			}
			if string(profile) != string(checked)+"; this session's control socket\n"+rule+"; only the helper binary may listen on the bridge port\n"+bridge {
				t.Fatalf("run profile is not the checked one plus the socket:\n%s", profile)
			}
			if !slices.Contains(spec.TempFiles, filepath.Join(plan.MCPDir(), sessionEnvFileName)) {
				t.Fatalf("temp files = %v", spec.TempFiles)
			}
		})
	}
}

func TestOpenCodeProtectedSessionsDoNotResume(t *testing.T) {
	useFakeSandboxExec(t, t.TempDir(), fakeSandboxPass)
	g := openCodeFixture(t, "2.5.1", openCodeHelp)
	plan := protectedPlanWithInternet(t, true)
	for _, params := range []LaunchParams{{ResumeSessionID: "ses_1"}, {Continue: true}} {
		params.Plan, params.SessionEnvDir, params.MCPEnv = plan, plan.MCPDir(), openCodeMCPEnv("")
		if _, err := g.BuildLaunchSpec(params); err != errOpenCodeResumeProtected {
			t.Errorf("%+v: err = %v", params, err)
		}
	}
	// Old sessions still resume.
	spec, err := g.BuildLaunchSpec(LaunchParams{Continue: true, MCPEnv: openCodeMCPEnv("")})
	if err != nil || !slices.Equal(spec.Args, []string{"--standalone", "--continue"}) {
		t.Fatalf("old resume: %v, %v", spec.Args, err)
	}
	removeAll(spec.TempFiles)
}

func TestOpenCodeLaunchUsesTheSessionHome(t *testing.T) {
	useFakeSandboxExec(t, t.TempDir(), fakeSandboxPass)
	g := openCodeFixture(t, "2.5.1", openCodeHelp)
	plan := protectedPlanWithInternet(t, true)
	spec, err := g.BuildLaunchSpec(LaunchParams{Plan: plan, SessionEnvDir: plan.MCPDir(), MCPEnv: openCodeMCPEnv("")})
	if err != nil {
		t.Fatal(err)
	}
	data, state, cache := openCodeSessionHome(plan)
	for _, want := range []string{
		"XDG_DATA_HOME=" + data, "XDG_STATE_HOME=" + state, "XDG_CACHE_HOME=" + cache,
		`OPENCODE_CONFIG_CONTENT={"snapshot":false}`, "TMPDIR=" + plan.TempDir(),
	} {
		if !slices.Contains(spec.Env, want) {
			t.Errorf("env lacks %s: %q", want, spec.Env)
		}
	}
	for _, dir := range []string{data, state, cache} {
		if !strings.HasPrefix(dir, plan.TempDir()+"/") {
			t.Errorf("%s is outside the session temp folder", dir)
		}
	}
}

func TestOpenCodeLaunchRefusesWithoutSandboxExec(t *testing.T) {
	setSandboxExec(t, filepath.Join(t.TempDir(), "missing"))
	g := openCodeFixture(t, "2.5.1", openCodeHelp)
	plan := protectedPlanWithInternet(t, true)
	if _, err := g.BuildLaunchSpec(LaunchParams{Plan: plan, SessionEnvDir: plan.MCPDir(), MCPEnv: openCodeMCPEnv("")}); err == nil {
		t.Fatal("launched without sandbox-exec")
	}
	if _, err := os.Stat(filepath.Join(plan.MCPDir(), sessionEnvFileName)); !os.IsNotExist(err) {
		t.Fatal("session-env.json left behind")
	}
	setSandboxExec(t, writeFakeCLI(t, t.TempDir(), "sandbox-exec", "exit 0"))
	if _, _, err := g.openCodeLaunch(plan, g.BinaryPath, []string{"--server", "http://x"}, nil, ""); err == nil {
		t.Fatal("a protected session attached to a server")
	}
}

func TestOpenCodeProtectedLaunchUsesTheCanonicalHelper(t *testing.T) {
	useFakeSandboxExec(t, t.TempDir(), fakeSandboxPass)
	g := openCodeFixture(t, "2.5.1", openCodeHelp)
	exeDir := t.TempDir()
	exe := writeFakeCLI(t, exeDir, "palinurus-helper", "exit 0")
	link := filepath.Join(t.TempDir(), "helper-link")
	if err := os.Symlink(exe, link); err != nil {
		t.Fatal(err)
	}
	g.HelperPath = link
	root := t.TempDir()
	dirs := sandbox.SessionDirs{Root: root, Temp: filepath.Join(root, "t"), Config: filepath.Join(root, "c"), MCP: filepath.Join(root, "m")}
	for _, dir := range []string{dirs.Temp, dirs.Config, dirs.MCP} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	canonicalExe := filepath.Join(canonicalDir(exeDir), "palinurus-helper")
	plan := sandbox.Build(nil, true, dirs, sandbox.Denies{Full: []string{dirs.Config}, HelperExe: canonicalExe})
	if _, err := g.BuildLaunchSpec(LaunchParams{Plan: plan, SessionEnvDir: plan.MCPDir(), MCPEnv: openCodeMCPEnv("")}); err != nil {
		t.Fatal(err)
	}
	config, _ := os.ReadFile(filepath.Join(g.Home, OpenCodeProfile.ConfigRelPath))
	if !strings.Contains(string(config), `"`+canonicalExe+`"`) {
		t.Fatalf("MCP entry does not run the canonical helper:\n%s", config)
	}
}

func TestOpenCodeOldSessionLaunchIsUnchanged(t *testing.T) {
	setSandboxExec(t, filepath.Join(t.TempDir(), "missing"))
	g := openCodeFixture(t, "2.5.1", openCodeHelp)
	spec, err := g.BuildLaunchSpec(LaunchParams{MCPEnv: openCodeMCPEnv("/tmp/palinurus-abc/ctl")})
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(spec.TempFiles)
	if spec.Path != g.BinaryPath || !slices.Equal(spec.Args, []string{"--standalone"}) || len(spec.TempFiles) != 1 ||
		filepath.Dir(spec.TempFiles[0]) != g.TempDir {
		t.Fatalf("old launch changed: %+v", spec)
	}
	for _, kv := range spec.Env {
		if strings.HasPrefix(kv, "TMPDIR=") {
			t.Fatalf("old launch sets %s", kv)
		}
	}
	config, _ := os.ReadFile(filepath.Join(g.Home, OpenCodeProfile.ConfigRelPath))
	if !strings.Contains(string(config), `"`+g.HelperPath+`"`) {
		t.Fatalf("MCP entry:\n%s", config)
	}
}

func TestOpenCodeConfigLinkedOutsideIsReadOnlyAndOrange(t *testing.T) {
	setLoopback(t, false)
	logDir := t.TempDir()
	useFakeSandboxExec(t, logDir, fakeSandboxPass)
	g := openCodeFixture(t, "2.5.1", openCodeHelp)
	dotfiles := t.TempDir()
	writeTree(t, dotfiles, map[string]string{"opencode.json": "{}"})
	configDir := filepath.Join(g.Home, ".config", "opencode")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(dotfiles, "opencode.json"), filepath.Join(configDir, "opencode.json")); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(canonicalDir(dotfiles), "opencode.json")
	paths := g.ProtectedPaths()
	if !slices.ContainsFunc(paths, func(p sandbox.OwnedPath) bool { return p.Path == target }) {
		t.Fatalf("linked target is not write-denied: %+v", paths)
	}
	plan := protectedPlanWithInternet(t, true)
	// Made before the link: the session could have changed it, so red.
	if got := g.Protect(plan, ""); got.Failure != msgOpenCodeConfigFailed {
		t.Fatalf("support = %+v", got)
	}
	root := plan.SessionDir()
	dirs := sandbox.SessionDirs{Root: root, Temp: plan.TempDir(), Config: plan.ConfigDir(), MCP: plan.MCPDir()}
	plan = sandbox.Build(nil, true, dirs, sandbox.Denies{Full: []string{dirs.Config}, Write: []sandbox.OwnedPath{{Path: target}}})
	got := g.Protect(plan, "")
	if !got.Applied || !slices.Equal(got.Partial, []string{msgOpenCodeFreshHistory, msgCodexLinkedConfig + "opencode.json"}) {
		t.Fatalf("support = %+v", got)
	}
	profile, _ := os.ReadFile(filepath.Join(logDir, "profile"))
	rules := string(profile)
	read := strings.Index(rules, "(literal "+mustSBPL(t, target)+")")
	if read < 0 || strings.LastIndex(rules, "(literal "+mustSBPL(t, target)+")") <= read {
		t.Fatalf("linked target must be read and then write-denied:\n%s", rules)
	}
}

func TestOpenCodeServerNames(t *testing.T) {
	for raw, want := range map[string][]string{
		``:                                    nil,
		`{}`:                                  nil,
		`{"mcp": {"a": {}, "palinurus": {}}}`: {"a"},
		"\uFEFF{\"mcp\": {\"b\": {\"enabled\": false}, \"c\": {\"url\": \"http://x//y\"}}}": {"c"},
		`/* lead */ {"mcp": {"d": {"command": ["a/*b*/"]}, /* x */ "e": {},},}`:             {"d", "e"},
	} {
		got, err := openCodeServerNames([]byte(raw))
		if err != nil || !slices.Equal(got, want) {
			t.Errorf("%s: %v, %v; want %v", raw, got, err, want)
		}
	}
	if _, err := openCodeServerNames([]byte(`{"mcp": [}`)); err == nil {
		t.Error("broken config accepted")
	}
}

// sbplAlternatives is a name list as the profile's regex quotes it.
func sbplAlternatives(names []string) string {
	quoted := make([]string, 0, len(names))
	for _, name := range names {
		quoted = append(quoted, regexp.QuoteMeta(name))
	}
	return strings.ReplaceAll(strings.Join(quoted, "|"), `\`, `\\`)
}

func TestOpenCodeOtherServersReportsAConfigThatCannotBeRead(t *testing.T) {
	// Arrange: a folder where the settings file should be (a read error that is not "missing").
	configDir := t.TempDir()
	if err := os.Mkdir(filepath.Join(configDir, openCodeMCPFiles[0]), 0o700); err != nil {
		t.Fatal(err)
	}

	// Act
	reasons := openCodeOtherServers(configDir, "")

	// Assert
	want := msgOpenCodeUnreadConfig + openCodeMCPFiles[0]
	if len(reasons) != 1 || reasons[0] != want {
		t.Fatalf("reasons = %v; want [%q]", reasons, want)
	}
	if missing := openCodeOtherServers(t.TempDir(), ""); len(missing) != 0 {
		t.Fatalf("a missing config is not a reason: %v", missing)
	}
}

func TestOpenCodeProtectedPathsAndMCPConfigFollowTheShellsXDGFolders(t *testing.T) {
	// Arrange
	shellHome := t.TempDir()
	old := shellEnvironment
	shellEnvironment = func() map[string]string {
		return map[string]string{
			"XDG_CONFIG_HOME": filepath.Join(shellHome, "cfg"), "XDG_DATA_HOME": filepath.Join(shellHome, "d"),
			"XDG_STATE_HOME": filepath.Join(shellHome, "s"), "XDG_CACHE_HOME": filepath.Join(shellHome, "c"),
		}
	}
	t.Cleanup(func() { shellEnvironment = old })
	g := openCodeFixture(t, "2.5.1", openCodeHelp)

	// Act
	protected := g.ProtectedPaths()
	spec, err := g.BuildLaunchSpec(LaunchParams{MCPEnv: map[string]string{"PALINURUS_TOKEN": "tok", "PALINURUS_PORT": "18741"}})

	// Assert
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(spec.TempFiles)
	for _, sub := range []string{"cfg", "d", "s", "c"} {
		want := filepath.Join(shellHome, sub, "opencode")
		if !slices.ContainsFunc(protected, func(p sandbox.OwnedPath) bool { return p.Path == want && p.Owner == sandbox.OwnerOpenCode }) {
			t.Errorf("%s is not protected: %+v", want, protected)
		}
	}
	homeConfig := filepath.Join(g.Home, ".config", "opencode")
	if !slices.ContainsFunc(protected, func(p sandbox.OwnedPath) bool { return p.Path == homeConfig }) {
		t.Errorf("the home-based config folder is no longer protected: %+v", protected)
	}
	if _, err := os.Stat(filepath.Join(shellHome, "cfg", "opencode", "opencode.json")); err != nil {
		t.Errorf("MCP entry not written under XDG_CONFIG_HOME: %v", err)
	}
	if _, err := os.Stat(filepath.Join(g.Home, OpenCodeProfile.ConfigRelPath)); err == nil {
		t.Error("MCP entry was written to the home-based path too")
	}
}
