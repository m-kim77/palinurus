package adapter

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/session"
)

func TestValidateEffortPerCLI(t *testing.T) {
	for _, tc := range []struct {
		agent, effort string
		ok            bool
	}{
		{CodexID, "", true}, {CodexID, "minimal", true}, {CodexID, "high", true}, {CodexID, "xhigh", true},
		{CodexID, "max", false}, {CodexID, "none", false}, {CodexID, "HIGH", false}, {CodexID, "high; rm", false},
		{ClaudeID, "max", true}, {ClaudeID, "minimal", false}, {ClaudeID, "none", false},
		{"agy", "none", true}, {"agy", "xhigh", true}, {"agy", "minimal", false},
		{"opencode", "high", false}, {"opencode", "", true}, {"omp", "low", false}, {"unknown", "low", false},
	} {
		err := ValidateEffort(tc.agent, tc.effort)
		if (err == nil) != tc.ok {
			t.Errorf("ValidateEffort(%q, %q) = %v; ok want %v", tc.agent, tc.effort, err, tc.ok)
		}
	}
	err := ValidateEffort(CodexID, "extreme")
	if user, ok := userErrorOf(err); !ok || user != "invalid_effort" {
		t.Fatalf("bad value code = %q", user)
	}
	if user, _ := userErrorOf(ValidateEffort("opencode", "high")); user != "effort_unsupported" {
		t.Fatalf("unsupported code = %q", user)
	}
}

func TestEffortArguments(t *testing.T) {
	c, _ := newCodexFixture(t)
	for _, tc := range []struct {
		name   string
		params LaunchParams
		want   []string
	}{
		{"none", LaunchParams{}, nil},
		{"effort", LaunchParams{Effort: "high"}, []string{"-c", `model_reasoning_effort="high"`}},
		{"before resume", LaunchParams{Effort: "low", Continue: true}, []string{"-c", `model_reasoning_effort="low"`, "resume", "--last"}},
		{"invalid is not passed", LaunchParams{Effort: `x" ; evil`}, nil},
	} {
		params := tc.params
		params.MCPEnv = codexMCPEnv()
		spec, err := c.BuildLaunchSpec(params)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		removeAll(spec.TempFiles)
		if !slices.Equal(spec.Args, tc.want) {
			t.Errorf("codex %s: args = %q, want %q", tc.name, spec.Args, tc.want)
		}
	}

	claude := Claude{BinaryPath: writeFakeClaude(t, t.TempDir(), `echo "2.1.348 (Claude Code)"`), HelperPath: "/opt/palinurus/helper", TempDir: t.TempDir()}
	spec, err := claude.BuildLaunchSpec(LaunchParams{Mode: "developer", MCPEnv: codexMCPEnv(), Effort: "max"})
	if err != nil {
		t.Fatal(err)
	}
	removeAll(spec.TempFiles)
	if i := slices.Index(spec.Args, "--effort"); i < 0 || spec.Args[i+1] != "max" {
		t.Fatalf("claude args = %q; want --effort max", spec.Args)
	}
	spec, _ = claude.BuildLaunchSpec(LaunchParams{Mode: "developer", MCPEnv: codexMCPEnv()})
	removeAll(spec.TempFiles)
	if slices.Contains(spec.Args, "--effort") {
		t.Fatalf("claude without an effort has %q", spec.Args)
	}

	for _, tc := range []struct {
		profile GenericProfile
		want    bool
	}{{AgyProfile, true}, {OpenCodeProfile, false}} {
		g := GenericCLI{Profile: tc.profile, BinaryPath: writeFakeGenericBinary(t, tc.profile.Binary, "1.6.0"),
			HelperPath: "/opt/palinurus/helper", Home: t.TempDir(), TempDir: t.TempDir()}
		spec, err := g.BuildLaunchSpec(LaunchParams{MCPEnv: codexMCPEnv(), Effort: "high"})
		if err != nil {
			t.Fatal(err)
		}
		removeAll(spec.TempFiles)
		i := slices.Index(spec.Args, "--effort")
		if got := i >= 0 && spec.Args[i+1] == "high"; got != tc.want {
			t.Errorf("%s args = %q; --effort high present = %v, want %v", tc.profile.ID, spec.Args, got, tc.want)
		}
	}
}

func userErrorOf(err error) (string, bool) {
	user, ok := session.AsUserError(err)
	if !ok {
		return "", false
	}
	return user.Code, true
}

func TestProfileEnvKeysPerCLI(t *testing.T) {
	if keys := ProfileEnvKeys(CodexID); len(keys) != 1 || !keys[EnvCodexHome] {
		t.Fatalf("codex keys = %v", keys)
	}
	if keys := ProfileEnvKeys(ClaudeID); len(keys) != 1 || !keys[EnvClaudeDir] {
		t.Fatalf("claude keys = %v", keys)
	}
	keys := ProfileEnvKeys("agy")
	flagIsFolder, hasFlag := keys[EnvAgyFileAuth]
	if !keys[EnvHome] || !hasFlag || flagIsFolder {
		t.Fatalf("agy keys = %v; HOME is a folder, the flag is not", keys)
	}
	for _, id := range []string{"opencode", "omp", "other"} {
		if ProfileEnvKeys(id) != nil {
			t.Fatalf("%s takes no account variables yet", id)
		}
	}
}

func TestCodexAccountUsesItsHomeForLoginAndDenies(t *testing.T) {
	c, defaultHome := newCodexFixture(t)
	account := t.TempDir()
	if err := os.WriteFile(filepath.Join(account, "config.toml"), []byte("model = \"acct\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(account, "auth.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	switched, err := c.WithProfileEnv(map[string]string{EnvCodexHome: account}, true)
	if err != nil {
		t.Fatal(err)
	}
	codex := switched.(Codex)
	if got, _ := codex.RealCodexHome(); got != account {
		t.Fatalf("real home = %q, want the account's", got)
	}
	if got, _ := c.RealCodexHome(); got != defaultHome {
		t.Fatalf("the original adapter changed: %q", got)
	}
	spec, err := codex.BuildLaunchSpec(LaunchParams{MCPEnv: codexMCPEnv()})
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(spec.TempFiles)
	config, _ := os.ReadFile(filepath.Join(spec.TempFiles[0], "config.toml"))
	if !containsText(string(config), `model = "acct"`) || containsText(string(config), `model = "x"`) {
		t.Fatalf("temporary config is not the account's:\n%s", config)
	}
	denied := codex.ProfileEnvPaths()
	if len(denied) == 0 || denied[0].Path != account || denied[0].Owner != sandbox.OwnerCodex {
		t.Fatalf("account paths = %v", denied)
	}
}

func containsText(s, sub string) bool { return strings.Contains(s, sub) }

func TestClaudeAccountConfigDirIsRefusedForProtectionUntilTheSandboxResolvesIt(t *testing.T) {
	c := Claude{Home: t.TempDir()}
	dir := filepath.Join(t.TempDir(), "claude-work")
	plain, err := c.WithProfileEnv(map[string]string{EnvClaudeDir: dir}, false)
	if err != nil {
		t.Fatal(err)
	}
	claude := plain.(Claude)
	if claude.configDirOrDefault() != dir {
		t.Fatalf("config dir = %q", claude.configDirOrDefault())
	}
	if !slices.ContainsFunc(claude.movedConfigDirs(), func(d string) bool { return d == dir }) {
		t.Fatalf("the moved folder is not protected from other CLIs: %v", claude.movedConfigDirs())
	}
	paths := claude.ProfileEnvPaths()
	if len(paths) != 1 || paths[0].Path != dir || paths[0].Owner != sandbox.OwnerClaude {
		t.Fatalf("paths = %v", paths)
	}
	_, err = c.WithProfileEnv(map[string]string{EnvClaudeDir: dir}, true)
	if user, _ := userErrorOf(err); claudeProtectedConfigDirChecked == (err != nil) || (err != nil && user != "account_protection_unsupported") {
		t.Fatalf("protected start with a moved folder: %v", err)
	}
	// Without the variable nothing changes, protected or not.
	if same, err := c.WithProfileEnv(nil, true); err != nil || same.(Claude).ConfigDir != "" {
		t.Fatalf("no account: %v, %v", same, err)
	}
}

func TestAgyAccountHomeHoldsTheLoginButNotTheBinaries(t *testing.T) {
	userHome, accountHome := t.TempDir(), filepath.Join(t.TempDir(), "agy-work")
	g := GenericCLI{Profile: AgyProfile, Home: userHome}
	switched, err := g.WithProfileEnv(map[string]string{EnvHome: accountHome, EnvAgyFileAuth: "1"}, true)
	if err != nil {
		t.Fatal(err)
	}
	agy := switched.(GenericCLI)
	if home, _ := agy.userHome(); home != userHome {
		t.Fatalf("user home = %q: binaries and git settings come from the user's home", home)
	}
	if home, _ := agy.geminiHome(); home != accountHome {
		t.Fatalf("gemini home = %q", home)
	}
	hidden := agy.hiddenGemini(userHome)
	// The user's own .gemini and the account's WHOLE folder, not just its .gemini.
	for _, want := range []string{filepath.Join(userHome, ".gemini"), accountHome} {
		if !slices.Contains(hidden, want) {
			t.Fatalf("hidden = %v; missing %s", hidden, want)
		}
	}
	if only := g.hiddenGemini(userHome); len(only) != len(agyHiddenDirs(userHome)) {
		t.Fatalf("without an account the hidden list changed: %v", only)
	}
	paths := agy.ProfileEnvPaths()
	if len(paths) != 1 || paths[0].Path != accountHome || paths[0].Owner != "" {
		t.Fatalf("paths = %v", paths)
	}
	// Opencode ignores account variables; HOME is not its.
	other, _ := GenericCLI{Profile: OpenCodeProfile}.WithProfileEnv(map[string]string{EnvHome: accountHome}, false)
	if other.(GenericCLI).AccountHome != "" {
		t.Fatal("a non-agy generic CLI took an account HOME")
	}
}

func TestAgyAccountLoginIsReadFromItsHomeAndNeverTheKeychain(t *testing.T) {
	userHome, accountHome := t.TempDir(), t.TempDir()
	state := filepath.Join(accountHome, agyStateRel)
	if err := os.MkdirAll(state, 0o700); err != nil {
		t.Fatal(err)
	}
	login := `{"token":{"expiry":"2099-01-01T00:00:00Z"},"account":"work"}`
	if err := os.WriteFile(filepath.Join(state, agyTokenName), []byte(login), 0o600); err != nil {
		t.Fatal(err)
	}
	// A Keychain that would answer with another login must stay unused.
	fakeSecurity := writeFakeCLI(t, t.TempDir(), "security", `echo '{"token":{"expiry":"2099-01-01T00:00:00Z"},"account":"default"}'`)
	old := agySecurityPath
	agySecurityPath = fakeSecurity
	t.Cleanup(func() { agySecurityPath = old })

	plan := agyPlanWithWriteDenies(t, nil)
	agy := GenericCLI{Profile: AgyProfile, Home: userHome, AccountHome: accountHome}
	if _, err := agy.prepareAgySession(plan, userHome, ""); err != nil {
		t.Fatal(err)
	}
	copied, _ := os.ReadFile(filepath.Join(agySessionHome(plan), agyStateRel, agyTokenName))
	if string(copied) != login {
		t.Fatalf("session login = %q", copied)
	}
	// An account whose folder has no login does not borrow the Keychain's.
	empty := GenericCLI{Profile: AgyProfile, Home: userHome, AccountHome: t.TempDir()}
	if _, err := empty.prepareAgySession(agyPlanWithWriteDenies(t, nil), userHome, ""); err != errAgyNoLogin {
		t.Fatalf("empty account: %v; want errAgyNoLogin", err)
	}
}

// The review's attack: move the account folder aside, edit the old one's
// .gemini, put a link where it was. A deny of only <home>/.gemini lets all
// of that happen; the profile must deny the whole account folder.
func TestAgyProfileDeniesTheWholeAccountFolderToEverySession(t *testing.T) {
	useFakeSandboxExec(t, t.TempDir(), agyStartupBehaviour(`exit 0`))
	g := agyFixture(t, "1.6.0", agyHelp)
	project := canonicalDir(t.TempDir())
	plan := protectedPlanWithInternet(t, true, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})
	own := canonicalDir(t.TempDir())
	other := canonicalDir(t.TempDir())

	account, err := g.WithProfileEnv(map[string]string{EnvHome: own}, true)
	if err != nil {
		t.Fatal(err)
	}
	agy := account.(GenericCLI).WithAccountFolders([]string{other, own}).(GenericCLI)
	agy.protectAgy(plan, project)

	raw, err := os.ReadFile(filepath.Join(plan.ConfigDir(), agyProfileName))
	if err != nil {
		t.Fatal(err)
	}
	profile := string(raw)
	denied := profile[strings.Index(profile, "; always denied"):]
	denied = strings.SplitN(denied, "\n)\n", 2)[0]
	for _, folder := range []string{own, other} {
		if !strings.Contains(denied, "(subpath "+mustSBPL(t, folder)+")") {
			t.Errorf("%s is not denied whole:\n%s", folder, denied)
		}
	}
	// The session's own settings deny it for agy's file tools too.
	settings := readAgySettingsFile(t, plan)
	for _, folder := range []string{own, other} {
		if !slices.Contains(settings.Permissions.Deny, "write_file("+folder+")") || !slices.Contains(settings.Permissions.Deny, "read_file("+folder+")") {
			t.Errorf("settings do not deny %s whole: %v", folder, settings.Permissions.Deny)
		}
	}
}
