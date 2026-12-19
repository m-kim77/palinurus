package adapter

import (
	"slices"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// The user-visible part of §8.1: what the panel shows for each outcome of
// the start check (§7 step 5). A CLI whose check passes at a verified
// version is green (or orange with a reason the design names); an unverified
// version is orange with the version reason; a check that finds a place the
// profile leaves open, or a CLI that cannot run it, is red and holds the
// start until the user confirms.

// statusScenario is one outcome of the check.
type statusScenario struct {
	name    string
	level   sandbox.Level
	confirm bool
	reasons []string
}

// matrixStatus runs one scenario against a CLI and compares the status
// the helper computes, which is what the panel receives.
func matrixStatus(t *testing.T, got sandbox.Support, want statusScenario) {
	t.Helper()
	status := sandbox.Decide(got).Wire()
	if status.Level != want.level || status.NeedsConfirm != want.confirm || !slices.Equal(status.Reasons, want.reasons) {
		t.Errorf("status = %+v; want %s, confirm %v, reasons %q", status, want.level, want.confirm, want.reasons)
	}
	if status.Blocks() != want.confirm {
		t.Errorf("Blocks() = %v; want %v", status.Blocks(), want.confirm)
	}
}

func TestSandboxMatrixStatusCodex(t *testing.T) {
	for _, tc := range []struct {
		version, behaviour string
		want               statusScenario
	}{
		{"0.178.0", fakePass, statusScenario{name: "verified version, check passes", level: sandbox.LevelGreen, reasons: []string{}}},
		{"0.179.0", fakePass, statusScenario{name: "untested version, check passes", level: sandbox.LevelOrange,
			reasons: []string{sandbox.MsgVersionUntested}}},
		{"0.178.0", fakeNoSandbox, statusScenario{name: "a closed place can be read", level: sandbox.LevelRed, confirm: true,
			reasons: []string{msgCodexCheckFailed}}},
		{"0.178.0", fakeRefuse, statusScenario{name: "codex refuses the profile", level: sandbox.LevelRed, confirm: true,
			reasons: []string{msgCodexCheckFailed}}},
	} {
		t.Run(rowReadWrite+" 상태: codex "+tc.want.name, func(t *testing.T) {
			project := t.TempDir()
			plan := protectedPlan(t, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})
			c := Codex{BinaryPath: fakeSandboxCodex(t, tc.version, t.TempDir(), tc.behaviour), CodexHome: t.TempDir(), Home: t.TempDir()}
			matrixStatus(t, c.Protect(plan, ""), tc.want)
		})
	}
}

func TestSandboxMatrixStatusOpenCodeAndAgy(t *testing.T) {
	// A wrapped CLI is always orange (a fresh history, and agy's copied
	// login), and asks first when the internet is off: its model call
	// needs it (§10). Red works as for every CLI.
	openCode := func(t *testing.T, version, behaviour string, internet bool) sandbox.Support {
		useFakeSandboxExec(t, t.TempDir(), behaviour)
		setLoopback(t, false)
		g := openCodeFixture(t, version, openCodeHelp)
		project := canonicalDir(t.TempDir())
		plan := protectedPlanWithInternet(t, internet, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})
		return g.Protect(plan, project)
	}
	agy := func(t *testing.T, version, behaviour string, internet bool) sandbox.Support {
		useFakeSandboxExec(t, t.TempDir(), behaviour)
		t.Setenv("GEMINI_API_KEY", "")
		t.Setenv("GOOGLE_API_KEY", "")
		g := agyFixture(t, version, agyHelp)
		project := canonicalDir(t.TempDir())
		plan := protectedPlanWithInternet(t, internet, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})
		return g.protectAgy(plan, project)
	}
	for _, cli := range []struct {
		name              string
		protect           func(*testing.T, string, string, bool) sandbox.Support
		verified, untried string
		pass              string
		orange            []string
		hole              string
		internetOff       []string
	}{
		{"opencode", openCode, "2.5.1", "2.6.0", fakeSandboxPass, []string{msgOpenCodeFreshHistory}, fakeSandboxNone,
			[]string{msgOpenCodeFreshHistory, msgOpenCodeInternet}},
		{"agy", agy, "1.6.0", "1.7.0", agyStartupBehaviour(`exit 0`), []string{msgAgyFreshHistory, msgAgyCredentials}, fakeSandboxNone,
			[]string{msgAgyFreshHistory, msgAgyCredentials, msgAgyInternet}},
	} {
		confirm := cli.name == "agy"
		t.Run(rowReadWrite+" 상태: "+cli.name+" verified version, check passes", func(t *testing.T) {
			matrixStatus(t, cli.protect(t, cli.verified, cli.pass, true), statusScenario{level: sandbox.LevelOrange, confirm: confirm, reasons: cli.orange})
		})
		t.Run(rowReadWrite+" 상태: "+cli.name+" untested version, check passes", func(t *testing.T) {
			got := sandbox.Decide(cli.protect(t, cli.untried, cli.pass, true))
			if got.Level != sandbox.LevelOrange || !slices.Contains(got.Reasons, sandbox.MsgVersionUntested) {
				t.Errorf("status = %+v; want orange with %q", got, sandbox.MsgVersionUntested)
			}
		})
		t.Run(rowInternetOff+" 상태: "+cli.name+" asks first, its model call needs the internet", func(t *testing.T) {
			matrixStatus(t, cli.protect(t, cli.verified, cli.pass, false),
				statusScenario{level: sandbox.LevelOrange, confirm: true, reasons: cli.internetOff})
		})
		t.Run(rowUnrelated+" 상태: "+cli.name+" a closed place can be read", func(t *testing.T) {
			got := sandbox.Decide(cli.protect(t, cli.verified, cli.hole, true))
			if got.Level != sandbox.LevelRed || !got.NeedsConfirm || len(got.Reasons) != 1 {
				t.Errorf("status = %+v; want red, held for confirmation, with one reason", got)
			}
		})
	}
}

func TestSandboxMatrixStatusClaude(t *testing.T) {
	setManagedDir(t, t.TempDir())
	// A Claude Code that cannot run the check (here a stand-in that cannot
	// answer the fake model) is red.
	bin := claudeFakeWithHelp(t, t.TempDir(), "--setting-sources")
	old := claudeCheckTimeout
	claudeCheckTimeout = 5e9
	t.Cleanup(func() { claudeCheckTimeout = old })
	project := t.TempDir()
	plan := protectedPlan(t, sandbox.Folder{Path: project, Access: sandbox.ReadWrite})
	c := Claude{BinaryPath: bin, Home: t.TempDir()}
	t.Run(rowUnrelated+" 상태: claude the check cannot run", func(t *testing.T) {
		matrixStatus(t, c.Protect(plan, project), statusScenario{level: sandbox.LevelRed, confirm: true, reasons: []string{msgClaudeCheckFailed}})
	})
	// A passing check: green at a verified version, and the one reason the
	// design names (the shared temp folder, §5.2) leaves it orange without
	// asking first. The real run is in TestSandboxMatrixRealClaude.
	for _, tc := range []struct {
		name    string
		support sandbox.Support
		want    statusScenario
	}{
		{"verified version, check passes", sandbox.Support{Applied: true, VersionVerified: true},
			statusScenario{level: sandbox.LevelGreen, reasons: []string{}}},
		{"shared temp files named", sandbox.Support{Applied: true, VersionVerified: true, Partial: []string{msgClaudeSharedTemp}},
			statusScenario{level: sandbox.LevelOrange, reasons: []string{msgClaudeSharedTemp}}},
		{"untested version", sandbox.Support{Applied: true},
			statusScenario{level: sandbox.LevelOrange, reasons: []string{sandbox.MsgVersionUntested}}},
	} {
		t.Run(rowReadWrite+" 상태: claude "+tc.name, func(t *testing.T) { matrixStatus(t, tc.support, tc.want) })
	}
	t.Run(rowInternetOff+" 상태: claude the settings keep the web tools and domains closed", func(t *testing.T) {
		settings, err := buildClaudeSettings(plan, claudeSettingsEnv{cwd: project, claudeTemp: claudeTestTemp, sessionID: claudeTestID})
		if err != nil {
			t.Fatal(err)
		}
		if len(settings.Sandbox.Network.AllowedDomains) != 0 || !slices.Contains(settings.Permissions.Deny, "WebFetch") {
			t.Errorf("internet is not off: %+v", settings)
		}
	})
}
