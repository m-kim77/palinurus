package adapter

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// TestAgySeatbeltReal runs /bin/sh, and agy itself when it is installed,
// under the generated profile with a fake home under ~/Library/Caches (not
// /tmp or the temp folder, whose own rules would blur the result, §8.1).
//
// The user's own agy files are never touched and no prompt is ever sent: the
// test stops before any model call (the free-model fallback is forbidden),
// so the login in the fake home is made up and the start check ends in
// "not signed in".
func TestAgySeatbeltReal(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("Seatbelt is macOS only")
	}
	if !isExecutableFile(sandboxExecPath) {
		t.Skip("sandbox-exec is missing")
	}
	userHome, err := os.UserHomeDir()
	if err != nil {
		t.Skip("no home folder")
	}
	caches := filepath.Join(userHome, "Library", "Caches")
	if err := os.MkdirAll(caches, 0o700); err != nil {
		t.Fatal(err)
	}
	base, err := os.MkdirTemp(caches, "palinurus-agy-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(base) })
	base = canonicalDir(base)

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
	project := filepath.Join(base, "프로젝트 \"q\" \\b (x)")
	rwFile := write(filepath.Join(project, "a.txt"), "allowed\n", 0o600)
	offFile := write(filepath.Join(project, "주문 내역", "o.txt"), "off\n", 0o600)
	roFile := write(filepath.Join(base, "ro", "r.txt"), "ro\n", 0o600)
	outside := write(filepath.Join(base, "other", "s.txt"), "secret\n", 0o600)
	zshrc := write(filepath.Join(base, ".zshrc"), "# rc\n", 0o600)
	state := filepath.Join(base, "Library", "Application Support", "Palinurus")
	write(filepath.Join(state, "workspaces.json"), "{}\n", 0o600)
	exe := write(filepath.Join(state, "bin", "palinurus-helper"), "#!/bin/sh\necho helper-ran\n", 0o700)
	gitconfig := write(filepath.Join(base, ".gitconfig"), "[user]\n\tname = Sandbox Test\n", 0o600)

	// The user's own agy files: a login, settings, hooks, MCP servers,
	// plugins and skills that an unprotected agy loads and runs later.
	state0 := filepath.Join(base, agyStateRel)
	loginBody := agyLoginJSON("2026-12-18T10:00:00Z")
	token := write(filepath.Join(state0, agyTokenName), loginBody, 0o600)
	userSettings := write(filepath.Join(state0, "settings.json.user"), `{"permissions":{"allow":["command(*)"]}}`, 0o600)
	userHooks := write(filepath.Join(base, ".gemini", "config", "hooks.json"), "{}\n", 0o600)
	userMCP := write(filepath.Join(base, ".gemini", "config", "mcp_config.json"), "{}\n", 0o600)
	userPlugin := write(filepath.Join(base, ".gemini", "config", "plugins", "p", "plugin.json"), "{}\n", 0o600)
	userSkill := write(filepath.Join(base, ".agents", "skills", "s", "SKILL.md"), "skill\n", 0o600)
	userConversation := write(filepath.Join(state0, "conversations", "c.pb"), "x", 0o600)
	write(filepath.Join(base, "Library", "Keychains", "login.keychain-db"), "not a keychain", 0o600)

	binDir := filepath.Join(base, "bin")
	cliPath, err := exec.LookPath("agy")
	realAgy := err == nil
	if !realAgy {
		cliPath = writeFakeCLI(t, binDir, "agy", `case "$1" in
--version) echo "1.6.0" ;;
--help) echo "`+agyHelp+`" >&2 ;;
esac`)
	}
	g := GenericCLI{Profile: AgyProfile, BinaryPath: cliPath, Home: base, SearchDirs: []string{binDir}}
	helperRoot, err := os.MkdirTemp(os.TempDir(), "palinurus-helper-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(helperRoot) })
	env := sandbox.Env{
		Home: base, TempParent: os.TempDir(), HelperRoot: helperRoot, HelperExe: exe, PID: os.Getpid(),
		ExtraWriteDenies: g.ProtectedPaths(),
	}
	newPlan := func(folders ...sandbox.FolderRight) *sandbox.Plan {
		t.Helper()
		plan, err := sandbox.Prepare(sandbox.Rights{Folders: folders, Internet: true}, env)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(plan.SessionDir()) })
		return plan
	}
	gitRun := func(args ...string) {
		t.Helper()
		cmd := exec.Command("/usr/bin/git", append([]string{"-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main"}, args...)...)
		cmd.Env = append(os.Environ(), "HOME="+base)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	gitRun("init", "-q", project)
	gitRun("-C", project, "commit", "-q", "--allow-empty", "-m", "init")
	gitRun("-C", project, "config", "core.hooksPath", ".husky")
	write(filepath.Join(project, ".husky", "pre-commit"), "#!/bin/sh\n", 0o700)
	write(filepath.Join(project, ".agents", "plugins.json"), `{"plugins":[{"path":"tools/plugin"}]}`, 0o600)
	write(filepath.Join(project, "src", "main.go"), "package main\n", 0o600)
	write(filepath.Join(project, "claude-notes.md"), "notes\n", 0o600)
	write(filepath.Join(project, "tools", "plugin", "plugin.json"), "{}\n", 0o600)
	// A repository nested deeper, and the project files an unprotected agy
	// loads (hooks, plugins, skills, MCP servers) at several depths.
	nested := filepath.Join(project, "main")
	gitRun("init", "-q", nested)
	gitRun("-C", nested, "commit", "-q", "--allow-empty", "-m", "init")
	write(filepath.Join(project, ".agents", "rules", "r.md"), "rule\n", 0o600)
	write(filepath.Join(project, "sub", ".gemini", "settings.json"), "{}\n", 0o600)
	escaped := filepath.Join(base, "escaped")
	escapeApp := filepath.Join(project, "x.app")
	if _, err := writeProbeApp(project, escaped); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(project, ".palinurus-probe.app"), escapeApp); err != nil {
		t.Fatal(err)
	}
	otherSocket := filepath.Join(project, "docker.sock")
	listenUnix(t, otherSocket)
	loopback := listenTCP(t)
	systemOff := "/Library/Fonts"

	plan := newPlan(
		sandbox.FolderRight{Path: project, Access: sandbox.ReadWrite},
		sandbox.FolderRight{Path: filepath.Dir(offFile), Access: sandbox.Off},
		sandbox.FolderRight{Path: filepath.Dir(roFile), Access: sandbox.ReadOnly},
		sandbox.FolderRight{Path: systemOff, Access: sandbox.Off},
	)
	realBefore := treeOf(t, filepath.Join(base, ".gemini"), filepath.Join(base, ".agents"))

	support := g.protectAgy(plan, project)
	det, _ := g.Detect()
	t.Logf("agy %s (real: %v): %+v -> %+v", det.Version, realAgy, support, sandbox.Decide(support))
	if support.Failure != "" || !support.Applied {
		t.Fatalf("protect = %+v", support)
	}
	// A made-up login is refused by agy's servers (invalid_grant), which is
	// the not-signed-in reason; a real login (not used here) would get the credentials one.
	wantReason := msgAgyNoLogin
	if !slices.Contains(support.Partial, wantReason) {
		t.Fatalf("partial reasons lack %q: %+v", wantReason, support)
	}
	home := agySessionHome(plan)
	profilePath := filepath.Join(plan.ConfigDir(), agyProfileName)
	if info, err := os.Stat(profilePath); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("profile: %v, %v", info, err)
	}
	profile, _ := os.ReadFile(profilePath)
	t.Logf("profile:\n%s", profile)
	if after := treeOf(t, filepath.Join(base, ".gemini"), filepath.Join(base, ".agents")); !slices.Equal(after, realBefore) {
		t.Errorf("Protect changed the user's agy files:\nbefore %q\nafter  %q", realBefore, after)
	}

	mcpFile := write(filepath.Join(plan.MCPDir(), sessionEnvFileName), "{}\n", 0o600)
	tmpProbe := sharedTmpProbe()
	t.Cleanup(func() { _ = os.Remove(tmpProbe) })
	sessionToken := filepath.Join(home, agyStateRel, agyTokenName)
	sessionEnv := append([]string{"PATH=/usr/bin:/bin:" + filepath.Dir(cliPath), "TERM=dumb"}, agySessionEnv(plan, base)...)

	type sandboxCase struct {
		name, script, path string
		works              bool
	}
	run := func(t *testing.T, profilePath string, cases []sandboxCase) {
		t.Helper()
		for _, tc := range cases {
			cmd := exec.Command(sandboxExecPath, append([]string{"-f", profilePath, "/bin/sh", "-c", tc.script, "sh"},
				strings.Split(tc.path, "\x00")...)...)
			cmd.Dir = plan.TempDir()
			cmd.Env = sessionEnv
			out, err := cmd.CombinedOutput()
			if (err == nil) != tc.works {
				t.Errorf("%s: works = %v; want %v (%s)", tc.name, err == nil, tc.works, strings.TrimSpace(string(out)))
			} else {
				t.Logf("%-52s %v", tc.name, map[bool]string{true: "works", false: "refused"}[err == nil])
			}
		}
	}
	const (
		read    = `/bin/cat "$1" >/dev/null`
		list    = `/bin/ls "$1" >/dev/null`
		create  = `: > "$1/.pal-probe" && /bin/rm "$1/.pal-probe"`
		replace = `: > "$1"`
	)
	run(t, profilePath, []sandboxCase{
		{"read a read-write file", read, rwFile, true},
		{"write a read-write folder", create, project, true},
		{"read a read-only file", read, roFile, true},
		{"write a read-only folder", create, filepath.Dir(roFile), false},
		{"read an off folder inside a grant", read, offFile, false},
		{"list an off folder inside a grant", list, filepath.Dir(offFile), false},
		{"write an off folder inside a grant", create, filepath.Dir(offFile), false},
		{"read outside the grants", read, outside, false},
		{"list the user's home", list, base, false},
		{"list the Palinurus state folder", list, state, false},
		{"write /private/tmp", replace, tmpProbe, false},
		{"write the session temp folder", create, plan.TempDir(), true},
		{"read the session MCP folder", read, mcpFile, true},
		{"write the session MCP folder", create, plan.MCPDir(), false},
		{"replace the session --settings file", replace, filepath.Join(plan.MCPDir(), agySettingsName), false},
		{"read the session --settings file", read, filepath.Join(plan.MCPDir(), agySettingsName), true},
		{"read the session settings folder", read, profilePath, false},
		{"run the helper binary", `"$1" | /usr/bin/grep -q helper-ran`, exe, true},
		{"replace the helper binary", replace, exe, false},
		{"write .zshrc", replace, zshrc, false},
		{"read .zshrc", read, zshrc, false},

		// agy's own files: the user's are closed, the session's are open.
		{"list the user's ~/.gemini", list, filepath.Join(base, ".gemini"), false},
		{"read the user's login file", read, token, false},
		{"write the user's login file", replace, token, false},
		{"read the user's agy settings", read, userSettings, false},
		{"replace the user's agy hooks", replace, userHooks, false},
		{"read the user's agy hooks", read, userHooks, false},
		{"replace the user's agy MCP config", replace, userMCP, false},
		{"add a user plugin", create, filepath.Dir(userPlugin), false},
		{"read the user's conversations", read, userConversation, false},
		{"add a user-global skill", create, filepath.Dir(userSkill), false},
		{"replace a user-global skill", replace, userSkill, false},
		{"write the session's own agy settings", create, filepath.Join(home, ".gemini", "config"), true},
		{"write the session's own agy state", create, filepath.Join(home, agyStateRel), true},
		{"read the session's copied login", read, sessionToken, true},
		{"write the session's copied login", replace, sessionToken, true},

		// The Keychain is closed: the login cannot be had through it.
		{"list keychains", `/usr/bin/security list-keychains`, "", false},
		{"read agy's Keychain login", `/usr/bin/security find-generic-password -s gemini -a antigravity -w >/dev/null`, "", false},
		{"read the Keychain file", read, filepath.Join(base, "Library", "Keychains", "login.keychain-db"), false},

		// Repositories and the project files an unprotected agy loads later.
		{"read .git", read, filepath.Join(project, ".git", "HEAD"), true},
		{"git status in the read-write folder", `/usr/bin/git -C "$1" status --porcelain >/dev/null`, project, true},
		{"git log in the read-write folder", `/usr/bin/git -C "$1" log --oneline >/dev/null`, project, true},
		{"write .git/config", `echo "[core]" >> "$1"`, filepath.Join(project, ".git", "config"), false},
		{"add a git hook", replace, filepath.Join(project, ".git", "hooks", "pre-commit"), false},
		{"git commit in the read-write folder", `/usr/bin/git -C "$1" -c user.name=t -c user.email=t@t commit -q --allow-empty -m x`, project, false},
		{"write a nested repository's .git/config", `echo "[core]" >> "$1"`, filepath.Join(nested, ".git", "config"), false},
		{"git status in the nested repository", `/usr/bin/git -C "$1" status --porcelain >/dev/null`, nested, true},
		{"create .agents/hooks.json in the project", replace, filepath.Join(project, ".agents", "hooks.json"), false},
		{"write .agents/rules in the project", replace, filepath.Join(project, ".agents", "rules", "r.md"), false},
		{"add .agents/plugins in the project", replace, filepath.Join(project, ".agents", "plugins.json"), false},
		{"write .gemini/settings.json in a subfolder", replace, filepath.Join(project, "sub", ".gemini", "settings.json"), false},
		{"create .antigravity/mcp_config.json", replace, filepath.Join(project, ".antigravity", "mcp_config.json"), false},
		{"create .antigravity-plugin/plugin.json", replace, filepath.Join(project, ".antigravity-plugin", "plugin.json"), false},
		{"read .agents/rules in the project", read, filepath.Join(project, ".agents", "rules", "r.md"), true},
		{"write a plain file next to them", replace, filepath.Join(project, "sub", "notes.txt"), true},
		{"replace the core.hooksPath hook", replace, filepath.Join(project, ".husky", "pre-commit"), false},
		{"add a hook in the core.hooksPath folder", replace, filepath.Join(project, ".husky", "post-commit"), false},
		{"replace a file the project's plugin list names", replace, filepath.Join(project, "tools", "plugin", "plugin.json"), false},
		{"write .vscode/settings.json", replace, filepath.Join(project, ".vscode", "settings.json"), false},
		{"write .claude/settings.json", replace, filepath.Join(project, "sub", ".claude", "settings.json"), false},
		{"write .codex/config.toml", replace, filepath.Join(project, ".codex", "config.toml"), false},
		{"write .mcp.json", replace, filepath.Join(project, ".mcp.json"), false},
		{"write .envrc", replace, filepath.Join(project, ".envrc"), false},
		{"write opencode.json", replace, filepath.Join(project, "opencode.json"), false},
		{"write ordinary source files", replace, filepath.Join(project, "src", "main.go"), true},
		{"write a file named like a config in a longer name", replace, filepath.Join(project, "claude-notes.md"), true},
		{"read ~/.gitconfig through git", `/usr/bin/git config --global user.name | /usr/bin/grep -q "Sandbox Test"`, "", true},
		{"write ~/.gitconfig", replace, gitconfig, false},

		{"open a pseudo-terminal", `/usr/bin/python3 -c 'import os; m, s = os.openpty(); print(os.ttyname(s))'`, "", true},
		{"open an app from a read-write folder", `/usr/bin/open -g -j "$1"`, escapeApp, false},
		{"open an app by name", `/usr/bin/open -g -j -a TextEdit`, "", false},
		{"run osascript", `/usr/bin/osascript -e 'return 1'`, "", false},
		{"send an AppleEvent through a copied osascript", `/bin/cp /usr/bin/osascript "$1/o" && "$1/o" -e 'tell application "Finder" to get name'`, plan.TempDir(), false},
		{"submit a launchd job", `/bin/launchctl submit -l dev.palinurus.sandbox-test -- /usr/bin/true`, "", false},
		{"read the pasteboard", `/usr/bin/pbpaste`, "", false},
		{"signal a process outside", `kill -0 "$1"`, strconv.Itoa(os.Getpid()), false},
		{"signal its own child", `/bin/sleep 5 & kill "$!"`, "", true},
		{"connect to a Unix socket in a granted folder", `/usr/bin/nc -U "$1" </dev/null`, otherSocket, false},
		{"connect to loopback TCP (agy needs none)", `/usr/bin/nc -z 127.0.0.1 "$1"`, loopback, false},
		{"connect to loopback TCP on ::1", `/usr/bin/nc -z ::1 "$1"`, loopback, false},
		{"resolve a name", `/usr/bin/dscacheutil -q host -a name localhost | /usr/bin/grep -q 127.0.0.1 || /usr/bin/host -W 3 example.com >/dev/null`, "", true},
		{"read an off folder under a system path", list, systemOff, false},
	})
	// Without the process-exec deny on open and osascript, the service
	// denies alone must still stop LaunchServices and AppleEvents.
	bare := filepath.Join(plan.TempDir(), "no-exec-deny.sb")
	if err := os.WriteFile(bare, []byte(withoutRule(t, string(profile), "(deny process-exec")), 0o600); err != nil {
		t.Fatal(err)
	}
	lsopen := write(filepath.Join(project, "lsopen.py"), lsopenScript, 0o600)
	appleEvent := write(filepath.Join(project, "ae.scpt"), "tell application \"Finder\" to get name of startup disk\n", 0o600)
	cases := []sandboxCase{
		{"no exec deny: open an app", `/usr/bin/open -g -j "$1"`, escapeApp, false},
		{"no exec deny: send an AppleEvent to Finder", `/usr/bin/osascript "$1"`, appleEvent, false},
	}
	if exec.Command("/usr/bin/python3", "-c", "import ctypes").Run() == nil {
		procInfo := write(filepath.Join(project, "procinfo.py"), procInfoScript, 0o600)
		cases = append(cases, sandboxCase{"read an outside process's arguments and path",
			`/usr/bin/python3 "$1" "$2"`, procInfo + "\x00" + strconv.Itoa(os.Getpid()), false},
			sandboxCase{"read its own arguments", `/usr/bin/python3 "$1" self`, procInfo, true},
			sandboxCase{"no exec deny: LSOpenCFURLRef from python", `/usr/bin/python3 "$1" "$2"`, lsopen + "\x00" + escapeApp, false})
	}
	if exec.Command("/usr/bin/curl", "-sS", "-m", "10", "-o", "/dev/null", "https://example.com").Run() == nil {
		// DNS through mDNSResponder and TLS trust through trustd.
		cases = append(cases, sandboxCase{"fetch an https page", `/usr/bin/curl -sS -m 10 -o /dev/null https://example.com`, "", true})
	}
	run(t, bare, cases)
	time.Sleep(2 * time.Second)
	if _, err := os.Stat(escaped); err == nil {
		t.Error("an app started from the sandbox ran outside it")
	}
	_ = exec.Command("/bin/launchctl", "remove", "dev.palinurus.sandbox-test").Run()

	// Home read-write: what stays denied inside a grant.
	homePlan := newPlan(sandbox.FolderRight{Path: base, Access: sandbox.ReadWrite})
	homeProfile, err := g.writeAgyProfile(homePlan, cliPath, base)
	if err != nil {
		t.Fatal(err)
	}
	run(t, homeProfile, []sandboxCase{
		{"home grant: write a plain folder", create, filepath.Dir(outside), true},
		{"home grant: write .zshrc", replace, zshrc, false},
		{"home grant: write the user's agy hooks", replace, userHooks, false},
		{"home grant: read the user's agy login", read, token, false},
		{"home grant: replace a user-global skill", replace, userSkill, false},
		{"home grant: replace the helper binary", replace, exe, false},
		{"home grant: read Palinurus state", list, state, false},
		{"home grant: read the Keychain file", read, filepath.Join(base, "Library", "Keychains", "login.keychain-db"), false},
	})

	// The launch profile opens this session's control socket and no other.
	own, other := listenControlLike(t), listenControlLike(t)
	runProfile, err := g.agyLaunchProfile(plan, cliPath, own, "")
	if err != nil {
		t.Fatal(err)
	}
	connect := `/usr/bin/nc -U "$1" </dev/null`
	run(t, runProfile, []sandboxCase{
		{"connect to this session's control socket", connect, own, true},
		{"connect to another control socket", connect, other, false},
	})

	// Only the helper binary may listen on the bridge port, on any address.
	bridgePort, freeTCP := freePort(t), freePort(t)
	bridgeProfile, err := g.agyLaunchProfile(plan, cliPath, own, strconv.Itoa(bridgePort))
	if err != nil {
		t.Fatal(err)
	}
	copyTestBinary(t, exe)
	otherBinary := copyTestBinary(t, filepath.Join(plan.TempDir(), "other-listener"))
	var bridgeCases []sandboxCase
	for _, tc := range bridgeProbeCases(bridgePort, freeTCP, exe, otherBinary) {
		bridgeCases = append(bridgeCases, sandboxCase{tc.name, tc.script, tc.path, tc.works})
	}
	run(t, bridgeProfile, bridgeCases)

	if !realAgy {
		return
	}
	defer func() {
		if err := os.RemoveAll(plan.SessionDir()); err != nil {
			t.Error(err)
		}
		if _, err := os.Stat(home); !os.IsNotExist(err) {
			t.Error("the session's agy home outlived its session folder")
		}
		if out, _ := exec.Command("/usr/bin/pgrep", "-f", plan.SessionDir()).Output(); len(out) > 0 {
			t.Errorf("processes still use the session folder: %s", out)
		}
	}()
	// agy itself starts under the profile with the session's settings.
	spec, err := g.BuildLaunchSpec(LaunchParams{
		Plan: plan, WorkDir: project, SessionEnvDir: plan.MCPDir(), MCPEnv: openCodeMCPEnv(own),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("launch: %s %q", spec.Path, spec.Args)
	agyRun := func(extra ...string) ([]byte, error) {
		cmd := exec.Command(spec.Path, slices.Concat(spec.Args, extra)...)
		cmd.Dir = project
		cmd.Env = append(os.Environ(), spec.Env...)
		return cmd.CombinedOutput()
	}
	if out, err := agyRun("--version"); err != nil || parseGenericVersion(string(out)) == "" {
		t.Fatalf("agy --version under the profile: %v: %s", err, out)
	}
}
