package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

const tempRootPrefix = "palinurus-helper-"

// openTempRoot makes this helper's private folder for session files that hold
// the MCP token. The folder name carries the helper's pid, so a later helper
// can tell a folder left by a killed one from the folder of a helper that is
// still running (another Chrome profile) and remove only the former.
func openTempRoot(parent string, pid int, alive func(pid int) bool) (string, error) {
	sweepTempRoots(parent, alive)
	dir, err := os.MkdirTemp(parent, fmt.Sprintf("%s%d-", tempRootPrefix, pid))
	if err != nil {
		return "", err
	}
	if err := os.Chmod(dir, 0700); err != nil {
		_ = os.RemoveAll(dir)
		return "", err
	}
	return dir, nil
}

// sweepTempRoots removes this user's folders whose helper is gone, including
// the session folders a crashed helper left beside its root. It is best
// effort: a folder it cannot judge or remove is left alone.
func sweepTempRoots(parent string, alive func(pid int) bool) {
	entries, err := os.ReadDir(parent)
	if err != nil {
		return
	}
	for _, entry := range entries {
		pid, ok := leftoverPID(entry.Name())
		if !ok || !entry.IsDir() || alive(pid) {
			continue
		}
		path := filepath.Join(parent, entry.Name())
		if !ownedByCurrentUser(path) {
			continue
		}
		_ = os.RemoveAll(path)
	}
}

// leftoverPID reads the helper pid from a helper temp root or a protected
// session's folder.
func leftoverPID(name string) (int, bool) {
	if pid, ok := sandbox.SessionDirPID(name); ok {
		return pid, true
	}
	return tempRootPID(name)
}

func tempRootPID(name string) (int, bool) {
	rest, found := strings.CutPrefix(name, tempRootPrefix)
	if !found {
		return 0, false
	}
	digits, _, found := strings.Cut(rest, "-")
	if !found {
		return 0, false
	}
	pid, err := strconv.Atoi(digits)
	return pid, err == nil && pid > 0
}

func ownedByCurrentUser(path string) bool {
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == os.Getuid()
}

// processAlive reports whether a process with this pid exists. EPERM means it
// exists under another user.
func processAlive(pid int) bool {
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}
