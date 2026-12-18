package adapter

import (
	"context"
	"errors"
	"log"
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

// agyVerifiedVersions are the agy versions run and checked under the §5.3
// wrapped profile on a real machine. Other versions get the same profile
// but start orange.
var agyVerifiedVersions = []string{"1.6.0"}

const (
	// agyNoServerFlag runs agy with an embedded language server. Without it
	// agy attaches to (or starts) a shared server that outlives the
	// session's sandbox and is shared with unprotected runs.
	agyNoServerFlag = "--no-server"

	agyProfileName    = "agy.sb"
	agyRunProfileName = "agy-run.sb"
	// agySettingsName is the session --settings file, in the read-only MCP
	// folder: agy reads it and cannot change it.
	agySettingsName = "agy-settings.json"

	// agyExecutionMode is the agent mode a protected session starts in;
	// never "auto" (§5.3).
	agyExecutionMode = "accept-edits"
	// agyToolPermission lets terminal commands run without asking: the
	// operating system profile is the boundary, as for Codex (approval
	// "never") and Claude Code (autoAllowBashIfSandboxed).
	agyToolPermission = "always-proceed"
)

const (
	msgAgyConfigFailed  = "agy 폴더 보호 설정을 만들지 못했습니다"
	msgAgyCheckFailed   = "agy 폴더 보호 검사를 통과하지 못했습니다"
	msgAgyNoSandboxExec = "이 Mac에서 sandbox-exec를 찾지 못해 agy를 보호할 수 없습니다"
	msgAgyNoFlags       = "이 agy 버전은 --no-server, --settings 실행을 지원하지 않아 보호할 수 없습니다"
	msgAgySettings      = "agy가 폴더 보호 세션 설정을 받아들이지 않았습니다"
	msgAgyOffNeeded     = " 폴더를 ‘사용 안 함’으로 두면 agy가 실행에 필요한 파일을 읽을 수 없습니다"
	// msgAgyInternet is §10's fixed reason, as for OpenCode: the model is
	// called from the same process, so internet stays on.
	msgAgyInternet     = msgOpenCodeInternet
	msgAgyCredentials  = "agy 로그인 정보(광범위한 Google 권한의 갱신 토큰)가 이 세션에 복사되어, 인터넷이 켜진 이 세션의 셸 명령도 읽을 수 있습니다"
	msgAgyHooks        = "이 프로젝트의 .agents/hooks.json이 호출하는 스크립트는 세션에서 바뀔 수 있고, 나중에 보호 없이 실행하는 agy가 그것을 실행합니다"
	msgAgyNoLogin      = "agy 로그인 정보를 가져오지 못해 이 세션에서는 다시 로그인해야 합니다"
	msgAgyFreshHistory = "이 세션의 agy 대화 기록과 설정은 새로 시작되고 세션이 끝나면 지워집니다"
	msgAgyAPIKeys      = "API 키 환경 변수가 이 세션의 셸 명령에서도 읽힙니다: "
)

// agyAPIKeyNames are the variables that carry an agy API key.
var agyAPIKeyNames = []string{"GEMINI_API_KEY", "GOOGLE_API_KEY"}

// agyStartupTimeout bounds the `agy usage` start check; a var so tests can shorten it.
var agyStartupTimeout = 30 * time.Second

// protectAgy writes the session's Seatbelt profile, its fresh home and its
// --settings file, runs a shell under the profile without a model and
// starts agy once under it (§7 steps 3 and 4). agy is wrapped whole, with
// its own --sandbox off: a process under a restrictive profile cannot apply
// another one (§5.3).
func (g GenericCLI) protectAgy(plan *sandbox.Plan, workDir string) sandbox.Support {
	det, err := g.Detect()
	if err != nil || !det.Installed {
		log.Printf("agy protection: agy not found: %v", err)
		return sandbox.Support{Failure: msgAgyCheckFailed}
	}
	if !isExecutableFile(sandboxExecPath) {
		log.Printf("agy protection: %s is missing", sandboxExecPath)
		return sandbox.Support{Failure: msgAgyNoSandboxExec}
	}
	cliEnv, searchPath, err := cliEnvironmentWithKeys(det.Path, g.knownDirs(), g.Profile.Name, shellEnvironment(), g.Profile.ForwardEnv)
	if err != nil {
		log.Printf("agy protection: %v", err)
		return sandbox.Support{Failure: msgAgyCheckFailed}
	}
	for _, flag := range []string{agyNoServerFlag, "--settings", "--mode", "--add-dir"} {
		if !helpOffers(det.Path, flag, cliEnv, searchPath) {
			return sandbox.Support{Failure: msgAgyNoFlags}
		}
	}
	realHome, err := g.userHome()
	if err != nil || !filepath.IsAbs(realHome) {
		log.Printf("agy protection: no home folder")
		return sandbox.Support{Failure: msgAgyConfigFailed}
	}
	profile, err := g.writeAgyProfile(plan, det.Path, realHome)
	if err != nil {
		return agyProfileFailure(err)
	}
	login, loginErr := g.prepareAgySession(plan, realHome, workDir)
	if loginErr != nil && !errors.Is(loginErr, errAgyNoLogin) {
		log.Printf("agy protection: %v", loginErr)
		return sandbox.Support{Failure: msgAgyConfigFailed}
	}
	realGemini := ""
	geminiHome := realHome
	if g.AccountHome != "" {
		geminiHome = g.AccountHome
	}
	if info, err := os.Stat(filepath.Join(geminiHome, ".gemini")); err == nil && info.IsDir() {
		realGemini = filepath.Join(geminiHome, ".gemini")
	}
	// The shell check is the OpenCode one: it names OpenCode's data folder
	// in its log text; here the argument is agy's real ~/.gemini.
	if err := runOpenCodeCheck(profile, plan, cliEnv, realHome, realGemini); err != nil {
		log.Printf("agy protection check failed (agy %s): %v", det.Version, err)
		return sandbox.Support{Failure: msgAgyCheckFailed}
	}
	partial := []string{msgAgyFreshHistory}
	var confirm []string
	switch startup := g.runAgyStartup(profile, plan, det.Path, cliEnv, workDir); {
	case startup == agyStartupSettingsRefused:
		return sandbox.Support{Failure: msgAgySettings}
	case startup == agyStartupFailed:
		return sandbox.Support{Failure: msgAgyCheckFailed}
	case startup == agyStartupNotSignedIn || loginErr != nil:
		partial = append(partial, msgAgyNoLogin)
	}
	// A copied login is confirmed whatever the start check said of it.
	if login {
		confirm = append(confirm, msgAgyCredentials)
	}
	if agyHooksInProject(plan) {
		partial = append(partial, msgAgyHooks)
	}
	// The same root as the write denies: an account's whole home, else the user's ~/.gemini.
	stateRoot := filepath.Join(geminiHome, ".gemini")
	if g.AccountHome != "" {
		stateRoot = geminiHome
	}
	if _, linked := agySettingsLinks(stateRoot, geminiHome); len(linked) > 0 {
		partial = append(partial, msgCodexLinkedConfig+strings.Join(linked, ", "))
	}
	partial = append(partial, gitConfigReasons(sandbox.ScanProjectConfig(plan, globalGitConfigs(realHome)).Unreadable)...)
	if keys := agyAPIKeysInEnv(cliEnv); len(keys) > 0 {
		partial = append(partial, msgAgyAPIKeys+strings.Join(keys, ", "))
	}
	if !plan.Internet() {
		confirm = append(confirm, msgAgyInternet)
	}
	return sandbox.Support{
		Applied:         true,
		VersionVerified: slices.Contains(agyVerifiedVersions, det.Version),
		Partial:         partial,
		Confirm:         confirm,
	}
}

func agyProfileFailure(err error) sandbox.Support {
	var odd *sandbox.SeatbeltPathError
	if errors.As(err, &odd) {
		return sandbox.Support{Failure: msgOpenCodeOddName + codexFolderName(odd.Path)}
	}
	var off *sandbox.SeatbeltOffError
	if errors.As(err, &off) {
		return sandbox.Support{Failure: codexFolderName(off.Off) + msgAgyOffNeeded}
	}
	log.Printf("agy protection: %v", err)
	return sandbox.Support{Failure: msgAgyConfigFailed}
}

// agyAPIKeysInEnv names the agy API key variables the session will carry:
// from the helper's own environment or the login shell's.
func agyAPIKeysInEnv(cliEnv []string) []string {
	var names []string
	for _, key := range agyAPIKeyNames {
		if os.Getenv(key) != "" || envValue(cliEnv, key) != "" {
			names = append(names, key)
		}
	}
	return names
}

// agySpec is agy's part of the profile: its binary and install folders and
// the shared git settings read, the real ~/.gemini hidden. Its fresh home
// is inside the session's TMPDIR, which the plan already opens. Loopback
// stays closed: agy 1.6.0 --no-server runs its language server in process.
func (g GenericCLI) agySpec(plan *sandbox.Plan, cliPath, realHome string) sandbox.SeatbeltSpec {
	install := []string{cliPath}
	install = append(install, agyInstallReads(cliPath, g.Profile.Binary, g.knownDirs())...)
	reads := slices.Concat(install, agyGitSettings(realHome))
	if dir := developerDir(); dir != "" {
		reads = append(reads, dir)
	}
	return sandbox.SeatbeltSpec{
		Owner: sandbox.OwnerAgy,
		Reads: reads,
		// The real settings, hooks, MCP config, plugins, conversations and
		// tokens: an unprotected agy and `agy usage` load them later.
		Hidden:            g.hiddenGemini(realHome),
		Needs:             install,
		LoopbackDenyPorts: localServicePorts,
		AnyHostDenyPorts:  remoteControlPorts,
		RootDenyDirs:      sandbox.ProjectConfigDirs,
		RootDenyFiles:     sandbox.ProjectConfigFiles,
		GlobalGitConfigs:  globalGitConfigs(realHome),
		ProjectDenies:     agyProjectPointers(plan),
	}
}

// agyInstallReads are the install folders agy needs to read, leaving out
// the folder that only holds its binary (~/.local/bin, also the folder of
// other tools): the binary itself is read by name.
func agyInstallReads(cliPath, binary string, known []string) []string {
	real, err := filepath.EvalSymlinks(cliPath)
	if err != nil {
		real = cliPath
	}
	var reads []string
	for _, path := range cliInstallPaths(binary, cliPath, known) {
		if path.Path != filepath.Dir(real) && path.Path != filepath.Dir(cliPath) {
			reads = append(reads, path.Path)
		}
	}
	if real != cliPath {
		reads = append(reads, real)
	}
	return reads
}

// gitConfigFiles are the files git reads in its config folder. The folder
// itself is not granted: it also holds `credentials` (git-credential-store
// plaintext tokens).
var gitConfigFiles = []string{"config", "ignore", "attributes"}

// gitConfigFolderReads names those files one by one, so each becomes a
// literal read rule and nothing else in the folder is readable.
func gitConfigFolderReads(dir string) []string {
	reads := make([]string, 0, len(gitConfigFiles))
	for _, name := range gitConfigFiles {
		reads = append(reads, filepath.Join(dir, name))
	}
	return reads
}

// agyGitSettings are git's own settings, read-only: without them every git
// command fails on the settings the fresh home does not have.
func agyGitSettings(realHome string) []string {
	reads := append([]string{filepath.Join(realHome, ".gitconfig")}, gitConfigFolderReads(filepath.Join(realHome, ".config", "git"))...)
	// Only a regular file: a folder value would become a subpath read rule.
	if file := agyGitConfigFile(realHome); file != "" && !slices.Contains(reads, file) {
		if info, err := os.Stat(file); err == nil && info.Mode().IsRegular() {
			reads = append(reads, file)
		}
	}
	return reads
}

// writeAgyProfile writes the checked profile (0600) into the plan's
// settings folder, which the profile itself denies.
func (g GenericCLI) writeAgyProfile(plan *sandbox.Plan, cliPath, realHome string) (string, error) {
	if plan.ConfigDir() == "" {
		return "", errors.New("protected session has no settings folder")
	}
	profile, err := sandbox.SeatbeltProfile(plan, g.agySpec(plan, cliPath, realHome))
	if err != nil {
		return "", err
	}
	path := filepath.Join(plan.ConfigDir(), agyProfileName)
	if err := writePrivateFile(path, []byte(profile)); err != nil {
		return "", err
	}
	return path, nil
}

// agyLaunchProfile returns the profile agy runs under: the checked one plus
// the session's own control socket. A profile Protect did not make (a
// direct adapter call) is made now.
func (g GenericCLI) agyLaunchProfile(plan *sandbox.Plan, cliPath, controlSocket, bridgePort string) (string, error) {
	base, err := os.ReadFile(filepath.Join(plan.ConfigDir(), agyProfileName))
	if errors.Is(err, os.ErrNotExist) {
		realHome, homeErr := g.userHome()
		if homeErr != nil {
			return "", homeErr
		}
		var path string
		if path, err = g.writeAgyProfile(plan, cliPath, realHome); err == nil {
			base, err = os.ReadFile(path)
		}
	}
	if err != nil {
		return "", err
	}
	profile := string(base)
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
	path := filepath.Join(plan.ConfigDir(), agyRunProfileName)
	if err := writePrivateFile(path, []byte(profile)); err != nil {
		return "", err
	}
	return path, nil
}

// agyLaunch wraps the CLI: sandbox-exec -f <profile> agy --no-server --mode
// accept-edits --settings <file> [--add-dir ...] <args>. agy starts in
// workDir when a grant lets it read there, else in the plan's start folder.
func (g GenericCLI) agyLaunch(plan *sandbox.Plan, cliPath string, args []string, env map[string]string, workDir string) ([]string, string, error) {
	if !isExecutableFile(sandboxExecPath) {
		return nil, "", errors.New("sandbox-exec is missing")
	}
	if slices.ContainsFunc(args, isAgyResumeArg) {
		return nil, "", errAgyResumeProtected
	}
	profile, err := g.agyLaunchProfile(plan, cliPath, env["PALINURUS_CTL"], env["PALINURUS_PORT"])
	if err != nil {
		return nil, "", err
	}
	settings := filepath.Join(plan.MCPDir(), agySettingsName)
	if _, err := os.Stat(settings); err != nil {
		realHome, homeErr := g.userHome()
		if homeErr != nil {
			return nil, "", homeErr
		}
		if err := g.writeAgySettings(plan, realHome, settings); err != nil {
			return nil, "", err
		}
	}
	start := agyStartDir(plan, workDir)
	agyArgs := slices.Concat([]string{agyNoServerFlag, "--mode", agyExecutionMode, "--settings", settings},
		agyAddDirArgs(plan, start), args)
	if start == workDir {
		return slices.Concat([]string{"-f", profile, cliPath}, agyArgs), profile, nil
	}
	// agy takes the folder it runs in as its workspace; sandbox-exec cannot
	// change it, so a shell inside the profile does.
	return slices.Concat([]string{"-f", profile, "/bin/sh", "-c", `cd -- "$1" && shift && exec "$@"`, "sh", start, cliPath}, agyArgs), profile, nil
}

// agyStartDir is workDir when a grant lets the CLI read it, else the plan's
// start folder.
func agyStartDir(plan *sandbox.Plan, workDir string) string {
	return openCodeStartDir(plan, workDir)
}

// agyAddDirArgs adds every granted folder but the start folder to agy's
// workspace.
func agyAddDirArgs(plan *sandbox.Plan, start string) []string {
	var args []string
	canonicalStart := canonicalDir(start)
	for _, dir := range slices.Concat(plan.ReadWrite(), plan.ReadOnly()) {
		if dir != start && dir != canonicalStart {
			args = append(args, "--add-dir", dir)
		}
	}
	return args
}

func isAgyResumeArg(arg string) bool {
	switch arg {
	case "--continue", "-c", "--conversation", "-r", "--resume":
		return true
	}
	return strings.HasPrefix(arg, "--conversation=") || strings.HasPrefix(arg, "--resume=")
}

// errAgyResumeProtected: a protected session has its own empty agy
// history, so there is nothing to continue.
var errAgyResumeProtected = session.NewUserError("agy_resume_protected",
	"폴더 보호가 적용된 agy 세션은 새 대화 기록으로 시작하므로 이전 대화를 이어 갈 수 없습니다. 새 대화로 시작해 주세요.")

type agyStartupResult int

const (
	agyStartupOK agyStartupResult = iota
	agyStartupNotSignedIn
	agyStartupSettingsRefused
	agyStartupFailed
)

// runAgyStartup runs `agy usage` once under the profile with the session's
// own settings, home and login, without a model. It shows that agy starts
// inside the profile, that it accepts the session settings (it refuses
// unknown or malformed keys before anything else) and that its copied login
// works. Its output is read for those answers and never logged.
func (g GenericCLI) runAgyStartup(profile string, plan *sandbox.Plan, cliPath string, cliEnv []string, workDir string) agyStartupResult {
	ctx, cancel := context.WithTimeout(context.Background(), agyStartupTimeout)
	defer cancel()
	args := slices.Concat([]string{"-f", profile, cliPath, agyNoServerFlag, "--mode", agyExecutionMode,
		"--settings", filepath.Join(plan.MCPDir(), agySettingsName), "usage"})
	cmd := exec.CommandContext(ctx, sandboxExecPath, args...)
	cmd.Dir = agyStartDir(plan, workDir)
	cmd.Env = append(cmd.Environ(), cliEnv...)
	cmd.Env = append(cmd.Env, agySessionEnv(plan, g.userHomeOrEmpty())...)
	cmd.WaitDelay = time.Second
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		log.Printf("agy protection: start check timed out after %s", agyStartupTimeout)
		return agyStartupFailed
	}
	if err == nil {
		return agyStartupOK
	}
	lower := strings.ToLower(string(out))
	switch {
	case strings.Contains(lower, "--settings"):
		log.Printf("agy protection: agy refused the session settings")
		return agyStartupSettingsRefused
	case strings.Contains(lower, "sign in") || strings.Contains(lower, "not signed in") || strings.Contains(lower, "credentials") || strings.Contains(lower, "invalid_grant"):
		return agyStartupNotSignedIn
	}
	// The output may carry account details: only the exit code is logged.
	log.Printf("agy protection: start check failed: %s", agyExitCategory(err))
	return agyStartupFailed
}

// agyExitCategory is a fixed-text description of how the start check
// ended: never agy's own output.
func agyExitCategory(err error) string {
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return "agy exited with code " + strconv.Itoa(exit.ExitCode()) + " (reason not logged)"
	}
	return "agy could not be run (reason not logged)"
}

// agySessionEnv is what agy runs with beyond the CLI environment: its own
// home (so its settings, hooks, MCP servers, plugins, conversations and
// token are the session's and not the user's), the file login (no Keychain:
// the profile opens no security service), no self-update (its folder is
// write-denied), the session's temp folder and the user's git settings.
func agySessionEnv(plan *sandbox.Plan, realHome string) []string {
	env := []string{
		"HOME=" + agySessionHome(plan),
		"TMPDIR=" + plan.TempDir(),
		"AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1",
		"AGY_CLI_DISABLE_AUTO_UPDATE=1",
	}
	if gitconfig := agyGitConfigFile(realHome); gitconfig != "" {
		if info, err := os.Stat(gitconfig); err == nil && info.Mode().IsRegular() {
			env = append(env, "GIT_CONFIG_GLOBAL="+gitconfig)
		}
	}
	return env
}

// agyGitConfigFile is the user's global git config file: GIT_CONFIG_GLOBAL
// when the helper's environment or the login shell's sets it to an absolute
// path, else ~/.gitconfig. Empty when there is neither.
func agyGitConfigFile(realHome string) string {
	for _, path := range []string{os.Getenv("GIT_CONFIG_GLOBAL"), shellEnvironment()["GIT_CONFIG_GLOBAL"]} {
		if filepath.IsAbs(path) {
			return filepath.Clean(path)
		}
	}
	if realHome == "" {
		return ""
	}
	return filepath.Join(realHome, ".gitconfig")
}

// errAgyNoLogin means no login of the user's could be found or read.
var errAgyNoLogin = errors.New("no agy login")
