package sandbox

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

type testEnv struct {
	Env
	home string
}

// outsideTemp makes a canonical folder outside the user's temp folder, which
// is a mandatory deny. /private/tmp is fine for folders the user grants.
func outsideTemp(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/private/tmp", "pal-sbx-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	canonical, err := openCanonical(dir, true)
	if err != nil {
		t.Fatal(err)
	}
	return canonical
}

func newTestEnv(t *testing.T) testEnv {
	t.Helper()
	home := outsideTemp(t)
	root := mkdir(t, filepath.Join(realTempDir(t), "palinurus-helper-1-abc"))
	return testEnv{Env: Env{Home: home, TempParent: os.TempDir(), HelperRoot: root, PID: os.Getpid()}, home: home}
}

func prepare(t *testing.T, env Env, folders ...FolderRight) (*Plan, error) {
	t.Helper()
	plan, err := Prepare(Rights{Folders: folders}, env)
	if plan != nil {
		t.Cleanup(func() { _ = os.RemoveAll(plan.SessionDir()) })
	}
	return plan, err
}

func TestHomeGrantCarriesMandatoryDenies(t *testing.T) {
	env := newTestEnv(t)
	state := mkdir(t, filepath.Join(env.home, palinurusStateDir))
	plan, err := prepare(t, env.Env, FolderRight{Path: env.home, Access: ReadWrite})
	if err != nil {
		t.Fatal(err)
	}
	denies := plan.MandatoryDenies()
	for _, want := range []string{
		state,
		// Missing folders are still denied, so the CLI cannot create them.
		filepath.Join(env.home, "Library/Application Support/Google/Chrome/NativeMessagingHosts"),
		filepath.Join(env.home, "Library/Application Support/Chromium/NativeMessagingHosts"),
		env.HelperRoot,
		plan.ConfigDir(),
	} {
		if !slices.Contains(denies, want) {
			t.Errorf("denies %q miss %q", denies, want)
		}
	}
	if slices.Contains(denies, plan.TempDir()) || slices.Contains(plan.ReadWrite(), plan.ConfigDir()) {
		t.Fatalf("TMPDIR denied or config granted: %q", denies)
	}
	if plan.StartDir() != env.home {
		t.Fatalf("start = %q", plan.StartDir())
	}
}

func TestGrantInsidePalinurusFolderIsRefused(t *testing.T) {
	env := newTestEnv(t)
	inside := mkdir(t, filepath.Join(env.home, palinurusStateDir, "bin"))
	for _, path := range []string{inside, env.HelperRoot} {
		if _, err := prepare(t, env.Env, FolderRight{Path: path, Access: ReadOnly}); rightsKind(t, err) != ErrProtected {
			t.Errorf("%s: err = %v", path, err)
		}
	}
	// Turning such a folder off is harmless.
	if _, err := prepare(t, env.Env, FolderRight{Path: inside, Access: Off}); err != nil {
		t.Fatal(err)
	}
}

func TestPrepareRefusesWholeDisk(t *testing.T) {
	env := newTestEnv(t)
	for _, path := range []string{"/", "/System/Volumes/Data"} {
		if _, err := os.Stat(path); err != nil {
			continue
		}
		if _, err := prepare(t, env.Env, FolderRight{Path: path, Access: ReadOnly}); rightsKind(t, err) != ErrRootFolder {
			t.Errorf("%s: err = %v", path, err)
		}
	}
}

func TestPrepareLeavesNothingOnFailure(t *testing.T) {
	env := newTestEnv(t)
	before := sessionFolders(t)
	_, err := prepare(t, env.Env, FolderRight{Path: filepath.Join(env.home, "missing"), Access: ReadWrite})
	if rightsKind(t, err) != ErrNotFound {
		t.Fatalf("err = %v", err)
	}
	broken := env.Env
	broken.HelperRoot = ""
	if _, err := prepare(t, broken); rightsKind(t, err) != ErrSetup {
		t.Fatalf("no helper root: %v", err)
	}
	if after := sessionFolders(t); !slices.Equal(before, after) {
		t.Fatalf("left session folders: %q -> %q", before, after)
	}
	plan, err := prepare(t, env.Env)
	if err != nil {
		t.Fatal(err)
	}
	if plan.StartDir() != plan.TempDir() {
		t.Fatalf("start %q, temp %q", plan.StartDir(), plan.TempDir())
	}
}

func sessionFolders(t *testing.T) []string {
	t.Helper()
	entries, err := os.ReadDir(os.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, entry := range entries {
		if pid, ok := SessionDirPID(entry.Name()); ok && pid == os.Getpid() {
			names = append(names, entry.Name())
		}
	}
	return names
}

// denied reports whether a CLI following the plan may not touch path.
func denied(plan *Plan, path string) bool {
	for _, exception := range plan.DenyExceptions() {
		if path == exception.Path || within(path, exception.Path) {
			return false
		}
	}
	for _, deny := range plan.MandatoryDenies() {
		if path == deny || within(path, deny) {
			return true
		}
	}
	return false
}

func TestOtherHelpersAndSessionsAreDenied(t *testing.T) {
	env := newTestEnv(t)
	plan, err := prepare(t, env.Env, FolderRight{Path: env.home, Access: ReadWrite})
	if err != nil {
		t.Fatal(err)
	}
	parent := filepath.Dir(plan.SessionDir())
	otherHelper := mkdir(t, filepath.Join(parent, "palinurus-helper-99999-other"))
	t.Cleanup(func() { _ = os.RemoveAll(otherHelper) })
	otherSession := filepath.Join(parent, "pal-s-99999-abcdef")
	for _, path := range []string{otherHelper, filepath.Join(otherHelper, "session-env.json"), otherSession,
		filepath.Join(otherSession, "t"), env.HelperRoot, plan.ConfigDir(), plan.SessionDir()} {
		if !denied(plan, path) {
			t.Errorf("%s is not denied", path)
		}
	}
	for _, path := range []string{plan.TempDir(), filepath.Join(plan.TempDir(), "sock"), plan.MCPDir()} {
		if denied(plan, path) {
			t.Errorf("%s is denied", path)
		}
	}
	want := []Folder{{plan.TempDir(), ReadWrite}, {plan.MCPDir(), ReadOnly}}
	if got := plan.DenyExceptions(); !slices.Equal(got, want) {
		t.Fatalf("exceptions = %+v", got)
	}
	if slices.Contains(plan.ReadWrite(), plan.MCPDir()) || slices.Contains(plan.ReadOnly(), plan.MCPDir()) {
		t.Fatal("MCP folder is listed as a user folder")
	}
	if _, err := prepare(t, env.Env, FolderRight{Path: otherHelper, Access: ReadOnly}); rightsKind(t, err) != ErrProtected {
		t.Fatalf("grant of another helper root: %v", err)
	}
}

func TestDenyPathsThatCannotBeOpenedKeepTheirName(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root opens every folder")
	}
	env := newTestEnv(t)
	state := mkdir(t, filepath.Join(env.home, palinurusStateDir))
	if err := os.Chmod(state, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(state, 0o700) })
	hosts := filepath.Join(env.home, "Library/Application Support/Google/Chrome/NativeMessagingHosts")
	mkdir(t, filepath.Dir(hosts))
	if err := os.WriteFile(hosts, []byte("not a folder"), 0o600); err != nil {
		t.Fatal(err)
	}
	plan, err := prepare(t, env.Env)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{state, hosts} {
		if !slices.Contains(plan.MandatoryDenies(), want) {
			t.Errorf("denies %q miss %q", plan.MandatoryDenies(), want)
		}
	}
}

// access models how a CLI following the plan may use path: the deepest
// rule decides, and a write deny at or below that rule removes writing.
func access(plan *Plan, path string) (read, write bool) {
	type rule struct {
		path        string
		read, write bool
	}
	var rules []rule
	for _, folder := range plan.Folders() {
		rules = append(rules, rule{folder.Path, folder.Access.allowed(), folder.Access == ReadWrite})
	}
	for _, deny := range plan.MandatoryDenies() {
		rules = append(rules, rule{deny, false, false})
	}
	for _, exception := range plan.DenyExceptions() {
		rules = append(rules, rule{exception.Path, true, exception.Access == ReadWrite})
	}
	best, depth := rule{}, -1
	for _, r := range rules {
		switch {
		case path != r.path && !within(path, r.path):
		case len(r.path) > depth:
			best, depth = r, len(r.path)
		case len(r.path) == depth:
			// Same path: deny beats write beats read.
			best.read, best.write = best.read && r.read, best.write && r.write
		}
	}
	write = best.write
	for _, deny := range plan.WriteDenies() {
		if (path == deny || within(path, deny)) && len(deny) >= depth {
			write = false
		}
	}
	return best.read, write
}

func writeExe(t *testing.T, path string) string {
	t.Helper()
	mkdir(t, filepath.Dir(path))
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	return path
}

func expectAccess(t *testing.T, plan *Plan, path string, read, write bool) {
	t.Helper()
	if r, w := access(plan, path); r != read || w != write {
		t.Errorf("%s: read %v write %v; want read %v write %v", path, r, w, read, write)
	}
}

func TestInstalledHelperIsReadOnlyInsideDeniedState(t *testing.T) {
	env := newTestEnv(t)
	state := mkdir(t, filepath.Join(env.home, palinurusStateDir))
	bin := filepath.Join(state, "bin")
	exe := writeExe(t, filepath.Join(bin, "palinurus-helper"))
	env.HelperExe = exe
	plan, err := prepare(t, env.Env, FolderRight{Path: env.home, Access: ReadWrite})
	if err != nil {
		t.Fatal(err)
	}
	if plan.HelperExe() != exe || !slices.Contains(plan.WriteDenies(), bin) || !slices.Contains(plan.MandatoryDenies(), state) {
		t.Fatalf("exe %q, write denies %q, denies %q", plan.HelperExe(), plan.WriteDenies(), plan.MandatoryDenies())
	}
	if !slices.Contains(plan.DenyExceptions(), Folder{Path: exe, Access: ReadOnly}) {
		t.Fatalf("exceptions = %+v", plan.DenyExceptions())
	}
	expectAccess(t, plan, exe, true, false)
	expectAccess(t, plan, bin, false, false)
	expectAccess(t, plan, filepath.Join(bin, "replacement"), false, false)
	expectAccess(t, plan, filepath.Join(state, "workspaces.json"), false, false)
	expectAccess(t, plan, state, false, false)
	expectAccess(t, plan, filepath.Join(env.home, "project"), true, true)
}

func TestDevHelperFolderIsWriteDeniedOnly(t *testing.T) {
	env := newTestEnv(t)
	project := mkdir(t, filepath.Join(env.home, "project"))
	bin := filepath.Join(project, "dist")
	exe := writeExe(t, filepath.Join(bin, "palinurus-helper"))
	link := filepath.Join(env.home, "helper-link")
	if err := os.Symlink(exe, link); err != nil {
		t.Fatal(err)
	}
	env.HelperExe = link
	plan, err := prepare(t, env.Env, FolderRight{Path: project, Access: ReadWrite})
	if err != nil {
		t.Fatal(err)
	}
	if plan.HelperExe() != exe || slices.Contains(plan.MandatoryDenies(), bin) || !slices.Contains(plan.WriteDenies(), bin) {
		t.Fatalf("exe %q, write denies %q, denies %q", plan.HelperExe(), plan.WriteDenies(), plan.MandatoryDenies())
	}
	expectAccess(t, plan, exe, true, false)
	expectAccess(t, plan, bin, true, false)
	expectAccess(t, plan, filepath.Join(bin, "new"), true, false)
	expectAccess(t, plan, filepath.Join(project, "main.go"), true, true)
	for _, path := range []string{bin, mkdir(t, filepath.Join(bin, "sub"))} {
		if _, err := prepare(t, env.Env, FolderRight{Path: path, Access: ReadWrite}); rightsKind(t, err) != ErrWriteProtected {
			t.Errorf("write grant of %s: %v", path, err)
		}
	}
	// Reading the helper's folder is harmless and stays allowed.
	if _, err := prepare(t, env.Env, FolderRight{Path: bin, Access: ReadOnly}); err != nil {
		t.Fatalf("read grant of %s: %v", bin, err)
	}
}

func TestHelperInSharedFolderKeepsItReadable(t *testing.T) {
	env := newTestEnv(t)
	shared := mkdir(t, filepath.Join(outsideTemp(t), "bin"))
	exe := writeExe(t, filepath.Join(shared, "palinurus-helper"))
	writeExe(t, filepath.Join(shared, "git"))
	env.HelperExe = exe
	plan, err := prepare(t, env.Env, FolderRight{Path: shared, Access: ReadOnly})
	if err != nil {
		t.Fatal(err)
	}
	if slices.Contains(plan.MandatoryDenies(), shared) {
		t.Fatalf("shared folder is read-denied: %q", plan.MandatoryDenies())
	}
	expectAccess(t, plan, filepath.Join(shared, "git"), true, false)
	expectAccess(t, plan, exe, true, false)
}

func TestPersistencePathsAreWriteDenied(t *testing.T) {
	env := newTestEnv(t)
	account := mkdir(t, filepath.Join(env.home, ".agy-account-work"))
	bin := mkdir(t, filepath.Join(outsideTemp(t), "bin"))
	env.ExtraWriteDenies = []OwnedPath{
		{Path: bin}, {Path: filepath.Join(env.home, "moved-codex"), Owner: OwnerCodex},
		// A PATH entry covering home would refuse every grant; it is skipped.
		{Path: env.home}, {Path: "/"}, {Path: "relative/bin"},
	}
	plan, err := prepare(t, env.Env, FolderRight{Path: env.home, Access: ReadWrite}, FolderRight{Path: bin, Access: ReadOnly})
	if err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{".zshrc", ".zprofile", ".zshenv", ".zlogin", ".bashrc", ".bash_profile", ".profile",
		".config/fish/config.fish", "Library/LaunchAgents/evil.plist", ".codex/rules/default.rules", ".claude/settings.json",
		".claude.json", ".gemini/config/mcp_config.json", ".agents/skills/x/SKILL.md", ".config/opencode/opencode.json", ".local/share/opencode/x",
		".omp/agent/mcp.json", ".agy-account-work/x", "moved-codex/config.toml"} {
		expectAccess(t, plan, filepath.Join(env.home, rel), true, false)
	}
	expectAccess(t, plan, filepath.Join(bin, "codex"), true, false)
	expectAccess(t, plan, filepath.Join(env.home, "project", "main.go"), true, true)
	if slices.Contains(plan.WriteDenies(), env.home) || slices.Contains(plan.WriteDenies(), "/") {
		t.Fatalf("write denies cover home: %q", plan.WriteDenies())
	}
	if slices.ContainsFunc(plan.MandatoryDenies(), func(deny string) bool { return deny == bin || deny == account }) {
		t.Fatal("a write deny became a read deny")
	}
	if got := plan.OwnWriteDenies(OwnerCodex); !slices.Equal(got, []string{filepath.Join(env.home, ".codex"), filepath.Join(env.home, "moved-codex")}) {
		t.Fatalf("codex's own = %q", got)
	}
	if got := plan.OwnWriteDenies(OwnerAgy); !slices.Equal(got, []string{filepath.Join(env.home, ".gemini"), filepath.Join(env.home, ".agents"), account}) {
		t.Fatalf("agy's own = %q", got)
	}
	if got := plan.OwnWriteDenies(""); got != nil {
		t.Fatalf("no owner = %q", got)
	}
	inside := mkdir(t, filepath.Join(env.home, ".claude", "projects"))
	if _, err := prepare(t, env.Env, FolderRight{Path: inside, Access: ReadWrite}); rightsKind(t, err) != ErrWriteProtected {
		t.Fatalf("write grant inside ~/.claude: %v", err)
	}
	if _, err := prepare(t, env.Env, FolderRight{Path: inside, Access: ReadOnly}); err != nil {
		t.Fatalf("read grant inside ~/.claude: %v", err)
	}
}

// A search folder that is home or above keeps only the CLI binary names
// write-denied, so a fake CLI cannot be created there.
func TestHomeOnThePathDeniesOnlyCLINames(t *testing.T) {
	env := newTestEnv(t)
	env.ExtraWriteDenies = []OwnedPath{{Path: env.home, Search: true}, {Path: env.home}}
	plan, err := prepare(t, env.Env, FolderRight{Path: env.home, Access: ReadWrite})
	if err != nil {
		t.Fatal(err)
	}
	if slices.Contains(plan.WriteDenies(), env.home) {
		t.Fatal("home itself is write-denied")
	}
	for _, name := range CLIBinaryNames {
		expectAccess(t, plan, filepath.Join(env.home, name), true, false)
	}
	expectAccess(t, plan, filepath.Join(env.home, "notes.txt"), true, true)
	expectAccess(t, plan, filepath.Join(env.home, "codex-notes"), true, true)
}

func TestConfigFileTargetsFollowEveryHopOutOfTheRoot(t *testing.T) {
	base := outsideTemp(t)
	root := mkdir(t, filepath.Join(base, ".codex"))
	dotfiles := mkdir(t, filepath.Join(base, "dotfiles", "real"))
	final := filepath.Join(dotfiles, "hooks.json")
	if err := os.WriteFile(final, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	hop := filepath.Join(base, "dotfiles", "hooks.json")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.Symlink("real/hooks.json", hop))
	must(os.Symlink(hop, filepath.Join(root, "hooks.json")))
	must(os.MkdirAll(filepath.Join(root, "conf"), 0o700))
	must(os.WriteFile(filepath.Join(root, "conf", "c.toml"), nil, 0o600))
	must(os.Symlink("conf/c.toml", filepath.Join(root, "config.toml")))
	must(os.WriteFile(filepath.Join(root, "AGENTS.md"), nil, 0o600))

	paths, outside := ConfigFileTargets(root, []string{
		filepath.Join(root, "hooks.json"), filepath.Join(root, "config.toml"),
		filepath.Join(root, "AGENTS.md"), filepath.Join(root, "missing.json"),
	})
	if want := []OwnedPath{{Path: hop, LinkTarget: final}, {Path: final}}; !slices.Equal(paths, want) {
		t.Fatalf("paths = %+v; want %+v", paths, want)
	}
	if !slices.Equal(outside, []string{"hooks.json"}) {
		t.Fatalf("outside = %q", outside)
	}
	// As write denies they keep the files readable but not writable.
	env := newTestEnv(t)
	env.ExtraWriteDenies = paths
	plan, err := prepare(t, env.Env, FolderRight{Path: base, Access: ReadWrite})
	if err != nil {
		t.Fatal(err)
	}
	expectAccess(t, plan, final, true, false)
	expectAccess(t, plan, hop, true, false)
	expectAccess(t, plan, filepath.Join(dotfiles, "other"), true, true)
}

// A denied path reached through symlinks is denied at the target and at
// every link on the way, so no link can be pointed elsewhere.
func TestWriteDeniesCoverEveryLinkOnTheWay(t *testing.T) {
	env := newTestEnv(t)
	dot := mkdir(t, filepath.Join(env.home, "dot", "claude"))
	realConfig := mkdir(t, filepath.Join(env.home, "dot", "config"))
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.Symlink(dot, filepath.Join(env.home, ".claude")))
	// A folder link in the middle: ~/.config/fish passes through ~/.config.
	must(os.Symlink("dot/config", filepath.Join(env.home, ".config")))
	mkdir(t, filepath.Join(realConfig, "fish"))
	plan, err := prepare(t, env.Env, FolderRight{Path: env.home, Access: ReadWrite})
	if err != nil {
		t.Fatal(err)
	}
	entries := plan.WriteDenyEntries()
	for _, want := range []OwnedPath{
		{Path: filepath.Join(env.home, ".claude"), Owner: OwnerClaude, LinkTarget: dot},
		{Path: dot, Owner: OwnerClaude},
		{Path: filepath.Join(env.home, ".config"), LinkTarget: realConfig},
		{Path: filepath.Join(realConfig, "fish")},
	} {
		if !slices.Contains(entries, want) {
			t.Errorf("write denies miss %+v", want)
		}
	}
	expectAccess(t, plan, filepath.Join(env.home, ".claude"), true, false)
	expectAccess(t, plan, filepath.Join(env.home, ".config"), true, false)
}
