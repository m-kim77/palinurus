package adapter

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

const (
	claudeTestTemp = "/private/tmp/claude-501"
	claudeTestID   = "0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a"
)

func claudeSamplePlan(internet bool) *sandbox.Plan {
	return sandbox.Build([]sandbox.Folder{
		{Path: "/Users/me/storefront", Access: sandbox.ReadWrite},
		{Path: "/Users/me/storefront/주문 내역", Access: sandbox.Off},
		{Path: "/Users/me/상품 사진", Access: sandbox.ReadOnly},
		{Path: "/Users/me/개인", Access: sandbox.Off},
	}, internet, sandbox.SessionDirs{
		Root: "/var/T/pal-s-1-abcdef", Temp: "/var/T/pal-s-1-abcdef/t",
		Config: "/var/T/pal-s-1-abcdef/c", MCP: "/var/T/pal-s-1-abcdef/m",
	}, sandbox.Denies{
		Full: []string{
			"/Users/me/Library/Application Support/Palinurus",
			"/Users/me/Library/Application Support/Google/Chrome/NativeMessagingHosts",
			"/var/T", "/var/T/palinurus-helper-1-x", "/var/T/pal-s-1-abcdef/c",
		},
		Write: []sandbox.OwnedPath{
			{Path: "/Users/me/Library/Application Support/Palinurus/bin"},
			{Path: "/Users/me/.zshrc"},
			{Path: "/Users/me/.claude", Owner: sandbox.OwnerClaude},
			{Path: "/Users/me/storefront/node_modules/.bin/claude"},
			{Path: "/opt/homebrew/bin"},
		},
		HelperExe: "/Users/me/Library/Application Support/Palinurus/bin/palinurus-helper",
	})
}

func claudeSampleSettings(t *testing.T, plan *sandbox.Plan, cwd string) claudeSettings {
	t.Helper()
	settings, err := buildClaudeSettings(plan, claudeSettingsEnv{cwd: cwd, claudeTemp: claudeTestTemp, sessionID: claudeTestID})
	if err != nil {
		t.Fatal(err)
	}
	return settings
}

func TestClaudeSettingsMapEveryPlanGroup(t *testing.T) {
	settings := claudeSampleSettings(t, claudeSamplePlan(false), "/Users/me/storefront")
	fs := settings.Sandbox.Filesystem
	has := func(name string, list []string, want ...string) {
		t.Helper()
		for _, w := range want {
			if !slices.Contains(list, w) {
				t.Errorf("%s lacks %q: %q", name, w, list)
			}
		}
	}
	lacks := func(name string, list []string, unwanted ...string) {
		t.Helper()
		for _, u := range unwanted {
			if slices.Contains(list, u) {
				t.Errorf("%s has %q: %q", name, u, list)
			}
		}
	}
	if fs.DenyRead[0] != "/" {
		t.Errorf("reads must start closed at /: %q", fs.DenyRead)
	}
	has("allowRead", fs.AllowRead, "/usr", "/System", "/private/etc", "/tmp", "/etc", "/var", "/private/var/select",
		"/Users/me/storefront", "/Users/me/상품 사진", "/var/T/pal-s-1-abcdef/t", claudeTestTemp)
	lacks("allowRead", fs.AllowRead, "/Users/me/개인", "/var/T/pal-s-1-abcdef/m",
		"/Users/me/Library/Application Support/Palinurus/bin/palinurus-helper", "/private/tmp", "/Users/me")
	has("allowWrite", fs.AllowWrite, "/Users/me/storefront", "/var/T/pal-s-1-abcdef/t", claudeTestTemp)
	lacks("allowWrite", fs.AllowWrite, "/Users/me/상품 사진")
	has("denyRead", fs.DenyRead, "/Users/me/storefront/주문 내역", "/Users/me/Library/Application Support/Palinurus",
		"/Users/me/Library/Application Support/Google/Chrome/NativeMessagingHosts", "/var/T", "/var/T/pal-s-1-abcdef/c")
	has("denyWrite", fs.DenyWrite, "/Users/me/상품 사진", "/Users/me/storefront/주문 내역",
		"/Users/me/Library/Application Support/Palinurus", "/var/T/pal-s-1-abcdef/c",
		"/Users/me/.zshrc", "/Users/me/.claude", "/opt/homebrew/bin", "/Users/me/storefront/node_modules/.bin/claude")
	// A write deny on the temp parent would close the session temp folder too.
	lacks("denyWrite", fs.DenyWrite, "/var/T")

	deny := settings.Permissions.Deny
	has("deny", deny, "Bash(dangerouslyDisableSandbox:true)",
		"Read(//Users/me/storefront/주문 내역/**)", "Edit(//Users/me/storefront/주문 내역/**)",
		"Edit(//Users/me/상품 사진)", "Edit(//Users/me/상품 사진/**)",
		"Read(//Users/me/Library/Application Support/Palinurus/**)", "Read(//var/T/pal-s-1-abcdef/c/**)",
		"Edit(//Users/me/storefront/node_modules/.bin/claude)", "WebFetch", "WebSearch")
	lacks("deny", deny, "Read(//var/T/**)", "Edit(//var/T/**)", "Read(//Users/me/상품 사진/**)",
		// Outside every working folder the outside-folder block refuses.
		"Edit(//Users/me/.zshrc)", "Edit(//Users/me/.claude/**)", "Edit(//opt/homebrew/bin/**)")
	if !settings.Permissions.BlockReads || !settings.Permissions.BlockWrites {
		t.Error("the file tools must be blocked outside the working folders")
	}
	sb := settings.Sandbox
	if !sb.Enabled || !sb.FailIfUnavailable || sb.AllowUnsandboxedCommands || !sb.AutoAllowBashIfSandboxed ||
		sb.Filesystem.Disabled || sb.WeakerNestedSandbox || sb.WeakerNetworkIsolation {
		t.Errorf("sandbox switches = %+v", sb)
	}
	if !sb.Network.StrictAllowlist || len(sb.Network.AllowedDomains) != 0 || sb.Network.AllowLocalBinding || sb.Network.AllowAllUnixSockets {
		t.Errorf("internet off network = %+v", sb.Network)
	}
	// The grants go on --add-dir, where Claude Code asks to trust each one;
	// the session temp folder the helper made goes in the settings, which
	// Claude Code takes without asking (tested on 2.1.353).
	if got := claudeAddDirs(claudeSamplePlan(false)); !slices.Equal(got,
		[]string{"/Users/me/storefront", "/Users/me/상품 사진"}) {
		t.Errorf("add dirs = %q", got)
	}
	if got := settings.Permissions.AdditionalDirectories; !slices.Equal(got, []string{"/var/T/pal-s-1-abcdef/t"}) {
		t.Errorf("additional directories = %q", got)
	}
}

func TestClaudeSettingsInternetOnOpensEveryDomain(t *testing.T) {
	settings := claudeSampleSettings(t, claudeSamplePlan(true), "/Users/me/storefront")
	if !slices.Equal(settings.Sandbox.Network.AllowedDomains, []string{"*"}) || !settings.Sandbox.Network.StrictAllowlist {
		t.Errorf("network = %+v", settings.Sandbox.Network)
	}
	if slices.Contains(settings.Permissions.Deny, "WebFetch") {
		t.Error("internet on must leave the web tools alone")
	}
}

// The JSON uses Claude Code's key names, as the real check accepts them.
func TestClaudeSettingsJSONKeys(t *testing.T) {
	data, err := marshalClaudeSettings(claudeSampleSettings(t, claudeSamplePlan(false), "/Users/me/storefront"))
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err := json.Unmarshal(data, &raw); err != nil {
		t.Fatal(err)
	}
	for key, want := range map[string]any{
		"sandbox.enabled": true, "sandbox.failIfUnavailable": true, "sandbox.allowUnsandboxedCommands": false,
		"sandbox.autoAllowBashIfSandboxed": true, "sandbox.filesystem.disabled": false,
		"sandbox.network.strictAllowlist": true, "permissions.blockReadsOutsideWorkingDirectories": true,
		"permissions.blockWritesOutsideWorkingDirectories": true,
	} {
		if got := claudeLookup(raw, key); got != want {
			t.Errorf("%s = %v, want %v", key, got, want)
		}
	}
	for _, key := range []string{"sandbox.filesystem.denyRead", "sandbox.filesystem.allowRead", "sandbox.filesystem.allowWrite",
		"sandbox.filesystem.denyWrite", "sandbox.network.allowedDomains", "permissions.deny", "permissions.additionalDirectories"} {
		if _, ok := claudeLookup(raw, key).([]any); !ok {
			t.Errorf("%s is not a list", key)
		}
	}
}

func TestClaudeSettingsStartFolder(t *testing.T) {
	plan := claudeSamplePlan(false)
	// Inside a read-only grant: the grant's write deny already covers it.
	inRO := claudeSampleSettings(t, plan, "/Users/me/상품 사진/2026")
	if !slices.Contains(inRO.Sandbox.Filesystem.DenyWrite, "/Users/me/상품 사진/2026") ||
		slices.Contains(inRO.Sandbox.Filesystem.DenyRead, "/Users/me/상품 사진/2026") {
		t.Errorf("read-only start folder: %+v", inRO.Sandbox.Filesystem)
	}
	// Outside every grant: closed to commands and to the file tools.
	outside := claudeSampleSettings(t, plan, "/Users/me/elsewhere")
	fs := outside.Sandbox.Filesystem
	if !slices.Contains(fs.DenyRead, "/Users/me/elsewhere") || !slices.Contains(fs.DenyWrite, "/Users/me/elsewhere") ||
		!slices.Contains(outside.Permissions.Deny, "Read(//Users/me/elsewhere/**)") ||
		!slices.Contains(outside.Permissions.Deny, "Edit(//Users/me/elsewhere/**)") {
		t.Errorf("ungranted start folder: %+v %q", fs, outside.Permissions.Deny)
	}
	// An off folder inside a grant is closed the same way.
	off := claudeSampleSettings(t, plan, "/Users/me/storefront/주문 내역")
	if !slices.Contains(off.Sandbox.Filesystem.DenyWrite, "/Users/me/storefront/주문 내역") {
		t.Errorf("off start folder: %+v", off.Sandbox.Filesystem)
	}
	// Holding a grant, it cannot be closed without closing the grant.
	_, err := buildClaudeSettings(plan, claudeSettingsEnv{cwd: "/Users/me", claudeTemp: claudeTestTemp})
	var unsupported *claudeSettingsError
	if !errors.As(err, &unsupported) || !strings.HasPrefix(unsupported.reason, msgClaudeStartFolder) {
		t.Errorf("start folder above a grant: %v", err)
	}
	// In a read-write grant nothing more is needed.
	inRW := claudeSampleSettings(t, plan, "/Users/me/storefront/src")
	if slices.Contains(inRW.Sandbox.Filesystem.DenyWrite, "/Users/me/storefront/src") {
		t.Errorf("read-write start folder was write-denied")
	}
}

func TestClaudeSettingsRefuseWhatTheyCannotName(t *testing.T) {
	dirs := sandbox.SessionDirs{Root: "/var/T/s", Temp: "/var/T/s/t", Config: "/var/T/s/c", MCP: "/var/T/s/m"}
	denies := sandbox.Denies{Full: []string{"/var/T", "/var/T/s/c"}}
	for _, name := range []string{"draft[1]", "a*b", "what?", `back\slash`, "tab\there"} {
		plan := sandbox.Build([]sandbox.Folder{{Path: "/Users/me/" + name, Access: sandbox.ReadOnly}}, false, dirs, denies)
		_, err := buildClaudeSettings(plan, claudeSettingsEnv{claudeTemp: claudeTestTemp})
		var unsupported *claudeSettingsError
		if !errors.As(err, &unsupported) || !strings.HasPrefix(unsupported.reason, msgClaudeOddName) {
			t.Errorf("%q: %v", name, err)
		}
	}
	// Quotes, spaces, parentheses and Hangul are plain characters.
	plan := sandbox.Build([]sandbox.Folder{{Path: `/Users/me/say "hi" (x) 상품`, Access: sandbox.ReadOnly}}, false, dirs, denies)
	if _, err := buildClaudeSettings(plan, claudeSettingsEnv{claudeTemp: claudeTestTemp}); err != nil {
		t.Errorf("plain name refused: %v", err)
	}
	// A grant holding the temp parent would keep the temp folder closed.
	plan = sandbox.Build([]sandbox.Folder{{Path: "/var", Access: sandbox.ReadOnly}}, false, dirs, denies)
	_, err := buildClaudeSettings(plan, claudeSettingsEnv{claudeTemp: claudeTestTemp})
	var unsupported *claudeSettingsError
	if !errors.As(err, &unsupported) || unsupported.reason != msgClaudeTempInGrant {
		t.Errorf("grant above the temp parent: %v", err)
	}
}

func TestClaudeSettingsExtraWriteDeniesAndReads(t *testing.T) {
	settings, err := buildClaudeSettings(claudeSamplePlan(false), claudeSettingsEnv{
		cwd: "/Users/me/storefront", claudeTemp: claudeTestTemp,
		extraReads:       []string{"/Applications/Xcode.app/Contents/Developer"},
		extraWriteDenies: []string{"/Users/me/storefront/dotfiles/claude-settings.json", "/Users/me/dotfiles/x.json"},
	})
	if err != nil {
		t.Fatal(err)
	}
	fs := settings.Sandbox.Filesystem
	if !slices.Contains(fs.AllowRead, "/Applications/Xcode.app/Contents/Developer") ||
		!slices.Contains(fs.DenyWrite, "/Users/me/dotfiles/x.json") ||
		!slices.Contains(settings.Permissions.Deny, "Edit(//Users/me/storefront/dotfiles/claude-settings.json)") ||
		slices.Contains(settings.Permissions.Deny, "Edit(//Users/me/dotfiles/x.json)") {
		t.Errorf("extras: %+v %q", fs, settings.Permissions.Deny)
	}
}

// writeClaudeChecked writes what Protect leaves for the launch: the
// checked settings and the picked session id.
func writeClaudeChecked(t *testing.T, configDir string, settings claudeSettings) {
	t.Helper()
	data, err := marshalClaudeSettings(settings)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(configDir, claudeSettingsName), data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(configDir, claudeSessionIDName), []byte(claudeTestID+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestClaudeProtectedLaunch(t *testing.T) {
	configDir := t.TempDir()
	plan := sandbox.Build(nil, false, sandbox.SessionDirs{Temp: t.TempDir(), Config: configDir, MCP: t.TempDir()}, sandbox.Denies{})
	if _, err := claudeProtectedLaunch(plan, "developer", ""); err == nil {
		t.Fatal("a launch without checked settings must fail")
	}
	settings := claudeSampleSettings(t, claudeSamplePlan(false), "/Users/me/storefront")
	data, _ := marshalClaudeSettings(settings)
	checked := filepath.Join(configDir, claudeSettingsName)
	if err := os.WriteFile(checked, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := claudeProtectedLaunch(plan, "developer", ""); err == nil {
		t.Fatal("a launch without a session id must fail")
	}
	writeClaudeChecked(t, configDir, settings)
	read := func(path string) claudeSettings {
		t.Helper()
		var got claudeSettings
		raw, _ := os.ReadFile(path)
		if err := json.Unmarshal(raw, &got); err != nil {
			t.Fatal(err)
		}
		if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
			t.Errorf("%s mode: %v %v", path, info, err)
		}
		return got
	}
	same := func(name string, got, want claudeSettings) {
		t.Helper()
		a, _ := json.Marshal(got)
		b, _ := json.Marshal(want)
		if string(a) != string(b) {
			t.Errorf("%s settings differ:\n%s\n%s", name, a, b)
		}
	}
	assistant := claudeSampleSettings(t, claudeSamplePlan(false), "/Users/me/storefront")
	assistant.Sandbox.AutoAllowBashIfSandboxed = false
	resumeID := "9b2d6c1e-0a4f-4b8e-8c3d-2f1e0d9c8b7a"
	fork := func(resume string) []string {
		return []string{"--resume", resume, "--fork-session", "--session-id", claudeTestID}
	}
	// Every conversation, new or resumed, runs under the picked id, so the
	// checked settings (its record folder) fit them all.
	for _, tc := range []struct {
		name, mode, resume, file string
		args                     []string
		want                     claudeSettings
	}{
		{"new", "developer", "", claudeSettingsName, []string{"--session-id", claudeTestID}, settings},
		{"new assistant", "assistant", "", claudeAssistantSettingsName, []string{"--session-id", claudeTestID}, assistant},
		{"resume by id", "developer", resumeID, claudeSettingsName, fork(resumeID), settings},
		{"resume by id, assistant", "assistant", resumeID, claudeAssistantSettingsName, fork(resumeID), assistant},
		{"resume by name", "developer", "my-chat", claudeSettingsName, fork("my-chat"), settings},
	} {
		launch, err := claudeProtectedLaunch(plan, tc.mode, tc.resume)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if launch.settings != filepath.Join(configDir, tc.file) || !slices.Equal(launch.args, tc.args) {
			t.Errorf("%s: %q %q", tc.name, launch.settings, launch.args)
		}
		same(tc.name, read(launch.settings), tc.want)
	}
	same("checked", read(checked), settings)
}

func claudeFakeWithHelp(t *testing.T, dir string, help string) string {
	t.Helper()
	return writeFakeClaude(t, dir, `if [ "$1" = "--help" ]; then echo "`+help+`"; else echo "2.1.348 (Claude Code)"; fi`)
}

func TestClaudeProtectedLaunchArguments(t *testing.T) {
	binDir := t.TempDir()
	helperBin := filepath.Join(binDir, "palinurus-helper")
	if err := os.WriteFile(helperBin, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	mcpEnv := map[string]string{"PALINURUS_PORT": "18741", "PALINURUS_TOKEN": "tok"}
	rw, ro := t.TempDir(), t.TempDir()
	configDir, temp := t.TempDir(), t.TempDir()
	plan := sandbox.Build([]sandbox.Folder{{Path: rw, Access: sandbox.ReadWrite}, {Path: ro, Access: sandbox.ReadOnly}},
		false, sandbox.SessionDirs{Temp: temp, Config: configDir, MCP: t.TempDir()}, sandbox.Denies{})
	writeClaudeChecked(t, configDir, claudeSettings{})
	argValues := func(args []string, flag string) []string {
		var values []string
		for i, arg := range args {
			if arg == flag && i+1 < len(args) {
				values = append(values, args[i+1])
			}
		}
		return values
	}
	for _, tc := range []struct {
		name, mode, help string
		sources          bool
		settings         string
	}{
		{"developer", "developer", "--setting-sources <sources>", true, claudeSettingsName},
		{"developer on a CLI without --setting-sources", "developer", "--settings", false, claudeSettingsName},
		{"assistant", "assistant", "--setting-sources <sources>", false, claudeAssistantSettingsName},
	} {
		c := Claude{BinaryPath: claudeFakeWithHelp(t, t.TempDir(), tc.help), HelperPath: helperBin, TempDir: t.TempDir()}
		spec, err := c.BuildLaunchSpec(LaunchParams{Mode: tc.mode, MCPEnv: mcpEnv, Plan: plan})
		if err != nil {
			t.Fatal(err)
		}
		removeAll(spec.TempFiles)
		if got := argValues(spec.Args, "--settings"); !slices.Equal(got, []string{filepath.Join(configDir, tc.settings)}) {
			t.Errorf("%s: --settings %q", tc.name, got)
		}
		if !slices.Contains(spec.Args, "--strict-mcp-config") {
			t.Errorf("%s: other MCP servers are not left out: %q", tc.name, spec.Args)
		}
		if got := argValues(spec.Args, "--setting-sources"); tc.sources != slices.Equal(got, []string{"user"}) || !tc.sources && len(got) > 0 {
			t.Errorf("%s: --setting-sources %q", tc.name, got)
		}
		if got := argValues(spec.Args, "--add-dir"); !slices.Equal(got, []string{rw, ro}) || slices.Contains(spec.Args, temp) {
			t.Errorf("%s: --add-dir %q (the session temp folder %s goes in the settings)", tc.name, got, temp)
		}
		if got := argValues(spec.Args, "--session-id"); !slices.Equal(got, []string{claudeTestID}) {
			t.Errorf("%s: --session-id %q", tc.name, got)
		}
	}
	// Resuming forks under the picked id; continuing with no conversation
	// of this folder starts a new one. --continue is never passed.
	for _, tc := range []struct {
		params LaunchParams
		resume []string
	}{{LaunchParams{ResumeSessionID: "my-chat"}, []string{"my-chat"}}, {LaunchParams{Continue: true, WorkDir: rw}, nil}} {
		params := tc.params
		params.Mode, params.MCPEnv, params.Plan = "developer", mcpEnv, plan
		c := Claude{BinaryPath: claudeFakeWithHelp(t, t.TempDir(), "--setting-sources"), HelperPath: helperBin, TempDir: t.TempDir(),
			Home: t.TempDir()}
		spec, err := c.BuildLaunchSpec(params)
		if err != nil {
			t.Fatal(err)
		}
		removeAll(spec.TempFiles)
		if slices.Contains(spec.Args, "--continue") || !slices.Equal(argValues(spec.Args, "--resume"), tc.resume) ||
			slices.Contains(spec.Args, "--fork-session") != (tc.resume != nil) ||
			!slices.Equal(argValues(spec.Args, "--session-id"), []string{claudeTestID}) {
			t.Errorf("%+v: args %q", params, spec.Args)
		}
	}

	// Older sessions launch exactly as before.
	c := Claude{BinaryPath: claudeFakeWithHelp(t, t.TempDir(), "--setting-sources"), HelperPath: helperBin, TempDir: t.TempDir()}
	spec, err := c.BuildLaunchSpec(LaunchParams{Mode: "developer", MCPEnv: mcpEnv})
	if err != nil {
		t.Fatal(err)
	}
	removeAll(spec.TempFiles)
	for _, flag := range []string{"--settings", "--strict-mcp-config", "--setting-sources", "--add-dir"} {
		if slices.Contains(spec.Args, flag) {
			t.Errorf("old session got %s: %q", flag, spec.Args)
		}
	}
	if len(spec.Args) != 4 {
		t.Errorf("old session args = %q", spec.Args)
	}
}

func claudeSource(t *testing.T, managed bool, body string) claudeSettingsSource {
	t.Helper()
	source := claudeSettingsSource{name: claudeSrcUser, managed: managed}
	if managed {
		source.name = claudeSrcManaged
	}
	if err := json.Unmarshal([]byte(body), &source.data); err != nil {
		t.Fatal(err)
	}
	return source
}

func TestClaudeUserSettingsFindings(t *testing.T) {
	setManagedDir(t, t.TempDir())
	user := claudeSource(t, false, `{
		"permissions": {
			"additionalDirectories": ["/Users/me/other", "~/notes/"],
			"allow": ["Bash(npm test)", "Read(~/x)", "Edit(~/notes/**)", "WebFetch(domain:example.com)"],
			"defaultMode": "bypassPermissions",
			"blockReadsOutsideWorkingDirectories": false
		},
		"sandbox": {
			"enabled": false,
			"allowUnsandboxedCommands": true,
			"filesystem": {"disabled": true, "allowWrite": ["~/.kube"]},
			"excludedCommands": ["docker *"],
			"network": {"allowedDomains": ["github.com"], "allowUnixSockets": ["/var/run/docker.sock"]}
		},
		"hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": "x"}]}], "Stop": []},
		"statusLine": {"type": "command", "command": "x"},
		"enabledPlugins": {"b@m": true, "a@m": true, "off@m": false},
		"apiKeyHelper": "/bin/key"
	}`)

	f := claudeUserFindings([]claudeSettingsSource{user}, false)
	if len(f.red) != 0 {
		t.Errorf("the session overrides the user's sandbox switches; red = %q", f.red)
	}
	want := []string{
		claudeSrcUser + "이 Claude Code의 작업 폴더를 넓힙니다(additionalDirectories): ‘other’, ‘notes’",
		claudeSrcUser + "이 셸 명령이 읽고 쓰는 범위를 넓힙니다(sandbox.filesystem): ‘.kube’",
		claudeSrcUser + "의 편집 허용 규칙이 셸 명령의 쓰기 범위를 넓힙니다: Edit(~/notes/**)",
		claudeSrcUser + "의 다음 명령은 폴더 보호 밖에서 실행됩니다(excludedCommands): docker *",
		claudeSrcUser + "이 인터넷 사용을 엽니다: github.com, example.com",
		claudeSrcUser + "이 샌드박스 밖 서비스 연결을 엽니다: /var/run/docker.sock",
		claudeSrcUser + "의 훅(hooks)은 폴더 보호 밖에서 실행됩니다: SessionStart",
		claudeSrcUser + "의 다음 명령은 폴더 보호 밖에서 실행됩니다: statusLine",
		claudeSrcUser + "의 플러그인은 폴더 보호 밖에서 훅이나 MCP 서버를 실행할 수 있습니다: a@m, b@m",
	}
	if !slices.Equal(f.confirm, want) {
		t.Errorf("confirm =\n%q\nwant\n%q", f.confirm, want)
	}
	if !slices.Equal(f.partial, []string{claudeSrcUser + "의 인증 명령은 폴더 보호 밖에서 실행됩니다: apiKeyHelper"}) {
		t.Errorf("partial = %q", f.partial)
	}

	// With internet on, the user's domains widen nothing.
	on := claudeUserFindings([]claudeSettingsSource{user}, true)
	if slices.ContainsFunc(on.confirm, func(r string) bool { return strings.Contains(r, "인터넷") }) {
		t.Errorf("internet on: %q", on.confirm)
	}

	// Hooks turned off anywhere do not run.
	off := claudeSource(t, false, `{"disableAllHooks": true, "hooks": {"Stop": [{"hooks": []}]}, "statusLine": {}}`)
	if got := claudeUserFindings([]claudeSettingsSource{off}, true); len(got.confirm) != 0 {
		t.Errorf("hooks off: %q", got.confirm)
	}
	managedOnly := claudeSource(t, true, `{"allowManagedHooksOnly": true}`)
	userHooks := claudeSource(t, false, `{"hooks": {"Stop": [{"hooks": []}]}}`)
	if got := claudeUserFindings([]claudeSettingsSource{userHooks, managedOnly}, true); len(got.confirm) != 0 {
		t.Errorf("managed hooks only: %q", got.confirm)
	}

	// Nothing set: green.
	if got := claudeUserFindings([]claudeSettingsSource{claudeSource(t, false, `{"model":"opus"}`)}, false); len(got.red)+len(got.confirm)+len(got.partial) != 0 {
		t.Errorf("plain settings: %+v", got)
	}
}

func TestClaudeManagedSettingsThatDefeatTheSessionAreRed(t *testing.T) {
	setManagedDir(t, t.TempDir())
	for body, key := range map[string]string{
		`{"sandbox":{"enabled":false}}`:                                 "sandbox.enabled",
		`{"sandbox":{"filesystem":{"disabled":true}}}`:                  "sandbox.filesystem.disabled",
		`{"permissions":{"allowManagedPermissionRulesOnly":true}}`:      "permissions.allowManagedPermissionRulesOnly",
		`{"sandbox":{"filesystem":{"allowManagedReadPathsOnly":true}}}`: "sandbox.filesystem.allowManagedReadPathsOnly",
	} {
		f := claudeUserFindings([]claudeSettingsSource{claudeSource(t, true, body)}, false)
		if !slices.Equal(f.red, []string{msgClaudeManagedOff + key}) {
			t.Errorf("%s: red = %q", body, f.red)
		}
		// The same keys in user settings lose to the session's values.
		if f := claudeUserFindings([]claudeSettingsSource{claudeSource(t, false, body)}, false); len(f.red) != 0 {
			t.Errorf("user %s: red = %q", body, f.red)
		}
	}
	f := claudeUserFindings([]claudeSettingsSource{claudeSource(t, true,
		`{"sandbox":{"allowUnsandboxedCommands":true,"network":{"allowLocalBinding":true,"allowManagedDomainsOnly":true}}}`)}, true)
	if len(f.red) != 0 || !slices.Equal(f.confirm, []string{claudeSrcManaged + "이 샌드박스 밖 서비스 연결을 엽니다: sandbox.network.allowLocalBinding"}) ||
		!slices.Equal(f.partial, []string{msgClaudeManagedDomains}) {
		t.Errorf("managed widening = %+v", f)
	}
}

func setManagedDir(t *testing.T, dir string) {
	t.Helper()
	oldDir, oldPlists := claudeManagedDir, claudeManagedPlists
	claudeManagedDir = dir
	claudeManagedPlists = func() []string { return []string{filepath.Join(dir, "missing.plist")} }
	t.Cleanup(func() { claudeManagedDir, claudeManagedPlists = oldDir, oldPlists })
}

func TestClaudeSettingsSourcesAreReadFromEveryPlace(t *testing.T) {
	managed := t.TempDir()
	setManagedDir(t, managed)
	configDir := t.TempDir()
	write := func(path, body string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if got := loadClaudeSettingsSources(configDir); len(got) != 0 {
		t.Fatalf("no files: %+v", got)
	}
	write(filepath.Join(configDir, "settings.json"), `{"hooks":{"Stop":[{}]}}`)
	write(filepath.Join(managed, claudeManagedFileName), `{"sandbox":{"enabled":false}}`)
	write(filepath.Join(managed, "managed-settings.d", "10-a.json"), `{not json`)
	write(filepath.Join(managed, "managed-settings.d", ".hidden.json"), `{not json`)
	write(filepath.Join(managed, "managed-settings.d", "notes.txt"), `{not json`)
	write(filepath.Join(managed, claudeManagedMCPName), `{}`)
	sources := loadClaudeSettingsSources(configDir)
	if len(sources) != 3 || sources[0].name != claudeSrcUser || sources[0].managed || !sources[1].managed ||
		sources[2].err == nil || sources[2].name != "10-a.json" {
		t.Fatalf("sources = %+v", sources)
	}
	f := claudeUserFindings(sources, false)
	if !slices.Equal(f.red, []string{msgClaudeManagedOff + "sandbox.enabled"}) ||
		!slices.Contains(f.confirm, msgClaudeUnreadable+"10-a.json") ||
		!slices.Contains(f.confirm, claudeSrcUser+"의 훅(hooks)은 폴더 보호 밖에서 실행됩니다: Stop") ||
		!slices.Equal(f.partial, []string{msgClaudeManagedMCP}) {
		t.Errorf("findings = %+v", f)
	}
}

// Protect refuses before running anything when the plan or the managed
// settings rule protection out, and writes the settings 0600 in the
// session's settings folder.
func TestClaudeProtectStatus(t *testing.T) {
	setManagedDir(t, t.TempDir())
	home := t.TempDir()
	claudeBin := claudeFakeWithHelp(t, t.TempDir(), "--setting-sources")
	c := Claude{BinaryPath: claudeBin, Home: home}
	configDir := t.TempDir()
	dirs := sandbox.SessionDirs{Temp: t.TempDir(), Config: configDir, MCP: t.TempDir()}

	odd := sandbox.Build([]sandbox.Folder{{Path: "/Users/me/draft[1]", Access: sandbox.ReadOnly}}, false, dirs, sandbox.Denies{})
	if got := c.Protect(odd, ""); got.Failure != msgClaudeOddName+"‘draft[1]’" {
		t.Errorf("odd name: %+v", got)
	}

	if err := os.WriteFile(filepath.Join(claudeManagedDir, claudeManagedFileName), []byte(`{"sandbox":{"enabled":false}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	rw := t.TempDir()
	plan := sandbox.Build([]sandbox.Folder{{Path: rw, Access: sandbox.ReadWrite}}, false, dirs, sandbox.Denies{})
	got := c.Protect(plan, rw)
	if got.Failure != msgClaudeManagedOff+"sandbox.enabled" {
		t.Errorf("managed sandbox off: %+v", got)
	}
	if status := sandbox.Decide(got); status.Level != sandbox.LevelRed || !status.NeedsConfirm {
		t.Errorf("status = %+v", status)
	}
	info, err := os.Stat(filepath.Join(configDir, claudeSettingsName))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Errorf("settings file: %v %v", info, err)
	}

	// A fake claude cannot answer the fake model, so the check fails red.
	if err := os.Remove(filepath.Join(claudeManagedDir, claudeManagedFileName)); err != nil {
		t.Fatal(err)
	}
	old := claudeCheckTimeout
	claudeCheckTimeout = 5e9
	t.Cleanup(func() { claudeCheckTimeout = old })
	if got := c.Protect(plan, rw); got.Failure != msgClaudeCheckFailed {
		t.Errorf("failed check: %+v", got)
	}
	// The check's own settings are gone; the session's id stays for the launch.
	if _, err := os.Stat(filepath.Join(configDir, claudeCheckSettingsName)); !os.IsNotExist(err) {
		t.Errorf("check settings left behind: %v", err)
	}
	if raw, err := os.ReadFile(filepath.Join(configDir, claudeSessionIDName)); err != nil ||
		claudeSessionID(strings.TrimSpace(string(raw))) == "" {
		t.Errorf("session id = %q, %v", raw, err)
	}

	missing := Claude{BinaryPath: filepath.Join(t.TempDir(), "claude"), Home: home}
	if got := missing.Protect(plan, rw); got.Failure != msgClaudeCheckFailed {
		t.Errorf("missing claude: %+v", got)
	}
}

func TestClaudeOrangeAndRedMapping(t *testing.T) {
	for _, tc := range []struct {
		support sandbox.Support
		level   sandbox.Level
		confirm bool
	}{
		{sandbox.Support{Applied: true, VersionVerified: true}, sandbox.LevelGreen, false},
		{sandbox.Support{Applied: true, VersionVerified: false}, sandbox.LevelOrange, false},
		{sandbox.Support{Applied: true, VersionVerified: true, Partial: []string{"auth"}}, sandbox.LevelOrange, false},
		{sandbox.Support{Applied: true, VersionVerified: true, Confirm: []string{"hooks"}}, sandbox.LevelOrange, true},
		{sandbox.Support{Failure: msgClaudeCheckFailed}, sandbox.LevelRed, true},
	} {
		status := sandbox.Decide(tc.support)
		if status.Level != tc.level || status.NeedsConfirm != tc.confirm {
			t.Errorf("%+v -> %+v", tc.support, status)
		}
	}
}

func TestClaudeSettingsTargetsFollowLinksOutOfTheClaudeFolder(t *testing.T) {
	home := t.TempDir()
	home, _ = filepath.EvalSymlinks(home)
	configDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(home, "dotfiles", "claude.json")
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(configDir, "settings.json")); err != nil {
		t.Fatal(err)
	}
	paths, names := claudeSettingsTargets(configDir, home)
	canonicalTarget, _ := sandbox.CanonicalPath(filepath.Dir(target))
	if !slices.Contains(paths, filepath.Join(canonicalTarget, "claude.json")) || !slices.Equal(names, []string{"settings.json"}) {
		t.Errorf("targets = %q, names = %q", paths, names)
	}
	// A moved config folder is write-denied as a whole.
	moved := filepath.Join(home, "elsewhere")
	if err := os.MkdirAll(moved, 0o700); err != nil {
		t.Fatal(err)
	}
	paths, _ = claudeSettingsTargets(moved, home)
	if canonical, _ := sandbox.CanonicalPath(moved); !slices.Contains(paths, canonical) {
		t.Errorf("moved config folder = %q", paths)
	}
}

// The fake model asks for the steps in order and records what came back.
func TestClaudeFakeModelAsksForEachStep(t *testing.T) {
	model := &claudeFakeModel{key: "k", steps: []claudeStep{{Tool: "Bash", Input: map[string]any{"command": "x"}}}}
	reply := func(body string) string {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest("POST", "/v1/messages?beta=true", strings.NewReader(body))
		req.Header.Set("x-api-key", "k")
		model.ServeHTTP(rec, req)
		return rec.Body.String()
	}
	first := reply(`{"stream":true,"tools":[{"name":"Bash"}],"messages":[{"role":"user","content":"hi"}]}`)
	if !strings.Contains(first, `"type":"tool_use"`) || !strings.Contains(first, `"name":"Bash"`) ||
		!strings.Contains(first, `{\"command\":\"x\"}`) {
		t.Errorf("first reply = %s", first)
	}
	second := reply(`{"stream":true,"tools":[{"name":"Bash"}],"messages":[{"role":"user","content":"hi"},` +
		`{"role":"assistant","content":[{"type":"tool_use","id":"t","name":"Bash","input":{}}]},` +
		`{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":[{"type":"text","text":"out"}],"is_error":true}]}]}`)
	if !strings.Contains(second, `"stop_reason":"end_turn"`) {
		t.Errorf("second reply = %s", second)
	}
	if got := model.results(); len(got) != 1 || got[0].Content != "out" || !got[0].IsError {
		t.Errorf("results = %+v", got)
	}
	rec := httptest.NewRecorder()
	model.ServeHTTP(rec, httptest.NewRequest("POST", "/v1/messages", strings.NewReader(`{}`)))
	if rec.Code != 401 {
		t.Errorf("a request without the key got %d", rec.Code)
	}
}

// Other Claude Code sessions' records in the shared temp folder are closed;
// the session's own -<slug> folder, where its command output goes, is not.
func TestClaudeSettingsCloseOtherSessionsTempRecords(t *testing.T) {
	settings := claudeSampleSettings(t, claudeSamplePlan(false), "/Users/me/storefront")
	fs := settings.Sandbox.Filesystem
	for _, path := range []string{claudeTestTemp + "/-*", claudeTestTemp + "/s"} {
		if !slices.Contains(fs.DenyRead, path) || !slices.Contains(fs.DenyWrite, path) {
			t.Errorf("%s is not closed: %+v", path, fs)
		}
	}
	own := claudeTestTemp + "/-Users-me-storefront/" + claudeTestID
	if !slices.Contains(fs.AllowRead, own) || !slices.Contains(fs.AllowWrite, own) {
		t.Errorf("own records are closed: %+v", fs)
	}
	// Only the session's own id: another folder with the same slug (문서
	// and 사진 both become "--") keeps its records closed.
	for _, path := range slices.Concat(fs.AllowRead, fs.AllowWrite) {
		if strings.HasPrefix(path, claudeTestTemp+"/-") && !strings.HasSuffix(path, "/"+claudeTestID) {
			t.Errorf("a whole slug is open: %s", path)
		}
	}
	// Without a valid session id no record folder is open.
	for _, id := range []string{"", "../x", "not-a-uuid"} {
		bare, err := buildClaudeSettings(claudeSamplePlan(false), claudeSettingsEnv{cwd: "/Users/me/storefront", claudeTemp: claudeTestTemp, sessionID: id})
		if err != nil {
			t.Fatal(err)
		}
		for _, path := range bare.Sandbox.Filesystem.AllowWrite {
			if strings.HasPrefix(path, claudeTestTemp+"/-") {
				t.Errorf("id %q opened %s", id, path)
			}
		}
	}
	for _, cmd := range []string{"Bash(osascript:*)", "Bash(open:*)"} {
		if !slices.Contains(settings.Permissions.Deny, cmd) {
			t.Errorf("deny lacks %s", cmd)
		}
	}
	// A grant or start folder inside Claude Code's temp folder cannot be
	// opened under its denies.
	dirs := sandbox.SessionDirs{Root: "/var/T/s", Temp: "/var/T/s/t", Config: "/var/T/s/c", MCP: "/var/T/s/m"}
	for _, tc := range []struct{ grant, cwd string }{
		{claudeTestTemp + "/s/work", ""},
		{"/Users/me/p", claudeTestTemp + "/-x"},
	} {
		plan := sandbox.Build([]sandbox.Folder{{Path: tc.grant, Access: sandbox.ReadWrite}}, false, dirs, sandbox.Denies{})
		_, err := buildClaudeSettings(plan, claudeSettingsEnv{cwd: tc.cwd, claudeTemp: claudeTestTemp})
		var unsupported *claudeSettingsError
		if !errors.As(err, &unsupported) || unsupported.reason != msgClaudeInClaudeTemp {
			t.Errorf("%+v: %v", tc, err)
		}
	}
}

func TestClaudeSlug(t *testing.T) {
	nfdKorean := "/Users/me/\u1111\u1169\u11af\u1103\u1165" // 폴더, decomposed
	for _, tc := range []struct {
		path     string
		composed bool
		want     string
	}{
		{"/Users/me/Palinurus 폴더", false, "-Users-me-Palinurus---"},
		{"/Users/me/Palinurus 폴더", true, "-Users-me-Palinurus---"},
		{nfdKorean, false, "-Users-me------"},
		{nfdKorean, true, "-Users-me---"},
		{"/Users/me/cafe\u0301", false, "-Users-me-cafe-"},
		{"/Users/me/cafe\u0301", true, "-Users-me-caf-"},
		{"/a/b_c.d", true, "-a-b-c-d"},
	} {
		if got := claudeSlug(tc.path, tc.composed); got != tc.want {
			t.Errorf("claudeSlug(%q, %v) = %q, want %q", tc.path, tc.composed, got, tc.want)
		}
	}
	if got := claudeTempOwn("/t", nfdKorean, "id"); !slices.Equal(got, []string{"/t/-Users-me------/id", "/t/-Users-me---/id"}) {
		t.Errorf("own = %q", got)
	}
	if got := claudeTempOwn("/t", "/a/b", "id"); !slices.Equal(got, []string{"/t/-a-b/id"}) {
		t.Errorf("own = %q", got)
	}
}

func TestClaudeUserProxyEnvAndAppleEvents(t *testing.T) {
	setManagedDir(t, t.TempDir())
	user := claudeSource(t, false, `{
		"sandbox": {"network": {"httpProxyPort": 8080, "socksProxyPort": 1080}, "allowAppleEvents": true},
		"env": {"CLAUDE_CODE_SHELL_PREFIX": "/secret/wrap", "NODE_OPTIONS": "--require /x", "ANTHROPIC_API_KEY": "sk-secret"}
	}`)
	off := claudeUserFindings([]claudeSettingsSource{user}, false)
	want := []string{
		claudeSrcUser + "이 인터넷 사용을 엽니다: httpProxyPort 8080, socksProxyPort 1080",
		claudeSrcUser + "의 환경 변수(env)는 Claude Code와 폴더 보호 밖에서 도는 명령의 실행 방식을 바꿀 수 있습니다: ANTHROPIC_API_KEY, CLAUDE_CODE_SHELL_PREFIX, NODE_OPTIONS",
		claudeSrcUser + "이 샌드박스 밖 서비스 연결을 엽니다: sandbox.allowAppleEvents",
	}
	if !slices.Equal(off.confirm, want) {
		t.Errorf("internet off confirm =\n%q\nwant\n%q", off.confirm, want)
	}
	for _, reason := range off.confirm {
		if strings.Contains(reason, "secret") || strings.Contains(reason, "--require") {
			t.Errorf("a value leaked: %s", reason)
		}
	}
	on := claudeUserFindings([]claudeSettingsSource{user}, true)
	if !slices.Contains(on.confirm, claudeSrcUser+"의 프록시로 셸 명령의 인터넷 연결이 폴더 보호의 주소 검사를 거치지 않습니다: httpProxyPort 8080, socksProxyPort 1080") {
		t.Errorf("internet on confirm = %q", on.confirm)
	}
	managed := claudeSource(t, true, `{"sandbox":{"allowAppleEvents":true}}`)
	if got := claudeUserFindings([]claudeSettingsSource{managed}, true); !slices.Equal(got.confirm,
		[]string{claudeSrcManaged + "이 샌드박스 밖 서비스 연결을 엽니다: sandbox.allowAppleEvents"}) {
		t.Errorf("managed apple events = %q", got.confirm)
	}
}

// The check talks to a fake model on 127.0.0.1, which a user's proxy could
// never reach: every proxy variable is left out and NO_PROXY covers it.
func TestClaudeCheckLeavesProxiesOut(t *testing.T) {
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:9")
	t.Setenv("http_proxy", "http://127.0.0.1:9")
	t.Setenv("ALL_PROXY", "socks5://127.0.0.1:9")
	t.Setenv("NO_PROXY", "example.com")
	out := filepath.Join(t.TempDir(), "env.txt")
	claudeBin := writeFakeClaude(t, t.TempDir(), "env > "+claudeShellQuote(out))
	_, _, err := runClaudeFakeModel(claudeFakeRun{claude: claudeBin, dir: t.TempDir(),
		env: []string{"HTTP_PROXY=http://127.0.0.1:9", "Https_Proxy=http://127.0.0.1:9", "TMPDIR=/tmp"}})
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	var proxies []string
	for _, line := range strings.Split(string(data), "\n") {
		key, _, _ := strings.Cut(line, "=")
		if strings.HasSuffix(strings.ToUpper(key), "_PROXY") {
			proxies = append(proxies, line)
		}
	}
	slices.Sort(proxies)
	if !slices.Equal(proxies, []string{"NO_PROXY=127.0.0.1,localhost", "no_proxy=127.0.0.1,localhost"}) {
		t.Errorf("proxy variables reached the check: %q", proxies)
	}
	if !strings.Contains(string(data), "ANTHROPIC_BASE_URL=http://127.0.0.1:") {
		t.Errorf("no fake model address: %s", data)
	}
}

// Auto memory and conversations live in <config>/projects: the session may
// not write them, and auto memory is off. The rest of the config folder
// (plan files) stays writable for the file tools.
func TestClaudeSettingsKeepMemoryClosed(t *testing.T) {
	settings, err := buildClaudeSettings(claudeSamplePlan(false), claudeSettingsEnv{
		cwd: "/Users/me/storefront", claudeTemp: claudeTestTemp, sessionID: claudeTestID,
		memoryDenies: []string{"/Users/me/.claude/projects", "/Users/me/notes/memory"},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, rule := range []string{"Edit(//Users/me/.claude/projects)", "Edit(//Users/me/.claude/projects/**)",
		"Edit(//Users/me/notes/memory/**)"} {
		if !slices.Contains(settings.Permissions.Deny, rule) {
			t.Errorf("deny lacks %s", rule)
		}
	}
	if !slices.Contains(settings.Sandbox.Filesystem.DenyWrite, "/Users/me/.claude/projects") {
		t.Errorf("commands may write projects: %q", settings.Sandbox.Filesystem.DenyWrite)
	}
	if slices.ContainsFunc(settings.Permissions.Deny, func(rule string) bool { return strings.HasPrefix(rule, "Edit(//Users/me/.claude/**") }) {
		t.Error("the whole Claude folder is denied")
	}
	data, _ := marshalClaudeSettings(settings)
	var raw map[string]any
	_ = json.Unmarshal(data, &raw)
	if raw["autoMemoryEnabled"] != false {
		t.Errorf("autoMemoryEnabled = %v", raw["autoMemoryEnabled"])
	}

	home := t.TempDir()
	user := claudeSource(t, false, `{"autoMemoryDirectory": "~/notes/memory"}`)
	managed := claudeSource(t, true, `{"autoMemoryDirectory": "/srv/memory"}`)
	broken := claudeSettingsSource{name: "x.json", err: errors.New("bad")}
	got := claudeMemoryDenies("/cfg", home, []claudeSettingsSource{user, managed, broken})
	for _, want := range []string{"/cfg/projects", filepath.Join(home, "notes", "memory"), "/srv/memory"} {
		if !slices.Contains(got, want) {
			t.Errorf("memory denies %q lack %s", got, want)
		}
	}
	setManagedDir(t, t.TempDir())
	f := claudeUserFindings([]claudeSettingsSource{user}, true)
	if !slices.Equal(f.partial, []string{claudeSrcUser + "이 자동 메모리 폴더를 옮겼습니다(autoMemoryDirectory). 이 세션은 그곳에 쓸 수 없습니다: ‘memory’"}) {
		t.Errorf("partial = %q", f.partial)
	}
}

// Continue resumes the newest conversation started in the very same
// folder. A folder whose slug collides (문서 and 사진) may have a newer
// one, which is never picked.
func TestClaudeLatestConversation(t *testing.T) {
	base, _ := sandbox.CanonicalPath(t.TempDir())
	docs, photos, gone := filepath.Join(base, "문서"), filepath.Join(base, "사진"), filepath.Join(base, "없음")
	for _, dir := range []string{docs, photos} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	config := t.TempDir()
	projects := filepath.Join(config, "projects", claudeSlug(photos, false))
	if err := os.MkdirAll(projects, 0o700); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	add := func(id string, age time.Duration, lines ...string) {
		t.Helper()
		path := filepath.Join(projects, id+".jsonl")
		if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, now.Add(-age), now.Add(-age)); err != nil {
			t.Fatal(err)
		}
	}
	entry := func(cwd string) string {
		b, _ := json.Marshal(map[string]string{"type": "user", "cwd": cwd})
		return string(b)
	}
	photosOld := "11111111-1111-4111-8111-111111111111"
	photosNew := "22222222-2222-4222-8222-222222222222"
	add(photosOld, 3*time.Hour, `{"type":"summary"}`, entry(photos))
	// The newer one records its cwd after a line too long to read whole.
	add(photosNew, 2*time.Hour, `{"type":"summary","x":"`+strings.Repeat("a", claudeTranscriptLine+10)+`"}`, entry(photos))
	add("33333333-3333-4333-8333-333333333333", time.Hour, entry(docs))        // newer, the colliding folder
	add("44444444-4444-4444-8444-444444444444", 30*time.Minute, entry(gone))   // a folder that no longer exists
	add("not-a-uuid", time.Minute, entry(photos))                              // not a conversation id
	add("55555555-5555-4555-8555-555555555555", 2*time.Minute, `{"type":"x"}`) // no cwd in its first lines
	if got := claudeLatestConversation(config, photos); got != photosNew {
		t.Errorf("photos continue = %q, want %s", got, photosNew)
	}
	if got := claudeLatestConversation(config, docs); got != "33333333-3333-4333-8333-333333333333" {
		t.Errorf("documents continue = %q", got)
	}
	// A decomposed (NFD) name in the transcript is the same folder.
	nfd := filepath.Join(base, "\u1109\u1161\u110c\u1175\u11ab")
	add("66666666-6666-4666-8666-666666666666", time.Second, entry(nfd))
	if got := claudeLatestConversation(config, photos); got != "66666666-6666-4666-8666-666666666666" {
		t.Errorf("NFD transcript not matched: %q", got)
	}
	if got := claudeLatestConversation(config, filepath.Join(base, "기타")); got != "" {
		t.Errorf("a folder with no conversations = %q", got)
	}
	// Only the newest claudeTranscriptsRead files are read.
	for i := range claudeTranscriptsRead {
		add(fmt.Sprintf("77777777-7777-4777-8777-%012d", i), 0, entry(docs))
	}
	if got := claudeLatestConversation(config, photos); got != "" {
		t.Errorf("read past the file cap: %q", got)
	}

	// The launch resumes it as a fork; with no match it starts anew.
	plan := sandbox.Build([]sandbox.Folder{{Path: docs, Access: sandbox.ReadWrite}}, false,
		sandbox.SessionDirs{Temp: t.TempDir(), Config: t.TempDir(), MCP: t.TempDir()}, sandbox.Denies{})
	writeClaudeChecked(t, plan.ConfigDir(), claudeSettings{})
	home := t.TempDir()
	if err := os.Symlink(config, filepath.Join(home, ".claude")); err != nil {
		t.Fatal(err)
	}
	helperBin := writeFakeCLI(t, t.TempDir(), "palinurus-helper", "")
	c := Claude{BinaryPath: claudeFakeWithHelp(t, t.TempDir(), "--setting-sources"), HelperPath: helperBin, TempDir: t.TempDir(), Home: home}
	spec, err := c.BuildLaunchSpec(LaunchParams{Mode: "developer", Continue: true, WorkDir: docs, Plan: plan,
		MCPEnv: map[string]string{"PALINURUS_PORT": "18741", "PALINURUS_TOKEN": "tok"}})
	if err != nil {
		t.Fatal(err)
	}
	removeAll(spec.TempFiles)
	joined := strings.Join(spec.Args, " ")
	if !strings.Contains(joined, "--resume 77777777-7777-4777-8777-0000000000") || !strings.Contains(joined, "--fork-session --session-id "+claudeTestID) ||
		strings.Contains(joined, "--continue") {
		t.Errorf("continue args = %q", spec.Args)
	}
}

// TestClaudeSettingsDenyProjectConfigAtAnyDepth: the shared project-config
// names are write-denied under every read-write folder as patterns, in the
// sandbox and as Edit rules for the file tools, but not under a read-only one
// (already denied whole) or elsewhere.
func TestClaudeSettingsDenyProjectConfigAtAnyDepth(t *testing.T) {
	settings := claudeSampleSettings(t, claudeSamplePlan(false), "/Users/me/storefront")
	fs := settings.Sandbox.Filesystem
	root := "/Users/me/storefront"
	for _, name := range slices.Concat(sandbox.ProjectConfigDirs, sandbox.ProjectConfigFiles) {
		pattern := root + "/**/" + name
		for _, want := range []string{pattern, pattern + "/**"} {
			if !slices.Contains(fs.DenyWrite, want) {
				t.Errorf("denyWrite lacks %s", want)
			}
		}
		for _, want := range []string{"Edit(/" + pattern + ")", "Edit(/" + pattern + "/**)"} {
			if !slices.Contains(settings.Permissions.Deny, want) {
				t.Errorf("permissions.deny lacks %s", want)
			}
		}
	}
	for _, path := range slices.Concat(fs.DenyWrite, settings.Permissions.Deny) {
		if strings.Contains(path, "/**/") && !strings.Contains(path, root) {
			t.Errorf("pattern outside the read-write folder: %s", path)
		}
	}
}

// TestClaudeSettingsDenyHooksTargets: paths the patterns cannot say, such as
// a core.hooksPath target, arrive as extra write denies and get file-tool
// rules inside a working folder.
func TestClaudeSettingsDenyHooksTargets(t *testing.T) {
	hooks := "/Users/me/storefront/tools/githooks"
	settings, err := buildClaudeSettings(claudeSamplePlan(false), claudeSettingsEnv{
		cwd: "/Users/me/storefront", claudeTemp: claudeTestTemp, extraWriteDenies: []string{hooks},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(settings.Sandbox.Filesystem.DenyWrite, hooks) ||
		!slices.Contains(settings.Permissions.Deny, "Edit(/"+hooks+"/**)") {
		t.Errorf("hooks target is not denied: %q %q", settings.Sandbox.Filesystem.DenyWrite, settings.Permissions.Deny)
	}
}

func TestClaudeConfigDirPrefersTheAccountThenTheLaunchEnvironment(t *testing.T) {
	// Arrange
	saved := shellEnvironment
	t.Cleanup(func() { shellEnvironment = saved })
	account := filepath.Join(t.TempDir(), "account")
	fromEnv := filepath.Join(t.TempDir(), "env")
	fromShell := filepath.Join(t.TempDir(), "shell")
	home := t.TempDir()
	shellEnvironment = func() map[string]string { return map[string]string{"CLAUDE_CONFIG_DIR": fromShell} }

	// Act and assert
	if got := (Claude{Home: home}).claudeConfigDir(); got != filepath.Join(home, ".claude") {
		t.Errorf("default = %q (the login shell's folder is not passed to the CLI)", got)
	}
	t.Setenv("CLAUDE_CONFIG_DIR", fromEnv)
	if got := (Claude{}).claudeConfigDir(); got != fromEnv {
		t.Errorf("helper env = %q; want %q", got, fromEnv)
	}
	if got := (Claude{ConfigDir: account}).claudeConfigDir(); got != account {
		t.Errorf("account = %q; want %q", got, account)
	}
	if got := (Claude{Home: home, ConfigDir: account}).claudeConfigDir(); got != account {
		t.Errorf("account with a test home = %q; want %q", got, account)
	}
}

func TestClaudeSettingsTargetsFollowTheAccountFolder(t *testing.T) {
	// Arrange: the account folder's settings.json links out of it.
	home := t.TempDir()
	account := filepath.Join(t.TempDir(), "account")
	outside := filepath.Join(t.TempDir(), "real-settings.json")
	for _, dir := range []string{account} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(outside, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(account, "settings.json")); err != nil {
		t.Fatal(err)
	}

	// Act
	paths, names := claudeSettingsTargets((Claude{Home: home, ConfigDir: account}).claudeConfigDir(), home)

	// Assert
	canonicalAccount, _ := sandbox.CanonicalPath(account)
	canonicalOutside, _ := sandbox.CanonicalPath(outside)
	if !slices.Contains(paths, canonicalAccount) || !slices.Contains(paths, canonicalOutside) || !slices.Contains(names, "settings.json") {
		t.Fatalf("paths = %v, names = %v", paths, names)
	}
}
