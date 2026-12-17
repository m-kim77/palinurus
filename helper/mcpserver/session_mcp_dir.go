package mcpserver

import (
	"os"
	"path/filepath"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// findSessionEnv looks for the helper's session-env.json.
//
// A protected session's CLI gets TMPDIR set to pal-s-<helper pid>-*/t. Its
// session-env.json is then only in the sibling MCP folder (…/m), which the
// CLI may read but not write; the CLI-writable TMPDIR is never searched.
// Any other TMPDIR is a session without folder protection, which keeps the
// old lookup in the helper's temp root.
func findSessionEnv(tempDir string, ppid int, lookupParent func(int) (int, error)) map[string]string {
	if root, ok := protectedSessionRoot(tempDir); ok {
		return readSessionMCPEnv(root, ppid, lookupParent)
	}
	return loadAncestorSessionEnv(tempDir, ppid, lookupParent)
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
	helperPID, _ := sandbox.SessionDirPID(filepath.Base(root))
	if !isAncestor(helperPID, ppid, lookupParent) {
		return nil
	}
	uid := os.Getuid()
	mcpDir := filepath.Join(root, sandbox.SessionMCPName)
	if !isPrivateOwnedDir(root, uid) || !isPrivateOwnedDir(mcpDir, uid) {
		return nil
	}
	return readEnvFile(filepath.Join(mcpDir, sessionEnvFileName), uid)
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
