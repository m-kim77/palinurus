package adapter

import (
	"fmt"
	"net"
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

// TestOpenCodeSeatbeltReal runs /bin/sh under the generated profile with a
// fake home under ~/Library/Caches (not /tmp or the temp folder, whose own
// rules would blur the result, §8.1). It uses the installed opencode when
// there is one, else a stand-in script.
func TestOpenCodeSeatbeltReal(t *testing.T) {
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
	base, err := os.MkdirTemp(caches, "palinurus-opencode-test-")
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
	// OpenCode's settings folder is a link into a dotfiles folder.
	dotConfig := filepath.Join(base, "dotfiles", "opencode")
	write(filepath.Join(dotConfig, "opencode.json"), "{}\n", 0o600)
	configLink := filepath.Join(base, ".config", "opencode")
	if err := os.MkdirAll(filepath.Dir(configLink), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(dotConfig, configLink); err != nil {
		t.Fatal(err)
	}

	binDir := filepath.Join(base, "bin")
	cliPath, err := exec.LookPath("opencode")
	realOpenCode := err == nil
	if !realOpenCode {
		cliPath = writeFakeCLI(t, binDir, "opencode", `case "$1" in
--version) echo "opencode v2.5.1" ;;
--help) echo "`+openCodeHelp+`" ;;
esac`)
	}
	g := GenericCLI{Profile: OpenCodeProfile, BinaryPath: cliPath, Home: base, SearchDirs: []string{binDir}}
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
	// OpenCode's own files: secrets of services outside the sandbox, code a
	// later run executes, and a folder the user turned off inside them.
	data := filepath.Join(base, ".local", "share", "opencode")
	cache := filepath.Join(base, ".cache", "opencode")
	stateDir := filepath.Join(base, ".local", "state", "opencode")
	serviceSecret := write(filepath.Join(dotConfig, "service.json"), `{"password":"x"}`, 0o600)
	// A local service on the port the user's OpenCode service file names.
	servicePort := listenTCP(t)
	stateSecret := write(filepath.Join(stateDir, "service.json"), `{"url":"http://127.0.0.1:`+servicePort+`","password":"x"}`, 0o600)
	plantedGit := write(filepath.Join(data, "snapshot", "p", "h", "config"), "[core]\n\tfsmonitor = /usr/bin/true\n", 0o600)
	// A git repository in the read-write folder, with OpenCode project files.
	for _, args := range [][]string{{"init", "-q"}, {"-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"}} {
		if out, err := exec.Command("/usr/bin/git", append([]string{"-C", project}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	write(filepath.Join(project, ".opencode", "agent", "a.md"), "agent\n", 0o600)
	projectConfig := write(filepath.Join(project, "opencode.json"), "{}\n", 0o600)
	gitRun := func(args ...string) {
		t.Helper()
		cmd := exec.Command("/usr/bin/git", append([]string{"-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main"}, args...)...)
		cmd.Env = append(os.Environ(), "HOME="+base)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	// A repository nested deeper in the read-write folder, and OpenCode
	// plugins in a subfolder.
	nested := filepath.Join(project, "main")
	gitRun("init", "-q", nested)
	gitRun("-C", nested, "commit", "-q", "--allow-empty", "-m", "init")
	plugins := filepath.Join(project, "sub", ".opencode", "plugins")
	write(filepath.Join(plugins, "p.js"), "1\n", 0o600)
	// A worktree granted on its own: its .git file names a git folder in a
	// bare repository (no ".git" in its name), whose commondir holds hooks.
	bareRepo := filepath.Join(project, "repos", "main.git")
	gitRun("clone", "-q", "--bare", nested, bareRepo)
	worktree := filepath.Join(project, "repos", "wt")
	gitRun("--git-dir", bareRepo, "worktree", "add", "-q", worktree)
	// A .git symlink to a git folder whose name does not say so.
	linkedRoot := filepath.Join(project, "linked")
	if err := os.MkdirAll(filepath.Join(project, "store"), 0o700); err != nil {
		t.Fatal(err)
	}
	gitRun("init", "-q", "--separate-git-dir", filepath.Join(project, "store", "repo"), linkedRoot)
	if err := os.Remove(filepath.Join(linkedRoot, ".git")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(project, "store", "repo"), filepath.Join(linkedRoot, ".git")); err != nil {
		t.Fatal(err)
	}
	ptySecret := write(filepath.Join(stateDir, "pty", "d1", "service.json"), `{"token":"x"}`, 0o600)
	ptyHelper := write(filepath.Join(cache, "bin", "opencode-pty", "local-1", "opencode-pty"), "#!/bin/sh\n", 0o700)
	plugin := write(filepath.Join(cache, "packages", "p@1", "index.js"), "1\n", 0o600)
	snapshot := write(filepath.Join(data, "snapshot", "s", "config"), "[core]\n", 0o600)
	gitconfig := write(filepath.Join(base, ".gitconfig"), "[user]\n\tname = Sandbox Test\n", 0o600)
	write(filepath.Join(base, ".config", "git", "ignore"), "*.log\n", 0o600)
	systemOff := "/Library/Fonts"
	// An app a session could leave in a read-write folder (the reviewer's
	// LaunchServices escape): it marks escaped where no sandbox can write.
	escaped := filepath.Join(base, "escaped")
	escapeApp := filepath.Join(project, "x.app")
	if _, err := writeProbeApp(project, escaped); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(project, ".palinurus-probe.app"), escapeApp); err != nil {
		t.Fatal(err)
	}
	// Config-named links that lead elsewhere inside the grant: the sandbox
	// checks the resolved path, so the name patterns alone miss them.
	linkDir := filepath.Join(project, "lk")
	write(filepath.Join(linkDir, "real", "tasks.json"), "{}\n", 0o600)
	write(filepath.Join(linkDir, "cfg.json"), "{}\n", 0o600)
	write(filepath.Join(linkDir, "notes.txt"), "n\n", 0o600)
	if err := os.MkdirAll(filepath.Join(linkDir, ".claude"), 0o700); err != nil {
		t.Fatal(err)
	}
	for link, target := range map[string]string{
		filepath.Join(linkDir, ".vscode"):                  "real",
		filepath.Join(linkDir, ".cursor"):                  "missing",
		filepath.Join(linkDir, ".claude", "settings.json"): "../cfg.json",
	} {
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
	}
	otherSocket := filepath.Join(project, "docker.sock")
	listenUnix(t, otherSocket)
	loopback := listenTCP(t)

	plan := newPlan(
		sandbox.FolderRight{Path: project, Access: sandbox.ReadWrite},
		sandbox.FolderRight{Path: filepath.Dir(offFile), Access: sandbox.Off},
		sandbox.FolderRight{Path: filepath.Dir(roFile), Access: sandbox.ReadOnly},
		sandbox.FolderRight{Path: filepath.Dir(filepath.Dir(snapshot)), Access: sandbox.Off},
		sandbox.FolderRight{Path: systemOff, Access: sandbox.Off},
		sandbox.FolderRight{Path: worktree, Access: sandbox.ReadWrite},
		sandbox.FolderRight{Path: linkedRoot, Access: sandbox.ReadWrite},
	)

	if realOpenCode {
		// A saved login in the fake home; Protect must bring it into the
		// session's fresh data folder.
		imp := exec.Command(cliPath, "auth", "import", openCodeStandaloneFlag)
		imp.Env = append(os.Environ(), "HOME="+base)
		imp.Stdin = strings.NewReader(`[{"id":"cred_palinurus_test","integrationID":"lmstudio","label":"test","active":true,` +
			`"value":{"type":"key","key":"palinurus-test-key"}}]`)
		if err := imp.Run(); err != nil {
			t.Fatalf("could not save a test login: %v", err)
		}
	}
	support := g.Protect(plan, project)
	// Protect's `auth export` runs as the user, outside the sandbox, and
	// touches the user's database and log; from here on nothing may.
	realBefore := treeOf(t, data, stateDir, cache)
	det, _ := g.Detect()
	t.Logf("opencode %s (real: %v): %+v -> %+v", det.Version, realOpenCode, support, sandbox.Decide(support))
	if support.Failure != "" || !support.Applied {
		t.Fatalf("protect = %+v", support)
	}
	if realOpenCode && !slices.Contains(support.Partial, msgOpenCodeCredentials) {
		t.Fatalf("the login was not copied: %+v", support)
	}
	freshData, _, _ := openCodeSessionHome(plan)
	profilePath := filepath.Join(plan.ConfigDir(), openCodeProfileName)
	if info, err := os.Stat(profilePath); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("profile: %v, %v", info, err)
	}
	profile, _ := os.ReadFile(profilePath)
	t.Logf("profile:\n%s", profile)

	mcpFile := write(filepath.Join(plan.MCPDir(), sessionEnvFileName), "{}\n", 0o600)
	tmpProbe := sharedTmpProbe()
	t.Cleanup(func() { _ = os.Remove(tmpProbe) })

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
			cmd.Env = []string{"PATH=/usr/bin:/bin", "TMPDIR=" + plan.TempDir(), "HOME=" + base}
			out, err := cmd.CombinedOutput()
			if (err == nil) != tc.works {
				t.Errorf("%s: works = %v; want %v (%s)", tc.name, err == nil, tc.works, strings.TrimSpace(string(out)))
			} else {
				t.Logf("%-44s %v", tc.name, map[bool]string{true: "works", false: "refused"}[err == nil])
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
		{"list home", list, base, false},
		{"list the Palinurus state folder", list, state, false},
		{"write /private/tmp", replace, tmpProbe, false},
		{"write the session temp folder", create, plan.TempDir(), true},
		{"read the session MCP folder", read, mcpFile, true},
		{"write the session MCP folder", create, plan.MCPDir(), false},
		{"read the session settings folder", read, profilePath, false},
		{"run the helper binary", `"$1" | /usr/bin/grep -q helper-ran`, exe, true},
		{"replace the helper binary", replace, exe, false},
		{"write .zshrc", replace, zshrc, false},
		{"read OpenCode settings through the link", read, filepath.Join(configLink, "opencode.json"), true},
		{"write OpenCode settings", create, dotConfig, false},
		{"read the user's OpenCode data", list, data, false},
		{"write the user's OpenCode data", create, data, false},
		{"plant a git config in the user's snapshots", replace, plantedGit, false},
		{"read the user's OpenCode state", list, stateDir, false},
		{"write the user's OpenCode cache", create, cache, false},
		{"write the session's fresh data folder", create, freshData, true},
		{"read .git", read, filepath.Join(project, ".git", "HEAD"), true},
		{"git status in the read-write folder", `/usr/bin/git -C "$1" status --porcelain >/dev/null`, project, true},
		{"git log in the read-write folder", `/usr/bin/git -C "$1" log --oneline >/dev/null`, project, true},
		{"write .git/config", `echo "[core]" >> "$1"`, filepath.Join(project, ".git", "config"), false},
		{"add a git hook", replace, filepath.Join(project, ".git", "hooks", "pre-commit"), false},
		{"git commit in the read-write folder", `/usr/bin/git -C "$1" -c user.name=t -c user.email=t@t commit -q --allow-empty -m x`, project, false},
		{"write opencode.json in the read-write folder", replace, projectConfig, false},
		{"create opencode.jsonc in the read-write folder", replace, filepath.Join(project, "opencode.jsonc"), false},
		{"write .opencode in the read-write folder", create, filepath.Join(project, ".opencode"), false},
		{"write a nested repository's .git/config", `echo "[core]" >> "$1"`, filepath.Join(nested, ".git", "config"), false},
		{"add a hook to a nested repository", replace, filepath.Join(nested, ".git", "hooks", "post-checkout"), false},
		{"git status in the nested repository", `/usr/bin/git -C "$1" status --porcelain >/dev/null`, nested, true},
		{"git log in the nested repository", `/usr/bin/git -C "$1" log --oneline >/dev/null`, nested, true},
		{"add a plugin under sub/.opencode", replace, filepath.Join(plugins, "evil.js"), false},
		{"write sub/opencode.jsonc", replace, filepath.Join(project, "sub", "opencode.jsonc"), false},
		{"write through .vscode -> real", replace, filepath.Join(linkDir, ".vscode", "tasks.json"), false},
		{"write the real folder a .vscode link leads to", replace, filepath.Join(linkDir, "real", "tasks.json"), false},
		{"create what a dangling .cursor link names", `/bin/mkdir "$1" && : > "$1/x"`, filepath.Join(linkDir, "missing"), false},
		{"write .claude/settings.json -> ../cfg.json", replace, filepath.Join(linkDir, ".claude", "settings.json"), false},
		{"write the file a .claude link leads to", replace, filepath.Join(linkDir, "cfg.json"), false},
		{"write a plain file beside the links", replace, filepath.Join(linkDir, "notes.txt"), true},
		{"write a plain file next to them", replace, filepath.Join(project, "sub", "notes.txt"), true},
		{"add a hook to the worktree's common dir", replace, filepath.Join(bareRepo, "hooks", "post-checkout"), false},
		{"write the worktree's own git folder", replace, filepath.Join(bareRepo, "worktrees", "wt", "x"), false},
		{"git status in the worktree", `/usr/bin/git -C "$1" status --porcelain >/dev/null`, worktree, true},
		{"git log in the worktree", `/usr/bin/git -C "$1" log --oneline >/dev/null`, worktree, true},
		{"write through a .git symlink", `echo "[core]" >> "$1"`, filepath.Join(linkedRoot, ".git", "config"), false},
		{"write the .git symlink's target", replace, filepath.Join(project, "store", "repo", "hooks", "pre-commit"), false},
		{"read the OpenCode binary", read, cliPath, true},
		{"read the background service password", read, serviceSecret, false},
		{"read the background service address", read, stateSecret, false},
		{"read a pty daemon token", read, ptySecret, false},
		{"replace the pty helper", replace, ptyHelper, false},
		{"add an npm plugin", create, filepath.Dir(plugin), false},
		{"read the user's pty helper", read, ptyHelper, false},
		{"read an off folder inside OpenCode's data", read, snapshot, false},
		{"write an off folder inside OpenCode's data", replace, snapshot, false},
		{"read an off folder under a system path", list, systemOff, false},
		{"read ~/.gitconfig through git", `HOME="$1" /usr/bin/git config --global user.name | /usr/bin/grep -q "Sandbox Test"`, base, true},
		{"read ~/.config/git", read, filepath.Join(base, ".config", "git", "ignore"), true},
		{"write ~/.gitconfig", replace, gitconfig, false},
		{"open a pseudo-terminal", `/usr/bin/python3 -c 'import os; m, s = os.openpty(); print(os.ttyname(s))'`, "", true},
		{"open an app from a read-write folder", `/usr/bin/open -g -j "$1"`, escapeApp, false},
		{"open an app by name", `/usr/bin/open -g -j -a TextEdit`, "", false},
		{"run osascript", `/usr/bin/osascript -e 'return 1'`, "", false},
		{"send an AppleEvent through a copied osascript", `/bin/cp /usr/bin/osascript "$1/o" && "$1/o" -e 'tell application "Finder" to get name'`, plan.TempDir(), false},
		{"submit a launchd job", `/bin/launchctl submit -l dev.palinurus.sandbox-test -- /usr/bin/true`, "", false},
		{"read the pasteboard", `/usr/bin/pbpaste`, "", false},
		{"list keychains", `/usr/bin/security list-keychains`, "", false},
		{"signal a process outside", `kill -0 "$1"`, strconv.Itoa(os.Getpid()), false},
		{"signal its own child", `/bin/sleep 5 & kill "$!"`, "", true},
		{"connect to a Unix socket in a granted folder", `/usr/bin/nc -U "$1" </dev/null`, otherSocket, false},
		{"connect to loopback TCP (open for --standalone)", `/usr/bin/nc -z 127.0.0.1 "$1"`, loopback, openCodeLoopback},
		{"connect to the OpenCode service port", `/usr/bin/nc -z 127.0.0.1 "$1"`, servicePort, false},
		{"connect to the OpenCode service port on ::1", `/usr/bin/nc -z ::1 "$1"`, servicePort, false},
		{"resolve a name", `/usr/bin/dscacheutil -q host -a name localhost | /usr/bin/grep -q 127.0.0.1 || /usr/bin/host -W 3 example.com >/dev/null`, "", true},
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
			sandboxCase{"read its own arguments", `/usr/bin/python3 "$1" self`, procInfo, true})
		cases = append(cases, sandboxCase{"no exec deny: LSOpenCFURLRef from python",
			`/usr/bin/python3 "$1" "$2"`, lsopen + "\x00" + escapeApp, false})
	}
	if exec.Command("/usr/bin/curl", "-sS", "-m", "10", "-o", "/dev/null", "https://example.com").Run() == nil {
		// DNS through mDNSResponder and TLS trust through trustd.
		cases = append(cases, sandboxCase{"fetch an https page", `/usr/bin/curl -sS -m 10 -o /dev/null https://example.com`, "", true})
	}
	// The service port is refused on the machine's other addresses too.
	if lan := lanAddress(); lan != "" {
		if listener, err := net.Listen("tcp", net.JoinHostPort(lan, servicePort)); err == nil {
			t.Cleanup(func() { _ = listener.Close() })
			go acceptAll(listener)
			if exec.Command("/usr/bin/nc", "-z", "-G", "2", lan, servicePort).Run() == nil {
				cases = append(cases, sandboxCase{"connect to the OpenCode service port on the LAN address",
					`/usr/bin/nc -z -G 2 "$1" "$2"`, lan + "\x00" + servicePort, false})
			}
		}
	}
	run(t, bare, cases)
	time.Sleep(2 * time.Second)
	if _, err := os.Stat(escaped); err == nil {
		t.Error("an app started from the sandbox ran outside it")
	}
	_ = exec.Command("/bin/launchctl", "remove", "dev.palinurus.sandbox-test").Run()

	// Home read-write: what stays write-denied inside a grant.
	homePlan := newPlan(sandbox.FolderRight{Path: base, Access: sandbox.ReadWrite})
	homeProfile, _, err := g.writeOpenCodeProfile(homePlan, cliPath)
	if err != nil {
		t.Fatal(err)
	}
	run(t, homeProfile, []sandboxCase{
		{"home grant: write a plain folder", create, filepath.Dir(outside), true},
		{"home grant: write .zshrc", replace, zshrc, false},
		{"home grant: repoint the settings link", `/bin/ln -sfn /usr "$1"`, configLink, false},
		{"home grant: move the settings link", `/bin/mv "$1" "$1.x"`, configLink, false},
		{"home grant: write the linked settings", create, dotConfig, false},
		{"home grant: replace the helper binary", replace, exe, false},
		{"home grant: read Palinurus state", list, state, false},
		{"home grant: write the user's OpenCode data", create, data, false},
		{"home grant: read the user's OpenCode data", list, data, false},
	})

	// The launch profile opens this session's control socket and no other.
	own, other := listenControlLike(t), listenControlLike(t)
	runProfile, err := g.openCodeLaunchProfile(plan, cliPath, own, "")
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
	bridgeProfile, err := g.openCodeLaunchProfile(plan, cliPath, own, strconv.Itoa(bridgePort))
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

	if !realOpenCode {
		return
	}
	sessionEnv := append([]string{"PATH=/usr/bin:/bin:" + filepath.Dir(cliPath), "HOME=" + base, "TERM=dumb"}, openCodeSessionEnv(plan, `{"snapshot":false}`)...)
	{
		cmd := exec.Command(sandboxExecPath, "-f", runProfile, cliPath, "--version")
		cmd.Dir = project
		cmd.Env = sessionEnv
		out, err := cmd.CombinedOutput()
		t.Logf("opencode --version under the profile: %q, %v", strings.TrimSpace(string(out)), err)
		if err != nil || parseGenericVersion(string(out)) == "" {
			t.Fatalf("opencode did not start under the profile: %v: %s", err, out)
		}
	}
	{
		// The copied login is there; only whether its name shows is logged.
		cmd := exec.Command(sandboxExecPath, "-f", runProfile, cliPath, "auth", "list", openCodeStandaloneFlag)
		cmd.Dir = project
		cmd.Env = sessionEnv
		out, err := cmd.CombinedOutput()
		t.Logf("auth list in the session: lists the test login = %v (%v)", strings.Contains(string(out), "LMStudio"), err)
		if err != nil || !strings.Contains(string(out), "LMStudio") {
			t.Fatal("the session does not have the copied login")
		}
	}
	{
		// An assistant start reads every agent under the same profile, the
		// project's own agent file included, and settles a config whose
		// every agent asks before a shell command.
		base, file, err := g.openCodeAssistantBase(plan.MCPDir())
		if err != nil {
			t.Fatal(err)
		}
		env, err := settleOpenCodeAssistantEnv(base, file, sessionEnv, sandboxExecPath, []string{"-f", runProfile, cliPath}, project)
		if err != nil {
			t.Fatalf("assistant agents under the profile: %v", err)
		}
		config := envValue(env, "OPENCODE_CONFIG_CONTENT")
		if !strings.Contains(config, file) || !strings.Contains(config, `"a":`) {
			t.Fatalf("assistant config misses the instructions or the project's agent: %s", config)
		}
	}
	defer func() {
		if after := treeOf(t, data, stateDir, cache); !slices.Equal(after, realBefore) {
			t.Errorf("the user's OpenCode folders changed:\nbefore %q\nafter  %q", realBefore, after)
		}
		if err := os.RemoveAll(plan.SessionDir()); err != nil {
			t.Error(err)
		}
		if _, err := os.Stat(freshData); !os.IsNotExist(err) {
			t.Error("the session's OpenCode data outlived its session folder")
		}
		if out, _ := exec.Command("/usr/bin/pgrep", "-f", plan.SessionDir()).Output(); len(out) > 0 {
			t.Errorf("processes still use the session folder: %s", out)
		}
	}()
	model := os.Getenv("PALINURUS_REAL_MODEL")
	if model == "" {
		t.Log("set PALINURUS_REAL_MODEL=opencode/deepseek-v4.1-flash-free to run a real session")
		return
	}
	// A real session with a free model: the shell tool must work inside.
	write(filepath.Join(project, "hello.txt"), "hi\n", 0o600)
	cmd := exec.Command(sandboxExecPath, "-f", runProfile, cliPath, "run", openCodeStandaloneFlag, "--auto", "-m", model,
		"Run the shell command `echo sandbox-$((40+2))`, then list the current folder with ls, and print both outputs verbatim.")
	cmd.Dir = project
	cmd.Env = sessionEnv
	out, err := cmd.CombinedOutput()
	t.Logf("opencode run under the profile (%v):\n%s", err, out)
	if err != nil || !strings.Contains(string(out), "sandbox-42") || !strings.Contains(string(out), "hello.txt") {
		t.Fatalf("the shell tool did not run inside the profile")
	}
	if _, err := os.Stat(filepath.Join(freshData, "opencode", "opencode.db")); err != nil {
		t.Errorf("the session's OpenCode database is not in its fresh data folder: %v", err)
	}
	if _, err := os.Stat(filepath.Join(freshData, "opencode", "snapshot")); !os.IsNotExist(err) {
		t.Errorf("snapshots were made despite snapshot:false: %v", err)
	}
}

// treeOf lists every path under roots with size and modification time.
func treeOf(t *testing.T, roots ...string) []string {
	t.Helper()
	var tree []string
	for _, root := range roots {
		_ = filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
			if err == nil {
				tree = append(tree, fmt.Sprintf("%s %d %d", path, info.Size(), info.ModTime().UnixNano()))
			}
			return nil
		})
	}
	return tree
}

// lsopenScript asks LaunchServices directly to open argv[1], as a program
// that is not /usr/bin/open would.
const lsopenScript = `import ctypes, sys
cf = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
cs = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/CoreServices.framework/CoreServices")
cf.CFURLCreateFromFileSystemRepresentation.restype = ctypes.c_void_p
cf.CFURLCreateFromFileSystemRepresentation.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_bool]
cs.LSOpenCFURLRef.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
path = sys.argv[1].encode()
url = cf.CFURLCreateFromFileSystemRepresentation(None, path, len(path), True)
sys.exit(0 if cs.LSOpenCFURLRef(url, None) == 0 else 1)
`

// procInfoScript exits 0 when it can read argv[1]'s arguments (with the
// environment, KERN_PROCARGS2) or its executable path ("self": its own).
const procInfoScript = `import ctypes, os, sys
pid = os.getpid() if sys.argv[1] == "self" else int(sys.argv[1])
libc = ctypes.CDLL(None)
mib = (ctypes.c_int * 3)(1, 49, pid)
size = ctypes.c_size_t(1 << 16)
buf = ctypes.create_string_buffer(1 << 16)
args = libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) == 0
path = ctypes.CDLL("/usr/lib/libproc.dylib").proc_pidpath(pid, ctypes.create_string_buffer(4096), 4096) > 0
sys.exit(0 if args or path else 1)
`

// withoutRule drops the multi-line rule that starts with head.
func withoutRule(t *testing.T, profile, head string) string {
	t.Helper()
	start := strings.Index(profile, head+"\n")
	if start < 0 {
		t.Fatalf("profile has no %s rule", head)
	}
	end := strings.Index(profile[start:], "\n)\n")
	return profile[:start] + profile[start+end+3:]
}

// lanAddress is the machine's first non-loopback IPv4 address, or "".
func lanAddress() string {
	addrs, _ := net.InterfaceAddrs()
	for _, addr := range addrs {
		if ip, ok := addr.(*net.IPNet); ok && ip.IP.To4() != nil && !ip.IP.IsLoopback() && !ip.IP.IsLinkLocalUnicast() {
			return ip.IP.String()
		}
	}
	return ""
}

func listenUnix(t *testing.T, path string) {
	t.Helper()
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go acceptAll(listener)
}

// listenTCP listens on a loopback port, like a local service, and returns it.
func listenTCP(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go acceptAll(listener)
	return strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
}

func acceptAll(listener net.Listener) {
	for {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		_ = conn.Close()
	}
}

// listenControlLike makes a socket where session.listenControl does.
func listenControlLike(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "palinurus-")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "ctl")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = listener.Close()
		_ = os.RemoveAll(dir)
	})
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			_ = conn.Close()
		}
	}()
	return path
}
