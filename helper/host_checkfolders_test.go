package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/transport"
	"github.com/m-kim77/palinurus/helper/workspace"
)

// checkReply is the answer to check_folders, or its refusal.
type checkReply struct {
	Type      string
	Code      string
	RequestID string `json:"request_id"`
	Results   []folderCheck
}

func checkRead(c testClient) checkReply {
	c.Helper()
	frame, err := transport.Read(c.out)
	if err != nil {
		c.Fatal(err)
	}
	var reply checkReply
	if err := json.Unmarshal(frame, &reply); err != nil {
		c.Fatalf("reply = %s, %v", frame, err)
	}
	return reply
}

func checkClient(t *testing.T) (testClient, string) {
	t.Helper()
	home := canonicalDir(t, t.TempDir())
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	return newTestClient(t, hostConfig{workspaces: store, folders: testFolders{}, home: home}), home
}

func canonicalDir(t *testing.T, dir string) string {
	t.Helper()
	resolved, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	return resolved
}

func TestCheckFoldersTellsEachStoredFolderApart(t *testing.T) {
	c, home := checkClient(t)
	mk := func(rel string) string {
		path := filepath.Join(home, rel)
		if err := os.MkdirAll(path, 0o700); err != nil {
			t.Fatal(err)
		}
		return path
	}
	ok := mk("work/ok")
	file := filepath.Join(home, "work", "a-file")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	moved := filepath.Join(home, "work", "moved")
	if err := os.Symlink(ok, moved); err != nil {
		t.Fatal(err)
	}
	outside := outsideTempDir(t)
	link := filepath.Join(home, "work", "out")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	gone := filepath.Join(home, "work", "gone")
	// A missing folder behind a link that leads out: nothing may be said about it.
	hidden := filepath.Join(link, "nope")
	elsewhere := "/private/tmp/pal-check-elsewhere-does-not-exist"
	paths := []string{ok, gone, file, moved, link, hidden, outside, elsewhere}

	c.send(map[string]any{"type": "check_folders", "request_id": "chk-1", "paths": paths})
	reply := checkRead(c)
	if reply.Type != "folders_checked" || reply.RequestID != "chk-1" || len(reply.Results) != len(paths) {
		t.Fatalf("reply = %+v", reply)
	}
	want := []folderCheck{
		{ok, folderOK, ok}, {gone, folderMissing, ""}, {file, folderNotDir, ""}, {moved, folderMoved, ok},
		{link, folderUnavailable, ""}, {hidden, folderUnavailable, ""}, {outside, folderUnavailable, ""}, {elsewhere, folderUnavailable, ""},
	}
	if !slices.Equal(reply.Results, want) {
		t.Fatalf("results = %+v\nwant     %+v", reply.Results, want)
	}
}

func TestCheckFoldersRefusesWhatItCannotAnswer(t *testing.T) {
	c, home := checkClient(t)
	many := make([]string, maxCheckFolders+1)
	for i := range many {
		many[i] = filepath.Join(home, "f")
	}
	for name, tc := range map[string]struct {
		message map[string]any
		code    string
	}{
		"no request id":  {map[string]any{"type": "check_folders", "paths": []string{home}}, "invalid_request_id"},
		"bad request id": {map[string]any{"type": "check_folders", "request_id": "a b", "paths": []string{home}}, "invalid_request_id"},
		"too many":       {map[string]any{"type": "check_folders", "request_id": "r", "paths": many}, "too_many_folders"},
		"relative":       {map[string]any{"type": "check_folders", "request_id": "r", "paths": []string{"work/ok"}}, "invalid_folders"},
		"control char":   {map[string]any{"type": "check_folders", "request_id": "r", "paths": []string{home + "/a‮b"}}, "invalid_folders"},
		"too long":       {map[string]any{"type": "check_folders", "request_id": "r", "paths": []string{home + "/" + strings.Repeat("a", 1100)}}, "invalid_folders"},
	} {
		c.send(tc.message)
		if reply := checkRead(c); reply.Type != "error" || reply.Code != tc.code {
			t.Errorf("%s: reply = %+v, want error %s", name, reply, tc.code)
		}
	}
	// No paths is an answer with no results, and the home itself is not looked at.
	c.send(map[string]any{"type": "check_folders", "request_id": "none", "paths": []string{}})
	if reply := checkRead(c); reply.Type != "folders_checked" || len(reply.Results) != 0 {
		t.Errorf("empty reply = %+v", reply)
	}
	c.send(map[string]any{"type": "check_folders", "request_id": "home", "paths": []string{home}})
	if reply := checkRead(c); len(reply.Results) != 1 || reply.Results[0].State != folderUnavailable {
		t.Errorf("home reply = %+v", reply)
	}
}

type refusalReply struct {
	Type       string
	Code       string
	ReasonCode string `json:"reason_code"`
	Folders    []string
}

func TestRefusedStartNamesEveryStaleFolderWithACode(t *testing.T) {
	f := newProtectionFixture(t, nil)
	home := canonicalDir(t, f.home)
	goneA, goneB := filepath.Join(home, "gone-a"), filepath.Join(home, "gone-b")
	file := filepath.Join(home, "a-file")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	// The first folder to fail is not in the home: it is still named.
	elsewhere := "/private/tmp/pal-stale-elsewhere-does-not-exist"
	f.start(map[string]any{"rights": map[string]any{"folders": []map[string]any{
		{"path": f.dir, "access": "rw"}, {"path": elsewhere, "access": "ro"},
		{"path": goneA, "access": "ro"}, {"path": file, "access": "off"}, {"path": goneB, "access": "off"},
	}, "internet": false}})
	frame, err := transport.Read(f.client.out)
	if err != nil {
		t.Fatal(err)
	}
	var reply refusalReply
	if err := json.Unmarshal(frame, &reply); err != nil {
		t.Fatal(err)
	}
	want := []string{elsewhere, goneA, file, goneB}
	got := slices.Clone(reply.Folders)
	slices.Sort(got)
	slices.Sort(want)
	if reply.Code != "protection_failed" || reply.ReasonCode != "folders_stale" || !slices.Equal(got, want) {
		t.Fatalf("refusal = %s", frame)
	}
}

func TestRefusedStartForAnotherReasonListsNoFolders(t *testing.T) {
	f := newProtectionFixture(t, nil)
	// A folder inside Palinurus's own state is refused, but it is not stale.
	state := filepath.Join(canonicalDir(t, f.home), "Library", "Application Support", "Palinurus", "x")
	if err := os.MkdirAll(state, 0o700); err != nil {
		t.Fatal(err)
	}
	f.start(map[string]any{"rights": map[string]any{"folders": []map[string]any{{"path": state, "access": "rw"}}, "internet": false}})
	frame, err := transport.Read(f.client.out)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(frame), "reason_code") || strings.Contains(string(frame), `"folders"`) {
		t.Fatalf("refusal = %s", frame)
	}
}

// A path with "." or ".." parts is looked at as the kernel opens it, which
// for ".." after a link is not what the text says: home/link/../x may open a
// folder outside the home. Nothing is answered for such a path.
func TestCheckFoldersAnswersNothingForAnUncleanPath(t *testing.T) {
	c, home := checkClient(t)
	outside := outsideTempDir(t)
	deep := filepath.Join(outside, "dir", "deep")
	secret := filepath.Join(outside, "dir", "secretdir")
	for _, dir := range []string{deep, secret, filepath.Join(home, "work", "ok")} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	link := filepath.Join(home, "lnk")
	if err := os.Symlink(deep, link); err != nil {
		t.Fatal(err)
	}
	paths := []string{
		link + "/../secretdir",                      // exists only outside the home
		link + "/../no-such-dir",                    // would tell that nothing is there
		home + "/work/../work/ok",                   // lexically the same folder
		home + "/work/./ok",                         // a dot part
		home + "/work/ok/",                          // a trailing separator
		home + "//work/ok",                          // a doubled separator
		filepath.Join(home, "work", "ok") + "/./..", // up to a parent
	}
	c.send(map[string]any{"type": "check_folders", "request_id": "unclean", "paths": paths})
	reply := checkRead(c)
	if reply.Type != "folders_checked" || len(reply.Results) != len(paths) {
		t.Fatalf("reply = %+v", reply)
	}
	for i, result := range reply.Results {
		if result.State != folderUnavailable || result.Canonical != "" {
			t.Errorf("%s: %+v, want unavailable with nothing said", paths[i], result)
		}
	}
}

// A folder picked as ro and later replaced by a link must not start with the
// link's target: the right was given for the folder, not for whatever the
// name leads to now.
func linkSwapFixture(t *testing.T) (protectionFixture, string, map[string]any) {
	t.Helper()
	f := newProtectionFixture(t, nil)
	docs := filepath.Join(f.dir, "docs")
	elsewhere := filepath.Join(f.dir, "elsewhere")
	for _, dir := range []string{docs, elsewhere} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	return f, docs, map[string]any{"folders": []map[string]any{
		{"path": f.dir, "access": "rw"}, {"path": docs, "access": "ro"},
	}, "internet": false}
}

func TestStartWithAnUnchangedPickedFolderIsNotRefused(t *testing.T) {
	f, _, rights := linkSwapFixture(t)
	f.start(map[string]any{"rights": rights})
	if status, _, _ := f.startedEnv(); status.Level == sandbox.LevelRed {
		t.Fatalf("an unchanged folder was refused: %+v", status)
	}
}

func TestRefusedStartWhenAPickedFolderBecameALink(t *testing.T) {
	f, docs, rights := linkSwapFixture(t)
	if err := os.RemoveAll(docs); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(f.dir, "elsewhere"), docs); err != nil {
		t.Fatal(err)
	}
	f.start(map[string]any{"rights": rights})
	frame, err := transport.Read(f.client.out)
	if err != nil {
		t.Fatal(err)
	}
	var reply refusalReply
	if err := json.Unmarshal(frame, &reply); err != nil {
		t.Fatal(err)
	}
	if reply.Code != "protection_failed" || reply.ReasonCode != "folders_stale" || !slices.Equal(reply.Folders, []string{docs}) {
		t.Fatalf("refusal = %s", frame)
	}
}
