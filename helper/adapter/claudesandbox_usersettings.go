package adapter

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"
)

// Where an organization puts Claude Code's managed settings on macOS. Vars
// so tests can point them elsewhere.
var (
	claudeManagedDir    = "/Library/Application Support/ClaudeCode"
	claudeManagedPlists = func() []string {
		plists := []string{"/Library/Managed Preferences/com.anthropic.claudecode.plist"}
		if user := os.Getenv("USER"); user != "" && !strings.ContainsRune(user, '/') {
			plists = append(plists, filepath.Join("/Library/Managed Preferences", user, "com.anthropic.claudecode.plist"))
		}
		return plists
	}
)

// claudeSettingsSource is one settings file the launched Claude Code reads
// besides the session's own: the user's settings and the managed ones. A
// protected developer session leaves project and local settings out
// (--setting-sources user); an assistant folder's are checked by the
// workspace template before start.
type claudeSettingsSource struct {
	name    string
	managed bool
	data    map[string]any
	err     error
}

const (
	claudeSrcUser    = "사용자 설정"
	claudeSrcManaged = "조직 관리 설정"

	msgClaudeUnreadable     = "Claude Code 설정을 읽지 못해 보호 범위를 넓히는지 확인할 수 없습니다: "
	msgClaudeManagedOff     = "조직 관리 설정 때문에 Claude Code 폴더 보호를 적용할 수 없습니다: "
	msgClaudeAddDirs        = "%s이 Claude Code의 작업 폴더를 넓힙니다(additionalDirectories): "
	msgClaudeFSWiden        = "%s이 셸 명령이 읽고 쓰는 범위를 넓힙니다(sandbox.filesystem): "
	msgClaudeEditAllow      = "%s의 편집 허용 규칙이 셸 명령의 쓰기 범위를 넓힙니다: "
	msgClaudeExcluded       = "%s의 다음 명령은 폴더 보호 밖에서 실행됩니다(excludedCommands): "
	msgClaudeDomains        = "%s이 인터넷 사용을 엽니다: "
	msgClaudeProxy          = "%s의 프록시로 셸 명령의 인터넷 연결이 폴더 보호의 주소 검사를 거치지 않습니다: "
	msgClaudeEnv            = "%s의 환경 변수(env)는 Claude Code와 폴더 보호 밖에서 도는 명령의 실행 방식을 바꿀 수 있습니다: "
	msgClaudeServices       = "%s이 샌드박스 밖 서비스 연결을 엽니다: "
	msgClaudeHooks          = "%s의 훅(hooks)은 폴더 보호 밖에서 실행됩니다: "
	msgClaudeCommands       = "%s의 다음 명령은 폴더 보호 밖에서 실행됩니다: "
	msgClaudePlugins        = "%s의 플러그인은 폴더 보호 밖에서 훅이나 MCP 서버를 실행할 수 있습니다: "
	msgClaudeAuthCommand    = "%s의 인증 명령은 폴더 보호 밖에서 실행됩니다: "
	msgClaudeMemoryDir      = "%s이 자동 메모리 폴더를 옮겼습니다(autoMemoryDirectory). 이 세션은 그곳에 쓸 수 없습니다: "
	msgClaudeManagedMCP     = "조직 관리 MCP 서버는 폴더 보호 밖에서 실행됩니다"
	msgClaudeManagedDomains = "조직 관리 설정이 허용한 주소만 인터넷에 연결할 수 있습니다"
	claudeNamesShown        = 5
	claudePlistTimeout      = 5 * time.Second
	claudeManagedMCPName    = "managed-mcp.json"
	claudeManagedFileName   = "managed-settings.json"
)

// loadClaudeSettingsSources reads the user's settings.json and every managed
// source: managed-settings.json, managed-settings.d/*.json and the MDM
// plists. A file that is missing is skipped; one that exists but cannot be
// read or parsed is kept with its error.
func loadClaudeSettingsSources(configDir string) []claudeSettingsSource {
	var sources []claudeSettingsSource
	if source, ok := readClaudeSettingsFile(filepath.Join(configDir, "settings.json"), claudeSrcUser, false); ok {
		sources = append(sources, source)
	}
	if source, ok := readClaudeSettingsFile(filepath.Join(claudeManagedDir, claudeManagedFileName), claudeSrcManaged, true); ok {
		sources = append(sources, source)
	}
	dropIns, err := os.ReadDir(filepath.Join(claudeManagedDir, "managed-settings.d"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		sources = append(sources, claudeSettingsSource{name: "managed-settings.d", managed: true, err: err})
	}
	for _, entry := range dropIns {
		if name := entry.Name(); strings.HasSuffix(name, ".json") && !strings.HasPrefix(name, ".") {
			if source, ok := readClaudeSettingsFile(filepath.Join(claudeManagedDir, "managed-settings.d", name), claudeSrcManaged, true); ok {
				sources = append(sources, source)
			}
		}
	}
	for _, plist := range claudeManagedPlists() {
		if _, err := os.Stat(plist); errors.Is(err, os.ErrNotExist) {
			continue
		}
		source := claudeSettingsSource{name: claudeSrcManaged, managed: true}
		source.data, source.err = claudeReadPlist(plist)
		if source.err != nil {
			source.name = filepath.Base(plist)
		}
		sources = append(sources, source)
	}
	return sources
}

func readClaudeSettingsFile(path, name string, managed bool) (claudeSettingsSource, bool) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return claudeSettingsSource{}, false
	}
	source := claudeSettingsSource{name: name, managed: managed, err: err}
	if err == nil {
		source.err = json.Unmarshal(raw, &source.data)
		if source.err == nil && source.data == nil {
			source.err = errors.New("not a JSON object")
		}
	}
	if source.err != nil {
		source.name = filepath.Base(path)
	}
	return source, true
}

func claudeReadPlist(path string) (map[string]any, error) {
	ctx, cancel := context.WithTimeout(context.Background(), claudePlistTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/bin/plutil", "-convert", "json", "-o", "-", path).Output()
	if err != nil {
		return nil, err
	}
	var data map[string]any
	if err := json.Unmarshal(out, &data); err != nil || data == nil {
		return nil, errors.New("plist is not a settings object")
	}
	return data, nil
}

type claudeFindings struct {
	// red defeats the session settings; the CLI does not start.
	red []string
	// confirm widens what the session may reach or runs outside the
	// sandbox; the user agrees before start (§10).
	confirm []string
	// partial runs outside the sandbox but is needed to sign in.
	partial []string
}

// claudeUserFindings maps the user's and the organization's settings to the
// protection status. Arrays merge across sources, so a list key the session
// cannot take back widens it; a single value the session also sets is
// overridden by --settings unless it comes from managed settings (tested on
// 2.1.348: a user sandbox.enabled false and sandbox.filesystem.disabled true
// lose to the session's values). Keys that cannot widen the session are
// ignored: block*OutsideWorkingDirectories (a true anywhere wins),
// allowUnsandboxedCommands (the session's false wins, and its deny rule
// refuses dangerouslyDisableSandbox even where an organization allows it),
// defaultMode (deny rules hold in every mode, and strictAllowlist keeps an
// unlisted host closed), and permission allow rules other than Edit and
// WebFetch (they cannot pass the sandbox or the outside-folder blocks).
func claudeUserFindings(sources []claudeSettingsSource, internet bool) claudeFindings {
	var f claudeFindings
	hooksOff := false
	managedHooksOnly := false
	for _, s := range sources {
		if s.err == nil && claudeTrue(claudeLookup(s.data, "disableAllHooks")) {
			hooksOff = true
		}
		if s.err == nil && s.managed && claudeTrue(claudeLookup(s.data, "allowManagedHooksOnly")) {
			managedHooksOnly = true
		}
	}
	var unreadable []string
	for _, s := range sources {
		if s.err != nil {
			unreadable = append(unreadable, s.name)
			continue
		}
		d := s.data
		if s.managed {
			if enabled, ok := claudeLookup(d, "sandbox.enabled").(bool); ok && !enabled {
				f.red = append(f.red, msgClaudeManagedOff+"sandbox.enabled")
			}
			for _, key := range []string{"sandbox.filesystem.disabled", "permissions.allowManagedPermissionRulesOnly",
				"sandbox.filesystem.allowManagedReadPathsOnly"} {
				if claudeTrue(claudeLookup(d, key)) {
					f.red = append(f.red, msgClaudeManagedOff+key)
				}
			}
			var services []string
			for _, key := range []string{"sandbox.network.allowAllUnixSockets", "sandbox.network.allowLocalBinding",
				"sandbox.allowAppleEvents",
				"sandbox.enableWeakerNetworkIsolation", "sandbox.enableWeakerNestedSandbox"} {
				if claudeTrue(claudeLookup(d, key)) {
					services = append(services, key)
				}
			}
			if len(services) > 0 {
				f.confirm = append(f.confirm, fmt.Sprintf(msgClaudeServices, s.name)+strings.Join(services, ", "))
			}
			if internet && claudeTrue(claudeLookup(d, "sandbox.network.allowManagedDomainsOnly")) {
				f.partial = append(f.partial, msgClaudeManagedDomains)
			}
		}
		if dirs := claudeStrings(d, "permissions.additionalDirectories"); len(dirs) > 0 {
			f.confirm = append(f.confirm, fmt.Sprintf(msgClaudeAddDirs, s.name)+claudePathNames(dirs))
		}
		if paths := slices.Concat(claudeStrings(d, "sandbox.filesystem.allowWrite"), claudeStrings(d, "sandbox.filesystem.allowRead")); len(paths) > 0 {
			f.confirm = append(f.confirm, fmt.Sprintf(msgClaudeFSWiden, s.name)+claudePathNames(paths))
		}
		var edits, domains []string
		for _, rule := range claudeStrings(d, "permissions.allow") {
			tool, arg, _ := strings.Cut(rule, "(")
			switch strings.TrimSpace(tool) {
			case "Edit", "Write", "MultiEdit", "NotebookEdit":
				edits = append(edits, rule)
			case "WebFetch":
				if strings.HasPrefix(arg, "domain:") {
					domains = append(domains, strings.TrimSuffix(strings.TrimPrefix(arg, "domain:"), ")"))
				}
			}
		}
		if len(edits) > 0 {
			f.confirm = append(f.confirm, fmt.Sprintf(msgClaudeEditAllow, s.name)+claudeNames(edits))
		}
		if cmds := claudeStrings(d, "sandbox.excludedCommands"); len(cmds) > 0 {
			f.confirm = append(f.confirm, fmt.Sprintf(msgClaudeExcluded, s.name)+claudeNames(cmds))
		}
		// A proxy port of the user's own takes over filtering from Claude
		// Code's proxy, so the session's domain rule no longer applies.
		var proxies []string
		for _, key := range []string{"httpProxyPort", "socksProxyPort"} {
			if port := claudeLookup(d, "sandbox.network."+key); port != nil {
				proxies = append(proxies, fmt.Sprintf("%s %v", key, port))
			}
		}
		if !internet {
			domains = append(claudeStrings(d, "sandbox.network.allowedDomains"), domains...)
			if domains = append(domains, proxies...); len(domains) > 0 {
				f.confirm = append(f.confirm, fmt.Sprintf(msgClaudeDomains, s.name)+claudeNames(domains))
			}
		} else if len(proxies) > 0 {
			f.confirm = append(f.confirm, fmt.Sprintf(msgClaudeProxy, s.name)+claudeNames(proxies))
		}
		// Names only: values can hold secrets. Variables such as
		// CLAUDE_CODE_SHELL_PREFIX, SHELL, NODE_OPTIONS or *_HELPER run or
		// change code outside the sandbox (the shell prefix wraps MCP
		// servers), and others move settings (CLAUDE_CODE_MANAGED_SETTINGS_PATH),
		// so every key asks first, as the workspace template refuses env.
		if env, ok := d["env"].(map[string]any); ok && len(env) > 0 {
			keys := make([]string, 0, len(env))
			for key := range env {
				keys = append(keys, key)
			}
			sort.Strings(keys)
			f.confirm = append(f.confirm, fmt.Sprintf(msgClaudeEnv, s.name)+claudeNames(keys))
		}
		services := slices.Concat(claudeStrings(d, "sandbox.network.allowUnixSockets"), claudeStrings(d, "sandbox.network.allowMachLookup"))
		if !s.managed && claudeTrue(claudeLookup(d, "sandbox.allowAppleEvents")) {
			// User or managed scope only: the session's settings cannot
			// turn it back off.
			services = append(services, "sandbox.allowAppleEvents")
		}
		if len(services) > 0 {
			f.confirm = append(f.confirm, fmt.Sprintf(msgClaudeServices, s.name)+claudeNames(services))
		}
		runs := !hooksOff && (s.managed || !managedHooksOnly)
		if hooks, ok := d["hooks"].(map[string]any); ok && runs {
			var events []string
			for event, matchers := range hooks {
				if list, ok := matchers.([]any); ok && len(list) > 0 {
					events = append(events, event)
				}
			}
			if len(events) > 0 {
				sort.Strings(events)
				f.confirm = append(f.confirm, fmt.Sprintf(msgClaudeHooks, s.name)+claudeNames(events))
			}
		}
		var commands []string
		for _, key := range []string{"statusLine", "fileSuggestion", "subagentStatusLine"} {
			if d[key] != nil && runs {
				commands = append(commands, key)
			}
		}
		if len(commands) > 0 {
			f.confirm = append(f.confirm, fmt.Sprintf(msgClaudeCommands, s.name)+strings.Join(commands, ", "))
		}
		if plugins, ok := d["enabledPlugins"].(map[string]any); ok {
			var enabled []string
			for name, on := range plugins {
				if claudeTrue(on) {
					enabled = append(enabled, name)
				}
			}
			if len(enabled) > 0 {
				sort.Strings(enabled)
				f.confirm = append(f.confirm, fmt.Sprintf(msgClaudePlugins, s.name)+claudeNames(enabled))
			}
		}
		if dir, ok := d["autoMemoryDirectory"].(string); ok && strings.TrimSpace(dir) != "" {
			f.partial = append(f.partial, fmt.Sprintf(msgClaudeMemoryDir, s.name)+claudePathNames([]string{dir}))
		}
		var auth []string
		for _, key := range []string{"apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh",
			"otelHeadersHelper", "customHeadersHelper"} {
			if d[key] != nil {
				auth = append(auth, key)
			}
		}
		if len(auth) > 0 {
			f.partial = append(f.partial, fmt.Sprintf(msgClaudeAuthCommand, s.name)+strings.Join(auth, ", "))
		}
	}
	if len(unreadable) > 0 {
		f.confirm = append(f.confirm, msgClaudeUnreadable+claudeNames(unreadable))
	}
	if _, err := os.Stat(filepath.Join(claudeManagedDir, claudeManagedMCPName)); err == nil {
		f.partial = append(f.partial, msgClaudeManagedMCP)
	}
	return f
}

// lookup follows a dotted key through nested objects.
func claudeLookup(data map[string]any, key string) any {
	var current any = data
	for _, part := range strings.Split(key, ".") {
		object, ok := current.(map[string]any)
		if !ok {
			return nil
		}
		current = object[part]
	}
	return current
}

func claudeTrue(v any) bool {
	b, ok := v.(bool)
	return ok && b
}

func claudeStrings(data map[string]any, key string) []string {
	list, _ := claudeLookup(data, key).([]any)
	var out []string
	for _, item := range list {
		if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
			out = append(out, s)
		}
	}
	return out
}

// names joins up to claudeNamesShown entries, without control characters.
func claudeNames(list []string) string {
	shown := make([]string, 0, min(len(list), claudeNamesShown))
	for _, item := range list[:min(len(list), claudeNamesShown)] {
		shown = append(shown, strings.Map(func(r rune) rune {
			if r < 0x20 || r == 0x7f {
				return -1
			}
			return r
		}, item))
	}
	text := strings.Join(shown, ", ")
	if more := len(list) - len(shown); more > 0 {
		text += fmt.Sprintf(" 외 %d개", more)
	}
	return text
}

// pathNames shows only the last part of each path.
func claudePathNames(paths []string) string {
	shown := make([]string, 0, len(paths))
	for _, path := range paths {
		shown = append(shown, codexFolderName(strings.TrimSuffix(path, "/")))
	}
	return claudeNames(shown)
}

// claudeMemoryDirectory is the source's autoMemoryDirectory as an absolute
// path ("~/" is the home folder), or "".
func claudeMemoryDirectory(source claudeSettingsSource, home string) string {
	if source.err != nil {
		return ""
	}
	dir, _ := source.data["autoMemoryDirectory"].(string)
	dir = strings.TrimSpace(dir)
	if rest, ok := strings.CutPrefix(dir, "~/"); ok && filepath.IsAbs(home) {
		dir = filepath.Join(home, rest)
	}
	if !filepath.IsAbs(dir) {
		return ""
	}
	return filepath.Clean(dir)
}
