package sandbox

import (
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// newTestSessionDirs makes session folders where the helper makes them: in
// the user's temp folder, beside the helper root.
func newTestSessionDirs(t *testing.T) SessionDirs {
	t.Helper()
	dirs, err := NewSessionDirs(os.TempDir(), os.Getpid())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dirs.Root) })
	return dirs
}

func TestSessionDirsArePrivateShortAndOutsideTmp(t *testing.T) {
	dirs := newTestSessionDirs(t)
	for _, dir := range []string{dirs.Root, dirs.Temp, dirs.Config, dirs.MCP} {
		info, err := os.Stat(dir)
		if err != nil || !info.IsDir() || info.Mode().Perm() != 0o700 {
			t.Fatalf("%s: %v, %v", dir, info, err)
		}
		if inSharedTemp(dir) {
			t.Fatalf("%s is under /tmp", dir)
		}
	}
	if filepath.Dir(dirs.Temp) != dirs.Root || filepath.Dir(dirs.Config) != dirs.Root {
		t.Fatalf("dirs = %+v", dirs)
	}
	if pid, ok := SessionDirPID(filepath.Base(dirs.Root)); !ok || pid != os.Getpid() {
		t.Fatalf("root name %q does not carry the pid", dirs.Root)
	}
	if canonical, err := openCanonical(dirs.Temp, false); err != nil || canonical != dirs.Temp {
		t.Fatalf("TMPDIR %q is not canonical (%q, %v)", dirs.Temp, canonical, err)
	}
}

func TestSessionTempHasRoomForUnixSockets(t *testing.T) {
	dirs := newTestSessionDirs(t)
	if len(dirs.Temp) > MaxTempDirBytes {
		t.Fatalf("TMPDIR %q is %d bytes; want at most %d", dirs.Temp, len(dirs.Temp), MaxTempDirBytes)
	}
	socket := filepath.Join(dirs.Temp, strings.Repeat("s", 20))
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatalf("cannot make a socket in TMPDIR: %v", err)
	}
	_ = listener.Close()
}

func TestSessionDirsRefuseSharedTmp(t *testing.T) {
	for _, parent := range []string{"/tmp", "/private/tmp", "", "relative"} {
		if _, err := NewSessionDirs(parent, 1); rightsKind(t, err) != ErrTempFolder {
			t.Errorf("%q: err = %v", parent, err)
		}
	}
	if !inSharedTemp("/private/tmp/claude-501/x") || inSharedTemp("/private/tmpfoo") {
		t.Fatal("shared /tmp check is wrong")
	}
}

func TestSessionDirsRefuseLongTMPDIR(t *testing.T) {
	long := mkdir(t, filepath.Join(realTempDir(t), strings.Repeat("d", MaxTempDirBytes)))
	if _, err := NewSessionDirs(long, 1); rightsKind(t, err) != ErrTempFolder {
		t.Fatalf("err = %v", err)
	}
	if entries, _ := os.ReadDir(long); len(entries) != 0 {
		t.Fatalf("left %v behind", entries)
	}
}

func TestSessionDirPID(t *testing.T) {
	for name, want := range map[string]int{
		"pal-s-42-abcde2": 42, "pal-s-42-ABCDE2": 0, "pal-s-42-abcd": 0, "pal-s-042-abcde2": 0,
		"pal-s-x-abcde2": 0, "pal-s-42-abcde1": 0, "palinurus-helper-42-abc": 0, "pal-s-0-abcdef": 0,
	} {
		if pid, ok := SessionDirPID(name); ok != (want > 0) || ok && pid != want {
			t.Errorf("%q: pid %d, %v; want %d", name, pid, ok, want)
		}
	}
}

func TestNewSessionEnvDirMakesOnlyAPrivateMCPFolder(t *testing.T) {
	parent := t.TempDir()
	first, err := NewSessionEnvDir(parent, 4321)
	if err != nil {
		t.Fatal(err)
	}
	second, err := NewSessionEnvDir(parent, 4321)
	if err != nil {
		t.Fatal(err)
	}
	if first == second {
		t.Fatal("two sessions got the same folder")
	}
	for _, root := range []string{first, second} {
		if pid, ok := SessionDirPID(filepath.Base(root)); !ok || pid != 4321 {
			t.Fatalf("name %q: pid %d ok %v", root, pid, ok)
		}
		for _, dir := range []string{root, filepath.Join(root, SessionMCPName)} {
			info, err := os.Stat(dir)
			if err != nil || !info.IsDir() || info.Mode().Perm() != 0o700 {
				t.Fatalf("%s: %v %v", dir, info, err)
			}
		}
		entries, _ := os.ReadDir(root)
		if len(entries) != 1 {
			t.Fatalf("%s holds %d entries; want only m", root, len(entries))
		}
	}
}

func TestNewSessionEnvDirRefusesTheSharedTempAndNoParent(t *testing.T) {
	for _, parent := range []string{"", "relative", "/tmp", "/private/tmp"} {
		if _, err := NewSessionEnvDir(parent, 1); err == nil {
			t.Errorf("parent %q accepted", parent)
		}
	}
}
