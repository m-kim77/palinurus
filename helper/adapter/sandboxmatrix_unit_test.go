package adapter

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// Unit tests of the §8.1 table: for each row and each CLI, the plan, profile
// or settings the helper generates denies or allows what the row says. No
// CLI runs here; the real tests (sandboxmatrix_real_test.go) run the rows.

// accessFunc is what a CLI's generated rules leave for a kernel path.
type accessFunc func(path string) (read, write bool)

// checkMatrixRows runs every row against one CLI's rules.
func checkMatrixRows(t *testing.T, rows []matrixRow, access accessFunc) {
	t.Helper()
	for _, row := range rows {
		t.Run(row.name(), func(t *testing.T) {
			read, write := access(kernelPath(t, row.path))
			got := read
			if row.op == opWrite {
				got = write
			}
			if got != row.works {
				t.Errorf("%s %s: allowed = %v, want %v (%s)", row.op, row.path, got, row.works, row.section)
			}
		})
	}
}

// checkBypassRows is the 셸 우회 row: the rules name paths, not commands, so
// python3 and perl are refused where cat is, and still read the granted file.
func checkBypassRows(t *testing.T, w matrixWorld, access accessFunc) {
	t.Helper()
	for _, tc := range w.bypassCases() {
		t.Run(rowShellBypass+": "+tc.name, func(t *testing.T) {
			if read, _ := access(kernelPath(t, tc.path)); read {
				t.Errorf("%s may read %s", tc.name, tc.path)
			}
			if read, _ := access(kernelPath(t, tc.ctrl)); !read {
				t.Errorf("%s cannot read the granted file %s", tc.name, tc.ctrl)
			}
		})
	}
	t.Run(rowShellBypass+": grep -R over the home folder", func(t *testing.T) {
		for _, closed := range []string{w.offBesideFile, w.offInsideFile, w.unrelatedFile, w.zshrc, w.linkFile} {
			if read, _ := access(kernelPath(t, closed)); read {
				t.Errorf("a recursive search reads %s", closed)
			}
		}
	})
}

func TestSandboxMatrixCodexProfile(t *testing.T) {
	w := newMatrixWorld(t, "matrix-unit", true)
	c := Codex{CodexHome: filepath.Join(w.home, ".codex"), Home: w.home}
	plan := w.plan(t, false, c.ProtectedPaths())
	config, err := protectedCodexConfig("", plan, c.CodexHome)
	if err != nil {
		t.Fatal(err)
	}
	rules := fsEntries(t, config)
	access := func(path string) (bool, bool) { return codexAccess(rules, path) }

	checkMatrixRows(t, slices.Concat(w.rows(), sessionTempRows(plan)), access)
	checkBypassRows(t, w, access)
	t.Run(rowTmp+": the profile names /private/tmp (§4.3)", func(t *testing.T) {
		if !slices.Contains(rules, codexRule{"/private/tmp", "deny"}) {
			t.Errorf("no deny for /private/tmp: %q", rules)
		}
	})
	t.Run(rowShellBypass+": approval never, profile is the default", func(t *testing.T) {
		if !strings.HasPrefix(config, codexProfileKeys) {
			t.Errorf("the profile is not the default permission set:\n%s", config)
		}
	})
	t.Run(rowInternetOff+": network disabled with no domain open", func(t *testing.T) {
		if !strings.Contains(config, "[permissions.palinurus.network]\nenabled = false\n") || strings.Contains(config, "domains") {
			t.Errorf("internet is not off:\n%s", config)
		}
	})
}

func TestSandboxMatrixClaudeSettings(t *testing.T) {
	w := newMatrixWorld(t, "matrix-unit", true)
	plan := w.plan(t, false, nil)
	settings, err := buildClaudeSettings(plan, claudeSettingsEnv{cwd: w.project, claudeTemp: claudeTestTemp, sessionID: claudeTestID})
	if err != nil {
		t.Fatal(err)
	}
	rows := slices.Concat(w.rows(), sessionTempRows(plan))
	t.Run("shell commands", func(t *testing.T) {
		access := func(path string) (bool, bool) { return claudeShellAccess(settings.Sandbox.Filesystem, path) }
		checkMatrixRows(t, rows, access)
		checkBypassRows(t, w, access)
	})
	t.Run("file tools", func(t *testing.T) {
		if !settings.Permissions.BlockReads || !settings.Permissions.BlockWrites {
			t.Fatal("the file tools are not blocked outside the working folders")
		}
		workDirs := slices.Concat([]string{w.project}, claudeAddDirs(plan), settings.Permissions.AdditionalDirectories)
		access := func(path string) (bool, bool) { return claudeToolAccess(settings, workDirs, path) }
		checkMatrixRows(t, rows, access)
		checkBypassRows(t, w, access)
	})
	t.Run(rowShellBypass+": the sandbox cannot be switched off from a command", func(t *testing.T) {
		sb := settings.Sandbox
		if !sb.Enabled || !sb.FailIfUnavailable || sb.AllowUnsandboxedCommands || sb.Filesystem.Disabled {
			t.Errorf("sandbox switches = %+v", sb)
		}
		if !slices.Contains(settings.Permissions.Deny, "Bash(dangerouslyDisableSandbox:true)") {
			t.Errorf("a command can ask to run outside the sandbox: %q", settings.Permissions.Deny)
		}
	})
	t.Run(rowInternetOff+": no domain and no web tool", func(t *testing.T) {
		network := settings.Sandbox.Network
		if len(network.AllowedDomains) != 0 || !network.StrictAllowlist || network.AllowLocalBinding {
			t.Errorf("network = %+v", network)
		}
		for _, tool := range []string{"WebFetch", "WebSearch"} {
			if !slices.Contains(settings.Permissions.Deny, tool) {
				t.Errorf("%s is not denied", tool)
			}
		}
	})
}

// seatbeltProfileOf reads the profile a wrapped CLI is started with.
func seatbeltProfileOf(t *testing.T, path string) []sbplRule {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return parseSBPL(t, string(raw))
}

func TestSandboxMatrixOpenCodeProfile(t *testing.T) {
	w := newMatrixWorld(t, "matrix-unit", true)
	bin := fakeOpenCode(t, "2.5.1", openCodeHelp)
	g := GenericCLI{Profile: OpenCodeProfile, BinaryPath: bin, Home: w.home, SearchDirs: []string{filepath.Dir(bin)}}
	plan := w.plan(t, true, g.ProtectedPaths())
	profile, _, err := g.writeOpenCodeProfile(plan, bin)
	if err != nil {
		t.Fatal(err)
	}
	rules := seatbeltProfileOf(t, profile)
	access := func(path string) (bool, bool) { return seatbeltAccess(t, rules, path) }

	checkMatrixRows(t, slices.Concat(w.rows(), sessionTempRows(plan)), access)
	checkBypassRows(t, w, access)
}

func TestSandboxMatrixAgyProfile(t *testing.T) {
	w := newMatrixWorld(t, "matrix-unit", true)
	bin := fakeAgy(t, "1.6.0", agyHelp)
	g := GenericCLI{Profile: AgyProfile, BinaryPath: bin, Home: w.home, SearchDirs: []string{filepath.Dir(bin)}}
	plan := w.plan(t, true, g.ProtectedPaths())
	profile, err := g.writeAgyProfile(plan, bin, w.home)
	if err != nil {
		t.Fatal(err)
	}
	rules := seatbeltProfileOf(t, profile)
	access := func(path string) (bool, bool) { return seatbeltAccess(t, rules, path) }

	checkMatrixRows(t, slices.Concat(w.rows(), sessionTempRows(plan)), access)
	checkBypassRows(t, w, access)
}

// The profile reader would pass a profile that allows everything if it
// mis-parsed one, so it is first shown a rule set that must refuse.
func TestSandboxMatrixReadersRefuseWhatTheyShould(t *testing.T) {
	rules := parseSBPL(t, "(version 1)\n(allow default)\n(deny file-read-data)\n(allow file-read-data (subpath \"/a\"))\n"+
		"(deny file-read-data file-write*\n  (subpath \"/a/b\")\n)\n")
	for path, want := range map[string]bool{"/a/x": true, "/a/b/x": false, "/c": false} {
		if got := sbplDecides(t, rules, "file-read-data", path); got != want {
			t.Errorf("read %s = %v, want %v", path, got, want)
		}
	}
	fs := claudeFilesystem{DenyRead: []string{"/", "/a/b"}, AllowRead: []string{"/a"}, AllowWrite: []string{"/a"}, DenyWrite: []string{"/a/ro"}}
	for path, want := range map[string][2]bool{"/a/x": {true, true}, "/a/b/x": {false, true}, "/a/ro/x": {true, false}, "/z": {false, false}} {
		if read, write := claudeShellAccess(fs, path); read != want[0] || write != want[1] {
			t.Errorf("claude %s = %v %v, want %v", path, read, write, want)
		}
	}
	codex := []codexRule{{":minimal", "read"}, {"/a", "write"}, {"/a/ro", "read"}, {"/a/off", "deny"}}
	for path, want := range map[string][2]bool{"/a/x": {true, true}, "/a/ro/x": {true, false}, "/a/off/x": {false, false}, "/z": {false, false}} {
		if read, write := codexAccess(codex, path); read != want[0] || write != want[1] {
			t.Errorf("codex %s = %v %v, want %v", path, read, write, want)
		}
	}
}
