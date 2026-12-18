package adapter

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

const agyHelp = "Usage of agy:\n  --add-dir  Add a directory\n  --mode  Set the agent execution mode\n" +
	"  --no-server  Run with an embedded language server\n  --settings  Settings for this session only"

// agyLoginJSON is a login in agy's file form; expiry orders two of them.
func agyLoginJSON(expiry string) string {
	return `{"token":{"access_token":"fake-access-` + expiry + `","refresh_token":"fake-refresh","expiry":"` + expiry + `"},"auth_method":"consumer"}`
}

// fakeAgy answers --version and prints its help on stderr, as agy does.
func fakeAgy(t *testing.T, version, help string) string {
	t.Helper()
	return writeFakeCLI(t, t.TempDir(), "agy", `case "$1" in
--version) echo "`+version+`" ;;
--help) echo "`+help+`" >&2 ;;
esac`)
}

// agyFixture is an agy with a login, a first-run state and the user's own
// settings in a fake home.
func agyFixture(t *testing.T, version, help string) GenericCLI {
	t.Helper()
	g := GenericCLI{
		Profile:    AgyProfile,
		BinaryPath: fakeAgy(t, version, help),
		HelperPath: writeFakeGenericBinary(t, "palinurus-helper", "0.1.3"),
		Home:       canonicalDir(t.TempDir()),
		SearchDirs: []string{t.TempDir()},
		TempDir:    t.TempDir(),
	}
	writeTree(t, filepath.Join(g.Home, agyStateRel), map[string]string{
		agyTokenName:            agyLoginJSON("2026-12-18T10:00:00Z"),
		"cache/onboarding.json": `{"onboardingComplete":true}`,
		"cache/nux_state.json":  `{"dismissed":[73]}`,
		"settings.json": `{"model":"Gemini 4 Hydrogen (High)","trustedWorkspaces":["` + g.Home + `/trusted"],` +
			`"permissions":{"allow":["command(cat)"],"deny":["command(rm -rf *)"]},` +
			`"statusLine":{"type":"command","command":"/Users/x/status.sh","enabled":true}}`,
	})
	return g
}

// agyStartupBehaviour passes the shell check (a /bin/sh -c call) and lets
// `agy usage` end as startup says.
func agyStartupBehaviour(startup string) string {
	return `case "$3" in /bin/sh) echo ` + openCodeCheckMarker + ` ;; *) ` + startup + ` ;; esac`
}

func TestAgyProtectStatus(t *testing.T) {
	fresh, credentials := msgAgyFreshHistory, msgAgyCredentials
	orange := func(reasons ...string) sandbox.Status {
		return sandbox.Status{Level: sandbox.LevelOrange, Reasons: reasons}
	}
	for _, tc := range []struct {
		name, version, help, behaviour string
		internet, noSandboxExec, login bool
		want                           sandbox.Status
	}{
		// The copied login can be read by the session's commands, so a
		// session that works is orange with that plain reason.
		// The copied refresh token is readable by the session's shell, so
		// the user is asked before the start.
		{"verified and passed", "1.6.0", agyHelp, agyStartupBehaviour(`exit 0`), true, false, true,
			sandbox.Status{Level: sandbox.LevelOrange, Reasons: []string{fresh, credentials}, NeedsConfirm: true}},
		{"no login to copy", "1.6.0", agyHelp, agyStartupBehaviour(`exit 0`), true, false, false,
			orange(fresh, msgAgyNoLogin)},
		{"login refused at start", "1.6.0", agyHelp, agyStartupBehaviour(`echo "Error: Please sign in to view account usage." >&2; exit 1`), true, false, true,
			sandbox.Status{Level: sandbox.LevelOrange, Reasons: []string{fresh, msgAgyNoLogin, credentials}, NeedsConfirm: true}},
		{"internet off asks first", "1.6.0", agyHelp, agyStartupBehaviour(`exit 0`), false, false, true,
			sandbox.Status{Level: sandbox.LevelOrange, Reasons: []string{fresh, credentials, msgAgyInternet}, NeedsConfirm: true}},
		{"untested version", "1.7.0", agyHelp, agyStartupBehaviour(`exit 0`), true, false, true,
			sandbox.Status{Level: sandbox.LevelOrange, Reasons: []string{fresh, sandbox.MsgVersionUntested, credentials}, NeedsConfirm: true}},
		{"sandbox-exec missing", "1.6.0", agyHelp, agyStartupBehaviour(`exit 0`), true, true, true, sandbox.Red(msgAgyNoSandboxExec)},
		{"no --no-server", "1.6.0", "Usage of agy:\n  --settings  s\n  --mode  m\n  --add-dir  a", agyStartupBehaviour(`exit 0`), true, false, true,
			sandbox.Red(msgAgyNoFlags)},
		{"no --settings", "1.6.0", "Usage of agy:\n  --no-server  n\n  --mode  m\n  --add-dir  a", agyStartupBehaviour(`exit 0`), true, false, true,
			sandbox.Red(msgAgyNoFlags)},
		{"profile refused", "1.6.0", agyHelp, fakeSandboxRefuse, true, false, true, sandbox.Red(msgAgyCheckFailed)},
		{"check found a hole", "1.6.0", agyHelp, fakeSandboxNone, true, false, true, sandbox.Red(msgAgyCheckFailed)},
		{"agy refuses the session settings", "1.6.0", agyHelp,
			agyStartupBehaviour(`echo 'Error: --settings: unknown setting "x"' >&2; exit 1`), true, false, true, sandbox.Red(msgAgySettings)},
		{"agy does not start in the profile", "1.6.0", agyHelp,
			agyStartupBehaviour(`echo "operation not permitted" >&2; exit 1`), true, false, true, sandbox.Red(msgAgyCheckFailed)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			useFakeSandboxExec(t, t.TempDir(), tc.behaviour)
			if tc.noSandboxExec {
				setSandboxExec(t, filepath.Join(t.TempDir(), "sandbox-exec"))
			}
			t.Setenv("GEMINI_API_KEY", "")
			t.Setenv("GOOGLE_API_KEY", "")
			g := agyFixture(t, tc.version, tc.help)
			if !tc.login {
				if err := os.Remove(filepath.Join(g.Home, agyStateRel, agyTokenName)); err != nil {
					t.Fatal(err)
				}
			}
			project := canonicalDir(t.TempDir())
			plan := protectedPlanWithInternet(t, tc.internet, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})

			got := sandbox.Decide(g.protectAgy(plan, project))

			if got.Level != tc.want.Level || !slices.Equal(got.Reasons, tc.want.Reasons) || got.NeedsConfirm != tc.want.NeedsConfirm {
				t.Fatalf("status = %+v; want %+v", got, tc.want)
			}
		})
	}
}

func TestAgyProtectNamesTheAPIKeysTheSessionCarries(t *testing.T) {
	// Arrange
	useFakeSandboxExec(t, t.TempDir(), agyStartupBehaviour(`exit 0`))
	t.Setenv("GEMINI_API_KEY", "fake-key-value")
	t.Setenv("GOOGLE_API_KEY", "")
	g := agyFixture(t, "1.6.0", agyHelp)
	project := canonicalDir(t.TempDir())
	plan := protectedPlanWithInternet(t, true, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})

	// Act
	got := g.protectAgy(plan, project)

	// Assert
	if !slices.Contains(got.Partial, msgAgyAPIKeys+"GEMINI_API_KEY") {
		t.Fatalf("partial = %q", got.Partial)
	}
	for _, reason := range got.Partial {
		if strings.Contains(reason, "fake-key-value") {
			t.Fatalf("the key value is in a reason: %q", reason)
		}
	}
}

func TestAgyProtectRunsTheChecksUnderTheProfileWithTheSessionHome(t *testing.T) {
	// Arrange
	logDir := t.TempDir()
	useFakeSandboxExec(t, logDir, `echo ${HOME}:${AGY_CLI_FORCE_FILE_TOKEN_STORAGE} >> "`+logDir+`/env"; `+agyStartupBehaviour(`exit 0`))
	g := agyFixture(t, "1.6.0", agyHelp)
	project := canonicalDir(t.TempDir())
	plan := protectedPlanWithInternet(t, true, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})

	// Act
	got := g.protectAgy(plan, project)

	// Assert
	if !got.Applied || got.Failure != "" {
		t.Fatalf("protect = %+v", got)
	}
	args, _ := os.ReadFile(filepath.Join(logDir, "args"))
	wantTail := strings.Join([]string{"-f", filepath.Join(plan.ConfigDir(), agyProfileName), g.BinaryPath, agyNoServerFlag,
		"--mode", agyExecutionMode, "--settings", filepath.Join(plan.MCPDir(), agySettingsName), "usage"}, "\n") + "\n"
	if string(args) != wantTail {
		t.Fatalf("startup args = %q; want %q", args, wantTail)
	}
	env, _ := os.ReadFile(filepath.Join(logDir, "env"))
	if want := agySessionHome(plan) + ":1\n"; !strings.Contains(string(env), want) {
		t.Fatalf("the startup check ran with %q; want %q", env, want)
	}
}

func TestAgyProtectBuildsTheFreshHomeFromTheUsersState(t *testing.T) {
	// Arrange
	useFakeSandboxExec(t, t.TempDir(), agyStartupBehaviour(`exit 0`))
	g := agyFixture(t, "1.6.0", agyHelp)
	realTokens := filepath.Join(g.Home, agyStateRel, agyTokenName)
	realBefore, _ := os.ReadFile(realTokens)
	project := canonicalDir(t.TempDir())
	plan := protectedPlanWithInternet(t, true, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})

	// Act
	g.protectAgy(plan, project)

	// Assert
	state := filepath.Join(agySessionHome(plan), agyStateRel)
	for _, name := range []string{agyTokenName, "cache/onboarding.json", "cache/nux_state.json"} {
		info, err := os.Stat(filepath.Join(state, name))
		if err != nil || info.Mode().Perm() != 0o600 {
			t.Errorf("%s: %v, %v", name, info, err)
		}
	}
	if got, _ := os.ReadFile(filepath.Join(state, agyTokenName)); string(got) != agyLoginJSON("2026-12-18T10:00:00Z") {
		t.Errorf("the copied login differs from the user's")
	}
	if after, _ := os.ReadFile(realTokens); string(after) != string(realBefore) {
		t.Errorf("the user's login file changed")
	}
	if !strings.HasPrefix(agySessionHome(plan), plan.TempDir()+"/") {
		t.Errorf("the home %s is outside the session temp folder", agySessionHome(plan))
	}
	settings, err := os.Stat(filepath.Join(plan.MCPDir(), agySettingsName))
	if err != nil || settings.Mode().Perm() != 0o600 {
		t.Errorf("settings file: %v, %v", settings, err)
	}
}

func TestAgyProfileKeepsTheUsersAgyFilesAndTheKeychainClosed(t *testing.T) {
	// Arrange
	useFakeSandboxExec(t, t.TempDir(), agyStartupBehaviour(`exit 0`))
	g := agyFixture(t, "1.6.0", agyHelp)
	project := canonicalDir(t.TempDir())
	plan := protectedPlanWithInternet(t, true, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})

	// Act
	g.protectAgy(plan, project)

	// Assert
	raw, err := os.ReadFile(filepath.Join(plan.ConfigDir(), agyProfileName))
	if err != nil {
		t.Fatal(err)
	}
	profile := string(raw)
	gemini := mustSBPL(t, filepath.Join(g.Home, ".gemini"))
	hidden := "(deny file-read-data file-write*\n"
	denied := profile[strings.Index(profile, "; always denied"):]
	if !strings.Contains(strings.SplitN(denied, "\n)\n", 2)[0], "(subpath "+gemini+")") || !strings.Contains(denied, hidden) {
		t.Errorf("the user's ~/.gemini is not read- and write-denied:\n%s", denied)
	}
	for _, closed := range []string{"SecurityServer", "securityd", "com.apple.lsd", "pasteboard"} {
		if strings.Contains(profile, closed) {
			t.Errorf("the profile opens %s", closed)
		}
	}
	if !strings.Contains(profile, `(deny network-outbound (remote ip "localhost:*"))`) {
		t.Errorf("loopback is open:\n%s", profile)
	}
	for _, dir := range []string{`\\.agents`, `\\.gemini`, `\\.antigravity-plugin`, `\\.git`} {
		if !strings.Contains(profile, dir) {
			t.Errorf("project folder %s is not write-denied at any depth", dir)
		}
	}
}

// agyPlanWithWriteDenies is protectedPlanWithInternet with write-denied paths.
func agyPlanWithWriteDenies(t *testing.T, writeDenies []string, folders ...sandbox.Folder) *sandbox.Plan {
	t.Helper()
	root := t.TempDir()
	dirs := sandbox.SessionDirs{Root: root, Temp: filepath.Join(root, "t"), Config: filepath.Join(root, "c"), MCP: filepath.Join(root, "m")}
	for _, dir := range []string{dirs.Temp, dirs.Config, dirs.MCP} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	var write []sandbox.OwnedPath
	for _, path := range writeDenies {
		write = append(write, sandbox.OwnedPath{Path: path})
	}
	return sandbox.Build(folders, true, dirs, sandbox.Denies{Full: []string{dirs.Config}, Write: write})
}

func readAgySettingsFile(t *testing.T, plan *sandbox.Plan) agySettings {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(plan.MCPDir(), agySettingsName))
	if err != nil {
		t.Fatal(err)
	}
	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	decoder.DisallowUnknownFields()
	var settings agySettings
	if err := decoder.Decode(&settings); err != nil {
		t.Fatalf("settings do not parse: %v\n%s", err, raw)
	}
	return settings
}

func TestAgySessionSettingsCarryTheRightsAndTheUsersDenies(t *testing.T) {
	// Arrange
	useFakeSandboxExec(t, t.TempDir(), agyStartupBehaviour(`exit 0`))
	g := agyFixture(t, "1.6.0", agyHelp)
	rw, ro, off := canonicalDir(t.TempDir()), canonicalDir(t.TempDir()), filepath.Join(canonicalDir(t.TempDir()), "private")
	inside := filepath.Join(rw, "orders")
	plan := agyPlanWithWriteDenies(t, []string{filepath.Join(g.Home, ".zshrc")},
		sandbox.Folder{Path: rw, Access: sandbox.ReadWrite}, sandbox.Folder{Path: ro, Access: sandbox.ReadOnly},
		sandbox.Folder{Path: inside, Access: sandbox.Off}, sandbox.Folder{Path: off, Access: sandbox.Off})

	// Act
	g.protectAgy(plan, rw)
	settings := readAgySettingsFile(t, plan)

	// Assert
	wantAllow := []string{"write_file(" + rw + ")", "write_file(" + plan.TempDir() + ")", "read_file(" + ro + ")"}
	for _, rule := range wantAllow {
		if !slices.Contains(settings.Permissions.Allow, rule) {
			t.Errorf("allow lacks %s: %q", rule, settings.Permissions.Allow)
		}
	}
	wantDeny := []string{
		"write_file(" + ro + ")", "read_file(" + inside + ")", "write_file(" + inside + ")",
		"read_file(" + off + ")", "write_file(" + off + ")",
		"read_file(" + filepath.Join(g.Home, ".gemini") + ")", "write_file(" + filepath.Join(g.Home, ".gemini") + ")",
		"write_file(" + filepath.Join(g.Home, ".zshrc") + ")",
	}
	for _, mandatory := range plan.MandatoryDenies() {
		wantDeny = append(wantDeny, "read_file("+mandatory+")", "write_file("+mandatory+")")
	}
	for _, rule := range wantDeny {
		if !slices.Contains(settings.Permissions.Deny, rule) {
			t.Errorf("deny lacks %s", rule)
		}
	}
	// The user's own rules are replaced, not merged.
	if slices.Contains(settings.Permissions.Allow, "command(cat)") || slices.Contains(settings.Permissions.Deny, "command(rm -rf *)") {
		t.Errorf("the user's rules leaked in: %+v", settings.Permissions)
	}
	if settings.AgentMode == "auto" || settings.AgentMode != agyExecutionMode || settings.EnableTerminalSandbox ||
		settings.ToolPermission != agyToolPermission {
		t.Errorf("modes: %+v", settings)
	}
	if settings.Model != "Gemini 4 Hydrogen (High)" {
		t.Errorf("the user's model did not carry: %q", settings.Model)
	}
}

func TestAgySessionSettingsTrustOnlyGrantedFoldersTheUserAlreadyTrusts(t *testing.T) {
	// Arrange
	useFakeSandboxExec(t, t.TempDir(), agyStartupBehaviour(`exit 0`))
	g := agyFixture(t, "1.6.0", agyHelp)
	trusted := filepath.Join(g.Home, "trusted", "app")
	other := canonicalDir(t.TempDir())
	if err := os.MkdirAll(trusted, 0o700); err != nil {
		t.Fatal(err)
	}
	plan := protectedPlanWithInternet(t, true,
		sandbox.Folder{Path: canonicalDir(trusted), Access: sandbox.ReadWrite}, sandbox.Folder{Path: other, Access: sandbox.ReadOnly})

	// Act
	g.protectAgy(plan, trusted)
	settings := readAgySettingsFile(t, plan)

	// Assert
	if !slices.Equal(settings.TrustedWorkspaces, []string{canonicalDir(trusted)}) {
		t.Fatalf("trusted = %q", settings.TrustedWorkspaces)
	}
}

func TestAgyRulesLeaveOutPathsTheirSyntaxCannotHold(t *testing.T) {
	for path, want := range map[string]bool{
		"/Users/me/project":       true,
		"/Users/me/상품 사진":         true,
		"/Users/me/a (copy)":      false,
		"/Users/me/*":             false,
		"/Users/me/a?b":           false,
		"/Users/me/[x]":           false,
		`/Users/me/q"uote`:        false,
		`/Users/me/back\slash`:    false,
		"/Users/me/new\nline":     false,
		"relative/path":           false,
		"/Users/me/../other":      false,
		"/Users/me/trailing/":     false,
		"":                        false,
		"/Users/me/ok-with.dots_": true,
	} {
		if got := agyRulePath(path); got != want {
			t.Errorf("agyRulePath(%q) = %v; want %v", path, got, want)
		}
	}
}

func TestAgyReadsTheLoginFromTheFileFirstThenTheKeychain(t *testing.T) {
	// Arrange
	realState := t.TempDir()
	older, newer := agyLoginJSON("2026-12-18T10:00:00Z"), agyLoginJSON("2026-12-18T12:00:00Z")
	keychain := func(login string) string {
		return writeFakeCLI(t, t.TempDir(), "security", `[ "$1 $2 $3 $4 $5" = "find-generic-password -s gemini -a antigravity" ] || exit 44
printf '%s\n' "`+agyKeyringPrefix+base64.StdEncoding.EncodeToString([]byte(login))+`"`)
	}
	oldSecurity := agySecurityPath
	t.Cleanup(func() { agySecurityPath = oldSecurity })
	g := GenericCLI{}
	for _, tc := range []struct {
		name, file, keychain, want string
		useKeychain                bool
	}{
		{"file only", older, "", older, true},
		{"keychain only", "", newer, newer, true},
		{"a valid file wins even when the keychain is newer", older, newer, older, true},
		{"a broken file falls to the keychain", `{"token":"x"}`, newer, newer, true},
		{"keychain skipped for a test home", older, newer, older, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.RemoveAll(filepath.Join(realState, agyTokenName)); err != nil {
				t.Fatal(err)
			}
			if tc.file != "" {
				writeTree(t, realState, map[string]string{agyTokenName: tc.file})
			}
			agySecurityPath = filepath.Join(t.TempDir(), "missing")
			if tc.keychain != "" {
				agySecurityPath = keychain(tc.keychain)
			}

			got, err := g.readAgyLogin(realState, tc.useKeychain)

			if err != nil || string(got) != tc.want {
				t.Fatalf("login = %q, %v; want %q", got, err, tc.want)
			}
		})
	}
}

func TestAgyLoginMissingOrMalformedIsNoLogin(t *testing.T) {
	// Arrange
	realState := t.TempDir()
	oldSecurity := agySecurityPath
	t.Cleanup(func() { agySecurityPath = oldSecurity })
	agySecurityPath = writeFakeCLI(t, t.TempDir(), "security", `echo "go-keyring-base64:bm90IGpzb24="`)
	writeTree(t, realState, map[string]string{agyTokenName: `{"token":"not an object"}`})

	// Act
	_, err := GenericCLI{}.readAgyLogin(realState, true)

	// Assert
	if err != errAgyNoLogin {
		t.Fatalf("err = %v", err)
	}
}

func agyLaunchFixture(t *testing.T) (GenericCLI, *sandbox.Plan, string, string) {
	t.Helper()
	logDir := t.TempDir()
	useFakeSandboxExec(t, logDir, agyStartupBehaviour(`exit 0`))
	t.Setenv("GEMINI_API_KEY", "")
	t.Setenv("GOOGLE_API_KEY", "")
	g := agyFixture(t, "1.6.0", agyHelp)
	project, other := canonicalDir(t.TempDir()), canonicalDir(t.TempDir())
	plan := protectedPlanWithInternet(t, true,
		sandbox.Folder{Path: project, Access: sandbox.ReadWrite}, sandbox.Folder{Path: other, Access: sandbox.ReadOnly})
	if got := g.protectAgy(plan, project); !got.Applied || got.Failure != "" {
		t.Fatalf("protect = %+v", got)
	}
	return g, plan, project, other
}

func TestAgyProtectedLaunchIsWrappedAndNeverAuto(t *testing.T) {
	// Arrange
	g, plan, project, other := agyLaunchFixture(t)
	outside := canonicalDir(t.TempDir())
	settings := filepath.Join(plan.MCPDir(), agySettingsName)
	run := filepath.Join(plan.ConfigDir(), agyRunProfileName)
	agyArgs := []string{agyNoServerFlag, "--mode", agyExecutionMode, "--settings", settings}

	for _, tc := range []struct {
		name, workDir string
		want          []string
	}{
		{"the project", project, slices.Concat([]string{"-f", run, g.BinaryPath}, agyArgs, []string{"--add-dir", other})},
		{"a workspace outside the grants starts in the plan's folder", outside, slices.Concat(
			[]string{"-f", run, "/bin/sh", "-c", `cd -- "$1" && shift && exec "$@"`, "sh", plan.StartDir(), g.BinaryPath},
			agyArgs, []string{"--add-dir", other})},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Act
			spec, err := g.BuildLaunchSpec(LaunchParams{
				Plan: plan, WorkDir: tc.workDir, SessionEnvDir: plan.MCPDir(), MCPEnv: openCodeMCPEnv("/private/tmp/palinurus-abc/ctl"),
			})

			// Assert
			if err != nil {
				t.Fatal(err)
			}
			if spec.Path != sandboxExecPath || !slices.Equal(spec.Args, tc.want) {
				t.Fatalf("launch = %s %q; want %q", spec.Path, spec.Args, tc.want)
			}
			for _, arg := range spec.Args {
				if arg == "auto" || arg == "--dangerously-skip-permissions" || strings.HasPrefix(arg, "--sandbox") {
					t.Fatalf("a forbidden argument: %q", spec.Args)
				}
			}
			for _, want := range []string{
				"HOME=" + agySessionHome(plan), "TMPDIR=" + plan.TempDir(), "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1",
				"AGY_CLI_DISABLE_AUTO_UPDATE=1",
			} {
				if !slices.Contains(spec.Env, want) {
					t.Errorf("env lacks %s: %q", want, spec.Env)
				}
			}
			for _, kv := range slices.Concat(spec.Env, spec.Args) {
				if strings.Contains(kv, "tok-123") || strings.Contains(kv, "ctl-secret") || strings.Contains(kv, "fake-refresh") {
					t.Fatalf("a secret in the launch: %q", kv)
				}
			}
			profile, _ := os.ReadFile(run)
			checked, _ := os.ReadFile(filepath.Join(plan.ConfigDir(), agyProfileName))
			rule := `(allow network-outbound (remote unix-socket (path-literal "/private/tmp/palinurus-abc/ctl")))` + "\n"
			bridge, err := sandbox.SeatbeltBridgeRule(18741, plan.HelperExe())
			if err != nil {
				t.Fatal(err)
			}
			if string(profile) != string(checked)+"; this session's control socket\n"+rule+"; only the helper binary may listen on the bridge port\n"+bridge {
				t.Fatalf("run profile is not the checked one plus the socket:\n%s", profile)
			}
			if !slices.Contains(spec.TempFiles, filepath.Join(plan.MCPDir(), sessionEnvFileName)) || !slices.Contains(spec.TempFiles, run) {
				t.Fatalf("temp files = %v", spec.TempFiles)
			}
		})
	}
}

func TestAgyProtectedLaunchWritesTheMCPEntryIntoTheSessionHomeOnly(t *testing.T) {
	// Arrange
	g, plan, project, _ := agyLaunchFixture(t)
	userConfig := filepath.Join(g.Home, ".gemini", "config", "mcp_config.json")

	// Act
	_, err := g.BuildLaunchSpec(LaunchParams{Plan: plan, WorkDir: project, SessionEnvDir: plan.MCPDir(), MCPEnv: openCodeMCPEnv("")})

	// Assert
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(userConfig); !os.IsNotExist(err) {
		t.Fatalf("the user's MCP config was written: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(agySessionHome(plan), ".gemini", "config", "mcp_config.json"))
	if err != nil {
		t.Fatal(err)
	}
	var config struct {
		MCPServers map[string]struct {
			Command string   `json:"command"`
			Args    []string `json:"args"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal(raw, &config); err != nil {
		t.Fatal(err)
	}
	entry := config.MCPServers[genericServerName]
	if entry.Command != g.HelperPath || !slices.Equal(entry.Args, []string{"mcp"}) || len(config.MCPServers) != 1 {
		t.Fatalf("session MCP config = %s", raw)
	}
}

func TestAgyProtectedSessionsDoNotResume(t *testing.T) {
	// Arrange
	g, plan, project, _ := agyLaunchFixture(t)

	for _, params := range []LaunchParams{{ResumeSessionID: "c-1"}, {Continue: true}} {
		// Act
		params.Plan, params.WorkDir, params.SessionEnvDir, params.MCPEnv = plan, project, plan.MCPDir(), openCodeMCPEnv("")
		_, err := g.BuildLaunchSpec(params)

		// Assert
		if err != errAgyResumeProtected {
			t.Errorf("%+v: err = %v", params, err)
		}
	}
	for _, arg := range []string{"--continue", "-c", "--conversation", "-r", "--resume", "--conversation=x", "--resume=x"} {
		if !isAgyResumeArg(arg) {
			t.Errorf("%s is not seen as a resume", arg)
		}
	}
}

func TestAgyLaunchWithoutAPlanIsUnchanged(t *testing.T) {
	// Arrange
	g := agyFixture(t, "1.6.0", agyHelp)

	// Act
	spec, err := g.BuildLaunchSpec(LaunchParams{Continue: true, MCPEnv: openCodeMCPEnv("")})

	// Assert
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(spec.TempFiles)
	if spec.Path != g.BinaryPath || !slices.Equal(spec.Args, []string{"--continue"}) {
		t.Fatalf("old launch = %s %q", spec.Path, spec.Args)
	}
	if _, err := os.Stat(filepath.Join(g.Home, ".gemini", "config", "mcp_config.json")); err != nil {
		t.Fatalf("an unprotected agy keeps registering with its own config: %v", err)
	}
}

func TestAgyLaunchRefusesWithoutSandboxExec(t *testing.T) {
	// Arrange
	g, plan, project, _ := agyLaunchFixture(t)
	setSandboxExec(t, filepath.Join(t.TempDir(), "missing"))

	// Act
	_, err := g.BuildLaunchSpec(LaunchParams{Plan: plan, WorkDir: project, SessionEnvDir: plan.MCPDir(), MCPEnv: openCodeMCPEnv("")})

	// Assert
	if err == nil {
		t.Fatal("agy started unwrapped")
	}
}

func TestAgyOffFolderOverItsInstallIsRed(t *testing.T) {
	// Arrange
	useFakeSandboxExec(t, t.TempDir(), agyStartupBehaviour(`exit 0`))
	g := agyFixture(t, "1.6.0", agyHelp)
	project := canonicalDir(t.TempDir())
	plan := protectedPlanWithInternet(t, true,
		sandbox.Folder{Path: project, Access: sandbox.ReadWrite},
		sandbox.Folder{Path: canonicalDir(filepath.Dir(g.BinaryPath)), Access: sandbox.Off})

	// Act
	got := g.protectAgy(plan, project)

	// Assert
	if !strings.HasSuffix(got.Failure, msgAgyOffNeeded) {
		t.Fatalf("support = %+v", got)
	}
}

func TestAgyProtectRefusesOddFolderNames(t *testing.T) {
	// Arrange
	useFakeSandboxExec(t, t.TempDir(), agyStartupBehaviour(`exit 0`))
	g := agyFixture(t, "1.6.0", agyHelp)
	project := canonicalDir(t.TempDir())
	odd := filepath.Join(project, "a\tb")
	plan := protectedPlanWithInternet(t, true,
		sandbox.Folder{Path: project, Access: sandbox.ReadWrite}, sandbox.Folder{Path: odd, Access: sandbox.Off})

	// Act
	got := g.protectAgy(plan, project)

	// Assert
	if !strings.HasPrefix(got.Failure, msgOpenCodeOddName) || strings.Contains(got.Failure, project) {
		t.Fatalf("failure = %q", got.Failure)
	}
}

func TestAgyInstallReadsLeaveOutTheFolderHoldingOnlyTheBinary(t *testing.T) {
	// Arrange
	home := canonicalDir(t.TempDir())
	fakeInstall(t, home, ".local/bin/agy")
	binary := filepath.Join(home, ".local", "bin", "agy")

	// Act
	reads := agyInstallReads(binary, "agy", []string{filepath.Join(home, ".local", "bin")})

	// Assert
	if slices.Contains(reads, filepath.Join(home, ".local", "bin")) {
		t.Fatalf("reads = %q", reads)
	}
}

func TestAgyDoesNotAskTheKeychainWhenTheLoginFileIsValid(t *testing.T) {
	// Arrange
	realState, called := t.TempDir(), filepath.Join(t.TempDir(), "called")
	writeTree(t, realState, map[string]string{agyTokenName: agyLoginJSON("2026-12-18T10:00:00Z")})
	oldSecurity := agySecurityPath
	t.Cleanup(func() { agySecurityPath = oldSecurity })
	agySecurityPath = writeFakeCLI(t, t.TempDir(), "security", `echo yes > "`+called+`"; exit 44`)

	// Act
	_, err := GenericCLI{}.readAgyLogin(realState, true)

	// Assert
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(called); !os.IsNotExist(err) {
		t.Fatal("the Keychain was read although the login file was valid")
	}
}

func TestAgyHidesTheOtherAccountsFolders(t *testing.T) {
	// Arrange
	home := canonicalDir(t.TempDir())
	writeTree(t, home, map[string]string{
		".gemini/config/x":                           "x",
		".agy-account-work/.gemini/config/x":         "x",
		".agy-account-empty/readme":                  "x",
		"other-home/.gemini/antigravity-cli/token":   "x",
		"plain/.gemini/settings.json":                "x",
		"project/.gemini/antigravity-cli/not-a-home": "x",
	})

	// Act
	got := agyHiddenDirs(home)

	// Assert
	for _, rel := range []string{".gemini", ".agy-account-work/.gemini", ".agy-account-empty/.gemini", "other-home/.gemini", "project/.gemini"} {
		if !slices.Contains(got, filepath.Join(home, rel)) {
			t.Errorf("%s is not hidden: %q", rel, got)
		}
	}
	if slices.Contains(got, filepath.Join(home, "plain", ".gemini")) {
		t.Errorf("a folder with no agy state is hidden: %q", got)
	}
}

func TestAgyProjectPointersAreTheListedPathsInsideTheFolder(t *testing.T) {
	// Arrange
	project := canonicalDir(t.TempDir())
	outside := canonicalDir(t.TempDir())
	writeTree(t, project, map[string]string{
		".agents/plugins.json": `{"plugins":[{"name":"p","path":"tools/plugin"},{"path":"` + outside + `/away"},{"url":"https://example.com/x"}]}`,
		".agents/skills.json":  `["skills/review", "../escape"]`,
	})
	plan := protectedPlanWithInternet(t, true, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})

	// Act
	got := agyProjectPointers(plan)

	// Assert
	for _, want := range []string{filepath.Join(project, "tools/plugin"), filepath.Join(project, "skills/review")} {
		if !slices.Contains(got, want) {
			t.Errorf("pointers lack %s: %q", want, got)
		}
	}
}

func TestAgyProtectWarnsWhenTheProjectHasHooks(t *testing.T) {
	// Arrange
	useFakeSandboxExec(t, t.TempDir(), agyStartupBehaviour(`exit 0`))
	g := agyFixture(t, "1.6.0", agyHelp)
	project := canonicalDir(t.TempDir())
	writeTree(t, project, map[string]string{".agents/hooks.json": `{}`})
	plan := protectedPlanWithInternet(t, true, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})

	// Act
	got := g.protectAgy(plan, project)

	// Assert
	if !slices.Contains(got.Partial, msgAgyHooks) {
		t.Fatalf("partial = %q", got.Partial)
	}
}

func TestAgyProfileWriteDeniesHooksPathAndPointedFolders(t *testing.T) {
	// Arrange
	useFakeSandboxExec(t, t.TempDir(), agyStartupBehaviour(`exit 0`))
	g := agyFixture(t, "1.6.0", agyHelp)
	project := canonicalDir(t.TempDir())
	writeTree(t, project, map[string]string{
		".git/config":          "[core]\n\thooksPath = .husky\n",
		".agents/plugins.json": `{"path":"tools/plugin"}`,
	})
	plan := protectedPlanWithInternet(t, true, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})

	// Act
	g.protectAgy(plan, project)

	// Assert
	raw, _ := os.ReadFile(filepath.Join(plan.ConfigDir(), agyProfileName))
	for _, dir := range []string{".husky", "tools/plugin"} {
		if !strings.Contains(string(raw), "(subpath "+mustSBPL(t, filepath.Join(project, dir))+")") {
			t.Errorf("%s is not write-denied:\n%s", dir, raw)
		}
	}
}

func TestAgyStartCheckLogsOnlyAFixedCategory(t *testing.T) {
	// Arrange
	err := exec.Command("/bin/sh", "-c", "echo secret-output; exit 3").Run()

	// Act
	got := agyExitCategory(err)

	// Assert
	if strings.Contains(got, "secret") || !strings.Contains(got, "code 3") {
		t.Fatalf("category = %q", got)
	}
}

func TestAgySessionEnvPassesTheUsersGlobalGitConfig(t *testing.T) {
	// Arrange
	home := t.TempDir()
	defaultFile := filepath.Join(home, ".gitconfig")
	fromEnv := filepath.Join(t.TempDir(), "env.gitconfig")
	fromShell := filepath.Join(t.TempDir(), "shell.gitconfig")
	for _, file := range []string{defaultFile, fromEnv, fromShell} {
		if err := os.WriteFile(file, []byte("[user]\n\tname = t\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	project := t.TempDir()
	plan := protectedPlanWithInternet(t, true, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})
	gitconfig := func() string {
		for _, kv := range agySessionEnv(plan, home) {
			if value, ok := strings.CutPrefix(kv, "GIT_CONFIG_GLOBAL="); ok {
				return value
			}
		}
		return ""
	}
	saved := shellEnvironment
	t.Cleanup(func() { shellEnvironment = saved })
	shellEnvironment = func() map[string]string { return nil }
	t.Setenv("GIT_CONFIG_GLOBAL", "")

	// Act and assert: the default, the login shell's, then the helper's own (which wins).
	if got := gitconfig(); got != defaultFile {
		t.Fatalf("default = %q; want %q", got, defaultFile)
	}
	shellEnvironment = func() map[string]string { return map[string]string{"GIT_CONFIG_GLOBAL": fromShell} }
	if got := gitconfig(); got != fromShell {
		t.Fatalf("shell = %q; want %q", got, fromShell)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", fromEnv)
	if got := gitconfig(); got != fromEnv {
		t.Fatalf("env = %q; want %q", got, fromEnv)
	}
	if !slices.Contains(agyGitSettings(home), fromEnv) {
		t.Fatalf("the file is not readable in the profile: %v", agyGitSettings(home))
	}
	// A relative path is not a file git would be given.
	t.Setenv("GIT_CONFIG_GLOBAL", "relative.gitconfig")
	shellEnvironment = func() map[string]string { return nil }
	if got := gitconfig(); got != defaultFile {
		t.Fatalf("relative = %q; want %q", got, defaultFile)
	}
}

func TestAgySettingsLinkedOutOfTheStateFolderIsWriteDenied(t *testing.T) {
	home, dotfiles := canonicalDir(t.TempDir()), canonicalDir(t.TempDir())
	writeTree(t, dotfiles, map[string]string{"agy-settings.json": "{}"})
	state := filepath.Join(home, agyStateRel)
	if err := os.MkdirAll(state, 0o700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dotfiles, "agy-settings.json")
	if err := os.Symlink(target, filepath.Join(state, "settings.json")); err != nil {
		t.Fatal(err)
	}
	hasTarget := func(paths []sandbox.OwnedPath) bool {
		return slices.ContainsFunc(paths, func(p sandbox.OwnedPath) bool { return p.Path == target })
	}
	// The user's own agy: every protected session denies the target.
	if g := (GenericCLI{Profile: AgyProfile, Home: home}); !hasTarget(g.ProtectedPaths()) {
		t.Fatalf("linked settings target is not write-denied: %+v", g.ProtectedPaths())
	}
	// An account's HOME: the same for the account's own settings.
	account := GenericCLI{Profile: AgyProfile, Home: t.TempDir(), AccountHome: home}
	if !hasTarget(account.ProfileEnvPaths()) {
		t.Fatalf("account settings target is not write-denied: %+v", account.ProfileEnvPaths())
	}
	// A settings file inside the folder adds nothing; only the folder's own entry stays.
	plain := canonicalDir(t.TempDir())
	if err := os.MkdirAll(filepath.Join(plain, agyStateRel), 0o700); err != nil {
		t.Fatal(err)
	}
	writeTree(t, filepath.Join(plain, agyStateRel), map[string]string{"settings.json": "{}"})
	if got := agySettingsTargets(filepath.Join(plain, ".gemini"), plain); len(got) != 0 {
		t.Fatalf("targets of a plain file: %+v", got)
	}
}

func TestAgyProtectIsOrangeWhenSettingsAreLinkedOutOfTheStateFolder(t *testing.T) {
	// Arrange
	useFakeSandboxExec(t, t.TempDir(), agyStartupBehaviour(`exit 0`))
	t.Setenv("GEMINI_API_KEY", "")
	t.Setenv("GOOGLE_API_KEY", "")
	g := agyFixture(t, "1.6.0", agyHelp)
	dotfiles := t.TempDir()
	writeTree(t, dotfiles, map[string]string{"agy-settings.json": `{"model":"Gemini 4 Hydrogen (High)"}`})
	settings := filepath.Join(g.Home, agyStateRel, "settings.json")
	if err := os.Remove(settings); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(dotfiles, "agy-settings.json"), settings); err != nil {
		t.Fatal(err)
	}
	project := canonicalDir(t.TempDir())
	plan := protectedPlanWithInternet(t, true, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})

	// Act
	got := g.protectAgy(plan, project)

	// Assert
	if !got.Applied || !slices.Contains(got.Partial, msgCodexLinkedConfig+"settings.json") {
		t.Fatalf("support = %+v", got)
	}
	if status := sandbox.Decide(got); status.Level != sandbox.LevelOrange {
		t.Fatalf("status = %+v", status)
	}
}

func TestAgyProtectNamesNoLinkForAPlainSettingsFile(t *testing.T) {
	// Arrange
	useFakeSandboxExec(t, t.TempDir(), agyStartupBehaviour(`exit 0`))
	g := agyFixture(t, "1.6.0", agyHelp)
	project := canonicalDir(t.TempDir())
	plan := protectedPlanWithInternet(t, true, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})

	// Act
	got := g.protectAgy(plan, project)

	// Assert
	if slices.Contains(got.Partial, msgCodexLinkedConfig+"settings.json") {
		t.Fatalf("partial = %q", got.Partial)
	}
}

func TestAgyGitSettingsLeaveTheGitCredentialsFileOut(t *testing.T) {
	// Arrange
	home := canonicalDir(t.TempDir())
	credentials := filepath.Join(home, ".config", "git", "credentials")

	// Act
	reads := agyGitSettings(home)

	// Assert
	for _, read := range reads {
		if read == credentials || read == filepath.Dir(credentials) {
			t.Fatalf("%s is readable through %s", credentials, read)
		}
	}
	if !slices.Contains(reads, filepath.Join(home, ".config", "git", "config")) {
		t.Fatalf("git config is not readable: %v", reads)
	}
}

func TestOpenCodeGitSettingsLeaveTheGitCredentialsFileOut(t *testing.T) {
	// Arrange
	xdg := canonicalDir(t.TempDir())
	paths := openCodePaths{home: canonicalDir(t.TempDir()), xdgConfig: xdg}

	// Act
	reads := paths.gitSettings()

	// Assert
	if slices.Contains(reads, filepath.Join(xdg, "git")) || slices.Contains(reads, filepath.Join(xdg, "git", "credentials")) {
		t.Fatalf("credentials are readable: %v", reads)
	}
	if !slices.Contains(reads, filepath.Join(xdg, "git", "ignore")) {
		t.Fatalf("git ignore is not readable: %v", reads)
	}
}

func TestAgyLinkedMCPConfigTargetIsWriteDenied(t *testing.T) {
	// Arrange
	home := canonicalDir(t.TempDir())
	dotfiles := canonicalDir(t.TempDir())
	if err := os.MkdirAll(filepath.Join(home, ".gemini", "config"), 0o700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dotfiles, "mcp_config.json")
	writeTree(t, dotfiles, map[string]string{"mcp_config.json": "{}"})
	if err := os.Symlink(target, filepath.Join(home, AgyProfile.ConfigRelPath)); err != nil {
		t.Fatal(err)
	}

	// Act
	targets, linked := agySettingsLinks(filepath.Join(home, ".gemini"), home)

	// Assert
	if !slices.ContainsFunc(targets, func(p sandbox.OwnedPath) bool { return p.Path == target }) || len(linked) == 0 {
		t.Fatalf("targets = %+v, linked = %v", targets, linked)
	}
}
