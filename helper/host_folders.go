package main

import (
	"context"
	"errors"
	"log"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/workspace"
)

// defaultDialogTimeout bounds one folder dialog, for pick_folder and
// add_workspace alike. A dialog the user walked away from is closed, so the
// next one is not refused for ever.
const defaultDialogTimeout = 10 * time.Minute

// shutdownWait is how long serve waits for a folder dialog to be closed
// when the helper exits.
const shutdownWait = 3 * time.Second

// pickPrompts are the dialog texts by `kind`. The text is chosen here and
// never taken from the panel.
var pickPrompts = map[string]string{
	"":        "Palinurus에서 쓸 폴더를 고르세요",
	"folder":  "Palinurus에서 쓸 폴더를 고르세요",
	"project": "프로젝트에 추가할 폴더를 고르세요",
}

// maxRequestIDBytes bounds the echoed request_id.
const maxRequestIDBytes = 128

// promptedFolders is a FolderAccess that can show its own prompt. One that
// cannot (a test double) is asked with Choose.
type promptedFolders interface {
	ChooseWithPrompt(ctx context.Context, prompt string) (string, error)
}

type folderPickedMessage struct {
	Type      string `json:"type"`
	RequestID string `json:"request_id,omitempty"`
	Path      string `json:"path"`
	Name      string `json:"name"`
}

type folderPickCancelledMessage struct {
	Type      string `json:"type"`
	RequestID string `json:"request_id,omitempty"`
}

// pickError answers a pick_folder with an error that carries its request_id.
// reason, when set, is the Korean explanation the panel shows as is.
func (h *host) pickError(requestID, code, message, reason string) {
	h.send(errorMessage{Type: "error", Code: code, Message: message, RequestID: requestID, Reason: reason})
}

func validRequestID(id string) bool {
	if len(id) > maxRequestIDBytes {
		return false
	}
	for _, r := range id {
		if r < 0x21 || r > 0x7e {
			return false
		}
	}
	return true
}

// pickFolder starts the system folder dialog off the message loop. Only one
// dialog (this one or the workspace one) is open at a time.
func (h *host) pickFolder(req request) {
	if !validRequestID(req.RequestID) {
		h.protocolError("invalid_request_id", "request_id must be at most 128 printable characters.", "")
		return
	}
	prompt, ok := pickPrompts[req.Kind]
	if !ok {
		h.pickError(req.RequestID, "invalid_pick_kind", "Unknown folder prompt kind.", "")
		return
	}
	if h.folders == nil {
		h.pickError(req.RequestID, "pick_failed", "Could not open the folder dialog.", "")
		return
	}
	if !h.beginDialog() {
		h.pickError(req.RequestID, "pick_in_progress", "A folder dialog is already open. Finish or close it first.", "")
		return
	}
	h.offLoop(func() {
		defer h.endDialog()
		h.runPick(req.RequestID, prompt)
	})
}

// beginDialog claims the one native folder dialog. Whoever gets it must call
// endDialog when the dialog has ended, and open the dialog only through
// openDialog, so it has the timeout and is closed when the helper exits.
func (h *host) beginDialog() bool {
	if !h.folderDialogOpen.CompareAndSwap(false, true) {
		return false
	}
	h.dialogs.Add(1)
	return true
}

func (h *host) endDialog() {
	h.folderDialogOpen.Store(false)
	h.dialogs.Done()
}

var errDialogTimeout = errors.New("folder dialog timed out")

// openDialog blocks on the native folder dialog, with a prompt or, when
// prompt is empty, the dialog's own. The dialog is closed at the timeout
// (errDialogTimeout) and when the helper exits. A folder chosen is a success
// even when it arrives at the deadline.
func (h *host) openDialog(prompt string) (string, error) {
	if h.folders == nil {
		return "", errors.New("no folder dialog")
	}
	timeout := h.dialogTimeout
	if timeout <= 0 {
		timeout = defaultDialogTimeout
	}
	ctx, cancel := context.WithTimeout(h.ctx, timeout)
	defer cancel()
	var (
		path string
		err  error
	)
	if folders, ok := h.folders.(promptedFolders); ok && prompt != "" {
		path, err = folders.ChooseWithPrompt(ctx, prompt)
	} else {
		path, err = h.folders.Choose(ctx)
	}
	switch {
	case err == nil, errors.Is(err, workspace.ErrFolderSelectionCancelled):
		return path, err
	case h.ctx.Err() == nil && ctx.Err() != nil:
		return "", errDialogTimeout
	}
	return "", err
}

// runPick blocks on the dialog and answers; it runs off the message loop and
// holds no lock while the dialog is open.
func (h *host) runPick(requestID, prompt string) {
	path, err := h.openDialog(prompt)
	switch {
	case h.ctx.Err() != nil:
		return
	case err == nil:
		h.answerPick(requestID, path)
	case errors.Is(err, workspace.ErrFolderSelectionCancelled):
		h.send(folderPickCancelledMessage{Type: "folder_pick_cancelled", RequestID: requestID})
	case errors.Is(err, errDialogTimeout):
		h.pickError(requestID, "pick_timeout", "The folder dialog was closed after waiting too long.", "")
	default:
		log.Printf("folder dialog failed: %v", err)
		h.pickError(requestID, "pick_failed", "Could not open the folder dialog.", "")
	}
}

// answerPick checks the chosen folder and sends it by its canonical path.
func (h *host) answerPick(requestID, picked string) {
	// Resolve opens the folder itself and takes its path from the open
	// handle (F_GETPATH), so a link, another case or a /var-style alias all
	// end as the one canonical path, and a file or a vanished folder fails.
	folders, err := sandbox.Resolve(sandbox.Rights{Folders: []sandbox.FolderRight{{Path: picked, Access: sandbox.ReadOnly}}})
	if err != nil {
		var rights *sandbox.RightsError
		if errors.As(err, &rights) && rights.Kind == sandbox.ErrRootFolder {
			h.pickError(requestID, "folder_not_allowed", msgNotAllowed, msgWholeDisk)
			return
		}
		h.pickError(requestID, "folder_unavailable", msgNotAllowed, sandbox.UserMessage(err))
		return
	}
	resolved := folders[0].Path
	if !wirePath(resolved) {
		h.pickError(requestID, "folder_unavailable", msgNotAllowed, msgBadPath)
		return
	}
	if reason := h.pickRefusal(resolved); reason != "" {
		h.pickError(requestID, "folder_not_allowed", msgNotAllowed, reason)
		return
	}
	h.send(folderPickedMessage{Type: "folder_picked", RequestID: requestID, Path: resolved, Name: filepath.Base(resolved)})
}

// wirePath reports whether the panel's strict parser accepts the path.
func wirePath(path string) bool {
	return len(path) <= sandbox.MaxPathBytes && utf8.ValidString(path) &&
		strings.IndexFunc(path, unsafeRune) < 0 && filepath.IsAbs(path)
}

// unsafeRune is a character that can hide or reorder text on screen: a
// control, a format character (zero width, bidi override, BOM) or a line or
// paragraph separator.
func unsafeRune(r rune) bool {
	return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || r == '\u2028' || r == '\u2029'
}

const (
	msgNotAllowed = "This folder cannot be used."
	msgWholeDisk  = "디스크 전체를 가리키는 폴더라 고를 수 없습니다. 그 안의 폴더 하나를 골라 주세요."
	msgHome       = "홈 폴더 전체는 범위가 너무 넓어 고를 수 없습니다. 홈 안의 하위 폴더를 골라 주세요."
	msgBadPath    = "폴더 경로에 쓸 수 없는 문자가 있거나 너무 깁니다. 다른 폴더를 골라 주세요."
)

func msgPalinurusFolder(name string) string {
	return name + " 폴더는 Palinurus가 쓰는 곳(설정, 임시 파일, 브라우저 연결 설정)이거나 그 안이라 고를 수 없습니다. 다른 폴더를 골라 주세요."
}

func msgBroadFolder(name string) string {
	return name + " 폴더는 범위가 너무 넓어 고를 수 없습니다. 그 안의 하위 폴더를 골라 주세요."
}

func msgSystemFolder(name string) string {
	return name + " 폴더는 시스템 폴더라 고를 수 없습니다. 작업할 폴더를 따로 골라 주세요."
}

// broadFolders are canonical folders that are too wide to pick as they are;
// a folder inside them is fine.
var broadFolders = []string{
	"/", "/private", "/private/var", "/private/tmp", "/Volumes", "/Users", "/Users/Shared",
	"/Applications", "/opt", "/System/Volumes/Data",
}

// systemFolders are canonical system paths (cli-sandbox §4.1: readable,
// never writable); the whole tree is refused. /Library is one, since a
// write grant on /Library/Caches would reach shared system state.
var systemFolders = []string{
	"/System", "/Library", "/usr", "/bin", "/sbin", "/dev", "/private/etc", "/private/var/db", "/opt/homebrew",
}

// chromeHostDirs mirror sandbox/denies.go; a test compares both lists.
var chromeHostDirs = []string{
	"Library/Application Support/Google/Chrome/NativeMessagingHosts",
	"Library/Application Support/Google/Chrome Beta/NativeMessagingHosts",
	"Library/Application Support/Google/Chrome Dev/NativeMessagingHosts",
	"Library/Application Support/Google/Chrome Canary/NativeMessagingHosts",
	"Library/Application Support/Chromium/NativeMessagingHosts",
}

const (
	palinurusStateDir    = "Library/Application Support/Palinurus"
	systemChromeHostsDir = "/Library/Google/Chrome/NativeMessagingHosts"
)

// under reports whether path is root or inside it. Both are canonical.
func under(path, root string) bool {
	if root == "/" {
		return true
	}
	return path == root || strings.HasPrefix(path, root+"/")
}

func canonical(path string) string {
	if resolved, err := sandbox.CanonicalPath(path); err == nil {
		return resolved
	}
	return filepath.Clean(path)
}

// mandatoryFolders lists the folders the CLI is never given (cli-sandbox
// §4.1): Palinurus's state, the helper's temp root and the session folders
// (inside the temp parent), and the browsers' NativeMessagingHosts.
func (h *host) mandatoryFolders() []string {
	paths := []string{systemChromeHostsDir}
	if h.home != "" {
		paths = append(paths, filepath.Join(h.home, palinurusStateDir))
		for _, rel := range chromeHostDirs {
			paths = append(paths, filepath.Join(h.home, rel))
		}
	}
	for _, path := range []string{h.tempParent, h.tempRoot} {
		if path != "" {
			paths = append(paths, path)
		}
	}
	for i, path := range paths {
		paths[i] = canonical(path)
	}
	return paths
}

// pickRefusal returns the Korean reason a canonical folder cannot be picked,
// or "" when it can. These are the places design cli-sandbox §4.1 never
// opens, plus folders so wide (home, / and the folders above home) that
// picking them would hand over everything. A folder that only contains a
// mandatory deny stays pickable: the deny still covers it at start.
func (h *host) pickRefusal(path string) string {
	name := displayName(path)
	for _, deny := range h.mandatoryFolders() {
		if under(path, deny) {
			return msgPalinurusFolder(name)
		}
	}
	if h.home != "" {
		home := canonical(h.home)
		if path == home {
			return msgHome
		}
		if under(home, path) {
			return msgBroadFolder(name)
		}
	}
	if h.tempParent != "" && under(canonical(h.tempParent), path) {
		return msgBroadFolder(name)
	}
	for _, broad := range broadFolders {
		if path == broad {
			return msgBroadFolder(name)
		}
	}
	for _, system := range systemFolders {
		if under(path, system) {
			return msgSystemFolder(name)
		}
	}
	return ""
}

// displayName is the folder's own name in quotes; the full path is never
// put in a reason.
func displayName(path string) string {
	base := filepath.Base(path)
	if base == "." || base == "/" || len(base) > 255 || !utf8.ValidString(base) || strings.IndexFunc(base, unsafeRune) >= 0 {
		return "‘이름 없음’"
	}
	return "‘" + base + "’"
}

// closeDialogs waits, a short while, for open folder dialogs to end. The
// helper's context is already cancelled, which kills their osascript
// process; waiting makes sure that happens before the helper exits.
func (h *host) closeDialogs() {
	done := make(chan struct{})
	go func() {
		h.dialogs.Wait()
		close(done)
	}()
	timer := time.NewTimer(shutdownWait)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
	}
}
