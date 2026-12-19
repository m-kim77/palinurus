package main

import (
	"errors"
	"path/filepath"
	"slices"
	"time"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// maxCheckFolders bounds one check_folders message (the panel's account and
// project lists are far shorter).
const maxCheckFolders = 32

// Where a stored folder stands. Only these words go on the wire.
const (
	folderOK      = "ok"
	folderMissing = "missing"
	folderNotDir  = "not_dir"
	// folderMoved: the path opens, but its canonical form is another path.
	folderMoved = "moved"
	// folderUnavailable: not answered. The path is outside the places a
	// check may look at, or it cannot be opened for another reason; the two
	// are not told apart.
	folderUnavailable = "unavailable"
)

// checkVolumes is the one place outside the home a check may look at.
const checkVolumes = "/Volumes"

type folderCheck struct {
	Path      string `json:"path"`
	State     string `json:"state"`
	Canonical string `json:"canonical,omitempty"`
}

type foldersCheckedMessage struct {
	Type      string        `json:"type"`
	RequestID string        `json:"request_id"`
	Results   []folderCheck `json:"results"`
}

// checkFolders answers check_folders: for each stored folder path, whether
// it is still there. It opens no dialog and changes nothing. It looks only at
// absolute paths inside the user's home or /Volumes, and an answer never
// carries a path outside them, so it tells no more than pick_folder would
// about a folder the user could have picked.
func (h *host) checkFolders(req request) {
	if req.RequestID == "" || !validRequestID(req.RequestID) {
		h.protocolError("invalid_request_id", "check_folders needs a request_id of at most 128 printable characters.", "")
		return
	}
	if len(req.Paths) > maxCheckFolders {
		h.pickError(req.RequestID, "too_many_folders", "Too many folders to check at once.", "")
		return
	}
	for _, path := range req.Paths {
		if !wirePath(path) {
			h.pickError(req.RequestID, "invalid_folders", "A folder path is not valid.", "")
			return
		}
	}
	h.offLoop(func() {
		h.send(foldersCheckedMessage{Type: "folders_checked", RequestID: req.RequestID, Results: h.checkPaths(req.Paths)})
	})
}

// checkPaths checks each path, one after another, within one deadline (a stale
// network mount must not hang the answer). A path not reached in time is
// unavailable. The results are in the order of paths.
func (h *host) checkPaths(paths []string) []folderCheck {
	results := make([]folderCheck, len(paths))
	for i, path := range paths {
		results[i] = folderCheck{Path: path, State: folderUnavailable}
	}
	type answer struct {
		at    int
		check folderCheck
	}
	answers := make(chan answer, len(paths))
	go func() {
		for i, path := range paths {
			answers <- answer{i, h.checkPath(path)}
		}
	}()
	timeout := h.prepareTimeout
	if timeout <= 0 {
		timeout = prepareTimeout
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for range paths {
		select {
		case a := <-answers:
			results[a.at] = a.check
		case <-timer.C:
			return results
		case <-h.ctx.Done():
			return results
		}
	}
	return results
}

// checkPath opens one stored folder the way a start does (sandbox.Resolve).
func (h *host) checkPath(path string) folderCheck {
	unavailable := folderCheck{Path: path, State: folderUnavailable}
	// A link inside the home may lead out of it: the place the path really
	// names (as far as it exists) must be inside too before anything is said.
	// A picked path is always clean. "..", "." and doubled separators are
	// refused rather than read: after a link "..", means the link's own
	// parent, which the text does not show, so the scope test and the open
	// below could look at two different places.
	if path != filepath.Clean(path) {
		return unavailable
	}
	opened := canonical(path)
	if !h.inCheckScope(path) || !h.inCheckScope(opened) {
		return unavailable
	}
	// Open the place the scope test saw, not the text again.
	folders, err := sandbox.Resolve(sandbox.Rights{Folders: []sandbox.FolderRight{{Path: opened, Access: sandbox.ReadOnly}}})
	if err != nil {
		var rights *sandbox.RightsError
		switch {
		case !errors.As(err, &rights):
			return unavailable
		case rights.Kind == sandbox.ErrNotFound:
			return folderCheck{Path: path, State: folderMissing}
		case rights.Kind == sandbox.ErrNotDirectory:
			return folderCheck{Path: path, State: folderNotDir}
		}
		return unavailable
	}
	resolved := folders[0].Path
	if !wirePath(resolved) || !h.inCheckScope(resolved) {
		return unavailable
	}
	if resolved != path {
		return folderCheck{Path: path, State: folderMoved, Canonical: resolved}
	}
	return folderCheck{Path: path, State: folderOK, Canonical: resolved}
}

// inCheckScope reports whether a canonical absolute path is inside the user's
// home or /Volumes (neither folder itself).
func (h *host) inCheckScope(path string) bool {
	if !filepath.IsAbs(path) {
		return false
	}
	roots := []string{checkVolumes}
	if home := h.accountHome(); home != "" {
		roots = append(roots, filepath.Clean(home), canonical(home))
	}
	for _, root := range roots {
		if root != "/" && path != root && under(path, root) {
			return true
		}
	}
	return false
}

// staleRightsFolders names the folders of a refused start that are gone, are
// no longer folders or lead somewhere else, as the panel sent them. first is the one the start
// stopped at: it is named even when a check would not look there.
func (h *host) staleRightsFolders(rights sandbox.Rights, first *sandbox.RightsError) []string {
	var paths []string
	for _, folder := range rights.Folders {
		paths = append(paths, folder.Path)
	}
	var stale []string
	for _, check := range h.checkPaths(paths) {
		if check.State == folderMissing || check.State == folderNotDir || check.State == folderMoved {
			stale = append(stale, check.Path)
		}
	}
	if first != nil && first.Path != "" && !slices.Contains(stale, first.Path) {
		stale = append(stale, first.Path)
	}
	return stale
}
