package main

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/m-kim77/palinurus/helper/adapter"
	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/session"
)

// maxProfileEnvPathBytes matches the panel's MAX_PATH_BYTES (accounts.ts).
const maxProfileEnvPathBytes = 1024

// profileEnvFlag is the only value of AGY_CLI_FORCE_FILE_TOKEN_STORAGE the
// panel's accounts accept.
const profileEnvFlag = "1"

var (
	errProfileEnvInvalid = session.NewUserError("invalid_profile_env",
		"계정 설정이 올바르지 않아 CLI를 시작하지 않았습니다. 계정의 환경 변수와 폴더를 다시 확인해 주세요.")
	errProfileEnvNotForAgent = session.NewUserError("profile_env_not_for_agent",
		"이 계정의 환경 변수는 선택한 CLI에서 쓸 수 없습니다. 계정을 다시 만들어 주세요.")
	errProfileEnvFolder = session.NewUserError("profile_env_folder_refused",
		"계정의 폴더는 사용자 홈 폴더 안에 있어야 하고, Palinurus의 임시 폴더나 보호되는 폴더일 수 없습니다.")
	errProfileEnvUnsupported = session.NewUserError("profile_env_unsupported",
		"선택한 CLI는 계정 설정을 지원하지 않습니다.")
)

// profileEnvAdapter is an adapter that can run with an account's login
// folders. protected says the start carries folder protection.
type profileEnvAdapter interface {
	WithProfileEnv(env map[string]string, protected bool) (session.Adapter, error)
}

// profileEnvPaths is an adapter set for an account that knows the account's
// own state folders, which protected sessions of every CLI may not write.
type profileEnvPaths interface {
	ProfileEnvPaths() []sandbox.OwnedPath
}

// accountHome is the real home folder the account folders must be under.
func (h *host) accountHome() string {
	if h.home != "" {
		return h.home
	}
	home, _ := os.UserHomeDir()
	return home
}

// validateProfileEnv checks the start's profile_env again, whatever the panel
// did: only the variables this agent's CLI honours, only "1" for the flag,
// and every folder a canonical path under the real home that is not one of
// the helper's temp folders or a mandatory deny. It returns the checked map
// (folders canonical), or nil for no profile_env. A refusal never names the
// variable or the value.
func (h *host) validateProfileEnv(agentID string, raw map[string]any) (map[string]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	keys := adapter.ProfileEnvKeys(agentID)
	checked := make(map[string]string, len(raw))
	for name, value := range raw {
		isFolder, forAgent := keys[name]
		text, isText := value.(string)
		switch {
		case !slices.Contains(allProfileEnvNames, name):
			return nil, errProfileEnvInvalid
		case !forAgent:
			return nil, errProfileEnvNotForAgent
		case !isText:
			return nil, errProfileEnvInvalid
		case !isFolder && text != profileEnvFlag:
			return nil, errProfileEnvInvalid
		case !isFolder:
			checked[name] = text
		default:
			canonical, err := h.checkAccountFolder(text, ownDefaultFolder[name])
			if err != nil {
				return nil, err
			}
			if own := ownDefaultFolder[name]; own != "" && filepath.Base(canonical) == own {
				// The CLI's own default folder is the default account: the
				// variable is dropped, not passed on and not refused.
				continue
			}
			checked[name] = canonical
		}
	}
	if len(checked) == 0 {
		return nil, nil
	}
	return checked, nil
}

// allProfileEnvNames is the panel's allow-list (src/lib/accounts.ts).
var allProfileEnvNames = []string{adapter.EnvCodexHome, adapter.EnvClaudeDir, adapter.EnvHome, adapter.EnvAgyFileAuth}

// ownDefaultFolder is the default state folder (a child of the home) a
// variable may name for its own CLI: the default account.
var ownDefaultFolder = map[string]string{adapter.EnvCodexHome: ".codex", adapter.EnvClaudeDir: ".claude"}

// broadHomeFolders are well-known folders of the home that an account may
// never be: protecting one as "the account's state" would deny a folder the
// user works in, and an account there would run a CLI against it.
var broadHomeFolders = []string{
	"Documents", "Desktop", "Downloads", "Pictures", "Movies", "Music", "Public", "Applications", "Library",
	".local", ".config", ".cache", ".ssh", ".gnupg", ".Trash", ".npm", ".docker", ".aws", ".kube",
	// Tool and install folders: a session that could write one runs it later.
	".nvm", ".bun", ".volta", ".cargo", ".rustup", ".pyenv", ".rbenv", ".asdf", "bin", "go", ".deno",
	".npm-global", ".pnpm",
}

// cliStateFolders are the default state folders of the CLIs (a child of the
// home each): an account may be its own CLI's, never another's.
var cliStateFolders = []string{".codex", ".claude", ".gemini", ".agents", ".omp", ".antigravity"}

// unicodeUnsafe matches what the panel refuses (accounts.ts UNSAFE_CHAR):
// control and format characters, line and paragraph separators.
func unicodeUnsafe(r rune) bool {
	return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || r == 0x2028 || r == 0x2029
}

// checkAccountFolder returns the canonical form of an account folder, or why
// it is refused. An account folder is a direct child of the real home
// (~/.work, ~/name): with no parent in between, nothing can be moved aside
// and replaced by a link while a session runs. ownDefault names the one
// state folder the caller's own CLI may use.
func (h *host) checkAccountFolder(value, ownDefault string) (string, error) {
	if value == "" || len(value) > maxProfileEnvPathBytes || !utf8.ValidString(value) ||
		strings.IndexFunc(value, unicodeUnsafe) >= 0 ||
		!filepath.IsAbs(value) || slices.Contains(strings.Split(value, "/"), "..") {
		return "", errProfileEnvInvalid
	}
	home := h.accountHome()
	if !filepath.IsAbs(home) {
		return "", errProfileEnvFolder
	}
	canonicalHome, err := sandbox.CanonicalPath(home)
	if err != nil {
		return "", errProfileEnvFolder
	}
	canonical, err := sandbox.CanonicalPath(filepath.Clean(value))
	if err != nil || filepath.Dir(canonical) != canonicalHome || h.refusedAccountPath(canonical, canonicalHome) {
		return "", errProfileEnvFolder
	}
	name := filepath.Base(canonical)
	if slices.Contains(broadHomeFolders, name) || (slices.Contains(cliStateFolders, name) && name != ownDefault) ||
		(slices.Contains(sandbox.PersistenceHomeNames(), name) && name != ownDefault) {
		return "", errProfileEnvFolder
	}
	// A folder, or nothing yet: never a file or another kind of entry.
	if info, err := os.Lstat(canonical); err == nil && !info.IsDir() {
		return "", errProfileEnvFolder
	}
	if h.overlapsCLIInstall(canonical, canonicalHome) {
		return "", errProfileEnvFolder
	}
	return canonical, nil
}

// overlapsCLIInstall reports a folder that holds, or is inside, a folder the
// helper searches for a CLI binary or that a CLI's binary or node is installed
// in (the adapters' unowned protected paths). Entries at or above the home
// (a PATH entry of $HOME) would cover every account and are not counted.
func (h *host) overlapsCLIInstall(canonical, canonicalHome string) bool {
	for _, preset := range h.presets {
		paths, ok := preset.adapter.(protectedPaths)
		if !ok {
			continue
		}
		for _, owned := range paths.ProtectedPaths() {
			if owned.Owner != "" || !filepath.IsAbs(owned.Path) {
				continue
			}
			dir := h.canonicalTemp(owned.Path)
			if pathWithin(canonicalHome, dir) {
				continue
			}
			if pathWithin(canonical, dir) || pathWithin(dir, canonical) {
				return true
			}
		}
	}
	return false
}

// maxAccountFolders matches the panel's cap on account_folders.
const maxAccountFolders = 32

// validAccountFolders checks the folders of all the panel's saved accounts
// with the rule of profile_env folders and drops each that fails: one odd
// folder never stops a start, and a dropped folder only means less is denied
// to a session that cannot be sure of it. Folders come back canonical, once.
func (h *host) validAccountFolders(raw []string) []string {
	var folders []string
	for _, value := range raw[:min(len(raw), maxAccountFolders)] {
		// Any CLI's own default folder is already denied by the plan itself.
		canonical, err := h.checkAccountFolder(value, "")
		if err == nil && !slices.Contains(folders, canonical) {
			folders = append(folders, canonical)
		}
	}
	return folders
}

// refusedAccountPath reports a folder that is, holds or is inside one of the
// helper's temp folders or a mandatory deny.
func (h *host) refusedAccountPath(canonical, canonicalHome string) bool {
	for _, deny := range sandbox.MandatoryDenyPaths(canonicalHome) {
		denied := deny
		if c, err := sandbox.CanonicalPath(deny); err == nil {
			denied = c
		}
		if pathWithin(canonical, denied) || pathWithin(denied, canonical) {
			return true
		}
	}
	root, parent := h.canonicalTemp(h.tempRoot), h.canonicalTemp(h.tempParent)
	// Never a folder that holds a temp folder, the helper's own root, or one
	// of its session folders in the shared temp parent.
	return (root != "" && (pathWithin(root, canonical) || pathWithin(canonical, root))) ||
		(parent != "" && (pathWithin(parent, canonical) || insideHelperTemp(canonical, parent)))
}

func (h *host) canonicalTemp(dir string) string {
	if dir == "" {
		return ""
	}
	if c, err := sandbox.CanonicalPath(dir); err == nil {
		return c
	}
	return filepath.Clean(dir)
}

// insideHelperTemp reports a path inside a helper folder (palinurus-helper-*,
// pal-s-*, palinurus-*) of the temp parent.
func insideHelperTemp(canonical, parent string) bool {
	rel, ok := strings.CutPrefix(canonical, strings.TrimSuffix(parent, "/")+"/")
	if !ok {
		return false
	}
	first, _, _ := strings.Cut(rel, "/")
	return strings.HasPrefix(first, "palinurus-") || strings.HasPrefix(first, "pal-s-")
}

// pathWithin reports whether child is parent or inside it.
func pathWithin(child, parent string) bool {
	return child == parent || strings.HasPrefix(child, strings.TrimSuffix(parent, "/")+"/")
}

// withProfileEnv returns the agent's adapter set to use the account, and the
// account's own state folders as extra write denies. A start without a
// profile_env keeps the adapter as it is.
func (h *host) withProfileEnv(agent agentPreset, env map[string]string, protected bool) (session.Adapter, []sandbox.OwnedPath, error) {
	if len(env) == 0 {
		return agent.adapter, nil, nil
	}
	account, ok := agent.adapter.(profileEnvAdapter)
	if !ok {
		return nil, nil, errProfileEnvUnsupported
	}
	cli, err := account.WithProfileEnv(env, protected)
	if err != nil {
		return nil, nil, err
	}
	var paths []sandbox.OwnedPath
	if owned, ok := cli.(profileEnvPaths); ok {
		paths = owned.ProfileEnvPaths()
	}
	return cli, paths, nil
}

// accountFoldersAdapter is an adapter that hides other accounts' whole
// folders from its sandboxed session (agy, which has its own profile).
type accountFoldersAdapter interface {
	WithAccountFolders(folders []string) session.Adapter
}

// withAccountFolders adds the saved accounts' folders to the plan's write
// denies, and to the folders an agy session hides whole (read and write).
func (h *host) withAccountFolders(cli session.Adapter, paths []sandbox.OwnedPath, folders []string) (session.Adapter, []sandbox.OwnedPath) {
	if hider, ok := cli.(accountFoldersAdapter); ok {
		cli = hider.WithAccountFolders(folders)
	}
	paths = slices.Clone(paths)
	for _, folder := range folders {
		paths = append(paths, sandbox.OwnedPath{Path: folder})
	}
	return cli, paths
}

// ownAccountFolders are the folders the session's own account names (the
// folder variables of its checked profile_env, already canonical).
func ownAccountFolders(agentID string, profileEnv map[string]string) []string {
	keys := adapter.ProfileEnvKeys(agentID)
	var own []string
	for name, value := range profileEnv {
		if keys[name] {
			own = append(own, value)
		}
	}
	return own
}

// foldersWithout returns folders that are not among skip, in order.
func foldersWithout(folders, skip []string) []string {
	return slices.DeleteFunc(slices.Clone(folders), func(folder string) bool { return slices.Contains(skip, folder) })
}

// recordPlan keeps what a protected plan write-denies for the helper's whole
// life, even after its session ends: a session that could write an account's
// folder can leave a planted file there and exit. It runs right after the plan
// is built, before the session starts. A start that fails calls the returned
// function: no CLI ever ran under that plan, so its denies are not counted.
func (h *host) recordPlan(plan *sandbox.Plan) (forget func()) {
	if plan == nil {
		return func() {}
	}
	denies := plan.WriteDenies()
	h.accountMu.Lock()
	defer h.accountMu.Unlock()
	h.planDenies = append(h.planDenies, &denies)
	return func() {
		h.accountMu.Lock()
		defer h.accountMu.Unlock()
		h.planDenies = slices.DeleteFunc(h.planDenies, func(have *[]string) bool { return have == &denies })
	}
}

// protectedPlansDeny reports whether every protected plan this helper has
// built, running or ended, write-denies folder (or a folder above it). The
// helper reads an account's folder, and runs `agy usage` on it, outside any
// sandbox; a session whose plan let it write there could have changed what
// that run loads. Unprotected sessions have no plan and are not counted.
func (h *host) protectedPlansDeny(folder string) bool {
	h.accountMu.Lock()
	defer h.accountMu.Unlock()
	for _, denies := range h.planDenies {
		if !slices.ContainsFunc(*denies, func(denied string) bool { return pathWithin(folder, denied) }) {
			return false
		}
	}
	return true
}

// rememberAccountPaths keeps the account's folders for the plans of later
// protected sessions: another account's login folder is never writable from
// a session. They last as long as the helper runs.
func (h *host) rememberAccountPaths(paths []sandbox.OwnedPath) {
	h.accountMu.Lock()
	defer h.accountMu.Unlock()
	for _, path := range paths {
		if !slices.ContainsFunc(h.accountPaths, func(have sandbox.OwnedPath) bool { return have.Path == path.Path }) {
			h.accountPaths = append(h.accountPaths, path)
		}
	}
}

func (h *host) knownAccountPaths() []sandbox.OwnedPath {
	h.accountMu.Lock()
	defer h.accountMu.Unlock()
	return slices.Clone(h.accountPaths)
}
