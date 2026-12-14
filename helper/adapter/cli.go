package adapter

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"time"
)

// lookupBinary finds a CLI by name: an explicit override first, then PATH,
// then the known install folders (Chrome's Native Messaging PATH is minimal).
func lookupBinary(name, override string, knownDirs []string) string {
	if override != "" {
		if isExecutableFile(override) {
			return override
		}
		return ""
	}
	if found, err := exec.LookPath(name); err == nil && isExecutableFile(found) {
		return found
	}
	for _, dir := range knownDirs {
		if candidate := filepath.Join(dir, name); isExecutableFile(candidate) {
			return candidate
		}
	}
	return ""
}

// detectTimeout bounds `<cli> --version`. Node-based CLIs can be slow on the
// first run; a var so tests can shorten it.
var detectTimeout = 10 * time.Second

// detectVersion runs `<path> --version` and returns the absolute path with the
// first version-looking token. Finding the executable is what makes a CLI
// installed: a version check that fails or times out leaves version empty.
func detectVersion(path string, parse func(string) string) (abs, version string, ok bool) {
	if path == "" {
		return "", "", false
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", "", false
	}
	ctx, cancel := context.WithTimeout(context.Background(), detectTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, abs, "--version")
	// Do not wait on pipes still held by grandchildren after the kill.
	cmd.WaitDelay = time.Second
	out, _ := cmd.Output()
	return abs, parse(string(out)), true
}

// homeKnownDirs lists the folders where user-level CLIs are usually installed.
func homeKnownDirs(home string, extra ...string) []string {
	var dirs []string
	if home != "" {
		dirs = append(dirs, filepath.Join(home, ".local", "bin"))
	}
	dirs = append(dirs, extra...)
	dirs = append(dirs, "/opt/homebrew/bin", "/usr/local/bin")
	if home != "" {
		dirs = append(dirs,
			filepath.Join(home, ".npm-global", "bin"),
			filepath.Join(home, ".bun", "bin"),
			filepath.Join(home, ".volta", "bin"),
			filepath.Join(home, ".asdf", "shims"),
			filepath.Join(home, ".mise", "shims"),
		)
	}
	return dirs
}

func absoluteBinary(label, override string, detect func() (string, error)) (string, error) {
	if override != "" {
		if !filepath.IsAbs(override) {
			return "", errors.New(label + " binary path must be absolute")
		}
		if !isExecutableFile(override) {
			return "", errors.New(label + " binary is not executable")
		}
		return override, nil
	}
	path, err := detect()
	if err != nil || path == "" {
		return "", errors.New(label + " CLI is not installed")
	}
	return path, nil
}

func helperExecutable(configured, override string) (string, error) {
	helperPath := override
	if helperPath == "" {
		helperPath = configured
	}
	if helperPath == "" {
		exe, err := os.Executable()
		if err != nil {
			return "", err
		}
		helperPath = exe
	}
	if !filepath.IsAbs(helperPath) {
		return "", errors.New("helper executable path must be absolute")
	}
	return helperPath, nil
}

// cleanMCPEnv drops empty values and requires the token and a valid port.
func cleanMCPEnv(in map[string]string) (map[string]string, error) {
	env := make(map[string]string, len(in))
	for k, v := range in {
		if v != "" {
			env[k] = v
		}
	}
	if env["PALINURUS_TOKEN"] == "" {
		return nil, errors.New("palinurus MCP token is required")
	}
	if port, err := strconv.Atoi(env["PALINURUS_PORT"]); err != nil || port < 1 || port > 65535 {
		return nil, errors.New("palinurus MCP port must be between 1 and 65535")
	}
	return env, nil
}
