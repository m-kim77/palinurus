package mcpserver

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// findSessionEnv looks for this session's session-env.json.
//
// A protected session's CLI gets TMPDIR set to pal-s-<helper pid>-*/t. Its
// session-env.json is then only in the sibling MCP folder (…/m), which the
// CLI may read but not write; the CLI-writable TMPDIR is never searched.
//
// A session without protection has no plan, but the helper gives it its own
// pal-s-<helper pid>-* folder (the same layout, with only m) and sets its path
// in PALINURUS_SESSION_DIR, which the MCP server inherits. TMPDIR is not
// used: such a CLI may change it. The folder gets the same checks as a
// protected one. If the variable is set, only that folder is read: a failed
// check never falls through to the helper root, which could hold another
// session's file.
//
// Only a session with no folder at all (an older helper, or one with no
// private temp parent) uses the old lookup of the single session-env.json in
// the helper's temp root.
func findSessionEnv(sessionDir, tempDir string, ppid int, lookupParent func(int) (int, error)) map[string]string {
	if root, ok := protectedSessionRoot(tempDir); ok {
		return readSessionMCPEnv(root, ppid, lookupParent)
	}
	if sessionDir != "" {
		root, ok := sessionEnvRoot(sessionDir)
		if !ok {
			return nil
		}
		return readSessionMCPEnv(root, ppid, lookupParent)
	}
	return loadAncestorSessionEnv(tempDir, ppid, lookupParent)
}

// sessionEnvRoot accepts only an absolute path named pal-s-<pid>-<6 letters>.
func sessionEnvRoot(path string) (string, bool) {
	clean := filepath.Clean(path)
	if !filepath.IsAbs(clean) {
		return "", false
	}
	_, ok := sandbox.SessionDirPID(filepath.Base(clean))
	return clean, ok
}

// protectedSessionRoot returns pal-s-<pid>-* when tempDir is its TMPDIR folder.
func protectedSessionRoot(tempDir string) (string, bool) {
	if tempDir == "" {
		return "", false
	}
	clean := filepath.Clean(tempDir)
	if filepath.Base(clean) != sandbox.SessionTempName {
		return "", false
	}
	root := filepath.Dir(clean)
	_, ok := sandbox.SessionDirPID(filepath.Base(root))
	return root, ok
}

// readSessionMCPEnv applies the same checks as the old lookup: the folder's
// helper must be an ancestor of this process, and the session folder, the
// MCP folder and the file must be private and owned by this user.
func readSessionMCPEnv(root string, ppid int, lookupParent func(int) (int, error)) map[string]string {
	mcpDir, ok := privateMCPDir(root, ppid, lookupParent)
	if !ok {
		return nil
	}
	return readEnvFile(filepath.Join(mcpDir, sessionEnvFileName), os.Getuid())
}

// privateMCPDir is root's MCP folder once root's helper is known to be an
// ancestor of this process and both folders are private and ours.
func privateMCPDir(root string, ppid int, lookupParent func(int) (int, error)) (string, bool) {
	helperPID, _ := sandbox.SessionDirPID(filepath.Base(root))
	if !isAncestor(helperPID, ppid, lookupParent) {
		return "", false
	}
	uid := os.Getuid()
	mcpDir := filepath.Join(root, sandbox.SessionMCPName)
	if !isPrivateOwnedDir(root, uid) || !isPrivateOwnedDir(mcpDir, uid) {
		return "", false
	}
	return mcpDir, true
}

// isAncestor reports whether target is startPPID or one of its ancestors.
func isAncestor(target, startPPID int, lookupParent func(int) (int, error)) bool {
	if target <= 1 || startPPID <= 1 || lookupParent == nil {
		return false
	}
	seen := make(map[int]bool, maxAncestorDepth)
	for pid, depth := startPPID, 0; pid > 1 && depth < maxAncestorDepth && !seen[pid]; depth++ {
		if pid == target {
			return true
		}
		seen[pid] = true
		parent, err := lookupParent(pid)
		if err != nil || parent == pid {
			return false
		}
		pid = parent
	}
	return false
}

// findSessionSecret reads this session's proof secret from the same private
// folder findSessionEnv uses (TMPDIR's sibling for a protected session, else
// PALINURUS_SESSION_DIR), with the same checks. There is no fallback to the
// helper root, which could hold another session's file: a session with no
// folder of its own has no secret and cannot prove its terminal session.
func findSessionSecret(sessionDir, tempDir string, ppid int, lookupParent func(int) (int, error)) string {
	root, ok := protectedSessionRoot(tempDir)
	if !ok && sessionDir != "" {
		root, ok = sessionEnvRoot(sessionDir)
	}
	if !ok {
		return ""
	}
	mcpDir, ok := privateMCPDir(root, ppid, lookupParent)
	if !ok {
		return ""
	}
	file := filepath.Join(mcpDir, sandbox.SessionSecretFile)
	if !isPrivateOwnedFile(file, os.Getuid()) {
		return ""
	}
	raw, err := os.ReadFile(file)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}
