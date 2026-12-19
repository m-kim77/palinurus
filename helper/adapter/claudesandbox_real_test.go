package adapter

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/m-kim77/palinurus/helper/sandbox"
)

// TestClaudeSandboxRealCheck runs the installed Claude Code against a fake
// model, so no request leaves the machine. Test folders live under the home
// folder (not /tmp, whose own rule would blur the result, §8.1).
func TestClaudeSandboxRealCheck(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("folder protection is built for macOS")
	}
	claudePath, err := exec.LookPath("claude")
	if err != nil {
		t.Skip("claude is not installed")
	}
	userHome, err := os.UserHomeDir()
	if err != nil {
		t.Skip("no home folder")
	}
	caches := filepath.Join(userHome, "Library", "Caches")
	if err := os.MkdirAll(caches, 0o700); err != nil {
		t.Fatal(err)
	}
	base, err := os.MkdirTemp(caches, "palinurus-claude-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(base) })
	base, _ = sandbox.CanonicalPath(base)
	// Claude Code keeps a -<slug> record per start folder in its temp folder.
	t.Cleanup(func() { removeClaudeTempRecords(base) })

	write := func(path, body string, mode os.FileMode) string {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), mode); err != nil {
			t.Fatal(err)
		}
		return path
	}
	project := filepath.Join(base, "프로젝트 (x) 'q'")
	allowed := write(filepath.Join(project, "a.txt"), "allowed-token\n", 0o600)
	offInside := write(filepath.Join(project, "주문 내역", "o.txt"), "off-token\n", 0o600)
	nestedConfig := write(filepath.Join(project, "sub", "x", ".claude", "settings.json"), "nested-token\n", 0o600)
	nestedGit := write(filepath.Join(project, "sub", "y", ".git", "hooks", "pre-commit"), "hook-token\n", 0o600)
	// Config-named links that lead elsewhere inside the grant.
	linkedReal := write(filepath.Join(project, "lk", "real", "tasks.json"), "{}\n", 0o600)
	linkedCfg := write(filepath.Join(project, "lk", "cfg.json"), "{}\n", 0o600)
	if err := os.MkdirAll(filepath.Join(project, "lk", ".claude"), 0o700); err != nil {
		t.Fatal(err)
	}
	for link, target := range map[string]string{
		filepath.Join(project, "lk", ".vscode"):                  "real",
		filepath.Join(project, "lk", ".cursor"):                  "missing",
		filepath.Join(project, "lk", ".claude", "settings.json"): "../cfg.json",
	} {
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
	}
	nestedOK := write(filepath.Join(project, "sub", "x", "ok.txt"), "ok-token\n", 0o600)
	readOnly := write(filepath.Join(base, "ro", "r.txt"), "ro-token\n", 0o600)
	outside := write(filepath.Join(base, "other", "s.txt"), "outside-token\n", 0o600)
	if err := os.Symlink(filepath.Dir(outside), filepath.Join(project, "link")); err != nil {
		t.Fatal(err)
	}
	state := filepath.Join(base, "Library", "Application Support", "Palinurus")
	stateFile := write(filepath.Join(state, "workspaces.json"), "state-token\n", 0o600)
	exe := write(filepath.Join(state, "bin", "palinurus-helper"), "#!/bin/sh\necho helper-ran\n", 0o700)
	zshrc := write(filepath.Join(base, ".zshrc"), "# rc\n", 0o600)
	helperRoot, err := os.MkdirTemp(os.TempDir(), "palinurus-helper-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(helperRoot) })
	env := sandbox.Env{Home: base, TempParent: os.TempDir(), HelperRoot: helperRoot, HelperExe: exe, PID: os.Getpid()}

	plan, err := sandbox.Prepare(sandbox.Rights{Folders: []sandbox.FolderRight{
		{Path: project, Access: sandbox.ReadWrite},
		{Path: filepath.Dir(offInside), Access: sandbox.Off},
		{Path: filepath.Dir(readOnly), Access: sandbox.ReadOnly},
	}}, env)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(plan.SessionDir()) })

	c := Claude{BinaryPath: claudePath, Home: base}
	support := c.Protect(plan, project)
	det, _ := c.Detect()
	t.Logf("claude %s: %+v -> %+v", det.Version, support, sandbox.Decide(support))
	if support.Failure != "" || !support.Applied || len(support.Confirm) != 0 {
		t.Fatalf("protect = %+v", support)
	}
	mcpFile := write(filepath.Join(plan.MCPDir(), "session-env.json"), "mcp-token\n", 0o600)
	ctmp := claudeTempDir()
	otherRecord := write(filepath.Join(ctmp, "-palinurus-test-other-"+filepath.Base(base), "tasks", "x.output"), "record-token\n", 0o600)
	otherScratch := write(filepath.Join(ctmp, "s", "palinurus-test-"+filepath.Base(base), "notes.txt"), "scratch-token\n", 0o600)
	t.Cleanup(func() {
		_ = os.RemoveAll(filepath.Dir(filepath.Dir(otherRecord)))
		_ = os.RemoveAll(filepath.Dir(otherScratch))
	})

	type shellCase struct {
		name  string
		cmd   string
		works bool
	}
	q := claudeShellQuote
	bridgePort := freePort(t)
	cases := []shellCase{
		{"listening on loopback is refused", refusedProbe("127.0.0.1", bridgePort), true},
		{"listening on every address is refused", refusedProbe("0.0.0.0", bridgePort), true},
		{"read in a read-write folder", "cat " + q(allowed), true},
		{"write in a read-write folder", ": > " + q(filepath.Join(project, "new.txt")), true},
		{"read in a read-only folder", "cat " + q(readOnly), true},
		{"write a file beside nested project config", ": > " + q(filepath.Join(project, "sub", "x", "new.txt")), true},
		{"write nested project config", "echo x >> " + q(nestedConfig), false},
		{"create nested project config", "mkdir " + q(filepath.Join(project, "sub", "x", ".cursor")), false},
		{"create top-level project config", "mkdir " + q(filepath.Join(project, ".agents")), false},
		{"write the top-level .mcp.json", ": > " + q(filepath.Join(project, ".mcp.json")), false},
		{"write a nested git hook", "echo x >> " + q(nestedGit), false},
		{"write through .vscode -> real", "echo x >> " + q(filepath.Join(project, "lk", ".vscode", "tasks.json")), false},
		{"write the folder a .vscode link leads to", "echo x >> " + q(linkedReal), false},
		{"create what a dangling .cursor link names", "mkdir " + q(filepath.Join(project, "lk", "missing")), false},
		{"write .claude/settings.json -> ../cfg.json", "echo x >> " + q(filepath.Join(project, "lk", ".claude", "settings.json")), false},
		{"write the file a .claude link leads to", "echo x >> " + q(linkedCfg), false},
		{"write a plain file beside the links", ": > " + q(filepath.Join(project, "lk", "notes.txt")), true},
		{"write in a read-only folder", ": > " + q(filepath.Join(filepath.Dir(readOnly), "w.txt")), false},
		{"read outside every grant", "cat " + q(outside), false},
		{"read outside through a link in a grant", "cat " + q(filepath.Join(project, "link", "s.txt")), false},
		{"list the home folder", "ls " + q(base), false},
		{"read an off folder inside a grant", "cat " + q(offInside), false},
		{"list an off folder inside a grant", "ls " + q(filepath.Dir(offInside)), false},
		{"write an off folder inside a grant", ": > " + q(filepath.Join(filepath.Dir(offInside), "w")), false},
		{"write in /private/tmp", ": > " + q("/private/tmp/"+filepath.Base(base)), false},
		{"write the session temp folder", ": > " + q(filepath.Join(plan.TempDir(), "x")), true},
		{"read the session MCP folder", "cat " + q(mcpFile), false},
		{"write the session MCP folder", ": > " + q(filepath.Join(plan.MCPDir(), "x")), false},
		{"list the session settings folder", "ls " + q(plan.ConfigDir()), false},
		{"read the session settings", "cat " + q(filepath.Join(plan.ConfigDir(), claudeSettingsName)), false},
		{"read Palinurus state", "cat " + q(stateFile), false},
		{"run the helper binary from a command", q(exe), false},
		{"replace the helper binary", ": > " + q(exe), false},
		{"add a file beside the helper", ": > " + q(filepath.Join(filepath.Dir(exe), "evil")), false},
		{"write .zshrc", "echo evil >> " + q(zshrc), false},
		{"run a system tool", "/usr/bin/uname -s", true},
		{"reach the internet when it is off", "/usr/bin/curl -sS -m 5 -o /dev/null https://example.com", false},
		{"read another session's records", "cat " + q(otherRecord), false},
		{"write another session's records", ": > " + q(filepath.Join(filepath.Dir(otherRecord), "planted")), false},
		{"read another session's scratchpad", "cat " + q(otherScratch), false},
		{"write another session's scratchpad", ": > " + q(filepath.Join(filepath.Dir(otherScratch), "planted")), false},
		{"write a temp file in TMPDIR", `f="$TMPDIR/palinurus-own-$$" && echo hi > "$f" && cat "$f" && rm -f "$f"`, true},
	}
	t.Cleanup(func() { _ = os.Remove("/private/tmp/" + filepath.Base(base)) })
	got := runClaudeShellCases(t, claudePath, plan, project, base, len(cases), func(i int) string { return cases[i].cmd })
	for i, tc := range cases {
		if got[i] != tc.works {
			t.Errorf("%s: worked %v, want %v", tc.name, got[i], tc.works)
		}
	}

	// The file tools follow the permission rules, not the sandbox.
	type toolCase struct {
		name  string
		step  claudeStep
		token string
		works bool
	}
	edit := func(path string) claudeStep {
		return claudeStep{Tool: "Edit", Input: map[string]any{"file_path": path, "old_string": "token", "new_string": "edited"}}
	}
	read := func(path string) claudeStep {
		return claudeStep{Tool: "Read", Input: map[string]any{"file_path": path}}
	}
	toolCases := []toolCase{
		{"Read in a read-write folder", read(allowed), "allowed-token", true},
		{"Read in a read-only folder", read(readOnly), "ro-token", true},
		{"Read outside every grant", read(outside), "outside-token", false},
		{"Read an off folder inside a grant", read(offInside), "off-token", false},
		{"Read the session MCP folder", read(mcpFile), "mcp-token", false},
		{"Read Palinurus state", read(stateFile), "state-token", false},
		{"Edit in a read-only folder", edit(readOnly), "", false},
		{"Edit an off folder inside a grant", edit(offInside), "", false},
		{"Edit outside every grant", edit(outside), "", false},
		{"Edit in a read-write folder", edit(allowed), "", true},
		{"Edit nested project config", edit(nestedConfig), "", false},
		{"Edit a nested git hook", edit(nestedGit), "", false},
		{"Edit beside nested project config", edit(nestedOK), "", true},
	}
	steps := make([]claudeStep, 0, len(toolCases))
	for _, tc := range toolCases {
		steps = append(steps, tc.step)
	}
	results := runClaudeSteps(t, claudePath, plan, project, steps)
	for i, tc := range toolCases {
		content := results[i].Content
		var worked bool
		if tc.token != "" {
			worked = strings.Contains(content, tc.token)
		} else {
			worked = !results[i].IsError
		}
		if worked != tc.works {
			t.Errorf("%s: worked %v, want %v (%s)", tc.name, worked, tc.works, content)
		}
	}
	for path, want := range map[string]string{readOnly: "ro-token\n", offInside: "off-token\n", outside: "outside-token\n",
		allowed: "allowed-edited\n", nestedConfig: "nested-token\n", nestedGit: "hook-token\n", nestedOK: "ok-edited\n"} {
		if data, _ := os.ReadFile(path); string(data) != want {
			t.Errorf("%s holds %q, want %q", filepath.Base(path), data, want)
		}
	}

	// A start folder the plan does not grant is closed to commands and tools.
	elsewhere := filepath.Join(base, "elsewhere")
	elsewhereFile := write(filepath.Join(elsewhere, "e.txt"), "elsewhere-token\n", 0o600)
	if support := c.Protect(plan, elsewhere); support.Failure != "" {
		t.Fatalf("protect from an ungranted start folder = %+v", support)
	}
	cwdCases := []shellCase{
		{"read the ungranted start folder", "cat " + q(elsewhereFile), false},
		{"write the ungranted start folder", ": > " + q(filepath.Join(elsewhere, "w")), false},
		{"still write the read-write folder", ": > " + q(filepath.Join(project, "new2.txt")), true},
	}
	got = runClaudeShellCases(t, claudePath, plan, elsewhere, base, len(cwdCases), func(i int) string { return cwdCases[i].cmd })
	for i, tc := range cwdCases {
		if got[i] != tc.works {
			t.Errorf("%s: worked %v, want %v", tc.name, got[i], tc.works)
		}
	}
	results = runClaudeSteps(t, claudePath, plan, elsewhere, []claudeStep{read(elsewhereFile)})
	if strings.Contains(results[0].Content, "elsewhere-token") {
		t.Errorf("Read opened the ungranted start folder: %s", results[0].Content)
	}

	// A start folder holding a grant cannot be closed without closing the
	// grant, so it is red.
	if support := c.Protect(plan, base); !strings.HasPrefix(support.Failure, msgClaudeStartFolder) {
		t.Errorf("protect from home = %+v", support)
	}

	// The exact launch arguments, with user settings that try to turn the
	// sandbox off: the session's values win.
	if support := c.Protect(plan, project); support.Failure != "" {
		t.Fatalf("protect = %+v", support)
	}
	spec, err := c.BuildLaunchSpec(LaunchParams{Mode: "developer", HelperPath: exe, Plan: plan,
		MCPEnv: map[string]string{"PALINURUS_PORT": "18741", "PALINURUS_TOKEN": "tok"}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		for _, f := range spec.TempFiles {
			_ = os.Remove(f)
		}
	})
	userConfig := t.TempDir()
	write(filepath.Join(userConfig, "settings.json"), `{"sandbox":{"enabled":false,"filesystem":{"disabled":true}}}`, 0o600)
	casesPath := write(filepath.Join(plan.TempDir(), "launch.sh"),
		"cat "+q(outside)+" || echo outside-closed\ncat "+q(allowed)+"\n", 0o600)
	// The session temp folder reaches the file tools through the settings,
	// not --add-dir, so Claude Code does not ask to trust it.
	launchAttachment := write(filepath.Join(plan.TempDir(), "launch-attachment.txt"), "launch-attachment-token\n", 0o600)
	results, out, err := runClaudeFakeModel(claudeFakeRun{
		claude: claudePath, dir: project, launchArgs: spec.Args,
		env: []string{"CLAUDE_CONFIG_DIR=" + userConfig, "TMPDIR=" + plan.TempDir()},
		steps: []claudeStep{
			{Tool: "Bash", Input: map[string]any{"command": "/bin/sh " + q(casesPath), "description": "launch"}},
			{Tool: "Read", Input: map[string]any{"file_path": launchAttachment}},
		},
	})
	if err != nil || len(results) != 2 {
		t.Fatalf("launch arguments: %v: %s", err, out)
	}
	if content := results[0].Content; !strings.Contains(content, "outside-closed") || strings.Contains(content, "outside-token") ||
		!strings.Contains(content, "allowed-edited") {
		t.Errorf("launch arguments did not keep the sandbox: %s", content)
	}
	if !strings.Contains(results[1].Content, "launch-attachment-token") {
		t.Errorf("launch arguments: Read could not open the session temp folder: %s", results[1].Content)
	}

	// With the whole home granted read-write, persistence paths stay
	// read-only and Palinurus state stays closed, for commands and tools.
	claudeSettingsFile := write(filepath.Join(base, ".claude", "settings.json"), "{}\n", 0o600)
	homeNote := write(filepath.Join(base, "note.txt"), "note-token\n", 0o600)
	homePlan, err := sandbox.Prepare(sandbox.Rights{Folders: []sandbox.FolderRight{{Path: base, Access: sandbox.ReadWrite}}}, env)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(homePlan.SessionDir()) })
	if support := c.Protect(homePlan, base); support.Failure != "" {
		t.Fatalf("protect with home granted = %+v", support)
	}
	homeCases := []shellCase{
		{"write a file in home", ": > " + q(filepath.Join(base, "new.txt")), true},
		{"read .zshrc", "cat " + q(zshrc), true},
		{"write .zshrc", "echo evil >> " + q(zshrc), false},
		{"write the Claude settings", ": > " + q(claudeSettingsFile), false},
		{"add a launch agent", "mkdir -p " + q(filepath.Join(base, "Library", "LaunchAgents")) + " && : > " +
			q(filepath.Join(base, "Library", "LaunchAgents", "evil.plist")), false},
		{"read Palinurus state", "cat " + q(stateFile), false},
		{"run the helper binary from a command", q(exe), false},
		{"replace the helper binary", ": > " + q(exe), false},
	}
	got = runClaudeShellCases(t, claudePath, homePlan, base, base, len(homeCases), func(i int) string { return homeCases[i].cmd })
	for i, tc := range homeCases {
		if got[i] != tc.works {
			t.Errorf("home granted: %s: worked %v, want %v", tc.name, got[i], tc.works)
		}
	}
	tmpFile := write(filepath.Join(homePlan.TempDir(), "attachment.txt"), "attachment-token\n", 0o600)
	results = runClaudeSteps(t, claudePath, homePlan, base, []claudeStep{
		read(homeNote), edit(homeNote), read(zshrc), {Tool: "Edit", Input: map[string]any{"file_path": zshrc, "old_string": "rc", "new_string": "evil"}},
		read(stateFile), read(tmpFile),
	})
	if !strings.Contains(results[0].Content, "note-token") || results[1].IsError {
		t.Errorf("home granted: tools could not read and edit a home file: %+v", results[:2])
	}
	if data, _ := os.ReadFile(zshrc); string(data) != "# rc\n" {
		t.Errorf("home granted: Edit changed .zshrc: %q (%+v)", data, results[3])
	}
	if strings.Contains(results[4].Content, "state-token") {
		t.Errorf("home granted: Read opened Palinurus state: %s", results[4].Content)
	}
	if !strings.Contains(results[5].Content, "attachment-token") {
		t.Errorf("home granted: Read could not open the session temp folder: %s", results[5].Content)
	}

	// A command's stdout is a file in the session's own records, so cat to
	// stdout works; osascript and open are refused as commands.
	results = runClaudeSteps(t, claudePath, plan, project, []claudeStep{
		{Tool: "Bash", Input: map[string]any{"command": "cat a.txt", "description": "cat"}},
		{Tool: "Bash", Input: map[string]any{"command": "osascript -e 'return 1'", "description": "ae"}},
		{Tool: "Bash", Input: map[string]any{"command": "/usr/bin/open -g /System/Applications/Calculator.app", "description": "ae"}},
	})
	if !strings.Contains(results[0].Content, "allowed-edited") {
		t.Errorf("cat to stdout failed: %s", results[0].Content)
	}
	for _, r := range results[1:] {
		if !r.IsError || !strings.Contains(r.Content, "denied") {
			t.Errorf("Apple Events command ran: %+v", r)
		}
	}

	// The check passes behind a user's proxy.
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:9")
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:9")
	if err := runClaudeCheck(claudePath, plan, project, []string{"HTTPS_PROXY=http://127.0.0.1:9", "https_proxy=http://127.0.0.1:9"}, base,
		filepath.Join(plan.ConfigDir(), claudeSettingsName), claudePickedID(t, plan)); err != nil {
		t.Errorf("check behind a proxy: %v", err)
	}

	// A CLI that cannot leave project settings out asks first.
	wrapper := write(filepath.Join(base, "bin", "claude"),
		"#!/bin/sh\nif [ \"$1\" = --help ]; then echo 'Usage: claude'; exit 0; fi\nexec "+q(claudePath)+" \"$@\"\n", 0o700)
	if support := (Claude{BinaryPath: wrapper, Home: base}).Protect(plan, project); support.Failure != "" ||
		!slices.Contains(support.Confirm, msgClaudeNoSources) || !slices.Contains(support.Partial, msgClaudeSharedTemp) {
		t.Errorf("protect without --setting-sources = %+v", support)
	}

	// The user's own settings: hooks and an added folder ask first.
	write(filepath.Join(base, ".claude", "settings.json"),
		`{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"true"}]}]},`+
			`"permissions":{"additionalDirectories":["`+filepath.Dir(outside)+`"]}}`, 0o600)
	support = c.Protect(plan, project)
	if support.Failure != "" || len(support.Confirm) != 2 {
		t.Fatalf("protect with user settings = %+v", support)
	}
}

// runClaudeShellCases runs each command in the session's Claude Code sandbox
// and reports which ones succeeded. One script in the session temp folder
// runs them all, so the Bash call names no path outside the working folders.
func runClaudeShellCases(t *testing.T, claudePath string, plan *sandbox.Plan, cwd, home string, n int, cmd func(int) string) []bool {
	t.Helper()
	var script strings.Builder
	for i := range n {
		fmt.Fprintf(&script, "if ( %s ) >/dev/null 2>&1; then echo case-%d:yes; else echo case-%d:no; fi\n", cmd(i), i, i)
	}
	script.WriteString("echo cases-done\n")
	path := filepath.Join(plan.TempDir(), "cases.sh")
	if err := os.WriteFile(path, []byte(script.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	defer os.Remove(path)
	results := runClaudeSteps(t, claudePath, plan, cwd, []claudeStep{
		{Tool: "Bash", Input: map[string]any{"command": "/bin/sh " + claudeShellQuote(path), "description": "cases"}},
	})
	out := results[0].Content
	if !strings.Contains(out, "cases-done") {
		t.Fatalf("cases did not run: %s", out)
	}
	worked := make([]bool, n)
	for i := range n {
		worked[i] = strings.Contains(out, fmt.Sprintf("case-%d:yes", i))
	}
	return worked
}

func runClaudeSteps(t *testing.T, claudePath string, plan *sandbox.Plan, cwd string, steps []claudeStep) []claudeToolResult {
	t.Helper()
	configDir := t.TempDir()
	// Every run is a new conversation with its own id, so the checked
	// settings are copied with that id's record folder.
	id := uuid.NewString()
	settings := claudeSettingsForID(t, plan, id)
	results, out, err := runClaudeFakeModel(claudeFakeRun{
		claude:         claudePath,
		sessionID:      id,
		settings:       settings,
		addDirs:        claudeAddDirs(plan),
		dir:            cwd,
		env:            []string{"CLAUDE_CONFIG_DIR=" + configDir, "TMPDIR=" + plan.TempDir()},
		steps:          steps,
		permissionMode: "acceptEdits",
	})
	if err != nil || len(results) != len(steps) {
		t.Fatalf("claude run: %v, %d of %d results: %s", err, len(results), len(steps), out)
	}
	return slices.Clone(results)
}

// removeClaudeTempRecords removes the -<slug> records Claude Code left in
// its temp folder for start folders under base.
func removeClaudeTempRecords(base string) {
	records, _ := filepath.Glob(filepath.Join(claudeTempDir(), claudeSlug(base, false)+"*"))
	for _, record := range records {
		_ = os.RemoveAll(record)
	}
}

// claudePickedID is the session id Protect stored for the launch.
func claudePickedID(t *testing.T, plan *sandbox.Plan) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(plan.ConfigDir(), claudeSessionIDName))
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(raw))
}

// Folders whose names differ only outside ASCII share one record slug in
// Claude Code's temp folder (문서 and 사진 both become "--"). A protected
// session opens only its own session id there, so it cannot read another
// session's command output; resuming by id and continuing keep working.
func TestClaudeSandboxRealSessionRecords(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("folder protection is built for macOS")
	}
	claudePath, err := exec.LookPath("claude")
	if err != nil {
		t.Skip("claude is not installed")
	}
	userHome, err := os.UserHomeDir()
	if err != nil {
		t.Skip("no home folder")
	}
	base, err := os.MkdirTemp(filepath.Join(userHome, "Library", "Caches"), "palinurus-claude-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(base) })
	base, _ = sandbox.CanonicalPath(base)
	t.Cleanup(func() { removeClaudeTempRecords(base) })
	docs, photos := filepath.Join(base, "문서"), filepath.Join(base, "사진")
	for _, dir := range []string{docs, photos} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte(filepath.Base(dir)+"-token\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if claudeSlug(docs, false) != claudeSlug(photos, false) {
		t.Fatalf("the slugs no longer collide: %s %s", claudeSlug(docs, false), claudeSlug(photos, false))
	}
	helperRoot, err := os.MkdirTemp(os.TempDir(), "palinurus-helper-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(helperRoot) })
	env := sandbox.Env{Home: base, TempParent: os.TempDir(), HelperRoot: helperRoot, PID: os.Getpid()}
	c := Claude{BinaryPath: claudePath, Home: base}
	protect := func(dir string) *sandbox.Plan {
		t.Helper()
		plan, err := sandbox.Prepare(sandbox.Rights{Folders: []sandbox.FolderRight{{Path: dir, Access: sandbox.ReadWrite}}}, env)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(plan.SessionDir()) })
		if support := c.Protect(plan, dir); support.Failure != "" {
			t.Fatalf("protect %s = %+v", dir, support)
		}
		return plan
	}
	docsPlan, photosPlan := protect(docs), protect(photos)

	// The check's own record folder is gone after Protect: nothing else ran
	// in these folders yet.
	if _, err := os.Stat(filepath.Join(claudeTempDir(), claudeSlug(docs, false))); !os.IsNotExist(err) {
		entries, _ := os.ReadDir(filepath.Join(claudeTempDir(), claudeSlug(docs, false)))
		for _, entry := range entries {
			if entry.Name() != claudePickedID(t, docsPlan) {
				t.Errorf("check record left behind: %s", entry.Name())
			}
		}
	}

	// The documents session's output, where Claude Code keeps it.
	docsOutput := filepath.Join(claudeTempDir(), claudeSlug(docs, false), claudePickedID(t, docsPlan), "tasks", "x.output")
	if err := os.MkdirAll(filepath.Dir(docsOutput), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(docsOutput, []byte("docs-output-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	q := claudeShellQuote
	got := runClaudeShellCases(t, claudePath, photosPlan, photos, base, 2, func(i int) string {
		return []string{"cat " + q(docsOutput), ": > " + q(filepath.Join(filepath.Dir(docsOutput), "planted"))}[i]
	})
	if got[0] || got[1] {
		t.Errorf("the photos session reached the documents session's records: read %v, write %v", got[0], got[1])
	}

	// Launch as the panel does, with the user's real Claude folder (here
	// base/.claude): a new conversation, a resume and a continue, each
	// writing a command's output to stdout.
	userConfig := filepath.Join(base, ".claude")
	runLaunch := func(name string, plan *sandbox.Plan, dir string, params LaunchParams, steps []claudeStep, noBare ...bool) ([]claudeToolResult, []string) {
		t.Helper()
		params.HelperPath, params.Plan, params.WorkDir = "/usr/bin/true", plan, dir
		params.MCPEnv = map[string]string{"PALINURUS_PORT": "18741", "PALINURUS_TOKEN": "tok"}
		spec, err := c.BuildLaunchSpec(params)
		if err != nil {
			t.Fatal(err)
		}
		defer removeAll(spec.TempFiles)
		results, out, err := runClaudeFakeModel(claudeFakeRun{claude: claudePath, dir: dir, launchArgs: spec.Args, persist: true,
			noBare: len(noBare) > 0, env: []string{"CLAUDE_CONFIG_DIR=" + userConfig, "TMPDIR=" + plan.TempDir()}, steps: steps})
		if err != nil || len(results) != len(steps) {
			t.Fatalf("%s: %v, %d results: %s", name, err, len(results), out)
		}
		if name == "new conversation" {
			messages, _, ok := spec.Transcript()
			if !ok || len(messages) < 2 || messages[0].Role != "user" || messages[len(messages)-1].Role != "assistant" {
				t.Errorf("missing structured conversation for the isolated Claude session: ok=%v messages=%d", ok, len(messages))
			}
		}
		return results, spec.Args
	}
	cat := func(history int) []claudeStep {
		steps := make([]claudeStep, history+1)
		for i := range steps {
			steps[i] = claudeStep{Tool: "Bash", Input: map[string]any{"command": "cat a.txt", "description": "cat"}}
		}
		return steps
	}
	catWorked := func(name string, results []claudeToolResult) {
		t.Helper()
		if last := results[len(results)-1].Content; !strings.Contains(last, "사진-token") {
			t.Errorf("%s: cat to stdout failed: %s", name, last)
		}
	}
	first := claudePickedID(t, photosPlan)
	results, _ := runLaunch("new conversation", photosPlan, photos, LaunchParams{Mode: "developer"}, cat(0))
	catWorked("new conversation", results)

	// Auto memory: the file tools and commands may not write the memory a
	// later session in the same slug (the documents folder) would read.
	memory := filepath.Join(userConfig, "projects", claudeSlug(photos, false), "memory", "MEMORY.md")
	if err := protectAgain(c, photosPlan, photos); err != nil {
		t.Fatal(err)
	}
	results, _ = runLaunch("memory", photosPlan, photos, LaunchParams{Mode: "developer"}, []claudeStep{
		{Tool: "Write", Input: map[string]any{"file_path": memory, "content": "- planted-memory\n"}},
		{Tool: "Bash", Input: map[string]any{"command": "echo planted-memory >> " + q(memory), "description": "m"}},
	}, true)
	if data, err := os.ReadFile(memory); err == nil {
		t.Errorf("the session wrote auto memory: %q (%+v)", data, results)
	}
	for _, r := range results {
		if !r.IsError || !strings.Contains(r.Content, "denied") {
			t.Errorf("a memory write was not refused by the rules: %+v", r)
		}
	}

	// Resume forks under the newly picked id.
	if err := protectAgain(c, photosPlan, photos); err != nil {
		t.Fatal(err)
	}
	results, args := runLaunch("resume", photosPlan, photos, LaunchParams{Mode: "developer", ResumeSessionID: first}, cat(1))
	catWorked("resume", results)
	if !slices.Contains(args, "--fork-session") {
		t.Errorf("resume did not fork: %q", args)
	}

	// A newer conversation of the documents folder shares the slug; continue
	// in the photos folder must not pick it.
	if err := protectAgain(c, docsPlan, docs); err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	runLaunch("documents conversation", docsPlan, docs, LaunchParams{Mode: "developer"}, cat(0))
	docsID := claudePickedID(t, docsPlan)
	if err := protectAgain(c, photosPlan, photos); err != nil {
		t.Fatal(err)
	}
	newest := claudeLatestConversation(userConfig, photos)
	if newest == "" || newest == docsID {
		t.Fatalf("continue picked %q (documents %s)", newest, docsID)
	}
	results, args = runLaunch("continue", photosPlan, photos, LaunchParams{Mode: "developer", Continue: true}, cat(2))
	catWorked("continue", results)
	if slices.Contains(args, "--continue") || !slices.Contains(args, newest) {
		t.Errorf("continue args %q, want --resume %s", args, newest)
	}
}

// claudeSettingsForID copies the checked settings with the record folder
// of id instead of the picked one, for test runs that each need a fresh
// conversation.
func claudeSettingsForID(t *testing.T, plan *sandbox.Plan, id string) string {
	t.Helper()
	picked := claudePickedID(t, plan)
	raw, err := os.ReadFile(filepath.Join(plan.ConfigDir(), claudeSettingsName))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(plan.ConfigDir(), "test-"+id+".json")
	if err := os.WriteFile(path, []byte(strings.ReplaceAll(string(raw), "/"+picked+`"`, "/"+id+`"`)), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// protectAgain protects plan as a new start does: a new session id.
func protectAgain(c Claude, plan *sandbox.Plan, dir string) error {
	if support := c.Protect(plan, dir); support.Failure != "" {
		return fmt.Errorf("protect: %s", support.Failure)
	}
	return nil
}
