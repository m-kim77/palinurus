// Package attach keeps the photos a user attaches to a CLI session. The
// helper writes each photo into the session's temp folder (the CLI's TMPDIR,
// session-screen §4.3, cli-sandbox §4.3) so the CLI can read it by path, and
// deletes them when the session ends.
//
// A session has a lifecycle: Open registers its folder, Save and Remove work
// only while it is open, and Cleanup closes it for good.
//
// The caller decodes the photo from base64 before Save, and must refuse a
// base64 string longer than MaxBase64Len before decoding it. Save checks the
// decoded size, but by then the helper has already spent the memory.
package attach

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
)

const (
	// MaxFiles is the most photos one session holds at a time.
	MaxFiles = 4
	// MaxBytes is the largest single photo, the same as a capture.
	MaxBytes = 10 << 20
	// MaxBase64Len is the longest standard (padded) base64 text a MaxBytes
	// photo can have. Cap the text at this before decoding it.
	MaxBase64Len = (MaxBytes + 2) / 3 * 4

	fileMode   = 0600
	randomLen  = 16
	namePrefix = "photo-"
)

// Code names why a photo was refused. The panel switches on it.
type Code string

const (
	CodeTooManyFiles    Code = "too_many_files"
	CodeTooLarge        Code = "too_large"
	CodeEmpty           Code = "empty"
	CodeUnsupportedType Code = "unsupported_type"
	CodeContentMismatch Code = "content_mismatch"
	CodeBadFolder       Code = "bad_folder"
	CodeOutsideFolder   Code = "outside_folder"
	CodeNotFound        Code = "not_found"
	CodeSessionClosed   Code = "session_closed"
	CodeNotOpen         Code = "session_not_open"
	CodeIO              Code = "io_error"
)

// Error is a refused or failed photo operation. Error() is for logs and never
// holds a path: a file system failure is cut down to the operation and the
// errno. UserMessage() is Korean for the panel.
type Error struct {
	Code Code
	err  error
}

func (e *Error) Error() string {
	if e.err != nil {
		return "attach: " + string(e.Code) + ": " + e.err.Error()
	}
	return "attach: " + string(e.Code)
}

func (e *Error) Unwrap() error { return e.err }

// UserMessage is the sentence the panel shows.
func (e *Error) UserMessage() string {
	switch e.Code {
	case CodeTooManyFiles:
		return fmt.Sprintf("사진은 한 번에 %d장까지 붙일 수 있습니다.", MaxFiles)
	case CodeTooLarge:
		return fmt.Sprintf("사진 한 장은 %d MB까지 붙일 수 있습니다.", MaxBytes>>20)
	case CodeEmpty:
		return "사진 파일이 비어 있습니다."
	case CodeUnsupportedType:
		return "png, jpeg, webp, gif 사진만 붙일 수 있습니다."
	case CodeContentMismatch:
		return "파일 내용이 사진 형식과 맞지 않습니다."
	case CodeNotFound:
		return "이미 지워진 사진입니다."
	case CodeSessionClosed:
		return "세션이 끝나서 사진을 붙일 수 없습니다."
	default:
		return "사진을 저장하지 못했습니다."
	}
}

// CodeOf returns err's Code, or "" when err is not an *Error.
func CodeOf(err error) Code {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

func fail(code Code, err error) *Error { return &Error{Code: code, err: err} }

// failIO is fail for a file system error. It keeps only the operation and the
// errno (or the library's own path-free reason), because *fs.PathError and
// *os.LinkError carry the full path in their text and in their fields.
func failIO(code Code, err error) *Error {
	var pe *fs.PathError
	var le *os.LinkError
	var errno syscall.Errno
	switch {
	case errors.As(err, &errno):
		var op string
		switch {
		case errors.As(err, &pe):
			op = pe.Op
		case errors.As(err, &le):
			op = le.Op
		}
		if op == "" {
			return &Error{Code: code, err: errno}
		}
		return &Error{Code: code, err: fmt.Errorf("%s: %w", op, errno)}
	case errors.As(err, &pe):
		return &Error{Code: code, err: fmt.Errorf("%s: %w", pe.Op, scrubLeaf(pe.Err))}
	case errors.As(err, &le):
		return &Error{Code: code, err: fmt.Errorf("%s: %w", le.Op, scrubLeaf(le.Err))}
	}
	return &Error{Code: code, err: errors.New("file system error")}
}

// scrubLeaf keeps a leaf error only when it is a sentinel (such as
// os.ErrNotExist), an errno, or has no path in it by construction.
func scrubLeaf(err error) error {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return errno
	}
	return errors.New(err.Error())
}

type kind struct {
	mime string
	ext  string
}

var (
	kindPNG  = kind{"image/png", ".png"}
	kindJPEG = kind{"image/jpeg", ".jpg"}
	kindWebP = kind{"image/webp", ".webp"}
	kindGIF  = kind{"image/gif", ".gif"}
)

// normalizeMime lowercases mime and drops parameters; image/jpg and image/pjpeg
// are the jpeg spellings browsers and clipboards use.
func normalizeMime(mime string) string {
	m, _, _ := strings.Cut(mime, ";")
	m = strings.ToLower(strings.TrimSpace(m))
	switch m {
	case "image/jpg", "image/pjpeg":
		return "image/jpeg"
	}
	return m
}

func kindOfMime(mime string) (kind, bool) {
	for _, k := range []kind{kindPNG, kindJPEG, kindWebP, kindGIF} {
		if k.mime == mime {
			return k, true
		}
	}
	return kind{}, false
}

// sniff reads the format from the file's first bytes.
func sniff(data []byte) (kind, bool) {
	switch {
	case bytes.HasPrefix(data, []byte("\x89PNG\r\n\x1a\n")):
		return kindPNG, true
	case bytes.HasPrefix(data, []byte{0xFF, 0xD8, 0xFF}):
		return kindJPEG, true
	case bytes.HasPrefix(data, []byte("GIF87a")), bytes.HasPrefix(data, []byte("GIF89a")):
		return kindGIF, true
	case len(data) >= 12 && bytes.Equal(data[:4], []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP")):
		return kindWebP, true
	}
	return kind{}, false
}

// session is one session folder's photos. mu is held across the whole of a
// Save, Remove or Cleanup on it, so the count, the files and a concurrent
// Cleanup never disagree. root is opened once, by Open, and every write and
// remove goes through it, never through the path again.
type session struct {
	mu     sync.Mutex
	root   *os.Root
	files  map[string]struct{} // base names this store wrote and still counts
	closed bool                // tombstone: set by Cleanup, never cleared
}

// Store holds the photos of every session. The zero value is not usable; use New.
type Store struct {
	mu       sync.Mutex
	sessions map[string]*session // keyed by canonical path; closed ones stay as tombstones
	closed   bool
}

// New returns an empty store.
func New() *Store {
	return &Store{sessions: map[string]*session{}}
}

// Open registers a session folder (its t folder) and returns the key the other
// methods take. The key is the folder's canonical path, so one folder reached
// by two spellings (/tmp/x, /private/tmp/x) is one session. dir must be an
// absolute path to a real directory, not a symlink, owned by the current user.
// A folder that was opened and then cleaned up cannot be opened again
// (session_closed), and a store after CleanupAll opens nothing.
//
// A closed session keeps a small tombstone in the store so it stays closed.
func (s *Store) Open(dir string) (string, error) {
	if dir == "" || !filepath.IsAbs(dir) {
		return "", fail(CodeBadFolder, nil)
	}
	dir = filepath.Clean(dir)
	info, err := os.Lstat(dir)
	if err != nil {
		return "", failIO(CodeBadFolder, err)
	}
	if !info.IsDir() { // a symlink's Lstat mode is not a directory
		return "", fail(CodeBadFolder, nil)
	}
	if st, ok := info.Sys().(*syscall.Stat_t); ok && int(st.Uid) != os.Getuid() {
		return "", fail(CodeBadFolder, nil)
	}
	key, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return "", failIO(CodeBadFolder, err)
	}
	root, err := os.OpenRoot(key)
	if err != nil {
		return "", failIO(CodeBadFolder, err)
	}
	if err := sameFolder(root, key); err != nil {
		_ = root.Close()
		return "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		_ = root.Close()
		return "", fail(CodeSessionClosed, nil)
	}
	if old := s.sessions[key]; old != nil {
		_ = root.Close()
		if old.isClosed() {
			return "", fail(CodeSessionClosed, nil)
		}
		return key, nil // already open: same folder, same session
	}
	s.sessions[key] = &session{root: root, files: map[string]struct{}{}}
	return key, nil
}

// sameFolder checks the folder root holds is the one key names now, so a swap
// between the checks and the open is caught.
func sameFolder(root *os.Root, key string) error {
	want, err := os.Lstat(key)
	if err != nil {
		return failIO(CodeBadFolder, err)
	}
	dot, err := root.Open(".")
	if err != nil {
		return failIO(CodeBadFolder, err)
	}
	defer dot.Close()
	got, err := dot.Stat()
	if err != nil {
		return failIO(CodeBadFolder, err)
	}
	if !os.SameFile(want, got) {
		return fail(CodeBadFolder, nil)
	}
	return nil
}

func (sess *session) isClosed() bool {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	return sess.closed
}

// lookup finds the open or closed session for key, or fails not-open.
func (s *Store) lookup(key string) (*session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sess := s.sessions[key]
	if sess == nil {
		if s.closed {
			return nil, fail(CodeSessionClosed, nil)
		}
		return nil, fail(CodeNotOpen, nil)
	}
	return sess, nil
}

// Save writes data into the opened session key (the string Open returned) and
// returns the photo's absolute path. The file is 0600 and its name is random
// with the extension of the format the bytes really are; the user's own file
// name never reaches the path, so Save does not take it. mime must be png,
// jpeg, webp or gif and must agree with the magic bytes. The caller must have
// capped the base64 text at MaxBase64Len before decoding it.
func (s *Store) Save(key, mime string, data []byte) (string, error) {
	if len(data) == 0 {
		return "", fail(CodeEmpty, nil)
	}
	if len(data) > MaxBytes {
		return "", fail(CodeTooLarge, nil)
	}
	claimed, ok := kindOfMime(normalizeMime(mime))
	if !ok {
		return "", fail(CodeUnsupportedType, nil)
	}
	actual, ok := sniff(data)
	if !ok || actual != claimed {
		return "", fail(CodeContentMismatch, nil)
	}
	sess, err := s.lookup(key)
	if err != nil {
		return "", err
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.closed {
		return "", fail(CodeSessionClosed, nil)
	}
	if len(sess.files) >= MaxFiles {
		return "", fail(CodeTooManyFiles, nil)
	}
	base, err := writeNew(sess.root, actual.ext, data)
	if err != nil {
		return "", err
	}
	sess.files[base] = struct{}{}
	return filepath.Join(key, base), nil
}

// Remove deletes one photo Save returned. A path that is not directly inside
// an opened session folder, or not a photo this store wrote, is refused.
// Whatever happens to the file, the photo stops counting against the session's
// limit: a CLI that swaps or locks it cannot hold slots.
func (s *Store) Remove(path string) error {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return fail(CodeOutsideFolder, nil)
	}
	dir, base := filepath.Split(path)
	sess, err := s.lookup(filepath.Clean(dir))
	if err != nil {
		if CodeOf(err) == CodeNotOpen {
			return fail(CodeOutsideFolder, nil)
		}
		return err
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.closed {
		return fail(CodeSessionClosed, nil)
	}
	if _, ok := sess.files[base]; !ok {
		return fail(CodeNotFound, nil)
	}
	delete(sess.files, base)
	return removeFile(sess.root, base)
}

// Cleanup deletes every photo of the session key and closes it for good: a
// later Save gets session_closed. It keeps going past a failure and returns
// the first. A key that was never opened is left alone.
func (s *Store) Cleanup(key string) error {
	s.mu.Lock()
	sess := s.sessions[key]
	s.mu.Unlock()
	if sess == nil {
		return nil
	}
	return sess.close()
}

// CleanupAll closes every session, as Cleanup does, and the store itself, so
// nothing opens or saves afterwards. For the helper's shutdown.
func (s *Store) CleanupAll() error {
	s.mu.Lock()
	s.closed = true
	all := make([]*session, 0, len(s.sessions))
	for _, sess := range s.sessions {
		all = append(all, sess)
	}
	s.mu.Unlock()
	var first error
	for _, sess := range all {
		if err := sess.close(); err != nil && first == nil {
			first = err
		}
	}
	return first
}

// Count is how many photos the session holds now.
func (s *Store) Count(key string) int {
	s.mu.Lock()
	sess := s.sessions[key]
	s.mu.Unlock()
	if sess == nil {
		return 0
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	return len(sess.files)
}

func (sess *session) close() error {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.closed {
		return nil
	}
	sess.closed = true
	var first error
	for base := range sess.files {
		if err := removeFile(sess.root, base); err != nil && first == nil {
			first = err
		}
		delete(sess.files, base)
	}
	if err := sess.root.Close(); err != nil && first == nil {
		first = failIO(CodeIO, err)
	}
	return first
}

// writeNew creates a new random-named 0600 file in root and writes data. root
// keeps the open inside the folder; O_EXCL and O_NOFOLLOW refuse an existing
// file or link of that name.
func writeNew(root *os.Root, ext string, data []byte) (string, error) {
	for range 8 {
		var raw [randomLen]byte
		if _, err := rand.Read(raw[:]); err != nil {
			return "", fail(CodeIO, errors.New("random source failed"))
		}
		base := namePrefix + hex.EncodeToString(raw[:]) + ext
		f, err := root.OpenFile(base, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, fileMode)
		if errors.Is(err, os.ErrExist) {
			continue
		}
		if err != nil {
			return "", failIO(CodeIO, err)
		}
		err = f.Chmod(fileMode)
		if err == nil {
			_, err = f.Write(data)
		}
		if cerr := f.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			_ = root.Remove(base)
			return "", failIO(CodeIO, err)
		}
		return base, nil
	}
	return "", fail(CodeIO, errors.New("no free file name"))
}

// removeFile unlinks base in root. A name that is already gone is fine. What
// is there may no longer be our regular file (the CLI can write the folder);
// unlink removes a link itself and never follows it.
func removeFile(root *os.Root, base string) error {
	if err := root.Remove(base); err != nil && !errors.Is(err, os.ErrNotExist) {
		return failIO(CodeIO, err)
	}
	return nil
}
