package adapter

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// internetPlan is a protected session that may use the internet: the case
// where a sandbox is most likely to leave listening open.
func internetPlan(t *testing.T) (*sandbox.Plan, string, string) {
	t.Helper()
	if runtime.GOOS != "darwin" {
		t.Skip("folder protection is built for macOS")
	}
	userHome, err := os.UserHomeDir()
	if err != nil {
		t.Skip("no home folder")
	}
	caches := filepath.Join(userHome, "Library", "Caches")
	if err := os.MkdirAll(caches, 0o700); err != nil {
		t.Fatal(err)
	}
	base, err := os.MkdirTemp(caches, "palinurus-bind-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(base) })
	base, _ = sandbox.CanonicalPath(base)
	project := filepath.Join(base, "project")
	exe := filepath.Join(base, "state", "bin", "palinurus-helper")
	for path, mode := range map[string]os.FileMode{exe: 0o700, filepath.Join(project, "a.txt"): 0o600} {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("x\n"), mode); err != nil {
			t.Fatal(err)
		}
	}
	helperRoot, err := os.MkdirTemp(os.TempDir(), "palinurus-helper-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(helperRoot) })
	plan, err := sandbox.Prepare(sandbox.Rights{Internet: true, Folders: []sandbox.FolderRight{{Path: project, Access: sandbox.ReadWrite}}},
		sandbox.Env{Home: base, TempParent: os.TempDir(), HelperRoot: helperRoot, HelperExe: exe, PID: os.Getpid()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(plan.SessionDir()) })
	if !plan.Internet() {
		t.Fatal("plan has no internet")
	}
	return plan, base, project
}

// With the internet on, a Codex shell cannot signal a process outside its
// sandbox (so it cannot kill a hub), and listening is a known gap.
func TestCodexSandboxInternetListenGap(t *testing.T) {
	codexPath, err := exec.LookPath("codex")
	if err != nil {
		t.Skip("codex is not installed")
	}
	plan, base, project := internetPlan(t)
	realHome := filepath.Join(base, ".codex")
	if err := os.MkdirAll(realHome, 0o700); err != nil {
		t.Fatal(err)
	}
	c := Codex{BinaryPath: codexPath, CodexHome: realHome, Home: base}
	if support := c.Protect(plan, project); support.Failure != "" || !support.Applied {
		t.Fatalf("protect = %+v", support)
	}
	home := filepath.Join(plan.ConfigDir(), codexSessionHomeName)
	port := freePort(t)
	victim := exec.Command("/bin/sleep", "60")
	if err := victim.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = victim.Process.Kill(); _ = victim.Wait() })
	if out, killed := runInCodexSandbox(codexPath, plan, home, `kill "$1"`, strconv.Itoa(victim.Process.Pid)); killed {
		t.Errorf("a Codex shell signalled a process outside its sandbox (%s)", out)
	}
	// Known gap, not a pass: with the internet on, Codex's own profile
	// leaves listening open on every address (allow_local_binding in its
	// permission profile has no effect without its network proxy). The
	// session-proof protocol (a hub cannot choose the session it proves)
	// covers it; this logs the state so a Codex update that closes it shows.
	for _, addr := range bridgeProbeAddrs {
		_, refused := runInCodexSandbox(codexPath, plan, home, refusedProbe(addr, port))
		t.Logf("codex with the internet on: listening on %s refused = %v", addr, refused)
	}
}

// With the internet on, a Claude Code shell still cannot listen on the bridge port.
func TestClaudeSandboxInternetCannotListen(t *testing.T) {
	claudePath, err := exec.LookPath("claude")
	if err != nil {
		t.Skip("claude is not installed")
	}
	plan, base, project := internetPlan(t)
	t.Cleanup(func() { removeClaudeTempRecords(base) })
	c := Claude{BinaryPath: claudePath, Home: base}
	if support := c.Protect(plan, project); support.Failure != "" || !support.Applied {
		t.Fatalf("protect = %+v", support)
	}
	port := freePort(t)
	victim := exec.Command("/bin/sleep", "60")
	if err := victim.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = victim.Process.Kill(); _ = victim.Wait() })
	cmds := []string{refusedProbe("127.0.0.1", port), refusedProbe("0.0.0.0", port),
		"! kill " + strconv.Itoa(victim.Process.Pid)}
	got := runClaudeShellCases(t, claudePath, plan, project, base, len(cmds), func(i int) string { return cmds[i] })
	if !got[0] || !got[1] {
		t.Errorf("listening on the bridge port was not refused with the internet on: loopback %v, all %v", got[0], got[1])
	}
	if !got[2] {
		t.Error("a Claude Code shell signalled a process outside its sandbox")
	}
}
