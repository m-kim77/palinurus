package attach

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
)

var (
	pngBytes  = append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 32)...)
	jpegBytes = append([]byte{0xFF, 0xD8, 0xFF, 0xE0}, make([]byte, 32)...)
	gifBytes  = append([]byte("GIF89a"), make([]byte, 32)...)
	webpBytes = append(append([]byte("RIFF\x24\x00\x00\x00WEBP"), []byte("VP8 ")...), make([]byte, 32)...)
)

func tempDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

func open(t *testing.T, s *Store, dir string) string {
	t.Helper()
	key, err := s.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	return key
}

func wantCode(t *testing.T, err error, code Code) {
	t.Helper()
	if got := CodeOf(err); got != code {
		t.Fatalf("code = %q (err %v), want %q", got, err, code)
	}
}

func TestSaveFormats(t *testing.T) {
	cases := []struct {
		mime string
		data []byte
		ext  string
	}{
		{"image/png", pngBytes, ".png"},
		{"image/jpeg", jpegBytes, ".jpg"},
		{"image/jpg", jpegBytes, ".jpg"},
		{"IMAGE/WEBP; charset=x", webpBytes, ".webp"},
		{"image/gif", gifBytes, ".gif"},
		{"image/gif", append([]byte("GIF87a"), 0, 0), ".gif"},
	}
	for _, c := range cases {
		s := New()
		dir := open(t, s, tempDir(t))
		path, err := s.Save(dir, c.mime, c.data)
		if err != nil {
			t.Fatalf("%s: %v", c.mime, err)
		}
		if !filepath.IsAbs(path) || filepath.Dir(path) != dir || filepath.Ext(path) != c.ext {
			t.Fatalf("%s: path = %q", c.mime, path)
		}
		got, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(got, c.data) {
			t.Fatalf("%s: content differs (%v)", c.mime, err)
		}
	}
}

func TestSaveMode0600(t *testing.T) {
	oldMask := setUmask(0)
	defer setUmask(oldMask)
	s := New()
	dir := open(t, s, tempDir(t))
	path, err := s.Save(dir, "image/png", pngBytes)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0600 || !info.Mode().IsRegular() {
		t.Fatalf("mode = %v", info.Mode())
	}
}

func TestMagicBytesNotJustMime(t *testing.T) {
	s := New()
	dir := open(t, s, tempDir(t))
	cases := []struct {
		name string
		mime string
		data []byte
		code Code
	}{
		{"text as png", "image/png", []byte("<html>not an image</html>"), CodeContentMismatch},
		{"svg", "image/svg+xml", []byte("<svg/>"), CodeUnsupportedType},
		{"png as jpeg", "image/jpeg", pngBytes, CodeContentMismatch},
		{"gif as webp", "image/webp", gifBytes, CodeContentMismatch},
		{"riff not webp", "image/webp", []byte("RIFF\x24\x00\x00\x00WAVEfmt "), CodeContentMismatch},
		{"short png header", "image/png", []byte("\x89PNG"), CodeContentMismatch},
		{"octet-stream", "application/octet-stream", pngBytes, CodeUnsupportedType},
		{"empty mime", "", pngBytes, CodeUnsupportedType},
		{"empty data", "image/png", nil, CodeEmpty},
	}
	for _, c := range cases {
		_, err := s.Save(dir, c.mime, c.data)
		if CodeOf(err) != c.code {
			t.Errorf("%s: code = %q (%v), want %q", c.name, CodeOf(err), err, c.code)
		}
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Fatalf("refused saves left %d files", len(entries))
	}
	if n := s.Count(dir); n != 0 {
		t.Fatalf("count = %d", n)
	}
}

func TestSizeLimit(t *testing.T) {
	s := New()
	dir := open(t, s, tempDir(t))
	big := append(append([]byte{}, pngBytes...), make([]byte, MaxBytes-len(pngBytes))...)
	if len(big) != MaxBytes {
		t.Fatalf("test data is %d bytes", len(big))
	}
	if _, err := s.Save(dir, "image/png", big); err != nil {
		t.Fatalf("exactly %d bytes refused: %v", MaxBytes, err)
	}
	_, err := s.Save(dir, "image/png", append(big, 0))
	wantCode(t, err, CodeTooLarge)
	if s.Count(dir) != 1 {
		t.Fatalf("count = %d", s.Count(dir))
	}
}

func TestFileLimitPerSession(t *testing.T) {
	s := New()
	a, b := open(t, s, tempDir(t)), open(t, s, tempDir(t))
	var paths []string
	for range MaxFiles {
		p, err := s.Save(a, "image/png", pngBytes)
		if err != nil {
			t.Fatal(err)
		}
		paths = append(paths, p)
	}
	_, err := s.Save(a, "image/png", pngBytes)
	wantCode(t, err, CodeTooManyFiles)
	if e, _ := err.(*Error); e == nil || e.UserMessage() == "" {
		t.Fatalf("no user message: %v", err)
	}
	if entries, _ := os.ReadDir(a); len(entries) != MaxFiles {
		t.Fatalf("folder has %d files", len(entries))
	}
	if _, err := s.Save(b, "image/png", pngBytes); err != nil {
		t.Fatalf("other session blocked: %v", err)
	}
	if err := s.Remove(paths[0]); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Save(a, "image/png", pngBytes); err != nil {
		t.Fatalf("slot not freed by Remove: %v", err)
	}
}

func TestNameNeverReachesPath(t *testing.T) {
	names := []string{
		"../evil.png", "../../evil.png", "/etc/passwd", "a/b.png", "..", ".",
		"x\x00.png", strings.Repeat("a", 5000), "evil.png", "..\\evil.png",
	}
	for _, n := range names {
		parent := tempDir(t)
		dir := filepath.Join(parent, "t")
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
		s := New()
		p, err := s.Save(open(t, s, dir), "image/png", pngBytes)
		if err != nil {
			t.Fatalf("%q: %v", n, err)
		}
		if filepath.Dir(p) != dir {
			t.Fatalf("%q: saved at %q", n, p)
		}
		base := filepath.Base(p)
		if !strings.HasPrefix(base, "photo-") || strings.Contains(base, "evil") || strings.Contains(base, "passwd") {
			t.Fatalf("%q: file name %q", n, base)
		}
		if entries, _ := os.ReadDir(parent); len(entries) != 1 {
			t.Fatalf("%q: wrote beside the folder", n)
		}
		if entries, _ := os.ReadDir(dir); len(entries) != 1 {
			t.Fatalf("%q: %d files in folder", n, len(entries))
		}
	}
}

func TestRandomNamesDiffer(t *testing.T) {
	s := New()
	dir := open(t, s, tempDir(t))
	a, _ := s.Save(dir, "image/png", pngBytes)
	b, _ := s.Save(dir, "image/png", pngBytes)
	if a == "" || a == b {
		t.Fatalf("names %q %q", a, b)
	}
}

func TestOpenRefusesBadFolders(t *testing.T) {
	s := New()
	dir := tempDir(t)
	link := filepath.Join(tempDir(t), "link")
	if err := os.Symlink(dir, link); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, nil, 0600); err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{"", "relative", filepath.Join(dir, "missing"), file, link} {
		_, err := s.Open(d)
		if CodeOf(err) != CodeBadFolder {
			t.Errorf("folder %q: code = %q (%v)", d, CodeOf(err), err)
		}
		_, err = s.Save(d, "image/png", pngBytes)
		if CodeOf(err) != CodeNotOpen {
			t.Errorf("Save into refused folder %q: code = %q (%v)", d, CodeOf(err), err)
		}
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Fatalf("symlinked folder was written through: %d entries", len(entries))
	}
}

func TestNeverOpenedFolderIsRefused(t *testing.T) {
	s := New()
	dir := tempDir(t)
	_, err := s.Save(dir, "image/png", pngBytes)
	wantCode(t, err, CodeNotOpen)
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Fatalf("wrote into a folder that was never opened")
	}
	// A photo path in an unopened folder is not removable either.
	victim := filepath.Join(dir, "photo-x.png")
	if err := os.WriteFile(victim, pngBytes, 0600); err != nil {
		t.Fatal(err)
	}
	wantCode(t, s.Remove(victim), CodeOutsideFolder)
	if _, err := os.Lstat(victim); err != nil {
		t.Fatal(err)
	}
	if err := s.Cleanup(dir); err != nil {
		t.Fatalf("Cleanup of an unopened key: %v", err)
	}
	if _, err := os.Lstat(victim); err != nil {
		t.Fatal("Cleanup touched an unopened folder")
	}
}

func TestOpenKeyIsCanonical(t *testing.T) {
	real := tempDir(t)
	alias := filepath.Join(tempDir(t), "alias")
	if err := os.Symlink(real, alias); err != nil {
		t.Fatal(err)
	}
	folder := filepath.Join(real, "t")
	if err := os.Mkdir(folder, 0700); err != nil {
		t.Fatal(err)
	}
	s := New()
	k1, err := s.Open(folder)
	if err != nil {
		t.Fatal(err)
	}
	k2, err := s.Open(filepath.Join(alias, "t"))
	if err != nil {
		t.Fatal(err)
	}
	k3, err := s.Open(folder + "/./")
	if err != nil {
		t.Fatal(err)
	}
	if k1 != folder || k2 != k1 || k3 != k1 {
		t.Fatalf("keys %q %q %q, want %q", k1, k2, k3, folder)
	}
	for range MaxFiles {
		if _, err := s.Save(k1, "image/png", pngBytes); err != nil {
			t.Fatal(err)
		}
	}
	// The limit is per folder, not per spelling.
	_, err = s.Save(k2, "image/png", pngBytes)
	wantCode(t, err, CodeTooManyFiles)
	// An alias that was not opened through Open is not a key.
	_, err = s.Save(filepath.Join(alias, "t"), "image/png", pngBytes)
	wantCode(t, err, CodeNotOpen)
}

func TestCleanupClosesSessionForGood(t *testing.T) {
	s := New()
	raw := tempDir(t)
	dir := open(t, s, raw)
	p, err := s.Save(dir, "image/png", pngBytes)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Cleanup(dir); err != nil {
		t.Fatal(err)
	}
	_, err = s.Save(dir, "image/png", pngBytes)
	wantCode(t, err, CodeSessionClosed)
	wantCode(t, s.Remove(p), CodeSessionClosed)
	_, err = s.Open(raw)
	wantCode(t, err, CodeSessionClosed)
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Fatalf("%d files after closed Save", len(entries))
	}
	// Other sessions are unaffected.
	other := open(t, s, tempDir(t))
	if _, err := s.Save(other, "image/png", pngBytes); err != nil {
		t.Fatal(err)
	}
}

func TestCleanupAllClosesEverything(t *testing.T) {
	s := New()
	a, b := open(t, s, tempDir(t)), open(t, s, tempDir(t))
	if _, err := s.Save(a, "image/png", pngBytes); err != nil {
		t.Fatal(err)
	}
	if err := s.CleanupAll(); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{a, b} {
		_, err := s.Save(k, "image/png", pngBytes)
		wantCode(t, err, CodeSessionClosed)
	}
	_, err := s.Save(tempDir(t), "image/png", pngBytes)
	wantCode(t, err, CodeSessionClosed)
	_, err = s.Open(tempDir(t))
	wantCode(t, err, CodeSessionClosed)
	if err := s.CleanupAll(); err != nil {
		t.Fatalf("second CleanupAll: %v", err)
	}
}

func TestOpenTwiceIsOneSession(t *testing.T) {
	s := New()
	raw := tempDir(t)
	k1 := open(t, s, raw)
	if _, err := s.Save(k1, "image/png", pngBytes); err != nil {
		t.Fatal(err)
	}
	k2 := open(t, s, raw)
	if k1 != k2 || s.Count(k1) != 1 {
		t.Fatalf("keys %q %q, count %d", k1, k2, s.Count(k1))
	}
}

func TestFailedRemoveStillFreesTheSlot(t *testing.T) {
	s := New()
	dir := open(t, s, tempDir(t))
	var paths []string
	for range MaxFiles {
		p, err := s.Save(dir, "image/png", pngBytes)
		if err != nil {
			t.Fatal(err)
		}
		paths = append(paths, p)
	}
	// The CLI swaps two photos: one for a non-empty directory (unlink
	// fails), one for a symlink.
	if err := os.Remove(paths[0]); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(paths[0], 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(paths[0], "held"), []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(paths[1]); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(os.DevNull, paths[1]); err != nil {
		t.Fatal(err)
	}
	if err := s.Remove(paths[0]); err == nil {
		t.Fatal("removing a non-empty directory should report an error")
	} else if CodeOf(err) != CodeIO {
		t.Fatalf("code = %q", CodeOf(err))
	}
	if err := s.Remove(paths[1]); err != nil {
		t.Fatal(err)
	}
	if n := s.Count(dir); n != MaxFiles-2 {
		t.Fatalf("count = %d, want %d", n, MaxFiles-2)
	}
	for range 2 {
		if _, err := s.Save(dir, "image/png", pngBytes); err != nil {
			t.Fatalf("slot still held: %v", err)
		}
	}
	// A second Remove of the dropped name is not_found, not a stuck entry.
	wantCode(t, s.Remove(paths[0]), CodeNotFound)
}

// chain is every message in err's unwrap chain, plus its %+v and %#v forms.
func chain(err error) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%v|%+v|%#v", err, err, err)
	for e := err; e != nil; e = errors.Unwrap(e) {
		b.WriteString("|" + e.Error())
		var pe *fs.PathError
		if errors.As(e, &pe) {
			b.WriteString("|" + pe.Path)
		}
	}
	return b.String()
}

func TestErrorsHoldNoPath(t *testing.T) {
	s := New()
	parent := tempDir(t)
	secret := filepath.Join(parent, "secret-folder-name")
	if err := os.Mkdir(secret, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(parent, "secret-file-name")
	if err := os.WriteFile(file, nil, 0600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(parent, "secret-link-name")
	if err := os.Symlink(secret, link); err != nil {
		t.Fatal(err)
	}
	var errs []error
	collect := func(err error) {
		t.Helper()
		if err == nil {
			t.Fatal("expected an error")
		}
		errs = append(errs, err)
	}
	// Open failures: missing, a file, a link.
	_, err := s.Open(filepath.Join(parent, "secret-missing-name"))
	collect(err)
	_, err = s.Open(file)
	collect(err)
	_, err = s.Open(link)
	collect(err)
	// Save failures from the file system: the folder was removed after Open.
	gone := filepath.Join(parent, "secret-gone-name")
	if err := os.Mkdir(gone, 0700); err != nil {
		t.Fatal(err)
	}
	key := open(t, s, gone)
	if err := os.RemoveAll(gone); err != nil {
		t.Fatal(err)
	}
	_, err = s.Save(key, "image/png", pngBytes)
	collect(err)
	// Remove failure: non-empty directory in place of the photo.
	k2 := open(t, s, secret)
	p, err := s.Save(k2, "image/png", pngBytes)
	if err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(p)
	if err := os.Mkdir(p, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(p, "x"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	collect(s.Remove(p))
	// Refusals that carry no cause.
	_, err = s.Save(filepath.Join(parent, "never-opened-name"), "image/png", pngBytes)
	collect(err)
	collect(s.Remove(filepath.Join(parent, "never-opened-name", "photo-x.png")))

	// Unit: the converter on the error types that carry paths.
	collect(failIO(CodeIO, &fs.PathError{Op: "openat", Path: secret, Err: syscall.EACCES}))
	collect(failIO(CodeIO, &os.LinkError{Op: "rename", Old: secret, New: file, Err: syscall.EXDEV}))
	collect(failIO(CodeIO, &fs.PathError{Op: "openat", Path: secret, Err: errors.New("path escapes from parent")}))
	collect(failIO(CodeIO, fmt.Errorf("wrapped: %w", &fs.PathError{Op: "mkdir", Path: secret, Err: syscall.ENOENT})))
	collect(failIO(CodeIO, errors.New("some error mentioning "+secret)))

	for i, err := range errs {
		text := chain(err)
		for _, bad := range []string{parent, "secret-", "never-opened-name"} {
			if strings.Contains(text, bad) {
				t.Errorf("error %d holds %q: %s", i, bad, text)
			}
		}
		if _, ok := err.(*Error); !ok {
			t.Errorf("error %d is %T", i, err)
		}
	}
}

func TestFailIOKeepsOpAndErrno(t *testing.T) {
	err := failIO(CodeIO, &fs.PathError{Op: "openat", Path: "/x/y", Err: syscall.EACCES})
	if !errors.Is(err, syscall.EACCES) || !strings.Contains(err.Error(), "openat") {
		t.Fatalf("lost the op or errno: %v", err)
	}
	err = failIO(CodeIO, &fs.PathError{Op: "openat", Path: "/x/y", Err: syscall.ENOENT})
	if !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("errno no longer matches os.ErrNotExist: %v", err)
	}
}

func TestMaxBase64Len(t *testing.T) {
	if got := base64.StdEncoding.EncodedLen(MaxBytes); got != MaxBase64Len {
		t.Fatalf("MaxBase64Len = %d, want %d", MaxBase64Len, got)
	}
}

func TestRemoveOnlyOwnPhotosInsideFolder(t *testing.T) {
	s := New()
	dir := open(t, s, tempDir(t))
	p, err := s.Save(dir, "image/png", pngBytes)
	if err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(dir, "cli-made.txt")
	if err := os.WriteFile(other, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	outsideDir := tempDir(t)
	outside := filepath.Join(outsideDir, "victim")
	if err := os.WriteFile(outside, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}

	for _, bad := range []string{
		"", "photo.png", outside, other + "/../../" + filepath.Base(outsideDir), dir + "/sub/../cli-made.txt",
		filepath.Join(dir, "..", filepath.Base(outsideDir), "victim"), dir, dir + "/",
	} {
		err := s.Remove(bad)
		if CodeOf(err) != CodeOutsideFolder {
			t.Errorf("Remove(%q) = %v", bad, err)
		}
	}
	wantCode(t, s.Remove(other), CodeNotFound)
	for _, f := range []string{other, outside, p} {
		if _, err := os.Lstat(f); err != nil {
			t.Fatalf("%s lost: %v", f, err)
		}
	}
	if err := s.Remove(p); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(p); !os.IsNotExist(err) {
		t.Fatalf("photo still there: %v", err)
	}
	wantCode(t, s.Remove(p), CodeNotFound)
	if s.Count(dir) != 0 {
		t.Fatalf("count = %d", s.Count(dir))
	}
}

func TestRemoveDoesNotFollowSwappedLink(t *testing.T) {
	s := New()
	dir := open(t, s, tempDir(t))
	p, err := s.Save(dir, "image/png", pngBytes)
	if err != nil {
		t.Fatal(err)
	}
	victim := filepath.Join(tempDir(t), "victim")
	if err := os.WriteFile(victim, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(p); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, p); err != nil {
		t.Fatal(err)
	}
	if err := s.Remove(p); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(victim); err != nil || string(b) != "keep" {
		t.Fatalf("link target touched: %q %v", b, err)
	}
	if _, err := os.Lstat(p); !os.IsNotExist(err) {
		t.Fatalf("link not removed: %v", err)
	}
}

func TestCleanup(t *testing.T) {
	s := New()
	a, b := open(t, s, tempDir(t)), open(t, s, tempDir(t))
	var pa []string
	for range 3 {
		p, err := s.Save(a, "image/png", pngBytes)
		if err != nil {
			t.Fatal(err)
		}
		pa = append(pa, p)
	}
	pb, _ := s.Save(b, "image/gif", gifBytes)
	cli := filepath.Join(a, "cli-made.txt")
	if err := os.WriteFile(cli, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}

	if err := s.Cleanup(a); err != nil {
		t.Fatal(err)
	}
	for _, p := range pa {
		if _, err := os.Lstat(p); !os.IsNotExist(err) {
			t.Fatalf("%s survived Cleanup", p)
		}
	}
	if _, err := os.Lstat(cli); err != nil {
		t.Fatalf("Cleanup removed a file it did not write: %v", err)
	}
	if _, err := os.Lstat(pb); err != nil {
		t.Fatalf("Cleanup touched another session: %v", err)
	}
	if s.Count(a) != 0 {
		t.Fatalf("count = %d", s.Count(a))
	}
	if err := s.Cleanup(a); err != nil {
		t.Fatalf("second Cleanup: %v", err)
	}
	if err := s.CleanupAll(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(pb); !os.IsNotExist(err) {
		t.Fatalf("CleanupAll left %s", pb)
	}
}

func TestCleanupWhenFolderAlreadyGone(t *testing.T) {
	dir := filepath.Join(tempDir(t), "t")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	s := New()
	dir = open(t, s, dir)
	if _, err := s.Save(dir, "image/png", pngBytes); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if err := s.Cleanup(dir); err != nil {
		t.Fatalf("Cleanup of a removed folder: %v", err)
	}
}

func TestConcurrentSaves(t *testing.T) {
	s := New()
	dir := open(t, s, tempDir(t))
	var ok, full atomic.Int32
	var wg sync.WaitGroup
	for range 32 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := s.Save(dir, "image/png", pngBytes)
			switch CodeOf(err) {
			case "":
				ok.Add(1)
			case CodeTooManyFiles:
				full.Add(1)
			default:
				t.Errorf("unexpected: %v", err)
			}
		}()
	}
	wg.Wait()
	if ok.Load() != MaxFiles || full.Load() != 32-MaxFiles {
		t.Fatalf("saved %d, refused %d", ok.Load(), full.Load())
	}
	if entries, _ := os.ReadDir(dir); len(entries) != MaxFiles {
		t.Fatalf("folder has %d files", len(entries))
	}
}

func TestConcurrentMixed(t *testing.T) {
	s := New()
	dirs := []string{open(t, s, tempDir(t)), open(t, s, tempDir(t)), open(t, s, tempDir(t))}
	var wg sync.WaitGroup
	for i := range 24 {
		dir := dirs[i%len(dirs)]
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 20 {
				p, err := s.Save(dir, "image/png", pngBytes)
				if err == nil {
					_ = s.Remove(p)
				}
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for range 20 {
			_ = s.Cleanup(dirs[0])
		}
	}()
	wg.Wait()
	_ = s.CleanupAll()
	for _, d := range dirs {
		if entries, _ := os.ReadDir(d); len(entries) != 0 {
			t.Fatalf("%s: %d files left", d, len(entries))
		}
	}
}

func TestSaveAfterCleanupRaceLeavesNothing(t *testing.T) {
	for range 50 {
		s := New()
		dir := open(t, s, tempDir(t))
		var wg sync.WaitGroup
		for range 4 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				_, _ = s.Save(dir, "image/png", pngBytes)
			}()
		}
		_ = s.Cleanup(dir)
		wg.Wait()
		if entries, _ := os.ReadDir(dir); len(entries) != 0 {
			t.Fatalf("%d files left", len(entries))
		}
	}
}
