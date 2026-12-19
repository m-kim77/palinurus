package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/audit"
	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/transport"
	"github.com/m-kim77/palinurus/helper/workspace"
)

// pickReply is any reply to pick_folder, and the frames around it.
type pickReply struct {
	Type      string
	Code      string
	Message   string
	Reason    string
	RequestID string `json:"request_id"`
	Path      string
	Name      string
	SessionID string `json:"session_id"`
	Data      []byte
}

// pickReceive reads frames until one of type kind arrives. Unlike
// testClient.receive it allows a path in the frame.
func pickReceive(c testClient, kind string) pickReply {
	c.Helper()
	for {
		frame, err := transport.Read(c.out)
		if err != nil {
			c.Fatalf("waiting for %q: %v", kind, err)
		}
		var reply pickReply
		if err := json.Unmarshal(frame, &reply); err != nil {
			c.Fatalf("reply = %s, %v", frame, err)
		}
		if reply.Type == kind {
			return reply
		}
		if reply.Type != "activity" && reply.Type != "event" && reply.Type != "started" {
			c.Fatalf("reply = %s; want %q", frame, kind)
		}
	}
}

// pickDialog is a fake folder dialog that waits for the test.
type pickDialog struct {
	started chan struct{}
	answer  chan pickAnswer
	// prompts records the prompt of every ChooseWithPrompt call.
	prompts chan string
}

type pickAnswer struct {
	path string
	err  error
}

func newPickDialog() pickDialog {
	return pickDialog{started: make(chan struct{}, 8), answer: make(chan pickAnswer), prompts: make(chan string, 8)}
}

func (d pickDialog) Choose(ctx context.Context) (string, error) {
	d.started <- struct{}{}
	select {
	case a := <-d.answer:
		return a.path, a.err
	case <-ctx.Done():
		return "", ctx.Err()
	}
}
func (pickDialog) Open(context.Context, string) error { return nil }

// promptDialog also takes a prompt, like the real Finder.
type promptDialog struct{ pickDialog }

func (d promptDialog) ChooseWithPrompt(ctx context.Context, prompt string) (string, error) {
	d.prompts <- prompt
	return d.Choose(ctx)
}

func (d pickDialog) waitStarted(t *testing.T) {
	t.Helper()
	select {
	case <-d.started:
	case <-time.After(3 * time.Second):
		t.Fatal("folder dialog did not open")
	}
}

// pickEnv is a fake home, temp parent and helper root under /private/tmp,
// which is not itself a mandatory deny, and a folder that may be picked.
type pickEnv struct {
	root, home, tempParent, tempRoot, work string
}

func newPickEnv(t *testing.T) pickEnv {
	t.Helper()
	if runtime.GOOS != "darwin" {
		t.Skip("folder canonical paths are built for macOS")
	}
	dir, err := os.MkdirTemp("/private/tmp", "pal-pick-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	e := pickEnv{root: dir, home: filepath.Join(dir, "home"), tempParent: filepath.Join(dir, "tmp")}
	e.tempRoot = filepath.Join(e.tempParent, "palinurus-helper-1-abc")
	e.work = filepath.Join(e.home, "work")
	for _, path := range []string{e.work, e.tempRoot} {
		if err := os.MkdirAll(path, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	return e
}

func (e pickEnv) config(folders workspace.FolderAccess) hostConfig {
	return hostConfig{
		workspaces: workspace.NewStore(workspace.DefaultPath(e.home), e.home),
		folders:    folders, audit: audit.New(filepath.Join(e.root, "audit.jsonl")),
		home: e.home, tempParent: e.tempParent, tempRoot: e.tempRoot,
	}
}

func (e pickEnv) mkdir(t *testing.T, rel string) string {
	t.Helper()
	path := filepath.Join(e.home, rel)
	if err := os.MkdirAll(path, 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func pickOnce(t *testing.T, e pickEnv, answer string) pickReply {
	t.Helper()
	dialog := newPickDialog()
	c := newTestClient(t, e.config(dialog))
	c.send(map[string]any{"type": "pick_folder", "request_id": "r1"})
	dialog.waitStarted(t)
	dialog.answer <- pickAnswer{path: answer}
	for {
		frame, err := transport.Read(c.out)
		if err != nil {
			t.Fatal(err)
		}
		var reply pickReply
		_ = json.Unmarshal(frame, &reply)
		if reply.Type == "folder_picked" || reply.Type == "folder_pick_cancelled" || reply.Type == "error" {
			return reply
		}
	}
}

func TestPickFolderCancelled(t *testing.T) {
	e := newPickEnv(t)
	dialog := newPickDialog()
	c := newTestClient(t, e.config(dialog))
	c.send(map[string]any{"type": "pick_folder", "request_id": "cancel-1"})
	dialog.waitStarted(t)
	dialog.answer <- pickAnswer{err: workspace.ErrFolderSelectionCancelled}
	reply := pickReceive(c, "folder_pick_cancelled")
	if reply.RequestID != "cancel-1" || reply.Path != "" {
		t.Fatalf("reply = %+v", reply)
	}
	// Nothing was registered, and the dialog is free again.
	c.send(map[string]any{"type": "pick_folder"})
	dialog.waitStarted(t)
}

func TestPickFolderReturnsCanonicalPathAndName(t *testing.T) {
	e := newPickEnv(t)
	real := e.mkdir(t, "work/Real Folder")
	link := filepath.Join(e.work, "link")
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	// /tmp is a link to /private/tmp, and osascript ends a folder path with "/".
	viaTmp := "/tmp" + strings.TrimPrefix(real, "/private/tmp") + "/"
	pickeds := []string{real + "/", link, viaTmp}
	// The default volume ignores case; F_GETPATH gives the stored name back.
	if upper := strings.ToUpper(e.root) + real[len(e.root):]; upper != real {
		if _, err := os.Stat(upper); err == nil {
			pickeds = append(pickeds, upper)
		}
	}
	for _, picked := range pickeds {
		reply := pickOnce(t, e, picked)
		if reply.Type != "folder_picked" || reply.Path != real || reply.Name != "Real Folder" || reply.RequestID != "r1" {
			t.Errorf("pick %q: reply = %+v, want %q", picked, reply, real)
		}
	}
}

func TestPickFolderWithoutRequestIDOmitsIt(t *testing.T) {
	e := newPickEnv(t)
	dialog := newPickDialog()
	c := newTestClient(t, e.config(dialog))
	c.send(map[string]any{"type": "pick_folder"})
	dialog.waitStarted(t)
	dialog.answer <- pickAnswer{path: e.work}
	frame, err := transport.Read(c.out)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err := json.Unmarshal(frame, &raw); err != nil {
		t.Fatal(err)
	}
	if _, has := raw["request_id"]; has || raw["type"] != "folder_picked" || raw["name"] != "work" {
		t.Fatalf("frame = %s", frame)
	}
}

func TestPickFolderRefusals(t *testing.T) {
	e := newPickEnv(t)
	state := e.mkdir(t, "Library/Application Support/Palinurus")
	stateChild := e.mkdir(t, "Library/Application Support/Palinurus/bin")
	chrome := e.mkdir(t, "Library/Application Support/Google/Chrome/NativeMessagingHosts")
	chromium := e.mkdir(t, "Library/Application Support/Chromium/NativeMessagingHosts")
	session := filepath.Join(e.tempParent, "pal-s-123-abcd", "t")
	if err := os.MkdirAll(session, 0o700); err != nil {
		t.Fatal(err)
	}
	toState := filepath.Join(e.work, "to-state")
	if err := os.Symlink(state, toState); err != nil {
		t.Fatal(err)
	}
	refused := map[string]string{
		"home itself":         e.home,
		"home with slash":     e.home + "/",
		"state folder":        state,
		"inside state folder": stateChild,
		"link to state":       toState,
		"Chrome hosts":        chrome,
		"Chromium hosts":      chromium,
		"helper root":         e.tempRoot,
		"temp parent":         e.tempParent,
		"session folder":      filepath.Dir(session),
		"inside session":      session,
		"above home":          e.root,
		"/":                   "/",
		"/Users":              "/Users",
		"/System":             "/System",
		"inside /System":      "/System/Library",
		"/private":            "/private",
		"/private/var":        "/private/var",
		"/private/tmp":        "/tmp",
		"/Volumes":            "/Volumes",
		"/usr/bin":            "/usr/bin",
		"/Library":            "/Library",
		"/Library/Caches":     "/Library/Caches",
		"data volume":         "/System/Volumes/Data",
	}
	for label, path := range refused {
		if _, err := os.Stat(path); err != nil {
			t.Logf("skipping %s: %v", label, err)
			continue
		}
		reply := pickOnce(t, e, path)
		if reply.Type != "error" || reply.Code != "folder_not_allowed" || reply.RequestID != "r1" ||
			!strings.Contains(reply.Reason, "고를 수 없습니다") || reply.Message == "" {
			t.Errorf("%s (%s): reply = %+v", label, path, reply)
			continue
		}
		if strings.Contains(reply.Reason, e.root) || strings.Contains(reply.Message, e.root) {
			t.Errorf("%s: reason names a full path: %q", label, reply.Reason)
		}
	}
	if reply := pickOnce(t, e, e.home); !strings.Contains(reply.Reason, "하위 폴더") {
		t.Errorf("home reason gives no hint: %q", reply.Reason)
	}
	if reply := pickOnce(t, e, state); !strings.Contains(reply.Reason, "‘Palinurus’") {
		t.Errorf("state reason does not name the folder: %q", reply.Reason)
	}
}

func TestPickFolderAllowsOrdinaryFolders(t *testing.T) {
	e := newPickEnv(t)
	above := e.mkdir(t, "Library/Application Support")
	hidden := e.mkdir(t, ".config/tool")
	for _, path := range []string{
		e.work, hidden,
		// A folder that holds a mandatory deny is only covered by it.
		above,
	} {
		reply := pickOnce(t, e, path)
		if reply.Type != "folder_picked" || reply.Path != path {
			t.Errorf("%s: reply = %+v", path, reply)
		}
	}
}

func TestPickFolderUnusablePath(t *testing.T) {
	e := newPickEnv(t)
	file := filepath.Join(e.work, "file.txt")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for label, path := range map[string]string{
		"a file":         file,
		"a missing path": filepath.Join(e.work, "gone"),
		"a relative":     "work",
	} {
		reply := pickOnce(t, e, path)
		if reply.Type != "error" || reply.Code != "folder_unavailable" || reply.RequestID != "r1" || reply.Reason == "" {
			t.Errorf("%s: reply = %+v", label, reply)
		}
		if strings.Contains(reply.Reason, e.root) {
			t.Errorf("%s: reason names a full path: %q", label, reply.Reason)
		}
	}
	// A name the panel's parser would drop is refused here instead.
	for label, name := range map[string]string{
		"newline": "bad\nname", "bidi override": "gpj\u202Etxt", "zero width": "a\u200Bb", "BOM": "\uFEFFx",
		"soft hyphen": "a\u00ADb", "line separator": "a\u2028b", "paragraph separator": "a\u2029b",
	} {
		odd := e.mkdir(t, "work/"+name)
		if reply := pickOnce(t, e, odd); reply.Code != "folder_unavailable" || reply.Reason == "" {
			t.Errorf("%s: reply = %+v", label, reply)
		}
	}
	// Ordinary non-ASCII names are fine.
	if reply := pickOnce(t, e, e.mkdir(t, "work/내 폴더 ✓")); reply.Type != "folder_picked" {
		t.Errorf("Korean name: reply = %+v", reply)
	}
}

func TestPickFolderDialogFailure(t *testing.T) {
	e := newPickEnv(t)
	dialog := newPickDialog()
	c := newTestClient(t, e.config(dialog))
	c.send(map[string]any{"type": "pick_folder", "request_id": "x"})
	dialog.waitStarted(t)
	dialog.answer <- pickAnswer{err: errors.New("osascript exploded at /secret/place")}
	reply := pickReceive(c, "error")
	if reply.Code != "pick_failed" || reply.RequestID != "x" || strings.Contains(reply.Message, "/secret") {
		t.Fatalf("reply = %+v", reply)
	}
}

func TestPickFolderRejectsBadRequests(t *testing.T) {
	e := newPickEnv(t)
	dialog := newPickDialog()
	c := newTestClient(t, e.config(dialog))
	c.send(map[string]any{"type": "pick_folder", "request_id": strings.Repeat("a", 129)})
	if reply := pickReceive(c, "error"); reply.Code != "invalid_request_id" || reply.RequestID != "" {
		t.Fatalf("long id: %+v", reply)
	}
	c.send(map[string]any{"type": "pick_folder", "request_id": "has space"})
	if reply := pickReceive(c, "error"); reply.Code != "invalid_request_id" {
		t.Fatalf("space id: %+v", reply)
	}
	c.send(map[string]any{"type": "pick_folder", "request_id": "k", "kind": "run this"})
	if reply := pickReceive(c, "error"); reply.Code != "invalid_pick_kind" || reply.RequestID != "k" {
		t.Fatalf("kind: %+v", reply)
	}
	select {
	case <-dialog.started:
		t.Fatal("a refused request opened the dialog")
	default:
	}
	// No dialog at all (a host built without one) is an error, not a crash.
	bare := newTestClient(t, hostConfig{})
	bare.send(map[string]any{"type": "pick_folder", "request_id": "n"})
	if reply := pickReceive(bare, "error"); reply.Code != "pick_failed" || reply.RequestID != "n" {
		t.Fatalf("no dialog: %+v", reply)
	}
}

func TestPickFolderPromptComesFromAFixedList(t *testing.T) {
	e := newPickEnv(t)
	dialog := promptDialog{newPickDialog()}
	c := newTestClient(t, e.config(dialog))
	for kind, want := range map[string]string{
		"": "Palinurus에서 쓸 폴더를 고르세요", "folder": "Palinurus에서 쓸 폴더를 고르세요", "project": "프로젝트에 추가할 폴더를 고르세요",
	} {
		c.send(map[string]any{"type": "pick_folder", "kind": kind})
		dialog.waitStarted(t)
		if got := <-dialog.prompts; got != want {
			t.Errorf("kind %q: prompt = %q, want %q", kind, got, want)
		}
		dialog.answer <- pickAnswer{err: workspace.ErrFolderSelectionCancelled}
		pickReceive(c, "folder_pick_cancelled")
	}
}

func TestSecondPickIsRefusedWhileOneIsOpen(t *testing.T) {
	e := newPickEnv(t)
	dialog := newPickDialog()
	c := newTestClient(t, e.config(dialog))
	c.send(map[string]any{"type": "pick_folder", "request_id": "first"})
	dialog.waitStarted(t)

	c.send(map[string]any{"type": "pick_folder", "request_id": "second"})
	busy := pickReceive(c, "error")
	if busy.Code != "pick_in_progress" || busy.RequestID != "second" {
		t.Fatalf("second pick = %+v", busy)
	}
	// The workspace dialog shares the one-dialog rule.
	c.send(map[string]any{"type": "add_workspace", "name": "X", "mode": "developer"})
	if reply := pickReceive(c, "error"); reply.Code != "folder_dialog_busy" {
		t.Fatalf("add_workspace = %+v", reply)
	}

	dialog.answer <- pickAnswer{path: e.work}
	if reply := pickReceive(c, "folder_picked"); reply.RequestID != "first" {
		t.Fatalf("first pick = %+v", reply)
	}
	c.send(map[string]any{"type": "pick_folder", "request_id": "third"})
	dialog.waitStarted(t)
}

func TestSessionInputFlowsWhilePickWaits(t *testing.T) {
	e := newPickEnv(t)
	record, err := workspace.NewStore(workspace.DefaultPath(e.home), e.home).Add(e.work, "developer", "Input")
	if err != nil {
		t.Fatal(err)
	}
	dialog := newPickDialog()
	config := e.config(dialog)
	config.presets = []agentPreset{{id: "fixture", adapter: testPreset{script: "cat"}}}
	c := newTestClient(t, config)
	c.send(map[string]any{"type": "start", "workspace_id": record.ID, "agent": "fixture", "cols": 80, "rows": 24})
	sessionID := pickReceive(c, "started").SessionID

	c.send(map[string]any{"type": "pick_folder", "request_id": "slow"})
	dialog.waitStarted(t)
	c.flood(64) // far more than the input queue holds

	c.send(map[string]any{"type": "input", "session_id": sessionID, "data": "marker-7\n"})
	deadline := time.After(5 * time.Second)
	var output strings.Builder
	for !strings.Contains(output.String(), "marker-7") {
		select {
		case <-deadline:
			t.Fatalf("input did not reach the session while the dialog was open; got %q", output.String())
		default:
		}
		frame, err := transport.Read(c.out)
		if err != nil {
			t.Fatal(err)
		}
		var reply pickReply
		_ = json.Unmarshal(frame, &reply)
		if reply.Type == "folder_picked" || reply.Type == "error" {
			t.Fatalf("unexpected %s", frame)
		}
		output.Write(reply.Data)
	}
	c.requireRunning()
	dialog.answer <- pickAnswer{path: e.work}
	if reply := pickReceive(c, "folder_picked"); reply.RequestID != "slow" {
		t.Fatalf("reply = %+v", reply)
	}
}

func TestPickFolderTimesOut(t *testing.T) {
	e := newPickEnv(t)
	dialog := newPickDialog()
	config := e.config(dialog)
	config.dialogTimeout = 100 * time.Millisecond
	c := newTestClient(t, config)
	c.send(map[string]any{"type": "pick_folder", "request_id": "late"})
	dialog.waitStarted(t)
	reply := pickReceive(c, "error")
	if reply.Code != "pick_timeout" || reply.RequestID != "late" {
		t.Fatalf("reply = %+v", reply)
	}
	// The slot is free again.
	c.send(map[string]any{"type": "pick_folder", "request_id": "again"})
	dialog.waitStarted(t)
}

// lateDialog answers with a folder only once its deadline has passed, as a
// dialog finished at the very moment the timeout fires.
type lateDialog struct{ path string }

func (d lateDialog) Choose(ctx context.Context) (string, error) {
	<-ctx.Done()
	return d.path, nil
}
func (lateDialog) Open(context.Context, string) error { return nil }

func TestPickMadeAtTheDeadlineIsASuccess(t *testing.T) {
	e := newPickEnv(t)
	config := e.config(lateDialog{path: e.work})
	config.dialogTimeout = 50 * time.Millisecond
	c := newTestClient(t, config)
	c.send(map[string]any{"type": "pick_folder", "request_id": "edge"})
	if reply := pickReceive(c, "folder_picked"); reply.Path != e.work || reply.RequestID != "edge" {
		t.Fatalf("reply = %+v", reply)
	}
}

func TestAddWorkspaceDialogHasTheSameTimeout(t *testing.T) {
	e := newPickEnv(t)
	dialog := newPickDialog()
	config := e.config(dialog)
	config.dialogTimeout = 100 * time.Millisecond
	c := newTestClient(t, config)
	c.send(map[string]any{"type": "add_workspace", "name": "Slow", "mode": "developer"})
	dialog.waitStarted(t)
	if reply := pickReceive(c, "error"); reply.Code != "folder_dialog_timeout" {
		t.Fatalf("reply = %+v", reply)
	}
	// The slot is free again, for either kind of dialog.
	c.send(map[string]any{"type": "pick_folder", "request_id": "after"})
	dialog.waitStarted(t)
}

func TestHelperExitClosesAnOpenAddWorkspaceDialog(t *testing.T) {
	e := newPickEnv(t)
	var closed atomic.Bool
	opened := make(chan struct{})
	c := newTestClient(t, e.config(closingDialog{opened: opened, closed: &closed}))
	c.send(map[string]any{"type": "add_workspace", "name": "Slow", "mode": "developer"})
	select {
	case <-opened:
	case <-time.After(3 * time.Second):
		t.Fatal("dialog did not open")
	}
	_ = c.in.Close()
	select {
	case err := <-c.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("helper did not exit")
	}
	if !closed.Load() {
		t.Fatal("the helper exited before the dialog was closed")
	}
}

func TestHelperExitClosesAnOpenPickDialog(t *testing.T) {
	e := newPickEnv(t)
	var closed atomic.Bool
	opened := make(chan struct{})
	dialog := closingDialog{opened: opened, closed: &closed}
	c := newTestClient(t, e.config(dialog))
	c.send(map[string]any{"type": "pick_folder"})
	select {
	case <-opened:
	case <-time.After(3 * time.Second):
		t.Fatal("dialog did not open")
	}
	_ = c.in.Close()
	select {
	case err := <-c.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("helper did not exit")
	}
	if !closed.Load() {
		t.Fatal("the helper exited before the dialog was closed")
	}
}

// closingDialog takes a moment to close once cancelled, like a killed
// osascript process, and records that it did.
type closingDialog struct {
	opened chan struct{}
	closed *atomic.Bool
}

func (d closingDialog) Choose(ctx context.Context) (string, error) {
	close(d.opened)
	<-ctx.Done()
	time.Sleep(150 * time.Millisecond)
	d.closed.Store(true)
	return "", ctx.Err()
}
func (closingDialog) Open(context.Context, string) error { return nil }

// The refusal list is written here, not taken from sandbox, so this guards
// against the two drifting apart: whatever the sandbox always denies, a pick
// must refuse.
func TestPickRefusesEverySandboxMandatoryDeny(t *testing.T) {
	e := newPickEnv(t)
	// Prepare refuses a temp parent inside /tmp, so this uses the real one.
	e.tempParent = os.TempDir()
	plan, err := sandbox.Prepare(
		sandbox.Rights{Folders: []sandbox.FolderRight{{Path: e.work, Access: sandbox.ReadOnly}}},
		sandbox.Env{Home: e.home, TempParent: e.tempParent, HelperRoot: e.tempRoot, PID: os.Getpid()},
	)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(plan.SessionDir()) })
	h := &host{hostConfig: e.config(nil)}
	denies := plan.MandatoryDenies()
	if len(denies) < 5 {
		t.Fatalf("denies = %q", denies)
	}
	for _, deny := range denies {
		if h.pickRefusal(deny) == "" {
			t.Errorf("sandbox denies %q but a pick would allow it", deny)
		}
		if h.pickRefusal(filepath.Join(deny, "child")) == "" {
			t.Errorf("sandbox denies %q but a pick inside it would be allowed", deny)
		}
	}
}
