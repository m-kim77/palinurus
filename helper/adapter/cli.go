package adapter

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/m-kim77/palinurus/helper/session"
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

// probeKey identifies one build of a CLI binary; a replaced file gets a new key.
type probeKey struct {
	path    string
	modTime time.Time
	size    int64
}

type probeResult struct {
	once   sync.Once
	output string
}

// versionCache keeps `--version` results for the life of the helper process,
// so detection on hello and on every start does not spawn the CLI again.
var versionCache sync.Map // probeKey -> *probeResult

// detectVersion runs `<path> --version` (once per binary build) and returns
// the absolute path with the first version-looking token. Finding the
// executable is what makes a CLI installed: a version check that fails or
// times out leaves version empty.
func detectVersion(path string, parse func(string) string) (abs, version string, ok bool) {
	if path == "" {
		return "", "", false
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", "", false
	}
	info, err := os.Stat(abs)
	if err != nil {
		return "", "", false
	}
	cached, _ := versionCache.LoadOrStore(probeKey{abs, info.ModTime(), info.Size()}, &probeResult{})
	result := cached.(*probeResult)
	result.once.Do(func() { result.output = parse(runVersionCommand(abs)) })
	return abs, result.output, true
}

func runVersionCommand(abs string) string { return runProbe(abs, "--version") }

// helpCache holds `<cli> --help` output per binary (path, mtime, size).
var helpCache sync.Map

// helpOffers reports whether `<abs> --help` lists flag. The answer is cached
// per binary; a CLI that does not answer in time offers nothing.
func helpOffers(abs, flag string) bool {
	info, err := os.Stat(abs)
	if err != nil {
		return false
	}
	cached, _ := helpCache.LoadOrStore(probeKey{abs, info.ModTime(), info.Size()}, &probeResult{})
	result := cached.(*probeResult)
	result.once.Do(func() { result.output = runProbe(abs, "--help") })
	return strings.Contains(result.output, flag)
}

func runProbe(abs, arg string) string {
	ctx, cancel := context.WithTimeout(context.Background(), detectTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, abs, arg)
	// Do not wait on pipes still held by grandchildren after the kill.
	cmd.WaitDelay = time.Second
	out, _ := cmd.Output()
	return string(out)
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
		return "", errCLINotInstalled(label)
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

// errCLINotInstalled is safe to show: it names the CLI and no path.
func errCLINotInstalled(name string) error {
	return session.NewUserError("cli_not_installed",
		name+" is not installed or could not be found. Install it, then try again.")
}

var errMCPUnavailable = session.NewUserError("mcp_unavailable",
	"Palinurus could not give the agent its browser connection (port or token missing). "+
		"Reload the Palinurus extension and try again.")

// minMCPPort matches what the MCP process accepts (mcpserver): a lower port
// would be replaced by its default there and the two sides would never meet.
const minMCPPort = 1024

// cleanMCPEnv drops empty values and requires the token and a valid port.
func cleanMCPEnv(in map[string]string) (map[string]string, error) {
	env := make(map[string]string, len(in))
	for k, v := range in {
		if v != "" {
			env[k] = v
		}
	}
	if env["PALINURUS_TOKEN"] == "" {
		return nil, errMCPUnavailable
	}
	if port, err := strconv.Atoi(env["PALINURUS_PORT"]); err != nil || port < minMCPPort || port > 65535 {
		return nil, errMCPUnavailable
	}
	return env, nil
}
