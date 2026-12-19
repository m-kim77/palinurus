package adapter

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// claudeVarTempPlan is a plan whose session temp folder sits under
// /private/var, as the helper's own temp folder (os.TempDir) does on macOS,
// with the write denies a PATH entry under /var/run brings: the link /var
// met on the way, and the canonical folder itself.
func claudeVarTempPlan(writes ...sandbox.OwnedPath) *sandbox.Plan {
	return claudeVarTempPlanWith(append([]sandbox.OwnedPath{
		{Path: "/var", LinkTarget: "/private/var"},
		{Path: "/private/var/run/com.apple.security.cryptexd/codex.system/bootstrap/usr/bin"},
	}, writes...))
}

// claudeVarTempPlanWith is that plan with exactly the given write denies.
func claudeVarTempPlanWith(writes []sandbox.OwnedPath) *sandbox.Plan {
	root := "/private/var/folders/yq/x/T/pal-s-1-abcdef"
	return sandbox.Build([]sandbox.Folder{
		{Path: "/Users/me/storefront", Access: sandbox.ReadWrite},
	}, false, sandbox.SessionDirs{
		Root: root, Temp: root + "/t", Config: root + "/c", MCP: root + "/m",
	}, sandbox.Denies{
		Full:  []string{"/private/var/folders/yq/x/T", root + "/c"},
		Write: writes,
	})
}

// stubClaudeLinkFolders makes every link's folder writable or not for the
// test's duration.
func stubClaudeLinkFolders(t *testing.T, writable bool) {
	t.Helper()
	old := claudeLinkFolderWritable
	claudeLinkFolderWritable = func(string) bool { return writable }
	t.Cleanup(func() { claudeLinkFolderWritable = old })
}

func TestClaudeSettingsLeaveOutALinkTheUserCannotRepointWhenItHoldsTheSessionTemp(t *testing.T) {
	// Arrange: / is root's, so the user cannot repoint /var.
	stubClaudeLinkFolders(t, false)
	plan := claudeVarTempPlan()

	// Act
	settings, err := buildClaudeSettings(plan, claudeSettingsEnv{cwd: "/Users/me/storefront", claudeTemp: claudeTestTemp, sessionID: claudeTestID})

	// Assert: Claude Code resolves a denyWrite link to its target, so /var
	// there would close /private/var and the session temp folder with it.
	if err != nil {
		t.Fatal(err)
	}
	fs := settings.Sandbox.Filesystem
	if slices.Contains(fs.DenyWrite, "/var") {
		t.Errorf("/var stays write-denied, closing the session temp folder: %q", fs.DenyWrite)
	}
	if !slices.Contains(fs.AllowWrite, plan.TempDir()) {
		t.Errorf("session temp folder not writable: %q", fs.AllowWrite)
	}
	if !slices.Contains(fs.DenyWrite, "/private/var/run/com.apple.security.cryptexd/codex.system/bootstrap/usr/bin") {
		t.Errorf("the canonical search folder lost its deny: %q", fs.DenyWrite)
	}
}

func TestClaudeSettingsRefuseALinkTheUserCanRepointWhenItHoldsAWorkingFolder(t *testing.T) {
	cases := map[string]sandbox.OwnedPath{
		// The session temp folder, as /var above, in a folder the user owns.
		"session temp": {Path: "/var", LinkTarget: "/private/var"},
		// A granted folder reached through a link in the user's own folder.
		"grant": {Path: "/Users/me/bin-link", LinkTarget: "/Users/me/storefront"},
	}
	for name, link := range cases {
		t.Run(name, func(t *testing.T) {
			// Arrange
			stubClaudeLinkFolders(t, true)
			plan := claudeVarTempPlanWith([]sandbox.OwnedPath{link})

			// Act
			_, err := buildClaudeSettings(plan, claudeSettingsEnv{cwd: "/Users/me/storefront", claudeTemp: claudeTestTemp, sessionID: claudeTestID})

			// Assert: leaving it out would let the session repoint it, and
			// keeping it would close the working folder: refuse, and say why.
			var refused *claudeSettingsError
			if !errors.As(err, &refused) || !strings.HasPrefix(refused.reason, msgClaudeLinkToWorking) ||
				!strings.Contains(refused.reason, codexFolderName(link.Path)) {
				t.Fatalf("want a refusal naming %s, got %v", link.Path, err)
			}
		})
	}
}

func TestClaudeSettingsKeepALinkDenyThatHoldsNoWorkingFolder(t *testing.T) {
	for _, writable := range []bool{true, false} {
		// Arrange
		stubClaudeLinkFolders(t, writable)
		link := sandbox.OwnedPath{Path: "/Users/me/.local/bin/claude", LinkTarget: "/Users/me/.local/share/claude/versions/2.1.353"}
		plan := claudeVarTempPlanWith([]sandbox.OwnedPath{{Path: "/private/var/db/x", LinkTarget: "/private/var/db/y"}, link})

		// Act
		settings, err := buildClaudeSettings(plan, claudeSettingsEnv{cwd: "/Users/me/storefront", claudeTemp: claudeTestTemp, sessionID: claudeTestID})

		// Assert
		if err != nil {
			t.Fatal(err)
		}
		fs := settings.Sandbox.Filesystem
		for _, path := range []string{link.Path, "/private/var/db/x"} {
			if !slices.Contains(fs.DenyWrite, path) {
				t.Errorf("writable=%v: link %s lost its deny: %q", writable, path, fs.DenyWrite)
			}
		}
	}
}

func TestClaudeLinkFolderWritableReadsTheFileSystem(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root may write any folder")
	}
	if claudeLinkFolderWritable("/") {
		t.Error("/ reported writable for a normal user")
	}
	if !claudeLinkFolderWritable(t.TempDir()) {
		t.Error("own temp folder reported not writable")
	}
}

// TestClaudeSandboxRealCheckTempUnderVar runs the installed Claude Code
// against a fake model with the session temp folder in os.TempDir, under
// /private/var as the helper keeps it, and a search folder under /var/run as
// macOS's /etc/paths.d/10-cryptex adds to PATH. The link /var met on the way
// must not close the session temp folder.
func TestClaudeSandboxRealCheckTempUnderVar(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("folder protection is built for macOS")
	}
	if _, err := exec.LookPath("claude"); err != nil {
		t.Skip("claude is not installed")
	}
	userHome, err := os.UserHomeDir()
	if err != nil {
		t.Skip("no home folder")
	}
	parent, err := sandbox.CanonicalPath(os.TempDir())
	if err != nil || !strings.HasPrefix(parent, "/private/var/") {
		t.Skipf("temp folder %q is not under /private/var", parent)
	}
	caches := filepath.Join(userHome, "Library", "Caches")
	if err := os.MkdirAll(caches, 0o700); err != nil {
		t.Fatal(err)
	}
	project, err := os.MkdirTemp(caches, "palinurus-claude-var-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(project) })
	project, _ = sandbox.CanonicalPath(project)
	t.Cleanup(func() { removeClaudeTempRecords(project) })
	helperRoot, err := os.MkdirTemp(parent, "palinurus-helper-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(helperRoot) })

	plan, err := sandbox.Prepare(sandbox.Rights{Folders: []sandbox.FolderRight{{Path: project, Access: sandbox.ReadWrite}}},
		sandbox.Env{Home: userHome, TempParent: parent, HelperRoot: helperRoot, PID: os.Getpid(),
			ExtraWriteDenies: []sandbox.OwnedPath{{Path: "/var/run", Search: true}}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(plan.SessionDir()) })
	if !slices.ContainsFunc(plan.WriteDenyEntries(), func(e sandbox.OwnedPath) bool { return e.Path == "/var" }) {
		t.Fatalf("the plan has no /var link entry to test: %+v", plan.WriteDenyEntries())
	}

	support := Claude{TempDir: helperRoot}.Protect(plan, project)

	if !support.Applied || support.Failure != "" {
		t.Fatalf("protection with the session temp under /private/var: %+v", support)
	}
}
