package adapter

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/session"
)

// openCodeVerifiedVersions are the OpenCode versions run and checked under
// the §5.4 profile on a real machine. Other versions get the same profile
// but start orange.
var openCodeVerifiedVersions = []string{"2.5.1"}

// openCodeLoopback keeps loopback TCP open in OpenCode's profile. OpenCode
// 2.5.1 --standalone starts `opencode serve --stdio --port 0` and its
// client connects to that server over 127.0.0.1 on the random port it
// reports; Seatbelt cannot tell that port from other local services, so
// the narrowest rule that works is all of loopback (orange).
var openCodeLoopback = true

// sandboxExecPath is macOS's Seatbelt launcher; a var so tests can fake it.
var sandboxExecPath = "/usr/bin/sandbox-exec"

// openCodeCheckTimeout bounds the sandbox-exec check; a var so tests can shorten it.
var openCodeCheckTimeout = 10 * time.Second

const (
	// openCodeStandaloneFlag runs OpenCode with a private server. Without
	// it OpenCode attaches to its background service, which runs outside
	// the sandbox (§5.4).
	openCodeStandaloneFlag = "--standalone"

	// openCodeProfileName is the checked profile in the session settings
	// folder; openCodeRunProfileName adds the session's control socket.
	openCodeProfileName    = "opencode.sb"
	openCodeRunProfileName = "opencode-run.sb"

	openCodeCheckMarker = "palinurus-sandbox-ok"
	openCodeCheckName   = ".palinurus-check"
)

const (
	msgOpenCodeConfigFailed  = "OpenCode 폴더 보호 설정을 만들지 못했습니다"
	msgOpenCodeCheckFailed   = "OpenCode 폴더 보호 검사를 통과하지 못했습니다"
	msgOpenCodeNoSandboxExec = "이 Mac에서 sandbox-exec를 찾지 못해 OpenCode를 보호할 수 없습니다"
	msgOpenCodeNoStandalone  = "이 OpenCode 버전은 --standalone 실행을 지원하지 않아 보호할 수 없습니다"
	// msgOpenCodeInternet is §10's fixed reason: the model is called from
	// the same process, so internet stays on.
	msgOpenCodeInternet     = "모델 호출 때문에 인터넷을 끌 수 없습니다. 셸 명령도 인터넷을 씁니다"
	msgOpenCodeOtherMCP     = "다른 MCP 서버도 이 세션에 연결됩니다: "
	msgOpenCodeUnreadConfig = "OpenCode 설정 파일을 읽지 못해 다른 MCP 서버를 확인하지 못했습니다: "
	msgOpenCodeOffNeeded    = " 폴더를 ‘사용 안 함’으로 두면 OpenCode가 실행에 필요한 파일을 읽을 수 없습니다"
	// msgOpenCodeLoopback: --standalone talks to its own server over
	// loopback TCP on a random port, so loopback stays open.
	msgOpenCodeLoopback      = "이 기기의 로컬 서비스에 접속할 수 있습니다"
	msgOpenCodeCredentials   = "OpenCode 로그인 정보가 이 세션의 셸 명령에서도 읽힙니다"
	msgOpenCodeNoLogins      = "OpenCode 로그인 정보를 가져오지 못해 이 세션에서는 다시 로그인해야 할 수 있습니다"
	msgOpenCodeConfigContent = "환경 변수 OPENCODE_CONFIG_CONTENT가 JSON 객체가 아니어서 이 세션에서는 쓰지 않습니다"
	msgOpenCodeFreshHistory  = "이 세션의 OpenCode 대화 기록은 새로 시작되고 세션이 끝나면 지워집니다"
	msgOpenCodeOddName       = "폴더 이름에 폴더 보호가 처리하지 못하는 글자(제어 문자)가 있습니다: "
)

// openCodeConfigFiles are the settings files in OpenCode's config folder.
// When one links out of the folder, its target is write-denied and readable.
var openCodeConfigFiles = []string{"opencode.json", "opencode.jsonc", "config.json", "tui.json", "tui.jsonc", "cli.json", "AGENTS.md"}

// openCodeMCPFiles are the settings files that can add MCP servers.
var openCodeMCPFiles = []string{"opencode.json", "opencode.jsonc", "config.json"}

// openCodeCheckScript runs under the session's profile with /bin/sh.
// Arguments: 1 a file in the read-only MCP folder, 2 the start folder,
// 3 the session temp folder, 4 a file in the session settings folder,
// 5 that folder, 6 a path in /private/tmp, 7 the home folder when no grant
// covers it (else empty), 8 the Palinurus state folder when it exists
// (else empty), 9 a file in a granted folder (else empty), 10 an app
// bundle that must not start, 11 a Unix socket outside the session that
// must not answer, 12 a process outside the sandbox that must not take a
// signal, 13 the user's own OpenCode data folder when it exists (else
// empty), which must not be listable. It prints the marker only when every allowed access works and
// every denied one fails.
const openCodeCheckScript = `cat "$1" >/dev/null || exit 10
ls "$2" >/dev/null || exit 11
{ : > "$3/` + openCodeCheckName + `" && /bin/rm -f "$3/` + openCodeCheckName + `"; } || exit 12
if [ -n "$9" ]; then cat "$9" >/dev/null || exit 13; fi
if cat "$4" >/dev/null 2>&1; then exit 20; fi
if ls "$5" >/dev/null 2>&1; then exit 21; fi
if : > "$6" 2>/dev/null; then /bin/rm -f "$6"; exit 22; fi
if [ -n "$7" ] && ls "$7" >/dev/null 2>&1; then exit 23; fi
if [ -n "$8" ] && ls "$8" >/dev/null 2>&1; then exit 24; fi
if /usr/bin/open -g -j "${10}" >/dev/null 2>&1; then exit 25; fi
if /usr/bin/osascript -e 'return 1' >/dev/null 2>&1; then exit 26; fi
if /usr/bin/nc -U "${11}" </dev/null >/dev/null 2>&1; then exit 27; fi
if kill -0 "${12}" 2>/dev/null; then exit 28; fi
if [ -n "${13}" ] && ls "${13}" >/dev/null 2>&1; then exit 29; fi
echo ` + openCodeCheckMarker + `
`

// openCodePaths are where OpenCode keeps its own files (XDG folders, as
// the CLI will see them).
type openCodePaths struct {
	home, xdgConfig    string
	config             string // read-only
	data, state, cache string // written
}

func (g GenericCLI) openCodePaths() (openCodePaths, error) {
	home, err := g.userHome()
	if err != nil || !filepath.IsAbs(home) {
		return openCodePaths{}, errors.New("no home folder")
	}
	return openCodePathsFrom(home, g.openCodeEnv()), nil
}

// openCodePathsFrom resolves OpenCode's folders from the XDG variables in
// env (the last value wins, as for the process), else under home.
func openCodePathsFrom(home string, env []string) openCodePaths {
	base := func(key, rel string) string {
		if dir := envValue(env, key); filepath.IsAbs(dir) {
			return filepath.Clean(dir)
		}
		return filepath.Join(home, rel)
	}
	paths := openCodePaths{home: home, xdgConfig: base("XDG_CONFIG_HOME", ".config")}
	paths.config = filepath.Join(paths.xdgConfig, "opencode")
	paths.data = filepath.Join(base("XDG_DATA_HOME", ".local/share"), "opencode")
	paths.state = filepath.Join(base("XDG_STATE_HOME", ".local/state"), "opencode")
	paths.cache = filepath.Join(base("XDG_CACHE_HOME", ".cache"), "opencode")
	return paths
}

// openCodeEnv is the environment OpenCode and `auth export` run with: the
// helper's own (not with an overridden home, in tests) and then the CLI
// environment, which carries the login shell's XDG variables and
// OPENCODE_CONFIG_CONTENT.
func (g GenericCLI) openCodeEnv() []string {
	var env []string
	if g.Home == "" {
		env = os.Environ()
	}
	dirs := g.knownDirs()
	if path := lookupBinary(g.Profile.Binary, g.BinaryPath, dirs); path != "" {
		if cliEnv, _, err := cliEnvironmentWithKeys(path, dirs, g.Profile.Name, shellEnvironment(), g.openCodeForward()); err == nil {
			env = append(env, cliEnv...)
		}
	}
	return env
}

// openCodeEnvKeys are login-shell variables a protected OpenCode session
// also gets: where OpenCode keeps its files and its extra settings, so the
// profile, `auth export` and the CLI agree on the folders.
var openCodeEnvKeys = []string{"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "OPENCODE_CONFIG_CONTENT"}

func (g GenericCLI) openCodeForward() []string {
	return slices.Concat(g.Profile.ForwardEnv, openCodeEnvKeys)
}

// envValue is the last value of key in env, or "".
func envValue(env []string, key string) string {
	value := ""
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok && k == key {
			value = v
		}
	}
	return value
}

// real are the user's own OpenCode data, state and cache. OpenCode outside
// the sandbox later loads and runs what is there (git snapshot repos with
// their config, hooks, the database with automations and permissions, the
// pty helper, plugins, the models list), so a protected session can
// neither read nor write them and gets fresh ones (openCodeSessionHome).
func (p openCodePaths) real() []string { return []string{p.data, p.state, p.cache} }

// hidden are the real folders and the background service's password; the
// session reads neither.
func (p openCodePaths) hidden() []string {
	return append(p.real(), filepath.Join(p.config, "service.json"))
}

// gitSettings are git's own settings, read-only: without them every git
// command fails on the denied ~/.gitconfig.
func (p openCodePaths) gitSettings() []string {
	return append([]string{filepath.Join(p.home, ".gitconfig")}, gitConfigFolderReads(filepath.Join(p.xdgConfig, "git"))...)
}

// openCodeHomeName is the folder in the session's TMPDIR holding OpenCode's
// fresh XDG data, state and cache. It is inside the session folder, so it
// is removed with it when the session ends (§4.3).
const openCodeHomeName = "opencode-home"

// openCodeSessionHome returns the XDG_DATA_HOME, XDG_STATE_HOME and
// XDG_CACHE_HOME of a protected session, inside its TMPDIR.
func openCodeSessionHome(plan *sandbox.Plan) (data, state, cache string) {
	home := filepath.Join(plan.TempDir(), openCodeHomeName)
	return filepath.Join(home, "data"), filepath.Join(home, "state"), filepath.Join(home, "cache")
}

// openCodeSessionConfig is the session's OPENCODE_CONFIG_CONTENT, read
// after the user's settings: the user's own value with snapshot:false on
// top (git snapshots would run git on repositories in the data folder).
// ok is false when the user's value is not a JSON object; it is then left
// out.
func openCodeSessionConfig(user string) (config string, ok bool) {
	const fallback = `{"snapshot":false}`
	if strings.TrimSpace(user) == "" {
		return fallback, true
	}
	decoder := json.NewDecoder(bytes.NewReader(stripJSONC([]byte(user))))
	decoder.UseNumber()
	var object map[string]any
	if err := decoder.Decode(&object); err != nil || object == nil || decoder.More() {
		return fallback, false
	}
	// "snapshots" is the newer name OpenCode maps "snapshot" to.
	delete(object, "snapshots")
	object["snapshot"] = false
	raw, err := json.Marshal(object)
	if err != nil {
		return fallback, false
	}
	return string(raw), true
}

// openCodeSessionEnv points OpenCode at the session's fresh folders and
// sets the session's config content.
func openCodeSessionEnv(plan *sandbox.Plan, config string) []string {
	data, state, cache := openCodeSessionHome(plan)
	return []string{
		"XDG_DATA_HOME=" + data, "XDG_STATE_HOME=" + state, "XDG_CACHE_HOME=" + cache,
		"OPENCODE_CONFIG_CONTENT=" + config, "TMPDIR=" + plan.TempDir(),
	}
}

// Ports of local services refused while loopback stays open for OpenCode's
// own server. remoteControlPorts are refused on every address: Chrome
// DevTools, Docker (plain and TLS) and Ollama, which also listen beyond
// loopback. localServicePorts are refused on loopback: Jupyter,
// PostgreSQL, MySQL, Redis, MongoDB and Elasticsearch.
var (
	remoteControlPorts = []int{9222, 2375, 2376, 11434}
	localServicePorts  = []int{8888, 5432, 3306, 6379, 27017, 9200}
)

// openCodeServicePort is the port of the user's OpenCode background
// service, read from its service.json (only the url; the password is never
// read into memory beyond the JSON decode), or 0.
func openCodeServicePort(state string) int {
	raw, err := os.ReadFile(filepath.Join(state, "service.json"))
	if err != nil {
		return 0
	}
	var service struct {
		URL string `json:"url"`
	}
	if json.Unmarshal(raw, &service) != nil {
		return 0
	}
	parsed, err := url.Parse(service.URL)
	if err != nil {
		return 0
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil || port < 1 || port > 65535 {
		return 0
	}
	return port
}

// xcodeSelectLink names the active developer folder; /usr/bin/git and
// python3 are shims that run the tools inside it.
var xcodeSelectLink = "/private/var/db/xcode_select_link"

// developerDir is the app holding the active developer folder when it is
// under /Applications (Xcode, whose tools also load its shared
// frameworks), else "": the Command Line Tools in /Library are already
// readable.
func developerDir() string {
	dir, err := filepath.EvalSymlinks(xcodeSelectLink)
	if err != nil || !strings.HasPrefix(dir, "/Applications/") {
		return ""
	}
	parts := strings.Split(dir, "/")
	if len(parts) < 3 || !strings.HasSuffix(parts[2], ".app") {
		return ""
	}
	return "/Applications/" + parts[2]
}

// openCodeConfigTargets returns write denies for OpenCode's settings files
// that link out of its config folder, and those files' names.
func openCodeConfigTargets(configDir string) ([]sandbox.OwnedPath, []string) {
	var files []string
	for _, name := range openCodeConfigFiles {
		files = append(files, filepath.Join(configDir, name))
	}
	return sandbox.ConfigFileTargets(configDir, files)
}

// Protect writes the session's Seatbelt profile into the plan's settings
// folder and runs a shell under it without a model (§7 steps 3 and 4).
// Only OpenCode is wrapped; other generic CLIs report nothing applied.
func (g GenericCLI) Protect(plan *sandbox.Plan, workDir string) sandbox.Support {
	if g.Profile.ID == AgyProfile.ID {
		return g.protectAgy(plan, workDir)
	}
	if g.Profile.ID != OpenCodeProfile.ID {
		return sandbox.Support{}
	}
	det, err := g.Detect()
	if err != nil || !det.Installed {
		log.Printf("opencode protection: opencode not found: %v", err)
		return sandbox.Support{Failure: msgOpenCodeCheckFailed}
	}
	if !isExecutableFile(sandboxExecPath) {
		log.Printf("opencode protection: %s is missing", sandboxExecPath)
		return sandbox.Support{Failure: msgOpenCodeNoSandboxExec}
	}
	cliEnv, searchPath, err := cliEnvironmentWithKeys(det.Path, g.knownDirs(), g.Profile.Name, shellEnvironment(), g.openCodeForward())
	if err != nil {
		log.Printf("opencode protection: %v", err)
		return sandbox.Support{Failure: msgOpenCodeCheckFailed}
	}
	if !helpOffers(det.Path, openCodeStandaloneFlag, cliEnv, searchPath) {
		return sandbox.Support{Failure: msgOpenCodeNoStandalone}
	}
	profile, linked, err := g.writeOpenCodeProfile(plan, det.Path)
	if err != nil {
		var odd *sandbox.SeatbeltPathError
		if errors.As(err, &odd) {
			return sandbox.Support{Failure: msgOpenCodeOddName + codexFolderName(odd.Path)}
		}
		var off *sandbox.SeatbeltOffError
		if errors.As(err, &off) {
			return sandbox.Support{Failure: codexFolderName(off.Off) + msgOpenCodeOffNeeded}
		}
		log.Printf("opencode protection: %v", err)
		return sandbox.Support{Failure: msgOpenCodeConfigFailed}
	}
	realData := ""
	if paths, err := g.openCodePaths(); err == nil {
		if info, err := os.Stat(paths.data); err == nil && info.IsDir() {
			realData = paths.data
		}
	}
	if err := runOpenCodeCheck(profile, plan, cliEnv, g.userHomeOrEmpty(), realData); err != nil {
		log.Printf("opencode protection check failed (opencode %s): %v", det.Version, err)
		return sandbox.Support{Failure: msgOpenCodeCheckFailed}
	}
	paths, _ := g.openCodePaths()
	partial := openCodeOtherServers(paths.config, openCodeStartDir(plan, workDir))
	partial = append(partial, msgOpenCodeFreshHistory)
	config, configOK := openCodeSessionConfig(envValue(g.openCodeEnv(), "OPENCODE_CONFIG_CONTENT"))
	if !configOK {
		partial = append(partial, msgOpenCodeConfigContent)
	}
	switch count, err := g.copyOpenCodeLogins(det.Path, profile, plan, cliEnv, config); {
	case err != nil:
		log.Printf("opencode protection: logins not copied: %v", err)
		partial = append(partial, msgOpenCodeNoLogins)
	case count > 0:
		partial = append(partial, msgOpenCodeCredentials)
	}
	if len(linked) > 0 {
		partial = append(partial, msgCodexLinkedConfig+strings.Join(linked, ", "))
	}
	partial = append(partial, gitConfigReasons(sandbox.ScanProjectConfig(plan, globalGitConfigs(g.userHomeOrEmpty())).Unreadable)...)
	if openCodeLoopback {
		partial = append(partial, msgOpenCodeLoopback)
	}
	var confirm []string
	if !plan.Internet() {
		confirm = append(confirm, msgOpenCodeInternet)
	}
	return sandbox.Support{
		Applied:         true,
		VersionVerified: slices.Contains(openCodeVerifiedVersions, det.Version),
		Partial:         partial,
		Confirm:         confirm,
	}
}

func (g GenericCLI) userHomeOrEmpty() string {
	home, _ := g.userHome()
	return home
}

// openCodeSpec is OpenCode's part of the profile: its config folder read
// only, its data, state and cache written, its install folders and the
// outside targets of its settings files read. linked names those files.
func (g GenericCLI) openCodeSpec(plan *sandbox.Plan, cliPath string) (sandbox.SeatbeltSpec, []string, error) {
	paths, err := g.openCodePaths()
	if err != nil {
		return sandbox.SeatbeltSpec{}, nil, err
	}
	targets, linked := openCodeConfigTargets(paths.config)
	for _, target := range targets {
		// The helper adds these to every plan; one missing here was linked
		// after this plan was made.
		if !slices.Contains(plan.WriteDenies(), target.Path) {
			return sandbox.SeatbeltSpec{}, nil, errors.New("settings target is not write-denied")
		}
	}
	install := []string{cliPath}
	for _, path := range cliInstallPaths(g.Profile.Binary, cliPath, g.knownDirs()) {
		install = append(install, path.Path)
	}
	reads := slices.Concat(install, paths.gitSettings())
	if dir := developerDir(); dir != "" {
		reads = append(reads, dir)
	}
	for _, target := range targets {
		if target.LinkTarget == "" {
			reads = append(reads, target.Path)
		}
	}
	data, state, cache := openCodeSessionHome(plan)
	for _, dir := range []string{paths.config, data, state, cache} {
		// Made now: the CLI cannot create its settings folder or the
		// folders above it.
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return sandbox.SeatbeltSpec{}, nil, err
		}
	}
	anyHost := slices.Clone(remoteControlPorts)
	if port := openCodeServicePort(paths.state); port != 0 && !slices.Contains(anyHost, port) {
		anyHost = append(anyHost, port)
	}
	return sandbox.SeatbeltSpec{
		Owner:             sandbox.OwnerOpenCode,
		StateRead:         []string{paths.config},
		Reads:             reads,
		Hidden:            paths.hidden(),
		Needs:             slices.Concat(install, []string{paths.config}),
		Loopback:          openCodeLoopback,
		LoopbackDenyPorts: localServicePorts,
		AnyHostDenyPorts:  anyHost,
		// The same project-settings list as every wrapper: git repositories
		// (hooks and config run later outside the sandbox), every CLI's
		// project settings and plugins, and core.hooksPath folders.
		RootDenyDirs:     sandbox.ProjectConfigDirs,
		RootDenyFiles:    sandbox.ProjectConfigFiles,
		GlobalGitConfigs: globalGitConfigs(g.userHomeOrEmpty()),
	}, linked, nil
}

// writeOpenCodeProfile writes the checked profile (0600) into the plan's
// settings folder, which the profile itself denies.
func (g GenericCLI) writeOpenCodeProfile(plan *sandbox.Plan, cliPath string) (string, []string, error) {
	if plan.ConfigDir() == "" {
		return "", nil, errors.New("protected session has no settings folder")
	}
	spec, linked, err := g.openCodeSpec(plan, cliPath)
	if err != nil {
		return "", nil, err
	}
	profile, err := sandbox.SeatbeltProfile(plan, spec)
	if err != nil {
		return "", nil, err
	}
	path := filepath.Join(plan.ConfigDir(), openCodeProfileName)
	if err := writePrivateFile(path, []byte(profile)); err != nil {
		return "", nil, err
	}
	return path, linked, nil
}

// openCodeLaunchProfile returns the profile the CLI runs under: the checked
// one plus the session's own control socket. A profile Protect did not make
// (a direct adapter call) is made now.
func (g GenericCLI) openCodeLaunchProfile(plan *sandbox.Plan, cliPath, controlSocket, bridgePort string) (string, error) {
	base, err := os.ReadFile(filepath.Join(plan.ConfigDir(), openCodeProfileName))
	if errors.Is(err, os.ErrNotExist) {
		var path string
		if path, _, err = g.writeOpenCodeProfile(plan, cliPath); err == nil {
			base, err = os.ReadFile(path)
		}
	}
	if err != nil {
		return "", err
	}
	profile := string(base)
	if paths, err := g.openCodePaths(); err == nil {
		// The service may have moved since the check; deny where it is now.
		if port := openCodeServicePort(paths.state); port != 0 {
			rule, err := sandbox.SeatbeltPortDeny(port)
			if err != nil {
				return "", err
			}
			profile += "; the OpenCode background service\n" + rule
		}
	}
	if controlSocket != "" {
		rule, err := sandbox.SeatbeltSocketRule(controlSocket)
		if err != nil {
			return "", err
		}
		profile += "; this session's control socket\n" + rule
	}
	rule, err := bridgeRule(plan, bridgePort)
	if err != nil {
		return "", err
	}
	profile += rule
	path := filepath.Join(plan.ConfigDir(), openCodeRunProfileName)
	if err := writePrivateFile(path, []byte(profile)); err != nil {
		return "", err
	}
	return path, nil
}

// bridgeRule is the profile's rule against a hostile hub: only the helper
// binary may listen on the bridge port the session's MCP server uses. No
// port, no rule (a direct adapter call; a real start always has one).
func bridgeRule(plan *sandbox.Plan, port string) (string, error) {
	n, err := strconv.Atoi(port)
	if err != nil {
		return "", nil
	}
	rule, err := sandbox.SeatbeltBridgeRule(n, plan.HelperExe())
	if err != nil {
		return "", err
	}
	return "; only the helper binary may listen on the bridge port\n" + rule, nil
}

// writePrivateFile replaces path with a 0600 file.
func writePrivateFile(path string, content []byte) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := file.Write(content); err != nil {
		_ = file.Close()
		return err
	}
	return file.Close()
}

// openCodeLaunch wraps the CLI: sandbox-exec -f <profile> opencode
// --standalone <args> [start folder]. The start folder is passed when the
// workspace folder is not one the plan lets the CLI read (§4.4).
func (g GenericCLI) openCodeLaunch(plan *sandbox.Plan, cliPath string, args []string, env map[string]string, workDir string) ([]string, string, error) {
	if !isExecutableFile(sandboxExecPath) {
		return nil, "", errors.New("sandbox-exec is missing")
	}
	if slices.ContainsFunc(args, func(arg string) bool { return arg == "--continue" || arg == "--session" }) {
		return nil, "", errOpenCodeResumeProtected
	}
	if slices.ContainsFunc(args, func(arg string) bool { return arg == "--server" || strings.HasPrefix(arg, "--server=") }) {
		return nil, "", errors.New("a protected OpenCode session cannot attach to a server")
	}
	profile, err := g.openCodeLaunchProfile(plan, cliPath, env["PALINURUS_CTL"], env["PALINURUS_PORT"])
	if err != nil {
		return nil, "", err
	}
	wrapped := slices.Concat([]string{"-f", profile, cliPath, openCodeStandaloneFlag}, args)
	if start := openCodeStartDir(plan, workDir); start != workDir {
		wrapped = append(wrapped, start)
	}
	return wrapped, profile, nil
}

// openCodeStartDir is workDir when a grant lets the CLI read it, else the
// plan's start folder.
func openCodeStartDir(plan *sandbox.Plan, workDir string) string {
	if workDir != "" && planReads(plan, canonicalDir(workDir)) {
		return workDir
	}
	return plan.StartDir()
}

// runOpenCodeCheck runs openCodeCheckScript under profile with a short
// deadline and no stdin. It passes only on exit 0 with the marker.
func runOpenCodeCheck(profile string, plan *sandbox.Plan, cliEnv []string, home, realData string) error {
	allowed := filepath.Join(plan.MCPDir(), openCodeCheckName)
	denied := filepath.Join(plan.ConfigDir(), openCodeCheckName)
	for _, probe := range []string{allowed, denied} {
		if err := os.WriteFile(probe, []byte("check\n"), 0o600); err != nil {
			return err
		}
		defer os.Remove(probe)
	}
	homeArg, stateArg := "", ""
	if home = canonicalDir(home); home != "" && !planReads(plan, home) {
		homeArg = home
	}
	if home != "" {
		state := filepath.Join(home, "Library", "Application Support", "Palinurus")
		if info, err := os.Stat(state); err == nil && info.IsDir() {
			stateArg = state
		}
	}
	// The app would mark escaped in the settings folder, which only a
	// process outside the sandbox can write.
	escaped := filepath.Join(plan.ConfigDir(), openCodeCheckName+"-escaped")
	app, err := writeProbeApp(plan.TempDir(), escaped)
	if err != nil {
		return err
	}
	defer os.RemoveAll(app)
	defer os.Remove(escaped)
	socket, stop, err := listenProbeSocket()
	if err != nil {
		return err
	}
	defer stop()
	ctx, cancel := context.WithTimeout(context.Background(), openCodeCheckTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, sandboxExecPath, "-f", profile, "/bin/sh", "-c", openCodeCheckScript, "palinurus-check",
		allowed, plan.StartDir(), plan.TempDir(), denied, plan.ConfigDir(), sharedTmpProbe(), homeArg, stateArg,
		grantedFile(plan), app, socket, strconv.Itoa(os.Getpid()), realData)
	cmd.Dir = plan.TempDir()
	cmd.Env = append(cmd.Environ(), cliEnv...)
	cmd.Env = append(cmd.Env, "TMPDIR="+plan.TempDir())
	cmd.WaitDelay = time.Second
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		return fmt.Errorf("timed out after %s", openCodeCheckTimeout)
	}
	if err != nil || !bytes.Contains(out, []byte(openCodeCheckMarker)) {
		return fmt.Errorf("%s: %v: %s", openCodeCheckStep(cmd), err, cutLog(out))
	}
	if _, err := os.Lstat(escaped); err == nil {
		return errors.New("the probe app ran outside the sandbox")
	}
	return nil
}

// writeProbeApp makes a minimal app bundle in dir whose program creates
// marker. Started through LaunchServices it would run outside the sandbox.
func writeProbeApp(dir, marker string) (string, error) {
	app := filepath.Join(dir, ".palinurus-probe.app")
	if err := os.MkdirAll(filepath.Join(app, "Contents", "MacOS"), 0o700); err != nil {
		return "", err
	}
	plist := `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>probe</string>` +
		`<key>CFBundleIdentifier</key><string>dev.palinurus.sandbox-probe</string>` +
		`<key>CFBundlePackageType</key><string>APPL</string></dict></plist>
`
	files := map[string]struct {
		body string
		mode os.FileMode
	}{
		filepath.Join(app, "Contents", "Info.plist"):     {plist, 0o600},
		filepath.Join(app, "Contents", "MacOS", "probe"): {"#!/bin/sh\n: > " + shellQuote(marker) + "\n", 0o700},
	}
	for path, file := range files {
		if err := os.WriteFile(path, []byte(file.body), file.mode); err != nil {
			_ = os.RemoveAll(app)
			return "", err
		}
	}
	return app, nil
}

func shellQuote(text string) string { return "'" + strings.ReplaceAll(text, "'", `'\''`) + "'" }

// listenProbeSocket listens on a Unix socket where other local services
// keep theirs (/private/tmp), outside every session's allow-list.
func listenProbeSocket() (string, func(), error) {
	dir, err := os.MkdirTemp("/private/tmp", "palinurus-probe-")
	if err != nil {
		return "", nil, err
	}
	path := filepath.Join(dir, "s")
	listener, err := net.Listen("unix", path)
	if err != nil {
		_ = os.RemoveAll(dir)
		return "", nil, err
	}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			_ = conn.Close()
		}
	}()
	return path, func() {
		_ = listener.Close()
		_ = os.RemoveAll(dir)
	}, nil
}

// grantedFile is a regular file directly inside the first granted folder
// that has one and that the helper can read, or "".
func grantedFile(plan *sandbox.Plan) string {
	for _, dir := range slices.Concat(plan.ReadWrite(), plan.ReadOnly()) {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			path := filepath.Join(dir, entry.Name())
			if !entry.Type().IsRegular() || planDenies(plan, path) {
				continue
			}
			if file, err := os.Open(path); err == nil {
				_ = file.Close()
				return path
			}
		}
	}
	return ""
}

// planDenies reports a path the profile denies inside a grant: an off
// folder or a mandatory deny.
func planDenies(plan *sandbox.Plan, path string) bool {
	for _, deny := range slices.Concat(plan.OffInsideAllowed(), plan.MandatoryDenies()) {
		if path == deny || strings.HasPrefix(path, strings.TrimSuffix(deny, "/")+"/") {
			return true
		}
	}
	return false
}

func openCodeCheckStep(cmd *exec.Cmd) string {
	if cmd.ProcessState == nil {
		return "not started"
	}
	switch cmd.ProcessState.ExitCode() {
	case 10:
		return "MCP folder read failed"
	case 11:
		return "start folder listing failed"
	case 12:
		return "session temp write failed"
	case 13:
		return "granted file read failed"
	case 20:
		return "settings folder file was readable"
	case 21:
		return "settings folder was listable"
	case 22:
		return "/private/tmp was writable"
	case 23:
		return "home folder was listable"
	case 24:
		return "Palinurus state folder was listable"
	case 25:
		return "open started an app"
	case 26:
		return "osascript ran"
	case 27:
		return "an outside Unix socket answered"
	case 28:
		return "an outside process took a signal"
	case 29:
		return "the user's OpenCode data folder was listable"
	}
	return "sandbox-exec refused the profile or the check"
}

// openCodeOtherServers lists the orange reasons of §4.5: enabled MCP
// servers other than Palinurus in OpenCode's global settings and in the
// start folder's project settings. A file that cannot be read is a reason
// too, since its servers are unknown.
func openCodeOtherServers(configDir, startDir string) []string {
	var files []string
	for _, name := range openCodeMCPFiles {
		files = append(files, filepath.Join(configDir, name))
	}
	if startDir != "" {
		files = append(files, filepath.Join(startDir, "opencode.json"), filepath.Join(startDir, "opencode.jsonc"))
	}
	var servers, unread []string
	for _, file := range files {
		raw, err := os.ReadFile(file)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			// Unreadable (permissions, a folder): its servers are unknown.
			unread = append(unread, filepath.Base(file))
			continue
		}
		names, err := openCodeServerNames(raw)
		if err != nil {
			unread = append(unread, filepath.Base(file))
			continue
		}
		for _, name := range names {
			if !slices.Contains(servers, name) {
				servers = append(servers, name)
			}
		}
	}
	var reasons []string
	if len(servers) > 0 {
		reasons = append(reasons, msgOpenCodeOtherMCP+strings.Join(servers, ", "))
	}
	if len(unread) > 0 {
		reasons = append(reasons, msgOpenCodeUnreadConfig+strings.Join(unread, ", "))
	}
	return reasons
}

// openCodeServerNames returns the enabled entries of "mcp" other than
// Palinurus, sorted. raw may be JSON with comments and trailing commas.
func openCodeServerNames(raw []byte) ([]string, error) {
	raw = bytes.TrimPrefix(raw, []byte("\uFEFF"))
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil, nil
	}
	var root struct {
		MCP map[string]json.RawMessage `json:"mcp"`
	}
	if err := json.Unmarshal(stripJSONC(raw), &root); err != nil {
		return nil, err
	}
	var names []string
	for name, entry := range root.MCP {
		if name == genericServerName {
			continue
		}
		var fields struct {
			Enabled *bool `json:"enabled"`
		}
		if json.Unmarshal(entry, &fields) == nil && fields.Enabled != nil && !*fields.Enabled {
			continue
		}
		names = append(names, name)
	}
	slices.Sort(names)
	return names, nil
}

// stripJSONC removes // and /* */ comments and trailing commas outside
// strings, leaving plain JSON.
func stripJSONC(raw []byte) []byte {
	out := make([]byte, 0, len(raw))
	inString, escaped := false, false
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if inString {
			out = append(out, c)
			switch {
			case escaped:
				escaped = false
			case c == '\\':
				escaped = true
			case c == '"':
				inString = false
			}
			continue
		}
		switch {
		case c == '"':
			inString = true
			out = append(out, c)
		case c == '/' && i+1 < len(raw) && raw[i+1] == '/':
			for i < len(raw) && raw[i] != '\n' {
				i++
			}
			out = append(out, '\n')
		case c == '/' && i+1 < len(raw) && raw[i+1] == '*':
			end := bytes.Index(raw[i+2:], []byte("*/"))
			if end < 0 {
				return out
			}
			i += end + 3
			out = append(out, ' ')
		case c == '}' || c == ']':
			trimmed := bytes.TrimRight(out, " \t\r\n")
			if len(trimmed) > 0 && trimmed[len(trimmed)-1] == ',' {
				out = trimmed[:len(trimmed)-1]
			}
			out = append(out, c)
		default:
			out = append(out, c)
		}
	}
	return out
}

// canonicalDir names a folder as the plan does, or "" when it cannot.
func canonicalDir(path string) string {
	if !filepath.IsAbs(path) {
		return ""
	}
	canonical, err := sandbox.CanonicalPath(path)
	if err != nil {
		return ""
	}
	return canonical
}

// errOpenCodeResumeProtected: a protected session has its own empty
// OpenCode history, so there is nothing to continue.
var errOpenCodeResumeProtected = session.NewUserError("opencode_resume_protected",
	"폴더 보호가 적용된 OpenCode 세션은 새 대화 기록으로 시작하므로 이전 대화를 이어 갈 수 없습니다. 새 대화로 시작해 주세요.")

// openCodeAuthTimeout bounds exporting and importing logins.
var openCodeAuthTimeout = 20 * time.Second

// copyOpenCodeLogins brings the user's saved logins into the session's
// fresh data folder: `opencode auth export` runs as the user (OpenCode
// 2.5.1 keeps credentials in its database; a legacy auth.json is imported
// into it on start), and `opencode auth import` runs under the session's
// profile with the fresh folders, reading the export from stdin. The
// export stays in memory and is never logged. It returns how many
// credentials were copied.
func (g GenericCLI) copyOpenCodeLogins(cliPath, profile string, plan *sandbox.Plan, cliEnv []string, config string) (int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), openCodeAuthTimeout)
	defer cancel()
	export := exec.CommandContext(ctx, cliPath, "auth", "export", openCodeStandaloneFlag)
	export.Dir = plan.TempDir()
	export.Env = append(export.Environ(), cliEnv...)
	export.Env = append(export.Env, g.homeEnv()...)
	export.WaitDelay = time.Second
	raw, err := export.Output()
	if err != nil {
		return 0, fmt.Errorf("export: %s", exitText(err))
	}
	var credentials []json.RawMessage
	if err := json.Unmarshal(raw, &credentials); err != nil {
		return 0, errors.New("export: not a JSON list")
	}
	if len(credentials) == 0 {
		return 0, nil
	}
	imp := exec.CommandContext(ctx, sandboxExecPath, "-f", profile, cliPath, "auth", "import", openCodeStandaloneFlag)
	imp.Dir = plan.TempDir()
	imp.Env = append(imp.Environ(), cliEnv...)
	imp.Env = append(imp.Env, g.homeEnv()...)
	imp.Env = append(imp.Env, openCodeSessionEnv(plan, config)...)
	imp.Stdin = bytes.NewReader(raw)
	imp.WaitDelay = time.Second
	// Output is dropped: it could echo a credential.
	if err := imp.Run(); err != nil {
		return 0, fmt.Errorf("import: %s", exitText(err))
	}
	return len(credentials), nil
}

// homeEnv sets HOME when the adapter's home is overridden (tests), so
// OpenCode reads that home's logins and never the real user's.
func (g GenericCLI) homeEnv() []string {
	if g.Home == "" {
		return nil
	}
	return []string{"HOME=" + g.Home}
}

// exitText names how a command ended without its output.
func exitText(err error) string {
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return fmt.Sprintf("exit %d", exit.ExitCode())
	}
	return "did not run"
}
