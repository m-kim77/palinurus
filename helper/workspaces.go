package main

import (
	"encoding/json"
	"errors"

	"github.com/m-kim77/palinurus/helper/memory"
	"github.com/m-kim77/palinurus/helper/transport"
	"github.com/m-kim77/palinurus/helper/workspace"
)

// Leave room for the list envelope and its multipart metadata.
const workspacePageBudget = transport.MaxOutgoing - 1024

type workspacesMessage struct {
	Type        string            `json:"type"`
	WorkspaceID string            `json:"workspace_id,omitempty"`
	Workspaces  []json.RawMessage `json:"workspaces"`
	Done        *bool             `json:"done,omitempty"`
	Seq         *int              `json:"seq,omitempty"`
}

func (h *host) addWorkspace(req request) {
	if !workspace.ValidMode(req.Mode) {
		h.workspaceError(workspace.ErrMode)
		return
	}
	if !h.validWorkspaceNameSize(req.Name) {
		return
	}
	if !h.beginDialog() {
		h.protocolError("folder_dialog_busy", "A folder dialog is already open. Finish or close it first.", "")
		return
	}
	h.offLoop(func() {
		defer h.endDialog()
		h.chooseAndAdd(req)
	})
}

func (h *host) renameWorkspace(req request) {
	if !h.validWorkspaceNameSize(req.Name) {
		return
	}
	if err := h.workspaces.Rename(req.WorkspaceID, req.Name); err != nil {
		h.workspaceError(err)
		return
	}
	h.sendWorkspaces("")
}

func (h *host) validWorkspaceNameSize(name string) bool {
	raw, _ := json.Marshal(name)
	if len(raw) <= workspacePageBudget-1024 {
		return true
	}
	h.protocolError("workspace_name_too_long", "The workspace name is too long.", "")
	return false
}

// chooseAndAdd blocks on the native folder dialog, so it runs off the message loop.
func (h *host) chooseAndAdd(req request) {
	path, err := h.openDialog("")
	if errors.Is(err, workspace.ErrFolderSelectionCancelled) {
		h.send(map[string]string{"type": "workspace_add_cancelled"})
		return
	}
	if errors.Is(err, errDialogTimeout) {
		h.protocolError("folder_dialog_timeout", "The folder dialog was closed after waiting too long.", "")
		return
	}
	if err != nil {
		h.protocolError("folder_selection_failed", "Could not select a workspace folder.", "")
		return
	}
	added, err := h.workspaces.Add(path, req.Mode, req.Name)
	if err != nil {
		h.workspaceError(err)
		return
	}
	h.sendWorkspaces(added.ID)
}

func (h *host) sendWorkspaces(addedID string) {
	// Keep each list's pages together when the folder dialog completes off-loop.
	h.workspaceListMu.Lock()
	defer h.workspaceListMu.Unlock()
	list, err := h.workspaces.List()
	if err != nil {
		h.workspaceError(err)
		return
	}
	pages, err := workspacePages(list)
	if err != nil {
		h.workspaceError(err)
		return
	}
	for i, page := range pages {
		message := workspacesMessage{Type: "workspaces", WorkspaceID: addedID, Workspaces: page}
		if len(pages) > 1 {
			done := i == len(pages)-1
			message.Done, message.Seq = &done, &i
		}
		h.send(message)
	}
}

func workspacePages(list []workspace.Summary) ([][]json.RawMessage, error) {
	var pages [][]json.RawMessage
	page := []json.RawMessage{}
	size := 0
	for _, workspace := range list {
		raw, err := json.Marshal(workspace)
		if err != nil {
			return nil, err
		}
		if len(raw)+1 > workspacePageBudget {
			return nil, transport.ErrFrameSize
		}
		if size+len(raw)+1 > workspacePageBudget {
			pages = append(pages, page)
			page = nil
			size = 0
		}
		page = append(page, raw)
		size += len(raw) + 1
	}
	return append(pages, page), nil
}

func (h *host) workspaceError(err error) {
	switch {
	case errors.Is(err, workspace.ErrUnknownID):
		h.protocolError("unknown_workspace", "Unknown workspace_id.", "")
	case errors.Is(err, workspace.ErrFolderMissing):
		h.protocolError("workspace_folder_missing", "This workspace folder no longer exists. Remove it from the list and add its new location.", "")
	case errors.Is(err, workspace.ErrName):
		h.protocolError("invalid_workspace_name", "Enter a workspace name.", "")
	case errors.Is(err, workspace.ErrFolder):
		h.protocolError("invalid_workspace_folder", "Choose an existing workspace folder other than your home folder or the filesystem root.", "")
	case errors.Is(err, workspace.ErrMode):
		h.protocolError("invalid_workspace_mode", "Choose assistant or developer mode.", "")
	case errors.Is(err, workspace.ErrModeConflict):
		h.protocolError("workspace_mode_conflict", "This folder is already registered in a different mode.", "")
	default:
		h.protocolError("workspace_registry_failed", "Could not read or update the workspace registry.", "")
	}
}

const (
	msgWorkspaceInUse           = "End the running session before deleting this workspace's records."
	msgWorkspaceDataDeleteError = "The workspace was removed, but its records could not be deleted."
)

// removeWorkspace drops the registry entry. With delete_data it also deletes the
// records Palinurus keeps outside the user's folder, unless a session is using them.
func (h *host) removeWorkspace(req request) {
	h.sessionMu.Lock()
	defer h.sessionMu.Unlock()
	if req.DeleteData {
		for _, running := range h.sessions.List() {
			if running.WorkspaceID == req.WorkspaceID {
				h.protocolError("workspace_in_use", msgWorkspaceInUse, "")
				return
			}
		}
	}
	removed, err := h.workspaces.Remove(req.WorkspaceID)
	if err != nil {
		h.workspaceError(err)
		return
	}
	var deleteErr error
	if req.DeleteData {
		deleteErr = memory.RemoveDeveloperData(h.home, removed)
	}
	if deleteErr != nil {
		h.protocolError("workspace_data_delete_failed", msgWorkspaceDataDeleteError, "")
	}
	h.sendWorkspaces("")
}
