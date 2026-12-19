package adapter

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/m-kim77/palinurus/helper/sandbox"
	"golang.org/x/sys/unix"
)

// claudeVerifiedVersions are the Claude Code versions whose session
// settings and fake-model check were tested on a real machine (design
// §8.1). Other versions get the same settings but start orange.
var claudeVerifiedVersions = []string{"2.1.348"}

const (
	// claudeSettingsName is the session settings file Protect writes and
	// checks in the plan's settings folder; the launch passes it with
	// --settings.
	claudeSettingsName = "claude-settings.json"
	// claudeAssistantSettingsName is the same file for an assistant session,
	// where sandboxed commands must not skip the folder's "ask" rule for
	// Bash, so autoAllowBashIfSandboxed is off.
	claudeAssistantSettingsName = "claude-settings-assistant.json"
	// claudeCheckSettingsName is the checked file for the check's own
	// throwaway session id; it is removed after the check.
	claudeCheckSettingsName = "claude-settings-check.json"
	// claudeSessionIDName holds the session id Protect picked; the launch
	// passes it with --session-id, so the record folder the settings
	// re-open is this session's alone.
	claudeSessionIDName = "claude-session-id"
)

const (
	msgClaudeConfigFailed = "Claude Code 폴더 보호 설정을 만들지 못했습니다"
	msgClaudeCheckFailed  = "Claude Code 폴더 보호 검사를 통과하지 못했습니다"
	msgClaudeOddName      = "폴더 이름에 Claude Code 폴더 보호가 처리하지 못하는 글자(* ? [ ] \\ 또는 제어 문자)가 있습니다: "
	msgClaudeStartFolder  = "Claude Code가 시작하는 폴더에 권한이 없는데 그 안에 허용한 폴더가 있어 보호를 적용할 수 없습니다: "
	msgClaudeTempInGrant  = "허용한 폴더 안에 Palinurus 임시 폴더가 있어 Claude Code 폴더 보호를 적용할 수 없습니다"
	msgClaudeNoSources    = "이 Claude Code 버전은 --setting-sources를 지원하지 않아 허용한 폴더의 프로젝트 설정(훅 포함)도 적용됩니다"
	msgClaudeSharedTemp   = "Claude Code 임시 폴더(/tmp/claude-…) 맨 위의 임시 파일은 보호된 세션을 포함한 다른 Claude Code 세션의 셸 명령도 읽고 쓸 수 있고, 모든 Claude Code 세션의 시작 폴더 이름이 보입니다"
	msgClaudeInClaudeTemp = "허용한 폴더나 시작 폴더가 Claude Code 임시 폴더 안에 있어 보호를 적용할 수 없습니다"
	msgClaudeLinkedConfig = "설정 파일이 다른 폴더를 가리킵니다: "
	// msgClaudeLinkToWorking names a write-denied link that leads to a
	// folder holding a working folder and that the user could repoint.
	msgClaudeLinkToWorking = "쓰기를 막아야 하는 링크가 허용한 폴더나 세션 임시 폴더를 가리키고 있어 Claude Code 폴더 보호를 적용할 수 없습니다: "
)

// claudeLinkFolderWritable reports whether the user may change entries in
// dir, so could repoint a link there. A var so tests can stub it.
var claudeLinkFolderWritable = func(dir string) bool {
	return unix.Access(dir, unix.W_OK) == nil
}

// claudeUnsafeChars cannot appear in a settings path: the sandbox lists read
// * ? [ ] as patterns on macOS, permission rules use gitignore patterns
// where a backslash escapes, and the sandbox skips the read block when the
// start folder has a glob character.
const claudeUnsafeChars = "*?[]\\"

// claudeSystemReads are read-only for commands (§4.1), plus /private/var/select
// (where /bin/sh leads) and the three root symlinks: a rule on /tmp, /etc
// or /var opens only the link, which every path through it needs; the
// folders behind them stay closed apart from what is listed here.
var claudeSystemReads = []string{
	"/usr", "/bin", "/sbin", "/System", "/Library", "/opt/homebrew",
	"/private/etc", "/dev", "/private/var/db", "/private/var/select",
	"/tmp", "/etc", "/var",
}

// claudeTempDir is the folder Claude Code gives sandboxed commands as
// TMPDIR and keeps its working-folder record in, whatever TMPDIR it was
// started with (tested on 2.1.348). Without it every command fails.
var claudeTempDir = func() string { return "/private/tmp/claude-" + strconv.Itoa(os.Getuid()) }

// claudeTempShared are the parts of claudeTempDir that belong to other
// Claude Code sessions, including unprotected ones: one -<slug> folder per
// start folder (their task outputs) and s (their scratchpads). Commands may
// neither read nor write them (tested on 2.1.348).
func claudeTempShared(claudeTemp string) []string {
	return []string{claudeTemp + "/-*", claudeTemp + "/s"}
}

// claudeTempOwn are the session's own record folders,
// <claudeTemp>/-<slug>/<session id>, re-opened inside claudeTempShared: a
// command's stdout is a file there, and tools such as cat refuse to write a
// stdout they cannot read (tested on 2.1.348; background output is written
// by Claude Code itself). The slug is the start folder with every
// character but ASCII letters and digits turned into "-", so different
// folders share one (문서 and 사진 both become "--"); the session id keeps
// the folder this session's own. Claude Code may name the slug from the
// composed or the decomposed form of a name (Finder keeps Hangul
// decomposed), so both are opened; the check fails when neither is right.
func claudeTempOwn(claudeTemp, cwd, sessionID string) []string {
	var own []string
	for _, slug := range []string{claudeSlug(cwd, false), claudeSlug(cwd, true)} {
		if path := claudeTemp + "/" + slug + "/" + sessionID; !slices.Contains(own, path) {
			own = append(own, path)
		}
	}
	return own
}

// claudeSessionID returns id in the form Claude Code names folders with, or
// "" when it is not a UUID (a resume by conversation name).
func claudeSessionID(id string) string {
	parsed, err := uuid.Parse(id)
	if err != nil || parsed.String() != id {
		return ""
	}
	return parsed.String()
}

func claudeSlug(path string, composed bool) string {
	var b strings.Builder
	runes := []rune(path)
	for i := 0; i < len(runes); i++ {
		end := i
		if composed {
			// One composed character: a Hangul leading consonant with its
			// vowel and final, or a letter with its combining marks.
			if r := runes[i]; r >= 0x1100 && r <= 0x1112 && end+1 < len(runes) && runes[end+1] >= 0x1161 && runes[end+1] <= 0x1175 {
				end++
				if end+1 < len(runes) && runes[end+1] >= 0x11A8 && runes[end+1] <= 0x11C2 {
					end++
				}
			}
			for end+1 < len(runes) && unicode.Is(unicode.Mn, runes[end+1]) {
				end++
			}
		}
		if r := runes[i]; end == i && r < 0x80 && (unicode.IsLetter(r) || unicode.IsDigit(r)) {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
		i = end
	}
	return b.String()
}

// claudeDeniedCommands are refused before they run. A sandboxed command may
// send Apple Events (osascript returns, open reaches LaunchServices), which
// can make another app act outside the sandbox. The rules match the
// command as written, by name or full path and inside a compound command,
// but not inside a script or sh -c, so they only add depth (tested on
// 2.1.348; openssl and "echo open" still run).
var claudeDeniedCommands = []string{"Bash(osascript:*)", "Bash(open:*)"}

// xcodeDeveloperDir is the selected Xcode outside the system folders, so
// git and python3, which run through xcrun, keep working.
var xcodeDeveloperDir = func() string {
	target, err := os.Readlink("/private/var/db/xcode_select_link")
	if err != nil || !strings.HasPrefix(target, "/Applications/") {
		return ""
	}
	if real, err := filepath.EvalSymlinks(target); err == nil {
		return real
	}
	return ""
}

type claudeSettings struct {
	// AutoMemoryEnabled is always false: auto memory is text a later
	// session in the same slug gets in its system prompt, whatever its
	// rights (tested on 2.1.348).
	AutoMemoryEnabled bool              `json:"autoMemoryEnabled"`
	Permissions       claudePermissions `json:"permissions"`
	Sandbox           claudeSandbox     `json:"sandbox"`
}

type claudePermissions struct {
	Deny []string `json:"deny"`
	// AdditionalDirectories are working folders Claude Code takes from the
	// settings without asking to trust them, unlike --add-dir.
	AdditionalDirectories []string `json:"additionalDirectories"`
	BlockReads            bool     `json:"blockReadsOutsideWorkingDirectories"`
	BlockWrites           bool     `json:"blockWritesOutsideWorkingDirectories"`
}

type claudeSandbox struct {
	Enabled                  bool             `json:"enabled"`
	FailIfUnavailable        bool             `json:"failIfUnavailable"`
	AllowUnsandboxedCommands bool             `json:"allowUnsandboxedCommands"`
	AutoAllowBashIfSandboxed bool             `json:"autoAllowBashIfSandboxed"`
	WeakerNestedSandbox      bool             `json:"enableWeakerNestedSandbox"`
	WeakerNetworkIsolation   bool             `json:"enableWeakerNetworkIsolation"`
	Filesystem               claudeFilesystem `json:"filesystem"`
	Network                  claudeNetwork    `json:"network"`
}

type claudeFilesystem struct {
	Disabled   bool     `json:"disabled"`
	DenyRead   []string `json:"denyRead"`
	AllowRead  []string `json:"allowRead"`
	AllowWrite []string `json:"allowWrite"`
	DenyWrite  []string `json:"denyWrite"`
}

type claudeNetwork struct {
	AllowedDomains      []string `json:"allowedDomains"`
	StrictAllowlist     bool     `json:"strictAllowlist"`
	AllowLocalBinding   bool     `json:"allowLocalBinding"`
	AllowAllUnixSockets bool     `json:"allowAllUnixSockets"`
}

// claudeSettingsError is a plan Claude Code's settings cannot express. Its
// message is safe to show.
type claudeSettingsError struct{ reason string }

func (e *claudeSettingsError) Error() string { return e.reason }

// claudeSettingsEnv is what the settings need besides the plan.
type claudeSettingsEnv struct {
	// cwd is the canonical folder Claude Code starts in.
	cwd string
	// claudeTemp is Claude Code's own temp folder (claudeTempDir).
	claudeTemp string
	// sessionID is the --session-id the CLI runs with; its record folder
	// is re-opened. Without one no record folder is.
	sessionID string
	// extraReads are more read-only folders (the selected Xcode).
	extraReads []string
	// extraWriteDenies are write denies the plan does not carry yet: the
	// targets of linked settings files and a moved config folder.
	extraWriteDenies []string
	// memoryDenies are where Claude Code keeps conversations and auto
	// memory (<config>/projects and a user autoMemoryDirectory). The file
	// tools may not write there, so no session can leave text a later one
	// reads as memory; commands may not either. The rest of the config
	// folder stays open to Claude Code's own plan files.
	memoryDenies []string
}

// claudeAddDirs are the grants next to the start folder, passed with
// --add-dir. The sandbox also lets commands write added folders, so every
// read-only one carries a write deny. Claude Code asks to trust each added
// folder at start (2.1.353), which is right for the user's own folders: their
// skills, commands and agents load. The session temp folder the helper made
// goes in the settings instead (claudeSessionDirs), so it is not asked about.
func claudeAddDirs(plan *sandbox.Plan) []string {
	var dirs []string
	for _, dir := range slices.Concat(plan.ReadWrite(), plan.ReadOnly()) {
		if dir != "" && !slices.Contains(dirs, dir) {
			dirs = append(dirs, dir)
		}
	}
	return dirs
}

// claudeSessionDirs are the working folders the settings name with
// permissions.additionalDirectories: the session temp folder, so the file
// tools can open attachments there. The helper made it empty and private
// for this session; the sandbox already lets commands write it.
func claudeSessionDirs(plan *sandbox.Plan) []string {
	if plan.TempDir() == "" {
		return []string{}
	}
	return []string{plan.TempDir()}
}

// buildClaudeSettings maps the plan to Claude Code's session settings
// (§5.2): its own sandbox for shell commands, allow-listed from "/", and
// permission deny rules so the file tools, which the sandbox does not
// cover, keep the same rights. Tested on 2.1.348:
//   - a deeper allowRead re-opens a denyRead folder, and a deeper denyRead
//     closes an allowRead one, but an allowRead inside a denyRead inside an
//     allowRead stays closed;
//   - denyWrite wins over allowWrite at any depth, so a deny that holds a
//     folder the session writes (the temp parent holding the session temp
//     folder) is denied for reads only; writes there are closed anyway
//     (the temp parent is not one of the sandbox's default write places);
//   - Read and Edit deny rules win in every permission mode and also keep
//     commands that name such a path from running;
//   - with both block*OutsideWorkingDirectories keys the file tools refuse
//     everything outside the start folder and the added folders.
func buildClaudeSettings(plan *sandbox.Plan, env claudeSettingsEnv) (claudeSettings, error) {
	if odd := claudeOddPath(plan, env); odd != "" {
		return claudeSettings{}, &claudeSettingsError{msgClaudeOddName + codexFolderName(odd)}
	}
	var (
		denyRead   = []string{"/"}
		allowRead  []string
		allowWrite []string
		denyWrite  []string
		deny       = append([]string{"Bash(dangerouslyDisableSandbox:true)"}, claudeDeniedCommands...)
	)
	add := func(list *[]string, paths ...string) {
		for _, path := range paths {
			if path != "" && !slices.Contains(*list, path) {
				*list = append(*list, path)
			}
		}
	}
	denyTools := func(path string, tools ...string) {
		for _, tool := range tools {
			add(&deny, tool+"(/"+path+")", tool+"(/"+strings.TrimSuffix(path, "/")+"/**)")
		}
	}

	// Only the session temp folder is re-opened inside the denies. The
	// read-only exceptions other CLIs need (the MCP folder, the helper
	// binary) stay closed: Claude Code starts MCP servers itself, outside
	// its sandbox, and a deeper allowRead does not re-open a path inside a
	// denyRead that is itself inside an allowRead (tested on 2.1.348).
	var exceptions []sandbox.Folder
	for _, exception := range plan.DenyExceptions() {
		if exception.Access == sandbox.ReadWrite {
			exceptions = append(exceptions, exception)
		}
	}

	add(&allowRead, claudeSystemReads...)
	add(&allowRead, env.extraReads...)
	add(&allowRead, plan.ReadWrite()...)
	add(&allowRead, plan.ReadOnly()...)
	add(&allowWrite, plan.ReadWrite()...)
	for _, exception := range exceptions {
		add(&allowRead, exception.Path)
		add(&allowWrite, exception.Path)
	}
	if env.claudeTemp != "" {
		// A deeper deny cannot be re-opened under an allow inside it, so
		// no working folder may sit in Claude Code's temp folder.
		for _, dir := range slices.Concat(plan.ReadWrite(), plan.ReadOnly(), []string{env.cwd}) {
			if dir != "" && (dir == env.claudeTemp || claudeWithin(dir, env.claudeTemp)) {
				return claudeSettings{}, &claudeSettingsError{msgClaudeInClaudeTemp}
			}
		}
		add(&allowRead, env.claudeTemp)
		add(&allowWrite, env.claudeTemp)
		add(&denyRead, claudeTempShared(env.claudeTemp)...)
		add(&denyWrite, claudeTempShared(env.claudeTemp)...)
		if env.cwd != "" && claudeSessionID(env.sessionID) != "" {
			add(&allowRead, claudeTempOwn(env.claudeTemp, env.cwd, env.sessionID)...)
			add(&allowWrite, claudeTempOwn(env.claudeTemp, env.cwd, env.sessionID)...)
		}
	}

	// The start folder is a working folder whatever the plan says: Claude
	// Code lets commands write it and the file tools open it.
	working := slices.Concat(plan.ReadWrite(), plan.ReadOnly(), []string{plan.TempDir()})
	if env.cwd != "" {
		switch claudeAccessAt(plan, env.cwd) {
		case sandbox.ReadWrite:
		case sandbox.ReadOnly:
			add(&denyWrite, env.cwd)
			denyTools(env.cwd, "Edit")
		default:
			for _, dir := range slices.Concat(plan.ReadWrite(), plan.ReadOnly()) {
				if dir != env.cwd && claudeWithin(dir, env.cwd) {
					return claudeSettings{}, &claudeSettingsError{msgClaudeStartFolder + codexFolderName(env.cwd)}
				}
			}
			add(&denyRead, env.cwd)
			add(&denyWrite, env.cwd)
			denyTools(env.cwd, "Read", "Edit")
		}
		working = append(working, env.cwd)
	}

	for _, dir := range plan.ReadOnly() {
		add(&denyWrite, dir)
		denyTools(dir, "Edit")
	}
	for _, dir := range plan.OffInsideAllowed() {
		add(&denyRead, dir)
		add(&denyWrite, dir)
		denyTools(dir, "Read", "Edit")
	}
	for _, dir := range plan.MandatoryDenies() {
		holdsTemp := slices.ContainsFunc(exceptions, func(e sandbox.Folder) bool { return claudeWithin(e.Path, dir) })
		add(&denyRead, dir)
		if !holdsTemp {
			add(&denyWrite, dir)
			denyTools(dir, "Read", "Edit")
			continue
		}
		// The deny holding the session temp folder (the temp parent) cannot
		// carry a write deny or a file-tool rule, which would close the
		// temp folder too. Writes there are closed unless a working folder
		// holds it, and the file tools refuse it unless one does; a grant
		// holding it would also keep the temp folder closed to reads.
		for _, dir2 := range slices.Concat(plan.ReadWrite(), plan.ReadOnly(), []string{env.cwd}) {
			if dir2 != "" && (dir2 == dir || claudeWithin(dir, dir2)) {
				return claudeSettings{}, &claudeSettingsError{msgClaudeTempInGrant}
			}
		}
	}
	// Write denies keep reads as the grants gave them. The file tools only
	// need a rule where a working folder would let them write; elsewhere
	// the outside-working-folder block already refuses.
	for _, path := range env.memoryDenies {
		add(&denyWrite, path)
		denyTools(path, "Edit")
	}
	// Every CLI's project config and the repository itself (§10), at any
	// depth in a read-write folder, also ones made later: a pattern for the
	// sandbox and, because the file tools do not follow it, Edit rules.
	// <root>/**/<name> is the entry itself, <root>/**/<name>/** what is in it.
	for _, root := range plan.ReadWrite() {
		for _, name := range slices.Concat(sandbox.ProjectConfigDirs, sandbox.ProjectConfigFiles) {
			pattern := root + "/**/" + name
			add(&denyWrite, pattern, pattern+"/**")
			denyTools(pattern, "Edit")
		}
	}
	skipLinks, err := claudeLinksHoldingWritable(plan.WriteDenyEntries(), allowWrite)
	if err != nil {
		return claudeSettings{}, err
	}
	writeDenies := slices.Concat(plan.WriteDenies(), env.extraWriteDenies)
	for _, path := range writeDenies {
		if slices.Contains(skipLinks, path) {
			continue
		}
		add(&denyWrite, path)
		for _, dir := range working {
			if dir != "" && (path == dir || claudeWithin(path, dir) || claudeWithin(dir, path)) {
				denyTools(path, "Edit")
				break
			}
		}
	}

	network := claudeNetwork{AllowedDomains: []string{}, StrictAllowlist: true}
	if plan.Internet() {
		network.AllowedDomains = []string{"*"}
	} else {
		// In-process web tools are not behind the sandbox proxy.
		add(&deny, "WebFetch", "WebSearch")
	}
	return claudeSettings{
		Permissions: claudePermissions{Deny: deny, AdditionalDirectories: claudeSessionDirs(plan), BlockReads: true, BlockWrites: true},
		Sandbox: claudeSandbox{
			Enabled:                  true,
			FailIfUnavailable:        true,
			AllowUnsandboxedCommands: false,
			AutoAllowBashIfSandboxed: true,
			Filesystem: claudeFilesystem{
				DenyRead: denyRead, AllowRead: allowRead, AllowWrite: allowWrite, DenyWrite: denyWrite,
			},
			Network: network,
		},
	}, nil
}

// claudeLinksHoldingWritable picks the symlink write denies that settings
// cannot carry. Claude Code resolves a denyWrite path through its links, so
// a link entry denies its whole target: one whose target holds a folder the
// session must write (a grant, the session temp folder) would close that
// folder too. On macOS the helper's temp folder is under /private/var, so a
// PATH entry under /var/run brings the link /var and closes it.
//
// Such a link is left out when the user cannot change entries in its folder
// (/var sits in /, which is root's): the session cannot repoint it either,
// so the deny added nothing. Otherwise it is refused, naming the link.
func claudeLinksHoldingWritable(entries []sandbox.OwnedPath, writable []string) ([]string, error) {
	var skip []string
	for _, entry := range entries {
		if entry.LinkTarget == "" || !slices.ContainsFunc(writable, func(dir string) bool {
			return dir == entry.LinkTarget || claudeWithin(dir, entry.LinkTarget)
		}) {
			continue
		}
		if claudeLinkFolderWritable(filepath.Dir(entry.Path)) {
			return nil, &claudeSettingsError{msgClaudeLinkToWorking + codexFolderName(entry.Path)}
		}
		skip = append(skip, entry.Path)
	}
	return skip, nil
}

// within reports whether child is strictly inside parent.
func claudeWithin(child, parent string) bool {
	return strings.HasPrefix(child, strings.TrimSuffix(parent, "/")+"/")
}

// claudeAccessAt is the right the deepest plan entry holding path gives it:
// the grants, the off folders inside them, the mandatory denies and the
// session temp folder. Outside all of them it is Off.
func claudeAccessAt(plan *sandbox.Plan, path string) sandbox.Access {
	best, depth := sandbox.Off, -1
	consider := func(dir string, access sandbox.Access) {
		if dir != "" && (path == dir || claudeWithin(path, dir)) && len(dir) >= depth {
			best, depth = access, len(dir)
		}
	}
	for _, dir := range plan.ReadWrite() {
		consider(dir, sandbox.ReadWrite)
	}
	for _, dir := range plan.ReadOnly() {
		consider(dir, sandbox.ReadOnly)
	}
	for _, dir := range slices.Concat(plan.OffInsideAllowed(), plan.MandatoryDenies()) {
		consider(dir, sandbox.Off)
	}
	consider(plan.TempDir(), sandbox.ReadWrite)
	return best
}

// claudeOddPath returns the first path the settings cannot name exactly, or "".
func claudeOddPath(plan *sandbox.Plan, env claudeSettingsEnv) string {
	var paths []string
	for _, exception := range plan.DenyExceptions() {
		paths = append(paths, exception.Path)
	}
	paths = slices.Concat(paths, plan.ReadWrite(), plan.ReadOnly(), plan.OffInsideAllowed(), plan.MandatoryDenies(),
		plan.WriteDenies(), env.extraWriteDenies, env.extraReads, env.memoryDenies, []string{env.cwd, env.claudeTemp})
	for _, path := range paths {
		if strings.ContainsAny(path, claudeUnsafeChars) || strings.IndexFunc(path, unicode.IsControl) >= 0 {
			return path
		}
	}
	return ""
}

func marshalClaudeSettings(settings claudeSettings) ([]byte, error) {
	data, err := json.MarshalIndent(settings, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(data, '\n'), nil
}

// Protect writes the session's Claude Code settings into the plan's
// settings folder, reads the user's own Claude settings for what would
// widen or defeat them, and checks the sandbox against a fake model (§7
// steps 3 and 4). The launch reuses the checked file. workDir is the folder
// the CLI starts in.
func (c Claude) Protect(plan *sandbox.Plan, workDir string) sandbox.Support {
	det, err := c.Detect()
	if err != nil || !det.Installed {
		log.Printf("claude protection: claude not found: %v", err)
		return sandbox.Support{Failure: msgClaudeCheckFailed}
	}
	if plan.ConfigDir() == "" {
		return sandbox.Support{Failure: msgClaudeConfigFailed}
	}
	cwd, err := claudeStartDir(plan, workDir)
	if err != nil {
		log.Printf("claude protection: start folder: %v", err)
		return sandbox.Support{Failure: msgClaudeConfigFailed}
	}
	configDir := c.claudeConfigDir()
	linked, linkedNames := claudeSettingsTargets(configDir, c.userHome())
	var extraDenies []string
	// Linked settings targets, and what the name patterns cannot say: the
	// git folders a worktree's .git file leads to and core.hooksPath targets.
	configScan := sandbox.ScanProjectConfig(plan, globalGitConfigs(c.userHome()))
	for _, target := range slices.Concat(linked, configScan.Targets) {
		if !slices.Contains(plan.WriteDenies(), target) && !slices.Contains(extraDenies, target) {
			extraDenies = append(extraDenies, target)
		}
	}
	sources := loadClaudeSettingsSources(configDir)
	env := claudeSettingsEnv{cwd: cwd, claudeTemp: claudeTempDir(), extraWriteDenies: extraDenies,
		sessionID: uuid.NewString(), memoryDenies: claudeMemoryDenies(configDir, c.userHome(), sources)}
	if xcode := xcodeDeveloperDir(); xcode != "" {
		env.extraReads = []string{xcode}
	}
	// The session's settings, and the same settings for the check's own
	// throwaway session id, so the check never touches the session's
	// record folder.
	checkEnv := env
	checkEnv.sessionID = uuid.NewString()
	checkSettings := filepath.Join(plan.ConfigDir(), claudeCheckSettingsName)
	defer os.Remove(checkSettings)
	for _, file := range []struct {
		env  claudeSettingsEnv
		path string
	}{{env, filepath.Join(plan.ConfigDir(), claudeSettingsName)}, {checkEnv, checkSettings}} {
		settings, err := buildClaudeSettings(plan, file.env)
		var unsupported *claudeSettingsError
		if errors.As(err, &unsupported) {
			return sandbox.Support{Failure: unsupported.reason}
		}
		if err != nil {
			log.Printf("claude protection: %v", err)
			return sandbox.Support{Failure: msgClaudeConfigFailed}
		}
		data, err := marshalClaudeSettings(settings)
		if err == nil {
			err = os.WriteFile(file.path, data, 0o600)
		}
		if err != nil {
			log.Printf("claude protection: %v", err)
			return sandbox.Support{Failure: msgClaudeConfigFailed}
		}
	}
	if err := os.WriteFile(filepath.Join(plan.ConfigDir(), claudeSessionIDName), []byte(env.sessionID+"\n"), 0o600); err != nil {
		log.Printf("claude protection: %v", err)
		return sandbox.Support{Failure: msgClaudeConfigFailed}
	}

	findings := claudeUserFindings(sources, plan.Internet())
	if len(findings.red) > 0 {
		return sandbox.Support{Failure: findings.red[0]}
	}
	cliEnv, searchPath, err := cliEnvironment(det.Path, c.knownDirs(), ClaudeName, shellEnvironment())
	if err != nil {
		log.Printf("claude protection: %v", err)
		return sandbox.Support{Failure: msgClaudeCheckFailed}
	}
	err = runClaudeCheck(det.Path, plan, cwd, cliEnv, c.userHome(), checkSettings, checkEnv.sessionID)
	removeClaudeRecords(claudeTempDir(), cwd, checkEnv.sessionID)
	if err != nil {
		log.Printf("claude protection check failed (claude %s): %v", det.Version, err)
		return sandbox.Support{Failure: msgClaudeCheckFailed}
	}
	partial := append([]string{msgClaudeSharedTemp}, findings.partial...)
	confirm := findings.confirm
	if !helpOffers(det.Path, "--setting-sources", cliEnv, searchPath) {
		// A granted folder's project and local settings then load, hooks
		// included.
		confirm = append(confirm, msgClaudeNoSources)
	}
	if len(linkedNames) > 0 {
		partial = append(partial, msgClaudeLinkedConfig+strings.Join(linkedNames, ", "))
	}
	partial = append(partial, gitConfigReasons(configScan.Unreadable)...)
	return sandbox.Support{
		Applied:         true,
		VersionVerified: slices.Contains(claudeVerifiedVersions, det.Version),
		Partial:         partial,
		Confirm:         confirm,
	}
}

// removeClaudeRecords removes a session id's record folders in Claude
// Code's temp folder, and its slug folder when nothing else is left there.
func removeClaudeRecords(claudeTemp, cwd, sessionID string) {
	for _, own := range claudeTempOwn(claudeTemp, cwd, sessionID) {
		_ = os.RemoveAll(own)
		_ = os.Remove(filepath.Dir(own))
	}
}

// claudeMemoryDenies are the folders the session may not write for
// memory: <configDir>/projects and every autoMemoryDirectory the user's or
// the organization's settings name, by the path given and by the canonical
// one when they differ.
func claudeMemoryDenies(configDir, home string, sources []claudeSettingsSource) []string {
	dirs := []string{filepath.Join(configDir, "projects")}
	for _, source := range sources {
		if dir := claudeMemoryDirectory(source, home); dir != "" {
			dirs = append(dirs, dir)
		}
	}
	var out []string
	for _, dir := range dirs {
		for _, path := range []string{filepath.Clean(dir), canonicalOrClean(dir)} {
			if !slices.Contains(out, path) {
				out = append(out, path)
			}
		}
	}
	return out
}

func canonicalOrClean(path string) string {
	if canonical, err := sandbox.CanonicalPath(path); err == nil {
		return canonical
	}
	return filepath.Clean(path)
}

// claudeStartDir is the canonical folder Claude Code starts in: workDir,
// or the plan's start folder when the caller has none.
func claudeStartDir(plan *sandbox.Plan, workDir string) (string, error) {
	if workDir == "" {
		return plan.StartDir(), nil
	}
	if !filepath.IsAbs(workDir) {
		return "", fmt.Errorf("start folder is not absolute")
	}
	return sandbox.CanonicalPath(workDir)
}

func (c Claude) userHome() string {
	if c.Home != "" {
		return c.Home
	}
	home, _ := os.UserHomeDir()
	return home
}

// claudeConfigDir is the Claude Code folder the launch uses: the account's
// (ConfigDir) when set, else the helper's own CLAUDE_CONFIG_DIR, else
// ~/.claude. The login shell's CLAUDE_CONFIG_DIR is not passed to the CLI
// (cliEnvironment forwards only a fixed list of keys), so it is not read
// here either; movedConfigDirs still protects it from other CLIs.
func (c Claude) claudeConfigDir() string {
	if filepath.IsAbs(c.ConfigDir) {
		return filepath.Clean(c.ConfigDir)
	}
	if dir := os.Getenv("CLAUDE_CONFIG_DIR"); filepath.IsAbs(dir) && c.Home == "" {
		return dir
	}
	return filepath.Join(c.userHome(), ".claude")
}

// claudeSettingsTargets returns the canonical write denies for the user's
// settings files that are symlinks out of the Claude folder, and the names
// of those files. A moved config folder (CLAUDE_CONFIG_DIR) is returned as
// well: the plan's list only knows ~/.claude.
func claudeSettingsTargets(configDir, home string) ([]string, []string) {
	files := []string{filepath.Join(configDir, "settings.json"), filepath.Join(home, ".claude.json")}
	if configDir != filepath.Join(home, ".claude") {
		files = append(files, filepath.Join(configDir, ".claude.json"))
	}
	owned, names := sandbox.ConfigFileTargets(configDir, files)
	var paths []string
	if configDir != filepath.Join(home, ".claude") {
		if canonical, err := sandbox.CanonicalPath(configDir); err == nil {
			paths = append(paths, canonical)
		}
	}
	for _, path := range owned {
		paths = append(paths, path.Path)
	}
	return paths, names
}

// claudeLaunch is how a protected session starts: the settings file and
// the session arguments.
type claudeLaunch struct {
	settings string
	args     []string
}

// claudeProtectedLaunch returns the settings file Protect checked and the
// arguments that make the CLI's record folder the one it re-opens. Every
// conversation runs under the id Protect picked: a new one with
// --session-id, an earlier one (resume) as a fork with --fork-session
// --session-id (tested on 2.1.348), so a protected session never shares a
// record folder with another running session. --continue is never used:
// it picks the newest conversation of the start folder's slug, which other
// folders can share; the caller finds the conversation to continue
// (claudeLatestConversation) and passes it as resume, or starts anew.
//
// An assistant session gets a copy that keeps the folder's Bash "ask"
// rule; it differs from the checked file only in that approval shortcut.
func claudeProtectedLaunch(plan *sandbox.Plan, mode, resume string) (claudeLaunch, error) {
	checked := filepath.Join(plan.ConfigDir(), claudeSettingsName)
	data, err := os.ReadFile(checked)
	if err != nil {
		return claudeLaunch{}, fmt.Errorf("protected session has no checked Claude settings: %w", err)
	}
	raw, err := os.ReadFile(filepath.Join(plan.ConfigDir(), claudeSessionIDName))
	picked := claudeSessionID(strings.TrimSpace(string(raw)))
	if err != nil || picked == "" {
		return claudeLaunch{}, errors.New("protected session has no Claude session id")
	}
	launch := claudeLaunch{settings: checked, args: []string{"--session-id", picked}}
	if resume != "" {
		launch.args = []string{"--resume", resume, "--fork-session", "--session-id", picked}
	}
	if mode != "assistant" {
		return launch, nil
	}
	var settings claudeSettings
	if err := json.Unmarshal(data, &settings); err != nil {
		return claudeLaunch{}, err
	}
	settings.Sandbox.AutoAllowBashIfSandboxed = false
	if data, err = marshalClaudeSettings(settings); err != nil {
		return claudeLaunch{}, err
	}
	launch.settings = filepath.Join(plan.ConfigDir(), claudeAssistantSettingsName)
	if err := os.WriteFile(launch.settings, data, 0o600); err != nil {
		return claudeLaunch{}, err
	}
	return launch, nil
}

// Limits for claudeLatestConversation: transcripts can be large, so only
// the newest files and the first lines of each are read.
const (
	claudeTranscriptsRead = 50
	claudeTranscriptLines = 20
	claudeTranscriptLine  = 64 << 10
)

// claudeLatestConversation returns the id of the newest conversation that
// was started in cwd, from <configDir>/projects/<slug>/<id>.jsonl, or "".
// Several folders can share a slug, so a transcript counts only when the
// cwd it records is the same folder: both are named by their canonical
// path, which also makes composed and decomposed names (NFC, NFD) equal.
func claudeLatestConversation(configDir, cwd string) string {
	want, err := sandbox.CanonicalPath(cwd)
	if err != nil {
		return ""
	}
	type transcript struct {
		path, id string
		mod      time.Time
	}
	var found []transcript
	for _, slug := range []string{claudeSlug(cwd, false), claudeSlug(cwd, true)} {
		dir := filepath.Join(configDir, "projects", slug)
		entries, _ := os.ReadDir(dir)
		for _, entry := range entries {
			id := claudeSessionID(strings.TrimSuffix(entry.Name(), ".jsonl"))
			if !strings.HasSuffix(entry.Name(), ".jsonl") || id == "" || !entry.Type().IsRegular() {
				continue
			}
			info, err := entry.Info()
			path := filepath.Join(dir, entry.Name())
			if err == nil && !slices.ContainsFunc(found, func(t transcript) bool { return t.path == path }) {
				found = append(found, transcript{path, id, info.ModTime()})
			}
		}
	}
	slices.SortFunc(found, func(a, b transcript) int { return b.mod.Compare(a.mod) })
	for _, t := range found[:min(len(found), claudeTranscriptsRead)] {
		recorded := claudeTranscriptCwd(t.path)
		if recorded == "" || !filepath.IsAbs(recorded) {
			continue
		}
		if canonical, err := sandbox.CanonicalPath(recorded); err == nil && canonical == want {
			return t.id
		}
	}
	return ""
}

// claudeTranscriptCwd is the first "cwd" recorded in the transcript's first
// lines, or "".
func claudeTranscriptCwd(path string) string {
	file, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer file.Close()
	reader := bufio.NewReaderSize(file, claudeTranscriptLine)
	for range claudeTranscriptLines {
		line, err := reader.ReadSlice('\n')
		if errors.Is(err, bufio.ErrBufferFull) {
			// A line longer than the limit: skip the rest of it.
			for errors.Is(err, bufio.ErrBufferFull) {
				_, err = reader.ReadSlice('\n')
			}
			continue
		}
		var entry struct {
			Cwd string `json:"cwd"`
		}
		if json.Unmarshal(line, &entry) == nil && entry.Cwd != "" {
			return entry.Cwd
		}
		if err != nil {
			return ""
		}
	}
	return ""
}
