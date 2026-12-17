package adapter

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// codexVerifiedVersions are the Codex versions whose permission profile and
// `codex sandbox` check were tested on a real machine (design §8.1). Other
// versions get the same settings but start orange.
var codexVerifiedVersions = []string{"0.178.0"}

const (
	codexProfileName = "palinurus"
	// codexSharedTmp is denied: /tmp is shared by every session (§10), and
	// Codex's :minimal set would otherwise leave it writable.
	codexSharedTmp = "/private/tmp"

	// codexProfileHead goes at the very top of config.toml: after the user's
	// tables these keys would land inside the last table (§5.1).
	codexProfileKeys = "default_permissions = \"" + codexProfileName + "\"\napproval_policy = \"never\"\n"
	codexProfileHead = codexProfileKeys + "\n"

	codexCheckMarker = "palinurus-sandbox-ok"
	codexCheckName   = ".palinurus-check"
)

// codexCheckTimeout bounds the `codex sandbox` check; a var so tests can shorten it.
var codexCheckTimeout = 10 * time.Second

const (
	msgCodexConfigFailed = "Codex 폴더 보호 설정을 만들지 못했습니다"
	msgCodexCheckFailed  = "Codex 폴더 보호 검사를 통과하지 못했습니다"
	msgCodexOtherMCP     = "다른 MCP 서버는 폴더 보호 밖에서 실행됩니다: "
	msgCodexHooks        = "Codex 훅(hooks)은 폴더 보호 밖에서 실행됩니다"
	msgCodexAuthCommand  = "모델 제공자 인증 명령은 폴더 보호 밖에서 실행됩니다: "
	msgCodexLinkedConfig = "설정 파일이 다른 폴더를 가리킵니다: "
	msgCodexGrantLink    = "프로젝트에 설정 이름의 링크가 허용된 폴더를 가리키고 있습니다. 그 링크는 쓰기 보호에서 뺐습니다: "
	msgCodexWalkLimit    = "프로젝트가 커서 다른 CLI 설정 폴더를 일부 찾지 못했습니다(20,000개 항목까지만 검사). 찾지 못한 설정은 쓸 수 있습니다"
	msgCodexSkippedNames = "이름에 Codex 폴더 보호가 처리하지 못하는 글자가 있어 쓰기 보호에서 뺀 설정 항목이 있습니다: "
	msgGitConfigUnread   = "읽지 못한 git 설정 파일이 있어 hook 경로와 include를 알 수 없습니다: "
	msgCodexOddName      = "폴더 이름에 Codex 폴더 보호가 처리하지 못하는 글자(\" * ? [ ] 또는 제어 문자)가 있습니다: "
)

// codexUnsafeChars cannot appear in a profile path. Codex 0.178.0 reads
// * ? [ ] as a glob (a read or write glob is refused, and a deny glob would
// miss the folder's real name), and a double quote broke the seatbelt
// profile it generates.
const codexUnsafeChars = "\"*?[]"

// codexCheckScript runs inside `codex sandbox`. Arguments: 1 a file in the
// read-only MCP folder, 2 the start folder, 3 the session temp folder, 4 a
// file in the session settings folder, 5 that folder, 6 a path in /tmp,
// 7 the home folder when no grant covers it (else empty). It prints the
// marker only when every allowed access works and every denied one fails.
const codexCheckScript = `cat "$1" >/dev/null || exit 10
ls "$2" >/dev/null || exit 11
{ : > "$3/` + codexCheckName + `" && rm -f "$3/` + codexCheckName + `"; } || exit 12
if cat "$4" >/dev/null 2>&1; then exit 20; fi
if ls "$5" >/dev/null 2>&1; then exit 21; fi
if : > "$6" 2>/dev/null; then rm -f "$6"; exit 22; fi
if [ -n "$7" ] && ls "$7" >/dev/null 2>&1; then exit 23; fi
echo ` + codexCheckMarker + `
`

// Protect writes the session's CODEX_HOME into the plan's settings folder
// and runs `codex sandbox` against it without a model (§7 steps 3 and 4).
// The launch reuses that home and its checked config, adding only the
// Palinurus server, so what is checked is what Codex reads. workDir is the
// folder the CLI starts in.
func (c Codex) Protect(plan *sandbox.Plan, workDir string) sandbox.Support {
	det, err := c.Detect()
	if err != nil || !det.Installed {
		log.Printf("codex protection: codex not found: %v", err)
		return sandbox.Support{Failure: msgCodexCheckFailed}
	}
	realHome, err := c.realCodexHome()
	if err != nil {
		log.Printf("codex protection: %v", err)
		return sandbox.Support{Failure: msgCodexConfigFailed}
	}
	scan := codexProjectConfig(plan)
	if odd := codexOddPathScanned(plan, canonicalCodexHome(realHome), scan); odd != "" {
		return sandbox.Support{Failure: msgCodexOddName + codexFolderName(odd)}
	}
	targets, linked := codexSettingsTargets(realHome)
	for _, target := range targets {
		// The helper adds these to every plan; one missing here was made
		// after this plan, so the session could change what it copies.
		if !slices.Contains(plan.WriteDenies(), target.Path) {
			log.Printf("codex protection: settings target is not write-denied")
			return sandbox.Support{Failure: msgCodexConfigFailed}
		}
	}
	home, err := prepareCodexSessionHomeScanned(plan, realHome, workDir, scan)
	if err != nil {
		log.Printf("codex protection: %v", err)
		return sandbox.Support{Failure: msgCodexConfigFailed}
	}
	config, err := os.ReadFile(filepath.Join(home, codexConfigName))
	if err != nil {
		log.Printf("codex protection: %v", err)
		return sandbox.Support{Failure: msgCodexConfigFailed}
	}
	cliEnv, _, err := cliEnvironment(det.Path, c.knownDirs(), CodexName, shellEnvironment())
	if err != nil {
		log.Printf("codex protection: %v", err)
		return sandbox.Support{Failure: msgCodexCheckFailed}
	}
	if err := runCodexCheck(det.Path, home, plan, cliEnv, c.userHome()); err != nil {
		log.Printf("codex protection check failed (codex %s): %v", det.Version, err)
		return sandbox.Support{Failure: msgCodexCheckFailed}
	}
	partial := codexOutsideSandbox(string(config), home)
	if len(linked) > 0 {
		partial = append(partial, msgCodexLinkedConfig+strings.Join(linked, ", "))
	}
	configPartial, configConfirm := codexProjectConfigReasons(scan)
	return sandbox.Support{
		Applied:         true,
		VersionVerified: slices.Contains(codexVerifiedVersions, det.Version),
		Partial:         append(partial, configPartial...),
		Confirm:         configConfirm,
	}
}

func (c Codex) userHome() string {
	if c.Home != "" {
		return c.Home
	}
	home, _ := os.UserHomeDir()
	return home
}

// runCodexCheck runs codexCheckScript under the session's profile. stdin is
// left nil, so Go connects /dev/null and the check can never wait for input.
func runCodexCheck(codexPath, codexHome string, plan *sandbox.Plan, cliEnv []string, home string) error {
	allowed := filepath.Join(plan.MCPDir(), codexCheckName)
	denied := filepath.Join(plan.ConfigDir(), codexCheckName)
	for _, probe := range []string{allowed, denied} {
		if err := os.WriteFile(probe, []byte("check\n"), 0o600); err != nil {
			return err
		}
		defer os.Remove(probe)
	}
	homeArg := ""
	if home = canonicalOrSelf(home); home != "" && !planReads(plan, home) {
		homeArg = home
	}
	ctx, cancel := context.WithTimeout(context.Background(), codexCheckTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, codexPath, "sandbox", "-P", codexProfileName, "-C", plan.StartDir(), "--",
		"/bin/sh", "-c", codexCheckScript, "palinurus-check",
		allowed, plan.StartDir(), plan.TempDir(), denied, plan.ConfigDir(), sharedTmpProbe(), homeArg)
	cmd.Dir = plan.StartDir()
	cmd.Env = append(cmd.Environ(), cliEnv...)
	cmd.Env = append(cmd.Env, "CODEX_HOME="+codexHome, "TMPDIR="+plan.TempDir())
	cmd.WaitDelay = time.Second
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		return fmt.Errorf("timed out after %s", codexCheckTimeout)
	}
	if err != nil || !bytes.Contains(out, []byte(codexCheckMarker)) {
		return fmt.Errorf("%s: %v: %s", codexCheckStep(cmd), err, cutLog(out))
	}
	return nil
}

func codexCheckStep(cmd *exec.Cmd) string {
	if cmd.ProcessState == nil {
		return "not started"
	}
	switch cmd.ProcessState.ExitCode() {
	case 10:
		return "allowed read failed"
	case 11:
		return "start folder listing failed"
	case 12:
		return "session temp write failed"
	case 20:
		return "settings folder file was readable"
	case 21:
		return "settings folder was listable"
	case 22:
		return "/private/tmp was writable"
	case 23:
		return "home folder was listable"
	}
	return "codex refused the profile or the check"
}

func cutLog(out []byte) string {
	text := strings.TrimSpace(strings.ToValidUTF8(string(out), "?"))
	if len(text) > 400 {
		text = text[:400]
	}
	return text
}

func sharedTmpProbe() string {
	raw := make([]byte, 6)
	_, _ = rand.Read(raw)
	return filepath.Join(codexSharedTmp, "palinurus-check-"+hex.EncodeToString(raw))
}

func canonicalOrSelf(path string) string {
	if real, err := filepath.EvalSymlinks(path); err == nil {
		return real
	}
	return path
}

// planReads reports whether a grant lets the CLI read path.
func planReads(plan *sandbox.Plan, path string) bool {
	for _, dir := range slices.Concat(plan.ReadWrite(), plan.ReadOnly()) {
		if path == dir || strings.HasPrefix(path, strings.TrimSuffix(dir, "/")+"/") {
			return true
		}
	}
	return false
}

// protectedCodexConfig is the session's config.toml before the Palinurus
// server is added: the profile keys at the very top, then the user's config
// without settings that would replace or widen the profile, then the
// profile tables. realHome is the user's CODEX_HOME, fully denied to
// commands; cwd lists extra folders the CLI may start in.
func protectedCodexConfig(userConfig string, plan *sandbox.Plan, realHome string, cwd ...string) (string, error) {
	return protectedCodexConfigScanned(userConfig, plan, realHome, codexProjectConfig(plan), cwd...)
}

func protectedCodexConfigScanned(userConfig string, plan *sandbox.Plan, realHome string, scan codexProjectConfigScan, cwd ...string) (string, error) {
	user, hasFeatures, err := withoutCodexSandboxSettings(strings.TrimPrefix(userConfig, "\uFEFF"))
	if err != nil {
		return "", err
	}
	head := codexProfileHead
	if !hasFeatures {
		head = strings.TrimSuffix(head, "\n") + codexNoPlugins + "\n"
	}
	tables := codexProfileTables(plan, canonicalCodexHome(realHome), codexUntrustedDirs(plan, cwd...), scan)
	return head + user + tables, nil
}

// codexNoPlugins turns plugins off: they are the user's own tools and run
// outside the profile. Inside [features] it is "plugins = false"; with no
// such table it goes to the top as a dotted key.
const codexNoPlugins = "features.plugins = false\n"

// withoutCodexSandboxSettings drops what would replace or widen the
// session's profile or run something outside it:
//   - sandbox_mode and [sandbox_workspace_write]: any of them makes Codex use
//     its older sandbox instead of the profile;
//   - default_permissions and approval_policy: the session sets its own, and
//     a second key would make the file invalid;
//   - profile: a selected profile file could set sandbox_mode again;
//   - permissions: user profiles are never selected, and entries under the
//     session's profile name would merge into it;
//   - projects: a trusted project loads its own .codex/config.toml, which can
//     add folders to the profile (tested on codex 0.178.0). The CLI can
//     write that file in any read-write folder;
//   - notify: a command Codex runs outside the profile;
//   - plugins, marketplaces and features.plugins: plugins run outside the
//     profile, so the session turns them off;
//   - agents.<role>.config_file: a role's config layer could set sandbox_mode
//     for the agents Codex spawns.
//
// hasFeatures reports a [features] table, which then gets "plugins = false".
func withoutCodexSandboxSettings(config string) (string, bool, error) {
	statements, err := parseTOMLStatements(config)
	if err != nil {
		return "", false, errCodexConfigConflict
	}
	var kept strings.Builder
	skipping, hasFeatures := false, false
	var table []string
	for _, st := range statements {
		switch st.kind {
		case tomlHeader, tomlArrayHeader:
			isFeatures := slices.Equal(st.path, []string{"features"})
			table, skipping = st.path, codexSandboxKey(st.path) && !isFeatures
			if skipping {
				continue
			}
			if st.kind == tomlHeader && isFeatures && !hasFeatures {
				hasFeatures = true
				kept.WriteString(st.text)
				kept.WriteString(strings.TrimPrefix(codexNoPlugins, "features."))
				continue
			}
		case tomlKeyValue:
			if skipping || codexSandboxKey(slices.Concat(table, st.path)) {
				continue
			}
		default:
			if skipping {
				continue
			}
		}
		kept.WriteString(st.text)
	}
	return kept.String(), hasFeatures, nil
}

func codexSandboxKey(path []string) bool {
	if len(path) == 0 {
		return false
	}
	switch path[0] {
	case "sandbox_mode", "sandbox_workspace_write", "default_permissions", "approval_policy",
		"profile", "permissions", "projects", "notify", "plugins", "marketplaces":
		return true
	case "features":
		// An inline features table cannot take plugins = false; it goes.
		return len(path) == 1 || path[1] == "plugins"
	case "agents":
		return len(path) >= 3 && path[len(path)-1] == "config_file"
	}
	return false
}

// codexOddPath returns the first profile path Codex cannot take as an exact
// path, or "".
func codexOddPath(plan *sandbox.Plan, codexHome string) string {
	return codexOddPathScanned(plan, codexHome, codexProjectConfig(plan))
}

func codexOddPathScanned(plan *sandbox.Plan, codexHome string, scan codexProjectConfigScan) string {
	for _, rule := range codexRulesScanned(plan, codexHome, scan) {
		if !filepath.IsAbs(rule.path) {
			continue
		}
		if strings.ContainsAny(rule.path, codexUnsafeChars) || strings.IndexFunc(rule.path, unicode.IsControl) >= 0 {
			return rule.path
		}
	}
	return ""
}

// codexFolderName shows only the last part of a path, without control characters.
func codexFolderName(path string) string {
	name := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, filepath.Base(path))
	return "‘" + name + "’"
}

type codexRule struct{ path, access string }

var codexAccessRank = map[string]int{"read": 0, "write": 1, "deny": 2}

// codexFilesystemRules maps the plan to profile entries. Codex lets the more
// specific path win and, on one path, deny over write over read (Codex
// permissions docs; nested deny, re-opened file and folder tested on
// 0.178.0). TOML allows one entry per path, so a repeated path keeps the
// strictest access. codexHome, the user's real CODEX_HOME, is fully denied:
// commands have no reason to read it, and the Codex process itself is not
// under the profile.
func codexFilesystemRules(plan *sandbox.Plan, codexHome string) []codexRule {
	return codexRulesScanned(plan, codexHome, codexProjectConfig(plan))
}

// codexRulesScanned is codexFilesystemRules with the project-config scan
// already made, so one Protect scans once.
func codexRulesScanned(plan *sandbox.Plan, codexHome string, scan codexProjectConfigScan) []codexRule {
	var rules []codexRule
	index := map[string]int{}
	add := func(path, access string) {
		if at, seen := index[path]; seen {
			if codexAccessRank[access] > codexAccessRank[rules[at].access] {
				rules[at].access = access
			}
			return
		}
		index[path] = len(rules)
		rules = append(rules, codexRule{path, access})
	}
	add(":minimal", "read")
	for _, dir := range plan.ReadWrite() {
		add(dir, "write")
	}
	for _, dir := range plan.ReadOnly() {
		add(dir, "read")
	}
	for _, dir := range plan.OffInsideAllowed() {
		add(dir, "deny")
	}
	for _, dir := range plan.MandatoryDenies() {
		add(dir, "deny")
	}
	add(codexSharedTmp, "deny")
	if codexHome != "" {
		add(codexHome, "deny")
	}
	// Session folders and the helper binary are re-opened inside the denies
	// as their own, more specific entries.
	for _, exception := range plan.DenyExceptions() {
		access := "read"
		if exception.Access == sandbox.ReadWrite {
			access = "write"
		}
		add(exception.Path, access)
	}
	// A write deny only needs an entry where a grant would let the CLI write;
	// "read" there keeps reads as the grant gave them (the more specific path
	// wins, tested on 0.178.0). Elsewhere an entry would open reads the plan
	// does not give. A symlink entry is denied at its own place too, so the
	// link cannot be pointed elsewhere.
	for _, deny := range slices.Concat(plan.WriteDenyEntries(), scan.denies) {
		if codexAccessAt(rules, deny.Path) != "write" {
			continue
		}
		access := "read"
		// Codex applies a rule on a symlink to its target as well (tested on
		// 0.178.0), so a link entry must not open reads the target lacks.
		if deny.LinkTarget != "" {
			if target := codexAccessAt(rules, deny.LinkTarget); target != "read" && target != "write" {
				access = "deny"
			}
		}
		if at, seen := index[deny.Path]; seen {
			rules[at].access = access
			continue
		}
		add(deny.Path, access)
	}
	return rules
}

// codexProjectConfigScan is what codexProjectConfig found.
type codexProjectConfigScan struct {
	// denies are the entries the profile lists.
	denies []sandbox.OwnedPath
	// truncated: the bounded search stopped at its entry limit.
	truncated bool
	// grantLinks are config-named links (or git targets) that lead to a
	// read-write grant or a folder above one: an entry there would make the
	// grant read-only, so none is listed.
	grantLinks []string
	// oddNames counts entries left out for a character the profile cannot
	// name exactly.
	oddNames int
	// unreadable are git config files whose settings are unknown.
	unreadable []string
}

// codexProjectConfig lists the shared project-config names (§10) as
// concrete paths: Codex's profile takes exact paths only, so besides the
// top-level entries of each read-write folder (Codex itself protects .git
// and .codex there) only what a bounded search finds a few levels down is
// listed, plus where config-named links lead. A path with a character the
// profile cannot name exactly is left out, and so is an entry leading to a
// read-write grant or above (a hostile project's `.vscode -> ..`); both are
// counted for an orange reason. A repository or config folder made deeper
// or later is not covered. It scans the disk: a Protect calls it once.
func codexProjectConfig(plan *sandbox.Plan) codexProjectConfigScan {
	home, _ := os.UserHomeDir()
	found := sandbox.ScanProjectConfig(plan, globalGitConfigs(home))
	scan := codexProjectConfigScan{truncated: found.Truncated, unreadable: found.Unreadable}
	grants := codexGrantPaths(plan)
	for _, entry := range found.Paths {
		both := entry.Path + entry.LinkTarget
		switch {
		case codexHoldsGrant(entry.Path, grants) || entry.LinkTarget != "" && codexHoldsGrant(entry.LinkTarget, grants):
			scan.grantLinks = append(scan.grantLinks, entry.Path)
		case strings.ContainsAny(both, codexUnsafeChars) || strings.IndexFunc(both, unicode.IsControl) >= 0:
			scan.oddNames++
		default:
			scan.denies = append(scan.denies, entry)
		}
	}
	return scan
}

// codexGrantPaths are the read-write folders a "read" entry must never
// cover whole: the grants and the read-write session folder. A link to a
// read-only grant, the MCP folder or the helper binary keeps its entry,
// because that entry only keeps reads as they are.
func codexGrantPaths(plan *sandbox.Plan) []string {
	grants := plan.ReadWrite()
	for _, exception := range plan.DenyExceptions() {
		if exception.Access == sandbox.ReadWrite {
			grants = append(grants, exception.Path)
		}
	}
	return grants
}

// gitConfigReasons is the orange reason for git config files that could
// not be read, "" entries left out; none gives nil.
func gitConfigReasons(unreadable []string) []string {
	if len(unreadable) == 0 {
		return nil
	}
	var names []string
	for _, path := range unreadable {
		names = append(names, codexFolderName(path))
	}
	return []string{msgGitConfigUnread + strings.Join(names, ", ")}
}

// globalGitConfigs are the global git config files of the real home, for
// the process environment and the user's shell environment alike.
func globalGitConfigs(realHome string) []string {
	return sandbox.GlobalGitConfigs(realHome, shellEnvironment())
}

// codexHoldsGrant reports whether path is a grant or a folder above one.
func codexHoldsGrant(path string, grants []string) bool {
	prefix := strings.TrimSuffix(path, "/") + "/"
	for _, grant := range grants {
		if grant != "" && (grant == path || strings.HasPrefix(grant, prefix)) {
			return true
		}
	}
	return false
}

// codexProjectConfigReasons are the orange reasons the scan gives:
// links to granted folders ask first, the others start without asking.
func codexProjectConfigReasons(scan codexProjectConfigScan) (partial, confirm []string) {
	if scan.truncated {
		partial = append(partial, msgCodexWalkLimit)
	}
	if len(scan.unreadable) > 0 {
		partial = append(partial, gitConfigReasons(scan.unreadable)...)
	}
	if scan.oddNames > 0 {
		partial = append(partial, msgCodexSkippedNames+strconv.Itoa(scan.oddNames)+"개")
	}
	if len(scan.grantLinks) > 0 {
		var names []string
		for _, link := range scan.grantLinks {
			if len(names) < 3 {
				names = append(names, codexFolderName(link))
			}
		}
		more := ""
		if len(scan.grantLinks) > len(names) {
			more = " 외 " + strconv.Itoa(len(scan.grantLinks)-len(names)) + "개"
		}
		confirm = append(confirm, msgCodexGrantLink+strings.Join(names, ", ")+more)
	}
	return partial, confirm
}

// codexAccessAt is the access the deepest path entry gives path, or "".
func codexAccessAt(rules []codexRule, path string) string {
	best, depth := "", -1
	for _, rule := range rules {
		if !filepath.IsAbs(rule.path) || (path != rule.path && !strings.HasPrefix(path, strings.TrimSuffix(rule.path, "/")+"/")) {
			continue
		}
		if len(rule.path) > depth {
			best, depth = rule.access, len(rule.path)
		}
	}
	return best
}

func codexProfileTables(plan *sandbox.Plan, codexHome string, untrusted []string, scan codexProjectConfigScan) string {
	var b strings.Builder
	fmt.Fprintf(&b, "\n[permissions.%s.filesystem]\n", codexProfileName)
	for _, rule := range codexRulesScanned(plan, codexHome, scan) {
		fmt.Fprintf(&b, "%s = %s\n", tomlString(rule.path), tomlString(rule.access))
	}
	fmt.Fprintf(&b, "\n[permissions.%s.network]\nenabled = %t\n", codexProfileName, plan.Internet())
	if plan.Internet() {
		// Domain rules apply only while the user's network proxy runs; with
		// internet on they must not block anything.
		fmt.Fprintf(&b, "\n[permissions.%s.network.domains]\n\"*\" = \"allow\"\n", codexProfileName)
	}
	for _, dir := range untrusted {
		fmt.Fprintf(&b, "\n[projects.%s]\ntrust_level = \"untrusted\"\n", tomlString(dir))
	}
	return b.String()
}

// codexUntrustedDirs lists every folder the CLI may start in or treat as a
// project root, with all their parents: Codex looks trust up by project root,
// and an untrusted entry also keeps it from asking to trust the folder. A
// folder inside a git worktree adds the main repository's root too.
func codexUntrustedDirs(plan *sandbox.Plan, cwd ...string) []string {
	var dirs []string
	starts := slices.Concat([]string{plan.StartDir()}, plan.ReadWrite(), plan.ReadOnly(), cwd)
	for _, start := range slices.Clone(starts) {
		if root := gitMainRoot(start); root != "" {
			starts = append(starts, root)
		}
	}
	for _, start := range starts {
		if !filepath.IsAbs(start) {
			continue
		}
		for dir := filepath.Clean(start); ; dir = filepath.Dir(dir) {
			if !slices.Contains(dirs, dir) {
				dirs = append(dirs, dir)
			}
			if dir == filepath.Dir(dir) {
				break
			}
		}
	}
	slices.Sort(dirs)
	return dirs
}

// runsAuthCommand reports a model provider's token command
// (model_providers.<id>.auth.command or gateway_oauth.credential_export),
// written as a key or inside an inline table. It errs toward yes.
func runsAuthCommand(path []string, rawValue string) bool {
	if len(path) < 2 || path[0] != "model_providers" {
		return false
	}
	text := strings.Join(path[2:], ".") + rawValue
	return strings.Contains(text, "command") && (strings.Contains(text, "auth") || strings.Contains(text, "credential_export"))
}

// codexOutsideSandbox lists the orange reasons of §4.5 from the session's
// own CODEX_HOME: the user's MCP servers, hooks and model provider token
// commands run outside the profile. Login needs the token commands, so they
// stay.
func codexOutsideSandbox(userConfig, home string) []string {
	var reasons []string
	var servers, providers []string
	hooks := false
	statements, _ := parseTOMLStatements(userConfig)
	var table []string
	for _, st := range statements {
		var path []string
		switch st.kind {
		case tomlHeader, tomlArrayHeader:
			table, path = st.path, st.path
		case tomlKeyValue:
			path = slices.Concat(table, st.path)
		default:
			continue
		}
		if len(path) >= 2 && path[0] == codexServersKey && path[1] != codexServerName && !slices.Contains(servers, path[1]) {
			servers = append(servers, path[1])
		}
		hooks = hooks || path[0] == "hooks"
		if st.kind == tomlKeyValue && runsAuthCommand(path, st.rawValue) && !slices.Contains(providers, path[1]) {
			providers = append(providers, path[1])
		}
	}
	if len(servers) > 0 {
		reasons = append(reasons, msgCodexOtherMCP+strings.Join(servers, ", "))
	}
	if len(providers) > 0 {
		reasons = append(reasons, msgCodexAuthCommand+strings.Join(providers, ", "))
	}
	if info, err := os.Stat(filepath.Join(home, "hooks.json")); hooks || err == nil && info.Size() > 0 {
		reasons = append(reasons, msgCodexHooks)
	}
	return reasons
}
