package main

import (
	"errors"
	"log"
	"os"
	"path/filepath"

	"github.com/m-kim77/palinurus/helper/adapter"
	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/session"
	"github.com/m-kim77/palinurus/helper/workspace"
)

// errSharedEnvBusy is returned when a start would write the helper root's one
// session-env.json while another session still holds it.
var errSharedEnvBusy = session.NewUserError("unprotected_shared_env_busy",
	"이 컴퓨터의 임시 폴더 설정 때문에 폴더 보호 없이 실행하는 agy·OpenCode 같은 CLI 세션은 한 번에 하나만 열 수 있습니다. "+
		"실행 중인 그 세션을 종료한 뒤 다시 시작해 주세요.")

// lookupStartingWorkspace finds the workspace and marks it as starting, in
// one step under sessionMu, so a remove_workspace that deletes its data
// either runs before the lookup (the start fails) or sees the mark.
func (h *host) lookupStartingWorkspace(id string) (workspace.Record, bool) {
	h.sessionMu.Lock()
	record, err := h.workspaces.Lookup(id)
	if err == nil {
		h.startingWorkspace = record.ID
	}
	h.sessionMu.Unlock()
	if err != nil {
		h.workspaceError(err)
		return workspace.Record{}, false
	}
	return record, true
}

func (h *host) endStartingWorkspace() {
	h.sessionMu.Lock()
	h.startingWorkspace = ""
	h.sessionMu.Unlock()
}

func (h *host) holdSharedEnv(sessionID string) {
	h.sessionMu.Lock()
	h.sharedEnvHolder = sessionID
	h.sessionMu.Unlock()
}

// sharedEnvFree reports whether no live session holds the shared file.
func (h *host) sharedEnvFree() bool {
	h.sessionMu.Lock()
	holder := h.sharedEnvHolder
	h.sessionMu.Unlock()
	return holder == "" || h.sessions.Find(holder) == nil
}

// sessionEnvAdapter is an adapter that writes a session-env.json for the MCP
// server and can write it in a folder of the helper's choosing, not the
// helper root's one shared place.
type sessionEnvAdapter interface {
	WithSessionEnvDir(dir string) session.Adapter
}

// writesSessionEnv reports whether cli writes a session-env.json. Claude and
// Codex do not: they pass their MCP env another way.
func writesSessionEnv(cli session.Adapter) bool {
	switch cli.(type) {
	case adapter.GenericCLI, sessionEnvAdapter:
		return true
	}
	return false
}

// withSessionEnvDir returns cli, which writesSessionEnv, set to write there.
func withSessionEnvDir(cli session.Adapter, dir string) session.Adapter {
	switch a := cli.(type) {
	case adapter.GenericCLI:
		a.TempDir = dir
		return a
	case sessionEnvAdapter:
		return a.WithSessionEnvDir(dir)
	}
	return cli
}

// sessionEnvFolder gives a session without a protection folder of its own
// (no plan, or a plan without an MCP folder) a private pal-s-<pid>-*/m for its
// session-env.json, so that two such sessions never share one file. A
// protected session already has its plan's MCP folder. It returns the adapter
// to start, set to write there, and the folder's root, which the session
// removes when it ends.
//
// With no temp parent, or one inside the shared /tmp (a private folder may not
// be there), no folder is made: the adapter keeps writing the helper root's one
// shared file, shared is true, and only one such session may run at a time
// (errSharedEnvBusy). Any other failure to make the folder fails the start.
func (h *host) sessionEnvFolder(cli session.Adapter, plan *sandbox.Plan) (started session.Adapter, root string, shared bool, err error) {
	if plan.MCPDir() != "" {
		return cli, "", false, nil
	}
	// Every session gets its private folder: the MCP server's proof secret lives there,
	// and for a CLI that writes session-env.json so does that file.
	writes := writesSessionEnv(cli)
	if h.tempParent == "" {
		log.Print("session env: no temp parent")
		return h.noSessionEnvFolder(cli, writes)
	}
	root, err = sandbox.NewSessionEnvDir(h.tempParent, os.Getpid())
	if errors.Is(err, sandbox.ErrSharedTemp) {
		log.Printf("session env: %v", err)
		return h.noSessionEnvFolder(cli, writes)
	}
	if err != nil {
		log.Printf("session env: could not make the session folder: %v", err)
		if !writes {
			// Only the proof secret needed it: the session starts, its MCP server cannot prove itself.
			return cli, "", false, nil
		}
		return nil, "", false, err
	}
	if !writes {
		return cli, root, false, nil
	}
	return withSessionEnvDir(cli, filepath.Join(root, sandbox.SessionMCPName)), root, false, nil
}

// noSessionEnvFolder is a session that cannot have a private folder (no temp
// parent, or one inside the shared /tmp). One that writes session-env.json
// keeps writing the helper root's one shared file, so only one such session
// may run at a time (errSharedEnvBusy); the others start without a proof
// secret, so their MCP servers cannot prove their session.
func (h *host) noSessionEnvFolder(cli session.Adapter, writes bool) (session.Adapter, string, bool, error) {
	if !writes {
		return cli, "", false, nil
	}
	log.Print("session env: using the helper root's shared session-env.json")
	return h.sharedEnvStart(cli)
}

func (h *host) sharedEnvStart(cli session.Adapter) (session.Adapter, string, bool, error) {
	if !h.sharedEnvFree() {
		return nil, "", false, errSharedEnvBusy
	}
	return cli, "", true, nil
}
