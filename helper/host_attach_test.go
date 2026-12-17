package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/attach"
	"github.com/m-kim77/palinurus/helper/transport"
)

// framePump reads the host's frames on its own goroutine, so a test can wait
// for one kind and also check that another never comes.
type framePump struct {
	*testing.T
	frames chan map[string]any
	kept   []map[string]any
}

func newFramePump(c testClient) *framePump {
	p := &framePump{T: c.T, frames: make(chan map[string]any, 256)}
	go func() {
		for {
			raw, err := transport.Read(c.out)
			if err != nil {
				close(p.frames)
				return
			}
			var frame map[string]any
			if json.Unmarshal(raw, &frame) == nil {
				p.frames <- frame
			}
		}
	}()
	return p
}

const pumpWait = 5 * time.Second

// take removes and returns the oldest kept frame of the kind.
func (p *framePump) take(kind string) map[string]any {
	for i, frame := range p.kept {
		if frame["type"] == kind {
			p.kept = append(p.kept[:i], p.kept[i+1:]...)
			return frame
		}
	}
	return nil
}

// next returns the oldest unread frame of the kind. Frames of other kinds
// stay for later calls.
func (p *framePump) next(kind string) map[string]any {
	p.Helper()
	if frame := p.take(kind); frame != nil {
		return frame
	}
	timeout := time.After(pumpWait)
	for {
		select {
		case frame, ok := <-p.frames:
			if !ok {
				p.Fatalf("host closed while waiting for %q", kind)
			}
			if frame["type"] == kind {
				return frame
			}
			p.kept = append(p.kept, frame)
		case <-timeout:
			p.Fatalf("no %q frame", kind)
		}
	}
}

// none fails if an unread frame of the kind exists or arrives within d.
func (p *framePump) none(kind string, d time.Duration) {
	p.Helper()
	if frame := p.take(kind); frame != nil {
		p.Fatalf("unexpected %q frame: %v", kind, frame)
	}
	timeout := time.After(d)
	for {
		select {
		case frame, ok := <-p.frames:
			if !ok {
				return
			}
			if frame["type"] == kind {
				p.Fatalf("unexpected %q frame: %v", kind, frame)
			}
			p.kept = append(p.kept, frame)
		case <-timeout:
			return
		}
	}
}

// startedTmp waits for started, then for the fixture CLI to print its TMPDIR.
func (p *framePump) startedTmp() (sessionID, tmp string) {
	p.Helper()
	sessionID, _ = p.next("started")["session_id"].(string)
	var out strings.Builder
	for !strings.Contains(out.String(), "|cwd:") {
		frame := p.next("event")
		if frame["session_id"] != sessionID {
			continue // another session's output is dropped
		}
		data, _ := base64.StdEncoding.DecodeString(frame["data"].(string))
		out.Write(data)
	}
	line, _, _ := strings.Cut(out.String(), "|cwd:")
	return sessionID, strings.TrimSpace(strings.TrimPrefix(line, "tmp:"))
}

var pngBytes = append([]byte("\x89PNG\r\n\x1a\n"), bytes.Repeat([]byte{7}, 64)...)

// sendFrame writes a frame of any size; transport.Write refuses what a helper
// may not send, but the extension may send up to 64 MB.
func sendFrame(t *testing.T, c testClient, message map[string]any) {
	t.Helper()
	payload, err := json.Marshal(message)
	if err != nil {
		t.Fatal(err)
	}
	var header [4]byte
	binary.LittleEndian.PutUint32(header[:], uint32(len(payload)))
	if _, err := c.in.Write(append(header[:], payload...)); err != nil {
		t.Fatal(err)
	}
}

func removeMessage(sessionID, requestID, path string) map[string]any {
	return map[string]any{"type": "remove_image", "session_id": sessionID, "request_id": requestID, "path": path}
}

func attachMessage(sessionID, requestID, mime string, data []byte) map[string]any {
	return map[string]any{
		"type": "attach_image", "session_id": sessionID, "request_id": requestID,
		"mime": mime, "data_base64": base64.StdEncoding.EncodeToString(data),
	}
}

func protectedStart(f protectionFixture) map[string]any {
	return map[string]any{"rights": rights(map[string]string{"path": f.dir, "access": "rw"})}
}

func TestAttachImageWritesIntoTheSessionTempFolderAndCleansUp(t *testing.T) {
	f := newProtectionFixture(t, nil)
	p := newFramePump(f.client)
	f.start(protectedStart(f))
	id, tmp := p.startedTmp()

	f.client.send(attachMessage(id, "r1", "image/png", pngBytes))
	got := p.next("image_attached")
	path, _ := got["path"].(string)
	if got["request_id"] != "r1" || filepath.Dir(path) != realPath(t, tmp) {
		t.Fatalf("image_attached = %v; want a file in %q", got, tmp)
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("photo: %v, %v", info, err)
	}
	if data, _ := os.ReadFile(path); !bytes.Equal(data, pngBytes) {
		t.Fatal("photo content differs")
	}

	// remove_image deletes it and frees the slot; there is no reply.
	f.client.send(removeMessage(id, "rm1", path))
	if got := p.next("image_removed"); got["request_id"] != "rm1" {
		t.Fatalf("image_removed = %v", got)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("photo still there: %v", err)
	}

	f.client.send(attachMessage(id, "r2", "image/png", pngBytes))
	second := p.next("image_attached")["path"].(string)
	f.client.send(map[string]any{"type": "stop", "session_id": id})
	p.next("exit")
	if _, err := os.Stat(second); !os.IsNotExist(err) {
		t.Fatalf("photo survived the session: %v", err)
	}
}

func realPath(t *testing.T, path string) string {
	t.Helper()
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		t.Fatal(err)
	}
	return resolved
}

func TestAttachImageErrorsCarryTheRequestIDAndNoPath(t *testing.T) {
	f := newProtectionFixture(t, nil)
	p := newFramePump(f.client)
	f.start(protectedStart(f))
	id, tmp := p.startedTmp()

	expect := func(message map[string]any, code string) {
		t.Helper()
		sendFrame(t, f.client, message)
		got := p.next("error")
		if got["code"] != code || got["request_id"] != message["request_id"] {
			t.Fatalf("error = %v; want %s for %v", got, code, message["request_id"])
		}
		if encoded, _ := json.Marshal(got); strings.Contains(string(encoded), tmp) || strings.Contains(string(encoded), f.dir) {
			t.Fatalf("error leaks a path: %s", encoded)
		}
		if reason, _ := got["reason"].(string); reason == "" && code != "unknown_session" {
			t.Fatalf("error has no reason: %v", got)
		}
	}
	expect(attachMessage(id, "bad-type", "image/svg+xml", pngBytes), "unsupported_type")
	expect(attachMessage(id, "bad-bytes", "image/jpeg", pngBytes), "content_mismatch")
	expect(attachMessage(id, "empty", "image/png", nil), "empty")
	expect(attachMessage("nope", "ghost", "image/png", pngBytes), "unknown_session")
	huge := attachMessage(id, "huge", "image/png", nil)
	huge["data_base64"] = strings.Repeat("A", attach.MaxBase64Len+4)
	expect(huge, "too_large")
	bad := attachMessage(id, "not-base64", "image/png", nil)
	bad["data_base64"] = "!!!!"
	expect(bad, "content_mismatch")
	missing := attachMessage(id, "", "image/png", pngBytes)
	f.client.send(missing)
	if got := p.next("error"); got["code"] != "invalid_request_id" {
		t.Fatalf("error = %v", got)
	}

	for i := range attach.MaxFiles {
		f.client.send(attachMessage(id, "ok"+string(rune('a'+i)), "image/png", pngBytes))
		p.next("image_attached")
	}
	expect(attachMessage(id, "fifth", "image/png", pngBytes), "too_many_files")
}

func TestAttachImageUsesTheSessionFolderNotTheMessage(t *testing.T) {
	f := newProtectionFixture(t, nil)
	p := newFramePump(f.client)
	f.start(protectedStart(f))
	id, tmp := p.startedTmp()
	elsewhere := t.TempDir()

	message := attachMessage(id, "r1", "image/png", pngBytes)
	message["dir"], message["path"], message["folder"] = elsewhere, elsewhere, elsewhere
	f.client.send(message)
	path := p.next("image_attached")["path"].(string)
	if filepath.Dir(path) != realPath(t, tmp) {
		t.Fatalf("photo went to %q", path)
	}
	if entries, _ := os.ReadDir(elsewhere); len(entries) != 0 {
		t.Fatalf("the message's folder got files: %v", entries)
	}

	// A path outside the session's folder is refused, also for a real photo
	// of another folder.
	other := filepath.Join(elsewhere, "photo.png")
	if err := os.WriteFile(other, pngBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	f.client.send(removeMessage(id, "rm-out", other))
	if got := p.next("error"); got["code"] != "outside_folder" || got["request_id"] != "rm-out" || got["session_id"] != id ||
		got["message"] != "Could not remove the photo." {
		t.Fatalf("error = %v", got)
	}
	if _, err := os.Stat(other); err != nil {
		t.Fatalf("a file outside the session folder was removed: %v", err)
	}
	// A photo of this session that is already gone.
	f.client.send(removeMessage(id, "rm-gone", filepath.Join(filepath.Dir(path), "photo-gone.png")))
	if got := p.next("error"); got["code"] != "not_found" {
		t.Fatalf("error = %v", got)
	}
}

func TestPhotosOfTwoSessionsStaySeparate(t *testing.T) {
	f := newProtectionFixture(t, nil)
	p := newFramePump(f.client)
	f.start(protectedStart(f))
	first, _ := p.startedTmp()
	f.start(protectedStart(f))
	second, _ := p.startedTmp()

	f.client.send(attachMessage(first, "a", "image/png", pngBytes))
	path := p.next("image_attached")["path"].(string)
	f.client.send(removeMessage(second, "rm-x", path))
	if got := p.next("error"); got["code"] != "outside_folder" && got["code"] != "not_found" {
		t.Fatalf("error = %v", got)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("the other session removed the photo: %v", err)
	}
	// Ending one session leaves the other's photos alone.
	f.client.send(map[string]any{"type": "stop", "session_id": second})
	p.next("exit")
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("an unrelated session's end removed the photo: %v", err)
	}
}

func TestUnprotectedSessionGetsAHelperOwnedFolder(t *testing.T) {
	root := t.TempDir()
	f := newProtectionFixture(t, func(c *hostConfig) { c.tempRoot = root })
	p := newFramePump(f.client)
	f.start(nil)
	id, _ := p.startedTmp()

	f.client.send(attachMessage(id, "r1", "image/png", pngBytes))
	path := p.next("image_attached")["path"].(string)
	if !strings.HasPrefix(path, realPath(t, root)+string(filepath.Separator)+"photos-") {
		t.Fatalf("photo at %q, not under the helper's temp root", path)
	}
	f.client.send(map[string]any{"type": "stop", "session_id": id})
	p.next("exit")
	if entries, _ := os.ReadDir(root); len(entries) != 0 {
		t.Fatalf("helper-owned photo folder left behind: %v", entries)
	}
}

func TestUnprotectedSessionWithoutTempRootIsRefused(t *testing.T) {
	f := newProtectionFixture(t, func(c *hostConfig) { c.tempRoot = "" })
	p := newFramePump(f.client)
	f.start(nil)
	id, _ := p.startedTmp()
	f.client.send(attachMessage(id, "r1", "image/png", pngBytes))
	if got := p.next("error"); got["code"] != "no_session_folder" || got["request_id"] != "r1" {
		t.Fatalf("error = %v", got)
	}
}

func TestHelperExitDeletesPhotosOfRunningSessions(t *testing.T) {
	f := newProtectionFixture(t, nil)
	p := newFramePump(f.client)
	f.start(protectedStart(f))
	id, _ := p.startedTmp()
	f.client.send(attachMessage(id, "r1", "image/png", pngBytes))
	path := p.next("image_attached")["path"].(string)

	_ = f.client.in.Close() // stdin EOF: the helper exits
	select {
	case <-f.client.done:
	case <-time.After(hostShutdownWait):
		t.Fatal("host did not stop")
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("photo survived the helper: %v", err)
	}
}

func TestRemoveImageNeedsARequestIDAndAKnownSession(t *testing.T) {
	f := newProtectionFixture(t, nil)
	p := newFramePump(f.client)
	f.start(protectedStart(f))
	id, _ := p.startedTmp()
	f.client.send(map[string]any{"type": "remove_image", "session_id": id, "path": "/x"})
	if got := p.next("error"); got["code"] != "invalid_request_id" {
		t.Fatalf("error = %v", got)
	}
	f.client.send(removeMessage("nope", "rm1", "/x"))
	if got := p.next("error"); got["code"] != "unknown_session" || got["request_id"] != "rm1" {
		t.Fatalf("error = %v", got)
	}
}

func TestAttachImageChecksTheFileCountBeforeDecoding(t *testing.T) {
	f := newProtectionFixture(t, nil)
	p := newFramePump(f.client)
	f.start(protectedStart(f))
	id, _ := p.startedTmp()
	for i := range attach.MaxFiles {
		f.client.send(attachMessage(id, "ok"+string(rune('a'+i)), "image/png", pngBytes))
		p.next("image_attached")
	}
	// The text is not base64 at all: a count refusal comes first, a decode error would be content_mismatch.
	bad := attachMessage(id, "full", "image/png", nil)
	bad["data_base64"] = "!!!!"
	f.client.send(bad)
	if got := p.next("error"); got["code"] != "too_many_files" {
		t.Fatalf("error = %v", got)
	}
}
