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

func TestHelperExecutableFolderIsDenied(t *testing.T) {
	env := newTestEnv(t)
	project := mkdir(t, filepath.Join(env.home, "project"))
	bin := mkdir(t, filepath.Join(project, "dist"))
	exe := filepath.Join(bin, "palinurus-helper")
	if err := os.WriteFile(exe, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(env.home, "helper-link")
	if err := os.Symlink(exe, link); err != nil {
		t.Fatal(err)
	}
	env.HelperExe = link
	plan, err := prepare(t, env.Env, FolderRight{Path: project, Access: ReadWrite})
	if err != nil {
		t.Fatal(err)
	}
	if !denied(plan, exe) || !slices.Contains(plan.MandatoryDenies(), bin) {
		t.Fatalf("denies %q miss %q", plan.MandatoryDenies(), bin)
	}
	for _, path := range []string{bin, mkdir(t, filepath.Join(bin, "sub"))} {
		if _, err := prepare(t, env.Env, FolderRight{Path: path, Access: ReadWrite}); rightsKind(t, err) != ErrProtected {
			t.Errorf("grant of %s: %v", path, err)
		}
	}
}
