package mcpserver

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

const (
	helperTempRootPrefix = "palinurus-helper-"
	sessionEnvFileName   = "session-env.json"
	maxAncestorDepth     = 16
)

// loadAncestorSessionEnv walks up the process tree from startPPID looking for
// a private palinurus-helper-<pid>-* temp root owned by the current user that
// contains a 0600 session-env.json file. CLIs without per-run MCP env
// injection (such as agy) use this so secrets stay out of global config files
// and the CLI's own environment.
func loadAncestorSessionEnv(tempDir string, startPPID int, lookupParent func(int) (int, error)) map[string]string {
	if tempDir == "" || startPPID <= 1 || lookupParent == nil {
		return nil
	}
	uid := os.Getuid()
	seen := make(map[int]bool, maxAncestorDepth)
	for pid, depth := startPPID, 0; pid > 1 && depth < maxAncestorDepth; depth++ {
		if seen[pid] {
			break
		}
		seen[pid] = true
		if env := readHelperSessionEnv(tempDir, pid, uid); len(env) > 0 {
			return env
		}
		parent, err := lookupParent(pid)
		if err != nil || parent <= 1 || parent == pid {
			break
		}
		pid = parent
	}
	return nil
}

func readHelperSessionEnv(tempDir string, helperPID, uid int) map[string]string {
	pattern := filepath.Join(tempDir, fmt.Sprintf("%s%d-*", helperTempRootPrefix, helperPID))
	matches, err := filepath.Glob(pattern)
	if err != nil {
		return nil
	}
	for _, dir := range matches {
		if !isPrivateOwnedDir(dir, uid) {
			continue
		}
		file := filepath.Join(dir, sessionEnvFileName)
		if !isPrivateOwnedFile(file, uid) {
			continue
		}
		raw, err := os.ReadFile(file)
		if err != nil {
			continue
		}
		var env map[string]string
		if err := json.Unmarshal(raw, &env); err != nil {
			continue
		}
		if strings.TrimSpace(env["PALINURUS_TOKEN"]) != "" {
			return env
		}
	}
	return nil
}

func isPrivateOwnedDir(path string, uid int) bool {
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return false
	}
	if info.Mode().Perm()&0o077 != 0 {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == uid
}

func isPrivateOwnedFile(path string, uid int) bool {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	if info.Mode().Perm()&0o077 != 0 {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == uid
}

func lookupParentPID(pid int) (int, error) {
	out, err := exec.Command("/bin/ps", "-o", "ppid=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return 0, err
	}
	return strconv.Atoi(strings.TrimSpace(string(out)))
}
