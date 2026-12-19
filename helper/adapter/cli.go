package adapter

import (
	"bufio"
	"context"
	"errors"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/m-kim77/palinurus/helper/sandbox"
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
		if candidate := filepath.Join(dir, name); filepath.IsAbs(dir) && isExecutableFile(candidate) {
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
	path       string
	searchPath string
	modTime    time.Time
	size       int64
}

type probeResult struct {
	once   sync.Once
	output string
}

// versionCache keeps `--version` results for the life of the helper process,
// so detection on hello and on every start does not spawn the CLI again.
var versionCache sync.Map // probeKey -> *probeResult

// detectCLI reports the installed executable and probes its version with the
// same environment used at launch. A missing Node interpreter is a start
// error, while other version probe failures leave just the version empty.
func detectCLI(path string, knownDirs []string, provider string, parse func(string) string) (session.Detection, error) {
	if path == "" {
		return session.Detection{}, nil
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return session.Detection{}, nil
	}
	info, err := os.Stat(abs)
	if err != nil {
		return session.Detection{}, nil
	}
	detection := session.Detection{Installed: true, Path: abs}
	env, searchPath, err := cliEnvironment(abs, knownDirs, provider, shellEnvironment())
	if err != nil {
		return detection, err
	}
	cached, _ := versionCache.LoadOrStore(probeKey{abs, searchPath, info.ModTime(), info.Size()}, &probeResult{})
	result := cached.(*probeResult)
	result.once.Do(func() { result.output = parse(runProbe(abs, "--version", env)) })
	detection.Version = result.output
	return detection, nil
}

// helpCache holds `<cli> --help` output per binary build and search path.
var helpCache sync.Map

// helpOffers reports whether `<abs> --help` lists flag. The answer is cached
// per binary; a CLI that does not answer in time offers nothing.
func helpOffers(abs, flag string, env []string, searchPath string) bool {
	info, err := os.Stat(abs)
	if err != nil {
		return false
	}
	cached, _ := helpCache.LoadOrStore(probeKey{abs, searchPath, info.ModTime(), info.Size()}, &probeResult{})
	result := cached.(*probeResult)
	result.once.Do(func() { result.output = runProbeBoth(abs, "--help", env) })
	return strings.Contains(result.output, flag)
}

func runProbe(abs, arg string, env []string) string {
	return probeOutput(abs, arg, env, false)
}

// runProbeBoth is runProbe with stderr in the answer, for CLIs that print
// their help there (agy does).
func runProbeBoth(abs, arg string, env []string) string {
	return probeOutput(abs, arg, env, true)
}

func probeOutput(abs, arg string, env []string, withStderr bool) string {
	ctx, cancel := context.WithTimeout(context.Background(), detectTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, abs, arg)
	cmd.Env = append(cmd.Environ(), env...)
	// Do not wait on pipes still held by grandchildren after the kill.
	cmd.WaitDelay = time.Second
	var out []byte
	if withStderr {
		out, _ = cmd.CombinedOutput()
	} else {
		out, _ = cmd.Output()
	}
	return string(out)
}

var (
	shellCacheMu sync.Mutex
	shellCache   = sync.OnceValue(loadShellEnvironment)
)

var shellEnvironment = func() map[string]string {
	shellCacheMu.Lock()
	load := shellCache
	shellCacheMu.Unlock()
	return load()
}

// RefreshCLIProbes lets an explicit rescan discover newly installed CLIs,
// including ones in directories added to the user's login-shell PATH.
func RefreshCLIProbes() {
	shellCacheMu.Lock()
	shellCache = sync.OnceValue(loadShellEnvironment)
	versionCache.Clear()
	helpCache.Clear()
	shellCacheMu.Unlock()
}

// Read from the user's home so discovery never runs startup in a workspace.
func loadShellEnvironment() map[string]string {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	shell := os.Getenv("SHELL")
	if shell == "" {
		shell = "/bin/zsh"
	}
	if !filepath.IsAbs(shell) {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	env, err := readShellEnvironment(ctx, shell, home)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			log.Print("login shell environment timed out; using inherited environment and known CLI paths")
		} else {
			log.Print("could not read login shell environment; using inherited environment and known CLI paths")
		}
	}
	return env
}

func readShellEnvironment(ctx context.Context, shell, home string) (map[string]string, error) {
	const marker = "\x00PALINURUS_ENV\x00"
	cmd := exec.CommandContext(ctx, shell, "-ilc", `printf '\000PALINURUS_ENV\000'; exec /usr/bin/env -0`)
	cmd.Dir = home
	cmd.WaitDelay = 250 * time.Millisecond
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, err
	}
	_, raw, ok := strings.Cut(string(out), marker)
	if !ok {
		return nil, errors.New("login shell output does not contain an environment")
	}
	env := make(map[string]string)
	for _, entry := range strings.Split(raw, "\x00") {
		if key, value, ok := strings.Cut(entry, "="); ok {
			env[key] = value
		}
	}
	return env, nil
}

func cliEnvironment(path string, knownDirs []string, provider string, shell map[string]string) ([]string, string, error) {
	return cliEnvironmentWithKeys(path, knownDirs, provider, shell, nil)
}

// launchSearchDirs is the PATH a CLI at path is launched with, in order:
// its own folder, the login-shell PATH, the helper's PATH, the known folders.
func launchSearchDirs(path string, knownDirs []string, shell map[string]string) []string {
	var dirs []string
	groups := [][]string{
		{filepath.Dir(path)},
		filepath.SplitList(shell["PATH"]),
		filepath.SplitList(os.Getenv("PATH")),
		knownDirs,
	}
	for _, group := range groups {
		for _, dir := range group {
			if filepath.IsAbs(dir) && !slices.Contains(dirs, dir) {
				dirs = append(dirs, dir)
			}
		}
	}
	return dirs
}

func cliEnvironmentWithKeys(path string, knownDirs []string, provider string, shell map[string]string, extraKeys []string) ([]string, string, error) {
	dirs := launchSearchDirs(path, knownDirs, shell)
	searchPath := strings.Join(dirs, string(os.PathListSeparator))
	if usesEnvNode(path) && !slices.ContainsFunc(dirs, func(dir string) bool {
		return isExecutableFile(filepath.Join(dir, "node"))
	}) {
		return nil, "", session.NewUserError("cli_node_not_found",
			"The selected agent requires Node.js, but node was not found. Install Node.js or add it to your shell PATH, then reconnect the helper.")
	}

	env := []string{"PATH=" + searchPath}
	keys := []string{
		"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
		"http_proxy", "https_proxy", "all_proxy", "no_proxy",
		"NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
	}
	switch provider {
	case CodexName:
		keys = append(keys, "OPENAI_API_KEY", "OPENAI_BASE_URL")
	case ClaudeName:
		keys = append(keys, "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
			"ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK")
		for key := range shell {
			if strings.HasPrefix(key, "AWS_") {
				keys = append(keys, key)
			}
		}
	}
	keys = append(keys, extraKeys...)
	for _, key := range keys {
		if _, inherited := os.LookupEnv(key); !inherited && shell[key] != "" {
			env = append(env, key+"="+shell[key])
		}
	}
	return env, searchPath, nil
}

func usesEnvNode(path string) bool {
	file, err := os.Open(path)
	if err != nil {
		return false
	}
	defer file.Close()
	line, _, _ := bufio.NewReaderSize(file, 256).ReadLine()
	if !strings.HasPrefix(string(line), "#!") {
		return false
	}
	fields := strings.Fields(string(line[2:]))
	return slices.Equal(fields, []string{"/usr/bin/env", "node"}) ||
		len(fields) >= 3 && fields[0] == "/usr/bin/env" && fields[1] == "-S" && fields[2] == "node"
}

// homeKnownDirs starts with the shell PATH, then adds common install folders.
func homeKnownDirs(home string, extra ...string) []string {
	dirs := filepath.SplitList(shellEnvironment()["PATH"])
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
			filepath.Join(home, ".local", "share", "mise", "shims"),
			filepath.Join(home, "Library", "pnpm"),
			filepath.Join(home, ".local", "share", "pnpm"),
		)
		nvmDir := os.Getenv("NVM_DIR")
		if nvmDir == "" {
			nvmDir = filepath.Join(home, ".nvm")
		}
		if filepath.IsAbs(nvmDir) {
			versions, _ := filepath.Glob(filepath.Join(nvmDir, "versions", "node", "v*", "bin"))
			dirs = append(dirs, versions...)
		}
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
	if err != nil {
		return "", err
	}
	if path == "" {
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

// searchDirPaths are the folders the helper looks for CLI binaries in: the
// known folders (login-shell PATH first) and the helper's own PATH. A
// protected session may not write them, so no fake CLI can be planted.
func searchDirPaths(known []string) []sandbox.OwnedPath {
	var paths []sandbox.OwnedPath
	for _, dir := range slices.Concat(known, filepath.SplitList(os.Getenv("PATH"))) {
		if filepath.IsAbs(dir) && !slices.ContainsFunc(paths, func(have sandbox.OwnedPath) bool { return have.Path == dir }) {
			paths = append(paths, sandbox.OwnedPath{Path: dir, Search: true})
		}
	}
	return paths
}

// ProtectedPaths implements the helper's write-deny source for Claude Code:
// the folders searched for the binary and the install folders of the
// binary and node.
func (c Claude) ProtectedPaths() []sandbox.OwnedPath {
	known := c.knownDirs()
	paths := append(searchDirPaths(known), cliInstallPaths("claude", c.BinaryPath, known)...)
	for _, dir := range c.movedConfigDirs() {
		paths = append(paths, sandbox.OwnedPath{Path: dir, Owner: sandbox.OwnerClaude})
	}
	return paths
}

// movedConfigDirs are the folders CLAUDE_CONFIG_DIR moves Claude Code's
// settings to, as the helper's own environment or the user's login shell
// sets it. A later Claude Code started from a terminal runs what is there,
// so a protected session of any other CLI may not write it. ~/.claude is
// already in the plan's list and left out.
func (c Claude) movedConfigDirs() []string {
	home := c.userHome()
	var dirs []string
	for _, dir := range []string{c.ConfigDir, os.Getenv("CLAUDE_CONFIG_DIR"), shellEnvironment()["CLAUDE_CONFIG_DIR"]} {
		dir = filepath.Clean(dir)
		if dir == "." || !filepath.IsAbs(dir) || dir == filepath.Join(home, ".claude") || slices.Contains(dirs, dir) {
			continue
		}
		dirs = append(dirs, dir)
	}
	return dirs
}

// ProtectedPaths adds the real CODEX_HOME, wherever the environment moved
// it, and the outside targets of its settings files.
func (c Codex) ProtectedPaths() []sandbox.OwnedPath {
	known := c.knownDirs()
	paths := append(searchDirPaths(known), cliInstallPaths("codex", c.BinaryPath, known)...)
	if home, err := c.realCodexHome(); err == nil && filepath.IsAbs(home) {
		paths = append(paths, sandbox.OwnedPath{Path: home, Owner: sandbox.OwnerCodex})
		targets, _ := codexSettingsTargets(home)
		paths = append(paths, targets...)
	}
	return paths
}

// ProtectedPaths adds the folder of the CLI's MCP config file and, for
// OpenCode, the outside targets of its settings files.
func (g GenericCLI) ProtectedPaths() []sandbox.OwnedPath {
	known := g.knownDirs()
	paths := append(searchDirPaths(known), cliInstallPaths(g.Profile.Binary, g.BinaryPath, known)...)
	if home, err := g.userHome(); err == nil && g.Profile.ConfigRelPath != "" {
		paths = append(paths, sandbox.OwnedPath{Path: filepath.Dir(filepath.Join(home, g.Profile.ConfigRelPath)), Owner: g.Profile.ID})
	}
	if g.Profile.ID == OpenCodeProfile.ID {
		if dirs, err := g.openCodePaths(); err == nil {
			targets, _ := openCodeConfigTargets(dirs.config)
			paths = append(paths, targets...)
			// The XDG folders may differ from the home-based ones above.
			for _, dir := range []string{dirs.config, dirs.data, dirs.state, dirs.cache} {
				paths = append(paths, sandbox.OwnedPath{Path: dir, Owner: g.Profile.ID})
			}
		}
	}
	if g.Profile.ID == AgyProfile.ID {
		if home, err := g.userHome(); err == nil && filepath.IsAbs(home) {
			paths = append(paths, agySettingsTargets(filepath.Join(home, ".gemini"), home)...)
		}
	}
	return paths
}
