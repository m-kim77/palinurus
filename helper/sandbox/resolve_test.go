package sandbox

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// realTempDir returns a test folder by its canonical path.
func realTempDir(t *testing.T) string {
	t.Helper()
	dir, err := openCanonical(t.TempDir(), true)
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

func mkdir(t *testing.T, path string) string {
	t.Helper()
	if err := os.MkdirAll(path, 0o700); err != nil {
		t.Fatal(err)
	}
	return path
}

func resolveOne(t *testing.T, path string, access Access) (string, error) {
	t.Helper()
	folders, err := Resolve(Rights{Folders: []FolderRight{{Path: path, Access: access}}})
	if err != nil {
		return "", err
	}
	return folders[0].Path, nil
}

func TestResolveMapsPathErrors(t *testing.T) {
	base := realTempDir(t)
	file := filepath.Join(base, "file.txt")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	loopA, loopB := filepath.Join(base, "loop-a"), filepath.Join(base, "loop-b")
	if err := os.Symlink(loopB, loopA); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(loopA, loopB); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		path string
		want ErrorKind
	}{
		{filepath.Join(base, "missing"), ErrNotFound},
		{filepath.Join(file, "below"), ErrNotFound},
		{file, ErrNotDirectory},
		{loopA, ErrSymlinkLoop},
		{filepath.Join(base, strings.Repeat("a", 300)), ErrNameTooLong},
		{"/", ErrRootFolder},
		{"/private/../", ErrRootFolder},
		{"/System/Volumes/Data", ErrRootFolder},
		{"/System/Volumes/Data/", ErrRootFolder},
	} {
		_, err := resolveOne(t, tc.path, ReadOnly)
		if got := rightsKind(t, err); got != tc.want {
			t.Errorf("%s: kind = %q; want %q", tc.path, got, tc.want)
		}
	}
	// Off folders must exist too, so their deny rule names a real path.
	if _, err := resolveOne(t, filepath.Join(base, "gone"), Off); rightsKind(t, err) != ErrNotFound {
		t.Errorf("missing off folder: %v", err)
	}
}

func TestPathErrorKinds(t *testing.T) {
	for errno, want := range map[syscall.Errno]ErrorKind{
		syscall.EIO: ErrIO, syscall.EACCES: ErrUnreadable, syscall.EPERM: ErrUnreadable,
		syscall.ENOENT: ErrNotFound, syscall.EINVAL: ErrOpenFailed,
	} {
		if got := rightsKind(t, pathError("/nowhere/x", errno)); got != want {
			t.Errorf("%v: kind = %q; want %q", errno, got, want)
		}
	}
	if msg := (&RightsError{Kind: ErrNotFound, Path: "/a/b"}).UserMessage(); !strings.Contains(msg, "옮겨졌거나 지워졌습니다") {
		t.Errorf("not found message = %q", msg)
	}
}

func TestResolveUnreadableFolders(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads every folder")
	}
	base := realTempDir(t)
	locked := mkdir(t, filepath.Join(base, "Locked"))
	if err := os.Chmod(locked, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0o700) })
	if _, err := resolveOne(t, locked, ReadOnly); rightsKind(t, err) != ErrUnreadable {
		t.Fatalf("ro: %v", err)
	}
	// An off folder keeps its canonical name even though it cannot be opened.
	alias := filepath.Join(base, "locked")
	if !caseInsensitive(t, base) {
		alias = locked
	}
	got, err := resolveOne(t, alias, Off)
	if err != nil || got != locked {
		t.Fatalf("off = %q, %v; want %q", got, err, locked)
	}
}

func TestResolveFollowsSymlinksToTarget(t *testing.T) {
	base := realTempDir(t)
	target := mkdir(t, filepath.Join(base, "target"))
	link := filepath.Join(base, "link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if got, err := resolveOne(t, link+"/", ReadWrite); err != nil || got != target {
		t.Fatalf("link = %q, %v; want %q", got, err, target)
	}
	// t.TempDir is under /var, a symlink to /private/var.
	if !strings.HasPrefix(target, "/private/") && strings.HasPrefix(os.TempDir(), "/var/") {
		t.Fatalf("canonical path %q kept the /var alias", target)
	}
}

// caseInsensitive reports whether the volume holding dir ignores case.
func caseInsensitive(t *testing.T, dir string) bool {
	t.Helper()
	probe := mkdir(t, filepath.Join(dir, "CaseProbe"))
	defer os.Remove(probe)
	_, err := os.Stat(filepath.Join(dir, "caseprobe"))
	return err == nil
}

func TestResolveCaseAliasesShareOneCanonicalPath(t *testing.T) {
	base := realTempDir(t)
	if !caseInsensitive(t, base) {
		t.Skip("the test volume is case-sensitive")
	}
	proj := mkdir(t, filepath.Join(base, "Proj"))
	secret := mkdir(t, filepath.Join(proj, "secret"))
	folders, err := Resolve(Rights{Folders: []FolderRight{
		{Path: filepath.Join(base, "Proj"), Access: ReadWrite},
		{Path: filepath.Join(base, "PROJ", "SECRET"), Access: Off},
		{Path: filepath.Join(base, "proj"), Access: Off},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if folders[1].Path != secret || folders[2].Path != proj {
		t.Fatalf("folders = %+v", folders)
	}
	plan := Build(folders, false, SessionDirs{Temp: "/t"}, Denies{})
	if got := plan.Folders(); len(got) != 2 || got[0] != (Folder{proj, Off}) {
		t.Fatalf("one folder got two rights: %+v", got)
	}
	nested := Build(folders[:2], false, SessionDirs{Temp: "/t"}, Denies{})
	if got := nested.OffInsideAllowed(); len(got) != 1 || got[0] != secret {
		t.Fatalf("off inside = %q, off = %q", got, nested.Off())
	}
}

func TestResolveUnicodeFormsShareOneCanonicalPath(t *testing.T) {
	base := realTempDir(t)
	nfd := mkdir(t, filepath.Join(base, "\u1112\u1161\u11ab")) // 한, decomposed
	if _, err := os.Stat(filepath.Join(base, "\ud55c")); err != nil {
		t.Skip("the test volume is normalization-sensitive")
	}
	folders, err := Resolve(Rights{Folders: []FolderRight{
		{Path: filepath.Join(base, "\ud55c"), Access: ReadWrite}, // 한, composed
		{Path: nfd, Access: Off},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if folders[0].Path != folders[1].Path {
		t.Fatalf("NFC %+q and NFD %+q differ", folders[0].Path, folders[1].Path)
	}
	if got := Build(folders, false, SessionDirs{Temp: "/t"}, Denies{}).Folders(); len(got) != 1 || got[0].Access != Off {
		t.Fatalf("folders = %+v", got)
	}
}

func TestResolveFirmlinkAlias(t *testing.T) {
	base := realTempDir(t)
	alias := "/System/Volumes/Data" + base
	if _, err := os.Stat(alias); err != nil {
		t.Skip("no /System/Volumes/Data firmlink here")
	}
	if got, err := resolveOne(t, alias, ReadOnly); err != nil || got != base {
		t.Fatalf("firmlink alias = %q, %v; want %q", got, err, base)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	canonicalHome, err := openCanonical(home, false)
	if err != nil {
		t.Fatal(err)
	}
	library := "/System/Volumes/Data" + canonicalHome + "/Library"
	if got, err := openCanonical(library, false); err != nil || !within(got, canonicalHome) {
		t.Fatalf("%s = %q, %v; want inside %q", library, got, err, canonicalHome)
	}
}

func TestSymlinkAndTargetMergeToStricterRight(t *testing.T) {
	base := realTempDir(t)
	target := mkdir(t, filepath.Join(base, "photos"))
	link := filepath.Join(base, "shortcut")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	folders, err := Resolve(Rights{Folders: []FolderRight{
		{Path: link, Access: ReadWrite},
		{Path: target, Access: ReadOnly},
	}})
	if err != nil {
		t.Fatal(err)
	}
	plan := Build(folders, false, SessionDirs{Temp: "/session-tmp"}, Denies{})
	if got := plan.Folders(); len(got) != 1 || got[0] != (Folder{Path: target, Access: ReadOnly}) {
		t.Fatalf("folders = %+v; want the target read-only once", got)
	}
	if rw := plan.ReadWrite(); len(rw) != 0 {
		t.Fatalf("the link's right survived: %v", rw)
	}
}

func TestPrepareRefusesAFolderThatNowLeadsElsewhere(t *testing.T) {
	root, err := openCanonical(t.TempDir(), true)
	if err != nil {
		t.Fatal(err)
	}
	docs := mkdir(t, filepath.Join(root, "docs"))
	other := mkdir(t, filepath.Join(root, "other"))
	rights := Rights{Folders: []FolderRight{{Path: docs, Access: ReadOnly}}}
	folders, err := Resolve(rights)
	if err != nil {
		t.Fatal(err)
	}
	if err := RefuseMoved(rights, folders); err != nil {
		t.Fatalf("an unchanged folder was refused: %v", err)
	}
	if err := os.Remove(docs); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(other, docs); err != nil {
		t.Fatal(err)
	}
	folders, err = Resolve(rights)
	if err != nil {
		t.Fatal(err)
	}
	var refused *RightsError
	if err := RefuseMoved(rights, folders); !errors.As(err, &refused) || refused.Kind != ErrMoved || refused.Path != docs {
		t.Fatalf("RefuseMoved = %v, want moved_folder for %s", err, docs)
	}
}
