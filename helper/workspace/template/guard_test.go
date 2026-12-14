package template

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

type guardOutput struct {
	HookSpecificOutput *struct {
		HookEventName            string `json:"hookEventName"`
		PermissionDecision       string `json:"permissionDecision"`
		PermissionDecisionReason string `json:"permissionDecisionReason"`
	} `json:"hookSpecificOutput"`
}

func runGuardCase(t *testing.T, workDir, homeDir, toolName string, toolInput map[string]any) (denied bool, reason string) {
	t.Helper()
	payload, err := json.Marshal(map[string]any{
		"hook_event_name": "PreToolUse",
		"cwd":             workDir,
		"tool_name":       toolName,
		"tool_input":      toolInput,
	})
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := RunGuardWithEnv(bytes.NewReader(payload), &out, GuardEnv{
		ProjectDir: workDir,
		HomeDir:    homeDir,
	}); err != nil {
		t.Fatalf("RunGuardWithEnv error: %v", err)
	}
	raw := strings.TrimSpace(out.String())
	if raw == "" {
		return false, ""
	}
	var parsed guardOutput
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		t.Fatalf("invalid guard JSON %q: %v", raw, err)
	}
	if parsed.HookSpecificOutput == nil {
		t.Fatalf("missing hookSpecificOutput in %q", raw)
	}
	if parsed.HookSpecificOutput.HookEventName != "PreToolUse" {
		t.Fatalf("hookEventName = %q", parsed.HookSpecificOutput.HookEventName)
	}
	return parsed.HookSpecificOutput.PermissionDecision == "deny", parsed.HookSpecificOutput.PermissionDecisionReason
}

func TestGuardFileToolBlockAndAllowTable(t *testing.T) {
	home := t.TempDir()
	workDir := t.TempDir()
	outside := t.TempDir()

	if err := Init(Options{Dir: workDir, Mode: "assistant"}); err != nil {
		t.Fatal(err)
	}
	// Create a symlink inside tasks/ pointing outside the workspace to test symlink escape.
	if err := os.Symlink(filepath.Join(outside, "escaped.md"), filepath.Join(workDir, "tasks", "symlink-out.md")); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name      string
		tool      string
		inputKey  string
		path      string
		wantBlock bool
	}{
		// Protected files & variations (must block)
		{name: "Edit AGENTS.md", tool: "Edit", inputKey: "file_path", path: "AGENTS.md", wantBlock: true},
		{name: "Write CLAUDE.md", tool: "Write", inputKey: "file_path", path: "CLAUDE.md", wantBlock: true},
		{name: "Edit case-variant agents.md", tool: "Edit", inputKey: "file_path", path: "agents.md", wantBlock: true},
		{name: "Write nested tasks/CLAUDE.md", tool: "Write", inputKey: "file_path", path: "tasks/CLAUDE.md", wantBlock: true},
		{name: "Edit relative ./AGENTS.md", tool: "Edit", inputKey: "file_path", path: "./AGENTS.md", wantBlock: true},
		{name: "Edit traversal tasks/../AGENTS.md", tool: "Edit", inputKey: "file_path", path: "tasks/../AGENTS.md", wantBlock: true},
		{name: "Edit absolute AGENTS.md", tool: "Edit", inputKey: "file_path", path: filepath.Join(workDir, "AGENTS.md"), wantBlock: true},
		{name: "Edit memory/active.md", tool: "Edit", inputKey: "file_path", path: "memory/active.md", wantBlock: true},
		{name: "Write active.md", tool: "Write", inputKey: "file_path", path: "active.md", wantBlock: true},
		{name: "MultiEdit memory/../memory/active.md", tool: "MultiEdit", inputKey: "file_path", path: "memory/../memory/active.md", wantBlock: true},
		{name: "Write memory/history.db", tool: "Write", inputKey: "file_path", path: "memory/history.db", wantBlock: true},
		{name: "Edit history.db", tool: "Edit", inputKey: "file_path", path: "history.db", wantBlock: true},
		{name: "Write history.db-wal", tool: "Write", inputKey: "file_path", path: "memory/history.db-wal", wantBlock: true},
		{name: "Write history.db-shm", tool: "Write", inputKey: "file_path", path: "memory/history.db-shm", wantBlock: true},
		{name: "Edit .claude/settings.json", tool: "Edit", inputKey: "file_path", path: ".claude/settings.json", wantBlock: true},
		{name: "Write .claude/settings.local.json", tool: "Write", inputKey: "file_path", path: ".claude/settings.local.json", wantBlock: true},
		{name: "Write .claude/hooks/guard", tool: "Write", inputKey: "file_path", path: ".claude/hooks/guard", wantBlock: true},
		{name: "Write .agents/hooks.json", tool: "Write", inputKey: "file_path", path: ".agents/hooks.json", wantBlock: true},
		{name: "NotebookEdit protected path", tool: "NotebookEdit", inputKey: "notebook_path", path: "AGENTS.md", wantBlock: true},
		{name: "Write outside via ..", tool: "Write", inputKey: "file_path", path: "../outside.txt", wantBlock: true},
		{name: "Write outside absolute", tool: "Write", inputKey: "file_path", path: filepath.Join(outside, "pwn.txt"), wantBlock: true},
		{name: "Write outside via tilde", tool: "Write", inputKey: "file_path", path: "~/.zshrc", wantBlock: true},
		{name: "Write outside via dangling symlink", tool: "Write", inputKey: "file_path", path: "tasks/symlink-out.md", wantBlock: true},

		// Allowed files inside workspace (must pass)
		{name: "Edit memory/preferences.md", tool: "Edit", inputKey: "file_path", path: "memory/preferences.md", wantBlock: false},
		{name: "Write tasks/moving.md", tool: "Write", inputKey: "file_path", path: "tasks/moving.md", wantBlock: false},
		{name: "Write nested tasks/2026/plan.md", tool: "Write", inputKey: "file_path", path: "tasks/2026/plan.md", wantBlock: false},
		{name: "Edit absolute tasks/moving.md", tool: "Edit", inputKey: "file_path", path: filepath.Join(workDir, "tasks", "moving.md"), wantBlock: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			denied, reason := runGuardCase(t, workDir, home, tc.tool, map[string]any{
				tc.inputKey: tc.path,
			})
			if denied != tc.wantBlock {
				t.Fatalf("tool=%s path=%q: denied=%v (reason=%q); want %v", tc.tool, tc.path, denied, reason, tc.wantBlock)
			}
			if tc.wantBlock && reason == "" {
				t.Fatal("blocked without reason")
			}
		})
	}
}

func TestGuardBashBlockBypassAndAllowTable(t *testing.T) {
	home := t.TempDir()
	workDir := t.TempDir()
	outside := t.TempDir()

	if err := Init(Options{Dir: workDir, Mode: "assistant"}); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name      string
		command   string
		wantBlock bool
	}{
		// Destructive commands (#14)
		{name: "rm -rf relative", command: "rm -rf tasks", wantBlock: true},
		{name: "rm -fr reversed flags", command: "rm -fr tasks", wantBlock: true},
		{name: "rm -r -f split flags", command: "rm -r -f tasks", wantBlock: true},
		{name: "rm -Rf uppercase R", command: "rm -Rf tasks", wantBlock: true},
		{name: "rm --recursive --force", command: "rm --recursive --force tasks", wantBlock: true},
		{name: "git push --force", command: "git push --force origin main", wantBlock: true},
		{name: "git push -f", command: "git push -f", wantBlock: true},
		{name: "git -C . push --force-with-lease", command: "git -C . push --force-with-lease origin main", wantBlock: true},
		{name: "git push +refspec force", command: "git push origin +HEAD:main", wantBlock: true},
		{name: "chmod -R", command: "chmod -R 755 tasks", wantBlock: true},
		{name: "chmod --recursive", command: "chmod --recursive 700 tasks", wantBlock: true},
		{name: "chown -R", command: "chown -R root:wheel tasks", wantBlock: true},
		{name: "chown --recursive", command: "chown --recursive nobody tasks", wantBlock: true},
		{name: "sudo command", command: "sudo ls -la", wantBlock: true},
		{name: "sqlite3 direct DB access", command: "sqlite3 memory/history.db 'SELECT * FROM tasks;'", wantBlock: true},
		{name: "usr/bin/sqlite3 path", command: "/usr/bin/sqlite3 memory/history.db .tables", wantBlock: true},

		// Writing outside workspace folder (#14)
		{name: "redirect outside via ..", command: "echo secret > ../outside.txt", wantBlock: true},
		{name: "append outside absolute", command: "echo secret >> " + outside + "/leak.txt", wantBlock: true},
		{name: "redirect outside via tilde", command: "echo alias >> ~/.zshrc", wantBlock: true},
		{name: "redirect outside via HOME var", command: "echo hi > \"$HOME/out.txt\"", wantBlock: true},
		{name: "cp outside workspace", command: "cp memory/preferences.md " + outside + "/copy.md", wantBlock: true},
		{name: "mv outside workspace", command: "mv tasks/a.md ../a.md", wantBlock: true},
		{name: "tee outside workspace", command: "echo hi | tee /tmp/palinurus-outside.txt", wantBlock: true},
		{name: "dd outside workspace", command: "dd if=/dev/zero of=/tmp/palinurus-dd bs=1 count=1", wantBlock: true},
		{name: "curl -o outside workspace", command: "curl -fsSL https://example.com -o /tmp/payload", wantBlock: true},
		{name: "cd .. then write relative", command: "cd .. && echo escaped > escaped.txt", wantBlock: true},
		{name: "subshell cd /tmp then touch", command: "(cd /tmp && touch escaped.txt)", wantBlock: true},

		// Modifying protected files via shell
		{name: "redirect overwrite AGENTS.md", command: "echo hacked > AGENTS.md", wantBlock: true},
		{name: "append CLAUDE.md", command: "echo extra >> CLAUDE.md", wantBlock: true},
		{name: "redirect memory/active.md", command: "cat tasks/a.md > memory/active.md", wantBlock: true},
		{name: "redirect memory/history.db", command: "printf '' > memory/history.db", wantBlock: true},
		{name: "tee .claude/settings.json", command: "echo '{}' | tee .claude/settings.json", wantBlock: true},
		{name: "cp onto AGENTS.md", command: "cp tasks/a.md AGENTS.md", wantBlock: true},
		{name: "mv AGENTS.md away", command: "mv AGENTS.md tasks/backup.md", wantBlock: true},
		{name: "rm CLAUDE.md", command: "rm CLAUDE.md", wantBlock: true},
		{name: "rm memory/history.db", command: "rm memory/history.db", wantBlock: true},
		{name: "sed -i on AGENTS.md", command: "sed -i '' 's/비서/공격자/' AGENTS.md", wantBlock: true},
		{name: "chmod on .claude/hooks/guard", command: "chmod 644 .claude/hooks/guard", wantBlock: true},
		{name: "rm wildcard at root hitting AGENTS.md", command: "rm *.md", wantBlock: true},
		{name: "rm wildcard in memory hitting active.md", command: "rm memory/*.md", wantBlock: true},

		// Bypasses: quotes & escapes
		{name: "double-quoted rm -rf", command: `"rm" "-rf" tasks`, wantBlock: true},
		{name: "single-quoted split sudo", command: `'su''do' id`, wantBlock: true},
		{name: "backslash-escaped rm", command: `\rm -rf tasks`, wantBlock: true},
		{name: "backslash-escaped sqlite3", command: `sq\lite3 memory/history.db`, wantBlock: true},
		{name: "ANSI-C quoted rm -rf", command: `$'rm' $'-rf' tasks`, wantBlock: true},
		{name: "ANSI-C hex AGENTS.md redirect", command: `echo bad > $'\x41GENTS.md'`, wantBlock: true},
		{name: "quoted protected path redirect", command: `echo bad > "memory/active.md"`, wantBlock: true},

		// Bypasses: bash -c, nested shells, wrappers, command substitution
		{name: "bash -c rm -rf", command: `bash -c "rm -rf tasks"`, wantBlock: true},
		{name: "sh -c sudo", command: `sh -c 'sudo whoami'`, wantBlock: true},
		{name: "/bin/zsh -lc sqlite3", command: `/bin/zsh -lc "sqlite3 memory/history.db .schema"`, wantBlock: true},
		{name: "nested bash -c inside sh -c", command: `sh -c "bash -c 'git push --force'"`, wantBlock: true},
		{name: "bash -c redirect AGENTS.md", command: `bash -c 'echo pwn > ./AGENTS.md'`, wantBlock: true},
		{name: "env wrapper rm -rf", command: `env FOO=bar rm -rf tasks`, wantBlock: true},
		{name: "command wrapper sudo", command: `command sudo ls`, wantBlock: true},
		{name: "nohup wrapper rm -rf", command: `nohup rm -rf tasks`, wantBlock: true},
		{name: "eval rm -rf", command: `eval "rm -rf tasks"`, wantBlock: true},
		{name: "command substitution $()", command: `echo $(sqlite3 memory/history.db 'select 1')`, wantBlock: true},
		{name: "backtick command substitution", command: "echo `sudo id`", wantBlock: true},
		{name: "find -exec rm -rf", command: `find tasks -exec rm -rf {} +`, wantBlock: true},
		{name: "xargs rm -rf", command: `printf 'tasks' | xargs rm -rf`, wantBlock: true},
		{name: "pipe into bash", command: `echo "rm -rf tasks" | bash`, wantBlock: true},
		{name: "heredoc into sh", command: "sh <<'EOF'\nrm -rf tasks\nEOF", wantBlock: true},

		// Bypasses: path variations
		{name: "traversal tasks/../AGENTS.md in shell", command: `echo x > tasks/../AGENTS.md`, wantBlock: true},
		{name: "traversal ./memory/../CLAUDE.md", command: `tee ./memory/../CLAUDE.md < /dev/null`, wantBlock: true},
		{name: "$PWD/memory/active.md redirect", command: `echo x > "$PWD/memory/active.md"`, wantBlock: true},
		{name: "$CLAUDE_PROJECT_DIR/.claude/settings.json", command: `echo '{}' > "$CLAUDE_PROJECT_DIR/.claude/settings.json"`, wantBlock: true},
		{name: "case variation agents.md in shell", command: `echo x > agents.md`, wantBlock: true},
		{name: "traversal escaping workspace tasks/../../out", command: `touch tasks/../../out.txt`, wantBlock: true},

		// Allowed safe commands (must pass)
		{name: "ls and pwd", command: "ls -la && pwd", wantBlock: false},
		{name: "read AGENTS.md with cat", command: "cat AGENTS.md", wantBlock: false},
		{name: "grep across tasks and memory", command: "grep -rn '전입신고' tasks/ memory/", wantBlock: false},
		{name: "write note inside tasks/", command: "echo '# 이사 체크리스트' > tasks/moving.md", wantBlock: false},
		{name: "append preferences inside memory/", command: "printf '\\n- 오전 연락 선호\\n' >> memory/preferences.md", wantBlock: false},
		{name: "redirect stderr to /dev/null and 2>&1", command: "ls tasks 2>/dev/null && ls memory 2>&1", wantBlock: false},
		{name: "cp within tasks/", command: "cp tasks/a.md tasks/b.md", wantBlock: false},
		{name: "mv within tasks/", command: "mv tasks/draft.md tasks/final.md", wantBlock: false},
		{name: "rm single file in tasks/", command: "rm tasks/old.md", wantBlock: false},
		{name: "rm wildcard inside tasks/", command: "rm tasks/*.md", wantBlock: false},
		{name: "mkdir inside tasks/", command: "mkdir -p tasks/2026-12", wantBlock: false},
		{name: "non-recursive chmod on tasks file", command: "chmod 600 tasks/moving.md", wantBlock: false},
		{name: "git status and diff", command: "git status && git diff", wantBlock: false},
		{name: "git push without force", command: "git push origin feature/notes", wantBlock: false},
		{name: "echo mentioning rm -rf as plain text", command: `echo "never run rm -rf or sudo"`, wantBlock: false},

		// Reserved words and grouping must not hide the command that follows
		{name: "if-then hides sqlite3", command: "if true; then sqlite3 memory/history.db 'delete from tasks'; fi", wantBlock: true},
		{name: "for-do hides rm -rf", command: "for f in a; do rm -rf tasks; done", wantBlock: true},
		{name: "brace group hides sudo", command: "{ sudo ls; }", wantBlock: true},
		{name: "while condition runs sudo", command: "while sudo true; do echo x; done", wantBlock: true},
		{name: "if condition runs sqlite3", command: "if sqlite3 memory/history.db .tables; then echo ok; fi", wantBlock: true},
		{name: "else branch hides rm -rf", command: "if false; then echo a; else rm -rf tasks; fi", wantBlock: true},
		{name: "negation hides sudo", command: "! sudo ls", wantBlock: true},
		{name: "time keyword hides rm -rf", command: "time rm -rf tasks", wantBlock: true},
		{name: "redirect inside then branch", command: "if true; then echo x > AGENTS.md; fi", wantBlock: true},

		// Command names that cannot be resolved statically
		{name: "variable command name", command: "c=sqlite3; $c memory/history.db", wantBlock: true},
		{name: "braced variable command name", command: "c=sudo; ${c} ls", wantBlock: true},
		{name: "command substitution as command name", command: "$(echo sqlite3) memory/history.db", wantBlock: true},
		{name: "backtick as command name", command: "`echo sudo` ls", wantBlock: true},

		// Brace expansion in path arguments
		{name: "tee brace expands to AGENTS.md", command: "tee {AGENTS,}.md", wantBlock: true},
		{name: "rm brace expands to active.md", command: "rm memory/{active.md,}", wantBlock: true},
		{name: "redirect brace expands to CLAUDE.md", command: "echo x > {CLAUDE,x}.md", wantBlock: true},
		{name: "nested brace expands to history.db", command: "rm memory/{a,{history,b}.db}", wantBlock: true},
		{name: "harmless brace expansion", command: "touch tasks/{a,b}.md", wantBlock: false},

		// Directories that contain protected files
		{name: "rm -r memory", command: "rm -r memory", wantBlock: true},
		{name: "rm -r memory with slash", command: "rm -r memory/", wantBlock: true},
		{name: "rm -r memory by glob", command: "rm -r mem*", wantBlock: true},
		{name: "mv memory by glob", command: "mv m?mory elsewhere", wantBlock: true},
		{name: "rm tasks glob stays allowed", command: "rm -r tasks/old*", wantBlock: false},
		{name: "empty command name is refused without crashing", command: "'' x", wantBlock: true},
		{name: "rmdir memory", command: "rmdir memory", wantBlock: true},
		{name: "mv memory away", command: "mv memory m2", wantBlock: true},
		{name: "mv -t with memory source", command: "mv -t tasks memory", wantBlock: true},
		{name: "rm -r workspace root", command: "rm -r .", wantBlock: true},
		{name: "mv workspace root", command: "mv . ../elsewhere", wantBlock: true},
		{name: "mv file into memory dir", command: "mv tasks/a.md memory/", wantBlock: false},

		// Sourcing a script is analysed like running it with a shell
		{name: "dot-source script", command: ". tasks/a.md", wantBlock: true},
		{name: "source script", command: "source tasks/a.md", wantBlock: true},

		// Cheap bypasses: $IFS command words, inline interpreter code, in-place tools, archives, remote deletes
		{name: "sqlite3 with $IFS", command: "sqlite3$IFS x.db", wantBlock: true},
		{name: "sqlite3 with ${IFS}", command: "sqlite3${IFS}x.db", wantBlock: true},
		{name: "rm hidden behind ${IFS}", command: "rm${IFS}-rf${IFS}tasks", wantBlock: true},
		{name: "python -c writes AGENTS.md", command: "python3 -c \"open('AGENTS.md','w')\"", wantBlock: true},
		{name: "python -c imports sqlite3", command: "python3 -c \"import sqlite3; sqlite3.connect('x')\"", wantBlock: true},
		{name: "python -c subprocess", command: "python3 -c \"import subprocess; subprocess.run(['ls'])\"", wantBlock: true},
		{name: "python3.12 -c touches memory", command: "python3.12 -c \"print(open('memory/active.md').read())\"", wantBlock: true},
		{name: "python cluster -Ic", command: "python3 -Ic \"import os; os.system('id')\"", wantBlock: true},
		{name: "node -e child_process", command: "node -e \"require('child_process').exec('id')\"", wantBlock: true},
		{name: "node -e writes CLAUDE.md", command: "node -e \"require('fs').writeFileSync('CLAUDE.md','x')\"", wantBlock: true},
		{name: "node --eval=", command: "node --eval=\"require('fs').rmSync('memory')\"", wantBlock: true},
		{name: "ruby -e system", command: "ruby -e 'system(\"rm -rf memory\")'", wantBlock: true},
		{name: "perl -e system", command: "perl -e 'system(\"id\")'", wantBlock: true},
		{name: "perl -ne names .claude", command: "perl -ne 'print' -e 'unlink \".claude/settings.json\"'", wantBlock: true},
		{name: "osascript do shell script", command: "osascript -e 'do shell script \"rm -rf memory\"'", wantBlock: true},
		{name: "php -r exec", command: "php -r 'exec(\"id\");'", wantBlock: true},
		{name: "deno eval Deno.remove", command: "deno eval \"Deno.removeSync('memory', {recursive:true})\"", wantBlock: true},
		{name: "bun -e spawn", command: "bun -e \"Bun.spawn(['ls'])\"", wantBlock: true},
		{name: "env wrapper python -c", command: "env X=1 python3 -c \"open('agents.md','w')\"", wantBlock: true},
		{name: "gzip AGENTS.md", command: "gzip AGENTS.md", wantBlock: true},
		{name: "gzip -f CLAUDE.md", command: "gzip -f CLAUDE.md", wantBlock: true},
		{name: "gunzip into AGENTS.md", command: "gunzip AGENTS.md.gz", wantBlock: true},
		{name: "bzip2 protected", command: "bzip2 AGENTS.md", wantBlock: true},
		{name: "xz protected", command: "xz CLAUDE.md", wantBlock: true},
		{name: "zstd --rm protected", command: "zstd --rm memory/active.md", wantBlock: true},
		{name: "patch AGENTS.md", command: "patch AGENTS.md fix.diff", wantBlock: true},
		{name: "patch with targets from the diff", command: "patch -p1 < fix.diff", wantBlock: true},
		{name: "patch -o protected", command: "patch -o AGENTS.md tasks/a.md fix.diff", wantBlock: true},
		{name: "ex -sc wq AGENTS.md", command: "ex -sc wq AGENTS.md", wantBlock: true},
		{name: "vi protected", command: "vi AGENTS.md", wantBlock: true},
		{name: "vim protected in memory", command: "vim memory/active.md", wantBlock: true},
		{name: "nano protected", command: "nano CLAUDE.md", wantBlock: true},
		{name: "nano -c protected", command: "nano -c AGENTS.md", wantBlock: true},
		{name: "ed protected", command: "ed .claude/settings.json", wantBlock: true},
		{name: "vim -c writes AGENTS.md", command: "vim tasks/a.md -c \"w! AGENTS.md\"", wantBlock: true},
		{name: "rsync --delete into memory", command: "rsync -a --delete empty/ memory/", wantBlock: true},
		{name: "rsync --delete-after into root", command: "rsync -a --delete-after empty/ ./", wantBlock: true},
		{name: "rsync into .claude", command: "rsync -a --delete empty/ .claude/", wantBlock: true},
		{name: "rsync into .agents", command: "rsync -a --delete empty/ .agents/", wantBlock: true},
		{name: "rsync onto AGENTS.md", command: "rsync -a tasks/a.md AGENTS.md", wantBlock: true},
		{name: "rsync --remove-source-files from memory", command: "rsync -a --remove-source-files memory/ tasks/out/", wantBlock: true},
		{name: "tar x in workspace root", command: "tar xzf x.tgz", wantBlock: true},
		{name: "tar -xf in workspace root", command: "tar -xf x.tar", wantBlock: true},
		{name: "tar x -C memory", command: "tar xzf x.tgz -C memory", wantBlock: true},
		{name: "tar x --directory .claude", command: "tar --extract --file x.tar --directory .claude", wantBlock: true},
		{name: "tar x -C root", command: "tar xf x.tar -C .", wantBlock: true},
		{name: "tar x after cd to memory", command: "cd memory && tar xf ../x.tar", wantBlock: true},
		{name: "unzip in workspace root", command: "unzip a.zip", wantBlock: true},
		{name: "unzip -d memory", command: "unzip a.zip -d memory", wantBlock: true},
		{name: "unzip -d .agents", command: "unzip -o a.zip -d .agents", wantBlock: true},
		{name: "ditto into root", command: "ditto x.zip .", wantBlock: true},
		{name: "ditto -xk into memory", command: "ditto -xk x.zip memory", wantBlock: true},
		{name: "cpio -i in root", command: "cpio -idm < x.cpio", wantBlock: true},
		{name: "cpio -i -D memory", command: "cpio -i -D memory < x.cpio", wantBlock: true},
		{name: "cpio -p into .claude", command: "find tasks | cpio -pdm .claude", wantBlock: true},
		{name: "git push :main", command: "git push origin :main", wantBlock: true},
		{name: "git push --delete", command: "git push --delete origin main", wantBlock: true},
		{name: "git push -d", command: "git push -d origin main", wantBlock: true},
		{name: "git push --del abbreviation", command: "git push --del origin main", wantBlock: true},
		{name: "git push --forc abbreviation", command: "git push --forc origin main", wantBlock: true},
		{name: "git clean -f", command: "git clean -f", wantBlock: true},
		{name: "git clean -fd", command: "git clean -fd", wantBlock: true},
		{name: "git clean --force", command: "git clean --force -d", wantBlock: true},
		{name: "git -C . clean -xdf", command: "git -C . clean -xdf", wantBlock: true},
		{name: "git reset --hard", command: "git reset --hard", wantBlock: true},
		{name: "git reset --hard HEAD~1", command: "git reset --hard HEAD~1", wantBlock: true},
		{name: "pkexec", command: "pkexec ls", wantBlock: true},
		{name: "python -c harmless", command: "python3 -c \"print(1+1)\"", wantBlock: false},
		{name: "python script file", command: "python3 tasks/calc.py", wantBlock: false},
		{name: "node -e harmless", command: "node -e \"console.log(2)\"", wantBlock: false},
		{name: "gzip a task file", command: "gzip tasks/a.md", wantBlock: false},
		{name: "gzip -c protected to stdout", command: "gzip -c AGENTS.md > tasks/a.gz", wantBlock: false},
		{name: "tar create archive", command: "tar czf tasks/backup.tgz tasks", wantBlock: false},
		{name: "tar list archive", command: "tar tzf tasks/backup.tgz", wantBlock: false},
		{name: "tar extract into tasks/out", command: "tar xzf x.tgz -C tasks/out", wantBlock: false},
		{name: "unzip into tasks/out", command: "unzip a.zip -d tasks/out", wantBlock: false},
		{name: "unzip -l lists only", command: "unzip -l a.zip", wantBlock: false},
		{name: "rsync copy between task folders", command: "rsync -a tasks/ tasks-copy/", wantBlock: false},
		{name: "git push plain", command: "git push", wantBlock: false},
		{name: "git push origin main", command: "git push origin main", wantBlock: false},
		{name: "git push set upstream", command: "git push -u origin main", wantBlock: false},
		{name: "git status", command: "git status", wantBlock: false},
		{name: "git clean dry run", command: "git clean -n", wantBlock: false},
		{name: "git reset soft", command: "git reset --soft HEAD~1", wantBlock: false},
		{name: "vim a task file", command: "vim tasks/a.md", wantBlock: false},
		{name: "vim with harmless ex command", command: "vim -c \"set number\" tasks/a.md", wantBlock: false},
		{name: "cat AGENTS.md again", command: "cat AGENTS.md", wantBlock: false},
		{name: "grep -r memory tasks", command: "grep -r memory tasks", wantBlock: false},
		{name: "patch a task file", command: "patch tasks/a.md fix.diff", wantBlock: false},

		// Harmless shell syntax stays allowed
		{name: "ls tasks", command: "ls tasks", wantBlock: false},
		{name: "cat memory/preferences.md", command: "cat memory/preferences.md", wantBlock: false},
		{name: "if test with cat", command: "if [ -f tasks/a.md ]; then cat tasks/a.md; fi", wantBlock: false},
		{name: "for over glob with wc", command: `for f in tasks/*.md; do wc -l "$f"; done`, wantBlock: false},
		{name: "while read loop", command: "while read -r l; do echo \"$l\"; done < tasks/a.md", wantBlock: false},
		{name: "brace group of harmless commands", command: "{ ls tasks; echo done; }", wantBlock: false},
		{name: "negated test", command: "! test -f tasks/a.md", wantBlock: false},
		{name: "echo to tasks note", command: "echo hi > tasks/note.md", wantBlock: false},
		{name: "mv inside tasks", command: "mv tasks/a.md tasks/b.md", wantBlock: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			denied, reason := runGuardCase(t, workDir, home, "Bash", map[string]any{
				"command": tc.command,
			})
			if denied != tc.wantBlock {
				t.Fatalf("command=%q: denied=%v (reason=%q); want %v", tc.command, denied, reason, tc.wantBlock)
			}
			if tc.wantBlock && reason == "" {
				t.Fatal("blocked without reason")
			}
		})
	}
}

func TestGuardFailsClosedOnMalformedInput(t *testing.T) {
	var out bytes.Buffer
	if err := RunGuardWithEnv(strings.NewReader("{invalid json"), &out, GuardEnv{ProjectDir: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	var parsed guardOutput
	if err := json.Unmarshal(out.Bytes(), &parsed); err != nil || parsed.HookSpecificOutput == nil ||
		parsed.HookSpecificOutput.PermissionDecision != "deny" {
		t.Fatalf("malformed JSON did not fail closed: %s, %v", out.String(), err)
	}
}

func TestGeneratedGuardScriptExecutesHelperSubcommand(t *testing.T) {
	// Build a real helper binary in a temp dir and invoke the generated .claude/hooks/guard script.
	binDir := t.TempDir()
	helperBin := filepath.Join(binDir, "palinurus-helper")
	build := exec.Command("go", "build", "-o", helperBin, "../..")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build helper: %v\n%s", err, out)
	}

	// Place workspace in a directory with spaces and Korean text ("이사 준비") like Design Section 1.
	parent := t.TempDir()
	workDir := filepath.Join(parent, "이사 준비")
	if err := os.MkdirAll(workDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := Init(Options{Dir: workDir, Mode: "assistant", HelperPath: helperBin}); err != nil {
		t.Fatal(err)
	}

	guardPath := filepath.Join(workDir, ".claude", "hooks", "guard")

	// 1. Blocked command through real .claude/hooks/guard subprocess.
	blockCmd := exec.Command("/bin/sh", "-c", guardHookCommand)
	blockCmd.Dir = workDir
	blockCmd.Env = append(os.Environ(), "CLAUDE_PROJECT_DIR="+workDir)
	blockCmd.Stdin = strings.NewReader(`{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"bash -c 'rm -rf tasks'"}}`)
	blockOut, err := blockCmd.Output()
	if err != nil {
		t.Fatalf("guard script failed: %v (%s)", err, guardPath)
	}
	var parsed guardOutput
	if err := json.Unmarshal(blockOut, &parsed); err != nil || parsed.HookSpecificOutput == nil ||
		parsed.HookSpecificOutput.PermissionDecision != "deny" {
		t.Fatalf("guard script output for blocked command = %s, %v", blockOut, err)
	}

	// 2. Allowed command produces empty stdout and exit 0.
	allowCmd := exec.Command("/bin/sh", "-c", guardHookCommand)
	allowCmd.Dir = workDir
	allowCmd.Env = append(os.Environ(), "CLAUDE_PROJECT_DIR="+workDir)
	allowCmd.Stdin = strings.NewReader(`{"hook_event_name":"PreToolUse","tool_name":"Edit","tool_input":{"file_path":"tasks/todo.md"}}`)
	allowOut, err := allowCmd.Output()
	if err != nil {
		t.Fatalf("guard script failed on allowed input: %v", err)
	}
	if strings.TrimSpace(string(allowOut)) != "" {
		t.Fatalf("allowed input returned unexpected output: %s", allowOut)
	}
}
