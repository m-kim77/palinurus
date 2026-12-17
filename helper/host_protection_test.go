package main

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/transport"
	"github.com/m-kim77/palinurus/helper/workspace"
)

const printEnvScript = "stty -echo; printf 'tmp:%s|cwd:%s\\n' \"$TMPDIR\" \"$PWD\"; exec /bin/sleep 30"

type protectionFixture struct {
	client testClient
	id     string
	dir    string
}

func newProtectionFixture(t *testing.T, tweak func(*hostConfig)) protectionFixture {
	t.Helper()
	// The user's temp folder is a mandatory deny, so the granted folder
	// lives elsewhere.
	home, dir := t.TempDir(), outsideTempDir(t)
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(dir, "developer", "project")
	if err != nil {
		t.Fatal(err)
	}
	config := hostConfig{
		workspaces: store, folders: testFolders{dir: dir}, home: home,
		tempRoot: t.TempDir(), tempParent: os.TempDir(),
		presets: []agentPreset{{id: "fixture", adapter: testPreset{script: printEnvScript}}},
	}
	if tweak != nil {
		tweak(&config)
	}
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	return protectionFixture{client: newTestClient(t, config), id: record.ID, dir: realDir}
}

func outsideTempDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/private/tmp", "pal-host-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func (f protectionFixture) start(extra map[string]any) {
	message := map[string]any{"type": "start", "workspace_id": f.id, "agent": "fixture", "cols": 80, "rows": 24}
	for k, v := range extra {
		message[k] = v
	}
	f.client.send(message)
}

// startedEnv waits for started and returns the protection and the CLI's TMPDIR and cwd.
func (f protectionFixture) startedEnv() (sandbox.Status, string, string) {
	f.client.Helper()
	started := f.client.receive("started")
	if started.Protection == nil || started.Protection.Reasons == nil {
		f.client.Fatal("started has no protection status")
	}
	f.client.receive("activity")
	line := strings.TrimSuffix(f.client.collect("\r\n"), "\r\n")
	tmp, cwd, _ := strings.Cut(strings.TrimPrefix(line, "tmp:"), "|cwd:")
	return *started.Protection, tmp, cwd
}

func (f protectionFixture) refused() *sandbox.Status {
	f.client.Helper()
	reply := f.client.receive("error")
	if reply.Code != "protection_failed" || reply.Protection == nil || reply.Protection.Level != sandbox.LevelRed ||
		!reply.Protection.NeedsConfirm || len(reply.Protection.Reasons) == 0 {
		f.client.Fatalf("refusal = %+v (%+v)", reply, reply.Protection)
	}
	requireSafeMessage(f.client.T, reply, f.dir)
	return reply.Protection
}

// sessionFolders lists this process's protected-session folders.
func sessionFolders(t *testing.T) []string {
	t.Helper()
	entries, err := os.ReadDir(os.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, entry := range entries {
		if pid, ok := sandbox.SessionDirPID(entry.Name()); ok && pid == os.Getpid() {
			names = append(names, entry.Name())
		}
	}
	return names
}

func rights(folders ...map[string]string) map[string]any {
	return map[string]any{"folders": folders, "internet": false}
}

func TestOldStartWithoutRightsKeepsTodaysLaunch(t *testing.T) {
	f := newProtectionFixture(t, nil)
	f.start(nil)
	status, tmp, cwd := f.startedEnv()
	if status.Level != sandbox.LevelNone || len(status.Reasons) != 0 || status.NeedsConfirm {
		t.Fatalf("status = %+v", status)
	}
	if tmp != os.Getenv("TMPDIR") || cwd != f.dir {
		t.Fatalf("TMPDIR %q, cwd %q changed", tmp, cwd)
	}
	if names := sessionFolders(t); len(names) != 0 {
		t.Fatalf("made a session folder: %v", names)
	}
}

func TestRightsWithoutCLISupportStartOrangeWithSessionTemp(t *testing.T) {
	f := newProtectionFixture(t, nil)
	f.start(map[string]any{"rights": rights(map[string]string{"path": f.dir, "access": "rw"})})
	status, tmp, cwd := f.startedEnv()
	if status.Level != sandbox.LevelOrange || !slices.Equal(status.Reasons, []string{sandbox.MsgNotApplied}) || status.NeedsConfirm {
		t.Fatalf("status = %+v", status)
	}
	root := filepath.Dir(tmp)
	if pid, ok := sandbox.SessionDirPID(filepath.Base(root)); !ok || pid != os.Getpid() || len(tmp) > sandbox.MaxTempDirBytes ||
		strings.HasPrefix(tmp, "/tmp/") || strings.HasPrefix(tmp, "/private/tmp/") {
		t.Fatalf("TMPDIR = %q", tmp)
	}
	for _, dir := range []string{root, tmp, filepath.Join(root, "c")} {
		if info, err := os.Stat(dir); err != nil || info.Mode().Perm() != 0o700 {
			t.Fatalf("%s: %v, %v", dir, info, err)
		}
	}
	if cwd != f.dir {
		t.Fatalf("cwd = %q; the start folder is not applied in this step", cwd)
	}
	f.client.send(map[string]any{"type": "stop", "session_id": f.activeID()})
	f.waitExit()
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatalf("session folder still there after exit: %v", err)
	}
}

func (f protectionFixture) waitExit() {
	f.client.Helper()
	for {
		raw, err := transport.Read(f.client.out)
		if err != nil {
			f.client.Fatal(err)
		}
		if strings.Contains(string(raw), `"type":"exit"`) {
			return
		}
	}
}

func (f protectionFixture) activeID() string {
	f.client.send(map[string]any{"type": "hello", "version": version})
	hello := f.client.receive("hello")
	if hello.Session == nil {
		f.client.Fatal("no running session")
	}
	return hello.Session.SessionID
}

func TestRedProtectionNeedsConfirmEveryTime(t *testing.T) {
	f := newProtectionFixture(t, nil)
	missing := map[string]any{"rights": rights(map[string]string{"path": filepath.Join(f.dir, "gone"), "access": "ro"})}

	f.start(missing)
	if reason := f.refused().Reasons[0]; !strings.Contains(reason, "‘gone’") || !strings.Contains(reason, "옮겨졌거나 지워졌습니다") {
		t.Fatalf("reason = %q", reason)
	}
	if names := sessionFolders(t); len(names) != 0 {
		t.Fatalf("left a session folder: %v", names)
	}

	f.start(map[string]any{"confirm_unprotected": true, "rights": missing["rights"]})
	status, tmp, _ := f.startedEnv()
	if status.Level != sandbox.LevelRed || status.NeedsConfirm || tmp != os.Getenv("TMPDIR") ||
		status.Reasons[len(status.Reasons)-1] != sandbox.MsgStartedUnprotected {
		t.Fatalf("confirmed start: status %+v, TMPDIR %q", status, tmp)
	}

	// The confirmation is not remembered.
	f.start(missing)
	f.refused()
}

func TestInvalidRightsAreRed(t *testing.T) {
	f := newProtectionFixture(t, nil)
	for _, bad := range []any{
		rights(map[string]string{"path": f.dir, "access": "write"}),
		rights(map[string]string{"path": "relative/dir", "access": "rw"}),
		rights(map[string]string{"path": f.dir + "\x00x", "access": "rw"}),
		rights(map[string]string{"path": "/System/Volumes/Data", "access": "ro"}),
		map[string]any{"folders": slices.Repeat([]map[string]string{{"path": f.dir, "access": "ro"}}, sandbox.MaxFolders+1)},
	} {
		f.start(map[string]any{"rights": bad})
		f.refused()
	}
}

func TestRightsWithSharedTmpParentAreRed(t *testing.T) {
	f := newProtectionFixture(t, func(c *hostConfig) { c.tempParent = "/tmp" })
	f.start(map[string]any{"rights": rights()})
	if reason := f.refused().Reasons[0]; reason != "세션 임시 폴더를 만들지 못했습니다." {
		t.Fatalf("reason = %q", reason)
	}
}

func TestSlowPreparationTimesOutRed(t *testing.T) {
	release := make(chan struct{})
	finished := make(chan string, 1)
	var calls atomic.Int32
	slow := func(rights sandbox.Rights, env sandbox.Env) (*sandbox.Plan, error) {
		calls.Add(1)
		<-release
		plan, err := sandbox.Prepare(rights, env)
		finished <- plan.SessionDir()
		return plan, err
	}
	f := newProtectionFixture(t, func(c *hostConfig) {
		c.prepare, c.prepareTimeout = slow, 50*time.Millisecond
	})
	f.start(map[string]any{"rights": rights()})
	if reason := f.refused().Reasons[0]; reason != sandbox.MsgPrepareTimeout {
		t.Fatalf("reason = %q", reason)
	}

	// While the first check is stuck, a new start is red at once and does
	// not start another check.
	f.start(map[string]any{"rights": rights()})
	if reason := f.refused().Reasons[0]; reason != sandbox.MsgPrepareTimeout {
		t.Fatalf("reason = %q", reason)
	}
	// The start slot is free: an unprotected start goes ahead.
	f.start(map[string]any{"rights": rights(), "confirm_unprotected": true})
	if status, _, _ := f.startedEnv(); status.Level != sandbox.LevelRed {
		t.Fatalf("status = %+v", status)
	}
	if n := calls.Load(); n != 1 {
		t.Fatalf("prepare ran %d times; want 1", n)
	}

	// A late result leaves nothing behind. It is discarded only after the
	// check is marked finished, so the next start checks again.
	close(release)
	waitRemoved(t, <-finished)
	f.start(map[string]any{"rights": rights()})
	for {
		raw, err := transport.Read(f.client.out)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(raw), `"type":"error"`) {
			t.Fatalf("checks did not resume: %s", raw)
		}
		if strings.Contains(string(raw), `"type":"started"`) {
			break
		}
	}
	if n := calls.Load(); n != 2 {
		t.Fatalf("prepare ran %d times; want 2", n)
	}
	<-finished
}

func TestOrangeNeedingConfirmKeepsThePlan(t *testing.T) {
	const reason = "모델 호출 때문에 인터넷을 끌 수 없습니다"
	f := newProtectionFixture(t, func(c *hostConfig) {
		c.support = func(*sandbox.Plan) sandbox.Support {
			return sandbox.Support{Applied: true, VersionVerified: true, Confirm: []string{reason}}
		}
	})
	f.start(map[string]any{"rights": rights()})
	reply := f.client.receive("error")
	if reply.Code != "protection_needs_confirm" || reply.Protection == nil || reply.Protection.Level != sandbox.LevelOrange ||
		!reply.Protection.NeedsConfirm || !slices.Equal(reply.Protection.Reasons, []string{reason}) ||
		strings.Contains(reply.Message, "못해") {
		t.Fatalf("reply = %+v (%+v)", reply, reply.Protection)
	}
	if names := sessionFolders(t); len(names) != 0 {
		t.Fatalf("left a session folder: %v", names)
	}

	f.start(map[string]any{"rights": rights(), "confirm_unprotected": true})
	status, tmp, _ := f.startedEnv()
	if status.Level != sandbox.LevelOrange || status.NeedsConfirm || !slices.Equal(status.Reasons, []string{reason}) {
		t.Fatalf("status = %+v", status)
	}
	if filepath.Base(tmp) != "t" || len(sessionFolders(t)) != 1 {
		t.Fatalf("TMPDIR %q: the plan was dropped", tmp)
	}
}

func waitRemoved(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist); _, err = os.Stat(path) {
		if time.Now().After(deadline) {
			t.Fatalf("late session folder %s was kept", path)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
