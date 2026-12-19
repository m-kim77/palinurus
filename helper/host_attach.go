package main

import (
	"encoding/base64"
	"errors"
	"log"
	"os"
	"path/filepath"
	"sync"

	"github.com/m-kim77/palinurus/helper/attach"
	"github.com/m-kim77/palinurus/helper/session"
)

// codeNoSessionFolder is the error code of an attach_image for a session that
// has no place to put the photo and could not be given one.
const codeNoSessionFolder attach.Code = "no_session_folder"

// photoSession is one session's open photo folder. ownDir is set only when the
// helper made the folder itself (a session without folder protection has no
// t folder), and is removed with the session.
type photoSession struct {
	key    string
	ownDir string
}

// photoBook maps a session id to its open photo folder. The folder always
// comes from the session record, never from a message.
type photoBook struct {
	mu       sync.Mutex
	store    *attach.Store
	sessions map[string]photoSession
}

func newPhotoBook() *photoBook {
	return &photoBook{store: attach.New(), sessions: map[string]photoSession{}}
}

// sessionPhotoFolder is where the session's photos go: the t folder of its
// protection plan (the CLI's TMPDIR), or "" when it has none.
func sessionPhotoFolder(s *session.Session) string {
	return s.Plan.TempDir()
}

// openPhotos registers the session's photo folder and returns its key. A
// session without a t folder (no protection was applied) gets a folder of its
// own under the helper's private temp root: an unprotected CLI can read any
// path, so it reads the photo from there. With no temp root it is refused.
func (h *host) openPhotos(s *session.Session) (string, error) {
	b := h.photos
	b.mu.Lock()
	defer b.mu.Unlock()
	if known, ok := b.sessions[s.ID]; ok {
		return known.key, nil
	}
	dir, own := sessionPhotoFolder(s), ""
	if dir == "" {
		if h.tempRoot == "" {
			return "", &attach.Error{Code: codeNoSessionFolder}
		}
		made, err := os.MkdirTemp(h.tempRoot, "photos-")
		if err != nil {
			return "", &attach.Error{Code: attach.CodeIO}
		}
		dir, own = made, made
	}
	key, err := b.store.Open(dir)
	if err != nil {
		if own != "" {
			_ = os.RemoveAll(own)
		}
		return "", err
	}
	b.sessions[s.ID] = photoSession{key: key, ownDir: own}
	return key, nil
}

// photosOf returns the key of an already open session folder.
func (h *host) photosOf(sessionID string) (string, bool) {
	h.photos.mu.Lock()
	defer h.photos.mu.Unlock()
	known, ok := h.photos.sessions[sessionID]
	return known.key, ok
}

// closePhotos deletes the session's photos and closes its folder for good.
func (h *host) closePhotos(sessionID string) {
	b := h.photos
	b.mu.Lock()
	known, ok := b.sessions[sessionID]
	delete(b.sessions, sessionID)
	b.mu.Unlock()
	if !ok {
		return
	}
	if err := b.store.Cleanup(known.key); err != nil {
		log.Printf("could not delete a session's photos: %v", attach.CodeOf(err))
	}
	if known.ownDir != "" {
		_ = os.RemoveAll(known.ownDir)
	}
}

type imageAttachedMessage struct {
	Type      string `json:"type"`
	RequestID string `json:"request_id"`
	Path      string `json:"path"`
}

// attachError answers an attach_image with the attach error code. Reason is
// the Korean sentence the panel shows; the error text itself is never sent.
func (h *host) attachError(requestID, sessionID string, err error) {
	h.attachErrorWith("Could not attach the photo.", requestID, sessionID, err)
}

func (h *host) attachErrorWith(message, requestID, sessionID string, err error) {
	code := string(attach.CodeOf(err))
	reason := ""
	var e *attach.Error
	if errors.As(err, &e) {
		reason = e.UserMessage()
	}
	if code == "" {
		code = "attach_failed"
		reason = (&attach.Error{Code: attach.CodeIO}).UserMessage()
	}
	h.send(errorMessage{
		Type: "error", Code: code, Message: message,
		SessionID: sessionID, RequestID: requestID, Reason: reason,
	})
}

// attachImage saves a photo into the session's t folder and answers with its
// path. The base64 text is capped, and the file count checked, before decoding.
func (h *host) attachImage(req request) {
	if req.RequestID == "" || !validRequestID(req.RequestID) {
		h.protocolError("invalid_request_id", "request_id is required and must be at most 128 printable characters.", req.SessionID)
		return
	}
	active := h.sessions.Find(req.SessionID)
	if active == nil {
		h.send(errorMessage{
			Type: "error", Code: "unknown_session", Message: "Unknown session_id.",
			SessionID: req.SessionID, RequestID: req.RequestID,
		})
		return
	}
	if len(req.DataBase64) > attach.MaxBase64Len {
		h.attachError(req.RequestID, active.ID, &attach.Error{Code: attach.CodeTooLarge})
		return
	}
	key, err := h.openPhotos(active)
	if err != nil {
		h.attachError(req.RequestID, active.ID, err)
		return
	}
	if h.photos.store.Count(key) >= attach.MaxFiles {
		h.attachError(req.RequestID, active.ID, &attach.Error{Code: attach.CodeTooManyFiles})
		return
	}
	data, err := base64.StdEncoding.DecodeString(req.DataBase64)
	if err != nil {
		h.attachError(req.RequestID, active.ID, &attach.Error{Code: attach.CodeContentMismatch})
		return
	}
	// The session may have ended while its folder was opened.
	if h.sessions.Find(active.ID) == nil {
		h.closePhotos(active.ID)
		h.attachError(req.RequestID, active.ID, &attach.Error{Code: attach.CodeSessionClosed})
		return
	}
	path, err := h.photos.store.Save(key, req.Mime, data)
	if err != nil {
		h.attachError(req.RequestID, active.ID, err)
		return
	}
	h.send(imageAttachedMessage{Type: "image_attached", RequestID: req.RequestID, Path: path})
}

type imageRemovedMessage struct {
	Type      string `json:"type"`
	RequestID string `json:"request_id"`
}

// removeImage deletes one photo of the session and answers image_removed, or
// an error carrying the same request_id. A path outside this session's own
// folder is refused, even if another session owns it.
func (h *host) removeImage(req request) {
	if req.RequestID == "" || !validRequestID(req.RequestID) {
		h.protocolError("invalid_request_id", "request_id is required and must be at most 128 printable characters.", req.SessionID)
		return
	}
	if h.sessions.Find(req.SessionID) == nil {
		h.send(errorMessage{
			Type: "error", Code: "unknown_session", Message: "Unknown session_id.",
			SessionID: req.SessionID, RequestID: req.RequestID,
		})
		return
	}
	fail := func(err error) {
		h.attachErrorWith("Could not remove the photo.", req.RequestID, req.SessionID, err)
	}
	key, ok := h.photosOf(req.SessionID)
	if !ok {
		fail(&attach.Error{Code: attach.CodeNotFound})
		return
	}
	if filepath.Dir(req.Path) != key {
		fail(&attach.Error{Code: attach.CodeOutsideFolder})
		return
	}
	if err := h.photos.store.Remove(req.Path); err != nil {
		fail(err)
		return
	}
	h.send(imageRemovedMessage{Type: "image_removed", RequestID: req.RequestID})
}
