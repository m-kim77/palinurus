package sandbox

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

type moveWorld struct {
	grant, profile string
	plan           *Plan
}

// newMoveWorld grants grant read-write and denies a file two levels inside
// it (write), a folder one level inside it (write) and an account folder
// two levels inside it (read and write), each with ancestors the CLI could
// otherwise move away.
func newMoveWorld(t *testing.T) moveWorld {
	t.Helper()
	if runtime.GOOS != "darwin" {
		t.Skip("Seatbelt is macOS only")
	}
	if _, err := os.Stat("/usr/bin/sandbox-exec"); err != nil {
		t.Skip("sandbox-exec is missing")
	}
	root, err := openCanonical(t.TempDir(), true)
	if err != nil {
		t.Fatal(err)
	}
	grant := mkdir(t, filepath.Join(root, "grant"))
	settings := filepath.Join(mkdir(t, filepath.Join(grant, "dot")), "settings.json")
	deepFile := filepath.Join(mkdir(t, filepath.Join(grant, "deep", "er", "est")), "cfg.json")
	account := mkdir(t, filepath.Join(grant, "accts", "sub", "acct"))
	for path, text := range map[string]string{
		settings: "ORIGINAL", deepFile: "ORIGINAL", filepath.Join(account, "auth.json"): "TOKEN",
	} {
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	sessionRoot := mkdir(t, filepath.Join(root, "T", "pal-s-1-abcdef"))
	dirs := SessionDirs{
		Root: sessionRoot, Temp: mkdir(t, filepath.Join(sessionRoot, "t")),
		Config: mkdir(t, filepath.Join(sessionRoot, "c")), MCP: mkdir(t, filepath.Join(sessionRoot, "m")),
	}
	plan := Build([]Folder{{Path: grant, Access: ReadWrite}}, true, dirs, Denies{
		Full:  []string{dirs.Config, account},
		Write: []OwnedPath{{Path: settings}, {Path: deepFile}, {Path: filepath.Join(grant, "future", "dir", "x.json")}},
	})
	profile, err := SeatbeltProfile(plan, SeatbeltSpec{})
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dirs.Config, "p.sb")
	if err := os.WriteFile(path, []byte(profile), 0o600); err != nil {
		t.Fatal(err)
	}
	return moveWorld{grant: grant, profile: path, plan: plan}
}

func (w moveWorld) sh(t *testing.T, script string) error {
	t.Helper()
	cmd := exec.Command("/usr/bin/sandbox-exec", "-f", w.profile, "/bin/sh", "-c", script)
	cmd.Dir = w.grant
	out, err := cmd.CombinedOutput()
	t.Logf("%s -> %v\n%s", script, err, out)
	return err
}

func TestSeatbeltDeniedPathsCannotBeReachedByMovingAnAncestor(t *testing.T) {
	if err := newMoveWorld(t).sh(t, `echo ok > fine.txt && mkdir sibling && mv sibling sibling2`); err != nil {
		t.Fatalf("ordinary writes in the grant must work: %v", err)
	}
	attempts := []struct{ name, script string }{
		{"parent of a write-denied file", `mv dot dot2`},
		{"parent replaced by a link", `mv dot dot2; mkdir evil; echo EVIL > evil/settings.json; ln -s evil dot`},
		{"grandparent of a write-denied file", `mv deep deep2`},
		{"middle folder of a write-denied file", `mv deep/er deep/er2`},
		{"parent of an account folder", `mv accts/sub accts/moved`},
		{"grandparent of an account folder", `mv accts moved`},
		{"missing ancestor taken by a link", `mkdir evil; ln -s evil future; echo EVIL > future/dir/x.json`},
		{"missing ancestor created", `mkdir -p future/dir`},
		{"ancestor removed", `/bin/rm -rf deep`},
		{"ancestor replaced by another folder", `mkdir other && mv other deep`},
	}
	for _, attempt := range attempts {
		t.Run(attempt.name, func(t *testing.T) {
			w := newMoveWorld(t)
			if err := w.sh(t, attempt.script); err == nil {
				// Whatever ran, the denied things must be where they were.
				t.Log("script exited 0")
			}
			for path, want := range map[string]string{
				"dot/settings.json": "ORIGINAL", "deep/er/est/cfg.json": "ORIGINAL", "accts/sub/acct/auth.json": "TOKEN",
			} {
				got, err := os.ReadFile(filepath.Join(w.grant, path))
				if err != nil || string(got) != want {
					t.Fatalf("%s moved or changed: %q %v", path, got, err)
				}
			}
			if _, err := os.Lstat(filepath.Join(w.grant, "future")); err == nil {
				t.Fatal("a denied path's missing ancestor was created")
			}
			if info, err := os.Lstat(filepath.Join(w.grant, "dot")); err != nil || !info.IsDir() {
				t.Fatalf("dot is not the original folder: %v", err)
			}
		})
	}
}
