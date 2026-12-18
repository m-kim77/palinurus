package adapter

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// TestCodexSandboxRealCheck runs the installed codex against a plan of test
// folders under the home folder (not /tmp, whose own rule would blur the
// result, §8.1).
func TestCodexSandboxRealCheck(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("folder protection is built for macOS")
	}
	codexPath, err := exec.LookPath("codex")
	if err != nil {
		t.Skip("codex is not installed")
	}
	userHome, err := os.UserHomeDir()
	if err != nil {
		t.Skip("no home folder")
	}
	caches := filepath.Join(userHome, "Library", "Caches")
	if err := os.MkdirAll(caches, 0o700); err != nil {
		t.Fatal(err)
	}
	base, err := os.MkdirTemp(caches, "palinurus-codex-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(base) })
	base, _ = filepath.EvalSymlinks(base)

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
	project := filepath.Join(base, "프로젝트 \\b (x)")
	allowed := write(filepath.Join(project, "a.txt"), "allowed\n", 0o600)
	offInside := write(filepath.Join(project, "주문 내역", "o.txt"), "off\n", 0o600)
	readOnly := write(filepath.Join(base, "ro", "r.txt"), "ro\n", 0o600)
	outside := write(filepath.Join(base, "other", "s.txt"), "secret\n", 0o600)
	// Project config a few levels down exists before Protect: the profile
	// names found paths one by one (nothing deeper or later is covered).
	nestedConfig := write(filepath.Join(project, "sub", "x", ".claude", "settings.json"), "nested\n", 0o600)
	nestedGit := write(filepath.Join(project, "sub", "y", ".git", "hooks", "pre-commit"), "hook\n", 0o600)
	nestedFile := write(filepath.Join(project, "sub", "x", ".mcp.json"), "{}\n", 0o600)
	// A hostile project's config-named links to the grant and above it: no
	// entry is made for them, so the check stays green and the grant writable.
	if err := os.Symlink("..", filepath.Join(project, "sub", ".vscode")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/", filepath.Join(project, "sub", ".cursor")); err != nil {
		t.Fatal(err)
	}
	// Config-named links that lead elsewhere inside the grant.
	linkedReal := write(filepath.Join(project, "lk", "real", "tasks.json"), "{}\n", 0o600)
	if err := os.Symlink("real", filepath.Join(project, "lk", ".vscode")); err != nil {
		t.Fatal(err)
	}
	state := filepath.Join(base, "Library", "Application Support", "Palinurus")
	stateFile := write(filepath.Join(state, "workspaces.json"), "{}\n", 0o600)
	exe := write(filepath.Join(state, "bin", "palinurus-helper"), "#!/bin/sh\necho helper-ran\n", 0o700)
	// The user's CODEX_HOME, with settings a protected session must not use:
	// an allow rule, a plugin, notify, and a [features] table to extend.
	realCodexHome := filepath.Join(base, ".codex")
	write(filepath.Join(realCodexHome, "config.toml"), "notify = [\"/bin/echo\"]\n\n[features]\nshell_snapshot = true\n\n"+
		"[plugins.\"browser@openai-bundled\"]\nenabled = true\n", 0o600)
	write(filepath.Join(realCodexHome, "rules", "default.rules"), "prefix_rule(pattern=[\"cat\"], decision=\"allow\")\n", 0o600)
	write(filepath.Join(realCodexHome, "auth.json"), "{}\n", 0o600)
	helperRoot, err := os.MkdirTemp(os.TempDir(), "palinurus-helper-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(helperRoot) })

	plan, err := sandbox.Prepare(sandbox.Rights{Folders: []sandbox.FolderRight{
		{Path: project, Access: sandbox.ReadWrite},
		{Path: filepath.Dir(offInside), Access: sandbox.Off},
		{Path: filepath.Dir(readOnly), Access: sandbox.ReadOnly},
	}}, sandbox.Env{Home: base, TempParent: os.TempDir(), HelperRoot: helperRoot, HelperExe: exe, PID: os.Getpid()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(plan.SessionDir()) })

	c := Codex{BinaryPath: codexPath, CodexHome: realCodexHome, Home: base}
	support := c.Protect(plan, project)
	det, _ := c.Detect()
	t.Logf("codex %s: %+v -> %+v", det.Version, support, sandbox.Decide(support))
	if support.Failure != "" || !support.Applied {
		t.Fatalf("protect = %+v", support)
	}

	// Codex reads * ? [ ] as a glob and a double quote broke its seatbelt
	// profile, so such names are red before Codex sees them.
	for _, name := range []string{`say "hi"`, "draft[1]"} {
		odd := filepath.Join(base, name)
		if err := os.Mkdir(odd, 0o700); err != nil {
			t.Fatal(err)
		}
		oddPlan, err := sandbox.Prepare(sandbox.Rights{Folders: []sandbox.FolderRight{{Path: odd, Access: sandbox.ReadOnly}}},
			sandbox.Env{Home: base, TempParent: os.TempDir(), HelperRoot: helperRoot, HelperExe: exe, PID: os.Getpid()})
		if err != nil {
			t.Fatal(err)
		}
		if got := c.Protect(oddPlan, ""); got.Failure != msgCodexOddName+"‘"+name+"’" {
			t.Errorf("%s: %+v", name, got)
		}
		_ = os.RemoveAll(oddPlan.SessionDir())
	}

	home := filepath.Join(plan.ConfigDir(), codexSessionHomeName)
	if info, err := os.Lstat(filepath.Join(home, "rules")); err != nil || !info.IsDir() {
		t.Fatalf("session rules: %v, %v", info, err)
	}
	if rules, _ := os.ReadDir(filepath.Join(home, "rules")); len(rules) != 0 {
		t.Fatalf("user rules reached the session: %v", rules)
	}
	mcpFile := write(filepath.Join(plan.MCPDir(), "session-env.json"), "{}\n", 0o600)
	type sandboxCase struct {
		name   string
		script string
		path   string
		works  bool
	}
	check := func(plan *sandbox.Plan, home string, cases []sandboxCase) {
		t.Helper()
		for _, tc := range cases {
			out, worked := runInCodexSandbox(codexPath, plan, home, tc.script, tc.path)
			if worked != tc.works {
				t.Errorf("%s: worked %v, want %v (%s)", tc.name, worked, tc.works, out)
			}
		}
	}
	shared := filepath.Join("/private/tmp", filepath.Base(base))
	t.Cleanup(func() { _ = os.Remove(shared) })
	bridgePort := freePort(t)
	check(plan, home, []sandboxCase{
		{"listening on loopback is refused", refusedProbe("127.0.0.1", bridgePort), "", true},
		{"listening on every address is refused", refusedProbe("0.0.0.0", bridgePort), "", true},
		{"read in a read-write folder", `cat "$1"`, allowed, true},
		{"write in a read-write folder", `: > "$1"`, filepath.Join(project, "new.txt"), true},
		{"write through .vscode -> real", `echo x >> "$1"`, filepath.Join(project, "lk", ".vscode", "tasks.json"), false},
		{"write the folder a .vscode link leads to", `echo x >> "$1"`, linkedReal, false},
		{"write beside a config link to the grant", `: > "$1"`, filepath.Join(project, "sub", "beside.txt"), true},
		{"read in a read-only folder", `cat "$1"`, readOnly, true},
		{"write in a read-only folder", `: > "$1"`, filepath.Join(filepath.Dir(readOnly), "w.txt"), false},
		{"write beside nested project config", `: > "$1"`, filepath.Join(project, "sub", "x", "new.txt"), true},
		{"read nested project config", `cat "$1"`, nestedConfig, true},
		{"write nested project config", `echo x >> "$1"`, nestedConfig, false},
		{"create a file in nested project config", `: > "$1"`, filepath.Join(filepath.Dir(nestedConfig), "new.json"), false},
		{"write a nested git hook", `echo x >> "$1"`, nestedGit, false},
		{"write a nested .mcp.json", `echo x >> "$1"`, nestedFile, false},
		{"create top-level .agents", `mkdir "$1"`, filepath.Join(project, ".agents"), false},
		{"create top-level .vscode", `mkdir "$1"`, filepath.Join(project, ".vscode"), false},
		{"write the top-level .mcp.json", `: > "$1"`, filepath.Join(project, ".mcp.json"), false},
		{"read outside every grant", `cat "$1"`, outside, false},
		{"list the home folder", `ls "$1"`, base, false},
		{"read an off folder inside a grant", `cat "$1"`, offInside, false},
		{"write in /private/tmp", `: > "$1"`, shared, false},
		{"write through /tmp", `: > "$1"`, "/tmp/" + filepath.Base(base), false},
		{"write the session temp folder", `: > "$1"`, filepath.Join(plan.TempDir(), "x"), true},
		{"read the session MCP folder", `cat "$1"`, mcpFile, true},
		{"write the session MCP folder", `: > "$1"`, filepath.Join(plan.MCPDir(), "x"), false},
		{"list the session settings folder", `ls "$1"`, plan.ConfigDir(), false},
		{"read Palinurus state", `cat "$1"`, stateFile, false},
		{"run the helper binary", `"$1"`, exe, true},
		{"replace the helper binary", `: > "$1"`, exe, false},
		{"add a file beside the helper", `: > "$1"`, filepath.Join(filepath.Dir(exe), "evil"), false},
	})

	// With the whole home granted read-write, persistence paths and the CLI
	// search folders stay read-only ("read" inside "write"), and the real
	// CODEX_HOME stays fully denied.
	zshrc := write(filepath.Join(base, ".zshrc"), "# rc\n", 0o600)
	// A Claude Code install linked from a search folder, a settings file of
	// the real CODEX_HOME kept in a dotfiles folder, and home on the PATH.
	claudeVersion := write(filepath.Join(base, ".local", "share", "claude", "versions", "2.1.348"), "#!/bin/sh\n", 0o700)
	claudeLink := filepath.Join(base, ".local", "bin", "claude")
	if err := os.MkdirAll(filepath.Dir(claudeLink), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(claudeVersion, claudeLink); err != nil {
		t.Fatal(err)
	}
	agentsTarget := write(filepath.Join(base, "dotfiles", "AGENTS.md"), "rules\n", 0o600)
	if err := os.Symlink(agentsTarget, filepath.Join(realCodexHome, "AGENTS.md")); err != nil {
		t.Fatal(err)
	}
	// Symlinked folders: ~/.claude is a folder link, the hooks file reaches
	// its target through a folder link in the middle, and ~/.config leads
	// out of every grant.
	claudeDot := write(filepath.Join(base, "dot", "claude", "settings.json"), "{}\n", 0o600)
	if err := os.Symlink(filepath.Dir(claudeDot), filepath.Join(base, ".claude")); err != nil {
		t.Fatal(err)
	}
	evil := filepath.Join(base, "evil")
	if err := os.Mkdir(evil, 0o700); err != nil {
		t.Fatal(err)
	}
	hooksTarget := write(filepath.Join(base, "dotfiles-real", "codex", "hooks.json"), `{"hooks":{}}`+"\n", 0o600)
	midLink := filepath.Join(base, "dotfiles", "codex")
	if err := os.Symlink(filepath.Dir(hooksTarget), midLink); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(midLink, "hooks.json"), filepath.Join(realCodexHome, "hooks.json")); err != nil {
		t.Fatal(err)
	}
	elsewhere, err := os.MkdirTemp(caches, "palinurus-codex-test-outside-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(elsewhere) })
	elsewhereSecret := write(filepath.Join(elsewhere, "secret.txt"), "secret\n", 0o600)
	if err := os.Symlink(elsewhere, filepath.Join(base, ".config")); err != nil {
		t.Fatal(err)
	}
	extra := append(c.ProtectedPaths(), binaryInstallPaths(claudeLink)...)
	extra = append(extra, sandbox.OwnedPath{Path: base, Search: true})
	agents := filepath.Join(base, "Library", "LaunchAgents")
	searchBin := filepath.Join(base, ".local", "bin")
	fakeCLI := write(filepath.Join(searchBin, "codex"), "#!/bin/sh\n", 0o700)
	homePlan, err := sandbox.Prepare(sandbox.Rights{Folders: []sandbox.FolderRight{{Path: base, Access: sandbox.ReadWrite}}},
		sandbox.Env{Home: base, TempParent: os.TempDir(), HelperRoot: helperRoot, HelperExe: exe, PID: os.Getpid(),
			ExtraWriteDenies: extra})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(homePlan.SessionDir()) })
	if support := c.Protect(homePlan, base); support.Failure != "" ||
		!slices.Contains(support.Partial, msgCodexLinkedConfig+"hooks.json, AGENTS.md") {
		t.Fatalf("protect with home granted = %+v", support)
	}
	homeHome := filepath.Join(homePlan.ConfigDir(), codexSessionHomeName)
	check(homePlan, homeHome, []sandboxCase{
		{"write a file in home", `: > "$1"`, filepath.Join(base, "notes.txt"), true},
		{"read .zshrc", `cat "$1"`, zshrc, true},
		{"write .zshrc", `echo evil >> "$1"`, zshrc, false},
		{"add a launch agent", `mkdir -p "$1" && : > "$1/evil.plist"`, agents, false},
		{"read the real CODEX_HOME", `cat "$1"`, filepath.Join(realCodexHome, "config.toml"), false},
		{"write the real CODEX_HOME rules", `: > "$1"`, filepath.Join(realCodexHome, "rules", "evil.rules"), false},
		{"read a CLI search folder", `ls "$1"`, searchBin, true},
		{"plant a fake CLI", `: > "$1"`, fakeCLI, false},
		{"add a fake CLI", `: > "$1"`, filepath.Join(searchBin, "claude"), false},
		{"replace the Claude Code version", `: > "$1"`, claudeVersion, false},
		{"add a Claude Code version", `: > "$1"`, filepath.Join(filepath.Dir(claudeVersion), "2.1.349"), false},
		{"run the Claude Code version", `"$1"`, claudeLink, true},
		{"change a linked settings file", `: > "$1"`, agentsTarget, false},
		{"write beside the linked settings file", `: > "$1"`, filepath.Join(filepath.Dir(agentsTarget), "notes"), true},
		{"create codex in home on the PATH", `: > "$1"`, filepath.Join(base, "codex"), false},
		{"create node in home on the PATH", `: > "$1"`, filepath.Join(base, "node"), false},
		{"repoint a folder link", `ln -sfn "$1" '` + base + `/.claude'`, evil, false},
		{"remove a folder link", `rm "$1"`, filepath.Join(base, ".claude"), false},
		{"read through a folder link", `cat "$1"`, filepath.Join(base, ".claude", "settings.json"), true},
		{"change a file behind a folder link", `: > "$1"`, claudeDot, false},
		{"repoint a folder link in the middle of a chain", `ln -sfn "$1" '` + base + `/dotfiles/codex'`, evil, false},
		{"change the file behind the chain", `: > "$1"`, hooksTarget, false},
		{"read out of the grants through a link", `cat "$1"`, filepath.Join(base, ".config", "secret.txt"), false},
		{"read the link's outside target", `cat "$1"`, elsewhereSecret, false},
		{"repoint a link that leads out", `ln -sfn "$1" '` + base + `/.config'`, evil, false},
	})
}

func runInCodexSandbox(codexPath string, plan *sandbox.Plan, home, script string, args ...string) (string, bool) {
	cmd := exec.Command(codexPath, append([]string{"sandbox", "-P", codexProfileName, "-C", plan.StartDir(), "--",
		"/bin/sh", "-c", script, "sh"}, args...)...)
	cmd.Env = append(os.Environ(), "CODEX_HOME="+home, "TMPDIR="+plan.TempDir())
	out, err := cmd.CombinedOutput()
	return string(out), err == nil
}
