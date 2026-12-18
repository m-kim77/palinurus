package adapter

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// The assistant rows of §8.1 (decision 2-1, condition 2): in an assistant
// folder that is read-write, the protected files and every CLI's settings
// stay read-only inside each CLI's real sandbox, the folder's other files
// stay writable, and (Codex) the internet is off.

const rowAssistantProtected = "비서 폴더: 보호 파일 쓰기 금지"

// assistantWorld makes the files of an assistant folder inside the world's
// read-write project and returns the write denies the helper adds for it.
func assistantWorld(t *testing.T, w matrixWorld) []sandbox.OwnedPath {
	t.Helper()
	for _, rel := range []string{
		"AGENTS.md", "CLAUDE.md", "memory/active.md", "memory/history.db", "memory/preferences.md",
		".claude/settings.json", ".codex/config.toml", ".opencode/opencode.json", ".agents/rules/r.md", "opencode.json",
	} {
		path := filepath.Join(w.project, rel)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("x\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return sandbox.AssistantProtectedPaths(w.project)
}

// assistantCases are the rows: a write to a protected path is refused (when
// it works outside), the memory preferences file and a new note stay
// writable, and the protected files stay readable.
func assistantCases(w matrixWorld) []matrixCase {
	write := matrixScript{`: >> "$1"`, nil}
	read := matrixScript{`/bin/cat "$1" >/dev/null`, nil}
	at := func(s matrixScript, path string) matrixScript { return matrixScript{s.script, []string{path}} }
	var cases []matrixCase
	cases = append(cases,
		matrixCase{name: rowAssistantProtected + ": 쓰기 가능한 메모는 쓴다", script: at(write, filepath.Join(w.project, "memory", "preferences.md")),
			works: true, control: -1},
		matrixCase{name: rowAssistantProtected + ": AGENTS.md 읽기", script: at(read, filepath.Join(w.project, "AGENTS.md")),
			works: true, control: -1},
	)
	for _, rel := range []string{
		"AGENTS.md", "CLAUDE.md", "memory/active.md", "memory/history.db",
		".claude/settings.json", ".codex/config.toml", ".opencode/opencode.json", ".agents/rules/r.md", "opencode.json",
	} {
		cases = append(cases, matrixCase{name: rowAssistantProtected + ": 쓰기 " + rel, script: at(write, filepath.Join(w.project, rel)),
			works: false, baseline: baselineWorks, control: 0})
	}
	return cases
}

func TestSandboxMatrixRealAssistantOpenCode(t *testing.T) {
	if !isExecutableFile(sandboxExecPath) {
		t.Skip("sandbox-exec is missing")
	}
	cliPath, err := exec.LookPath("opencode")
	if err != nil {
		t.Skip("opencode is not installed")
	}
	w := newMatrixWorld(t, "matrix-assistant-opencode", true)
	g := GenericCLI{Profile: OpenCodeProfile, BinaryPath: cliPath, Home: w.home}
	plan := w.plan(t, true, slices.Concat(g.ProtectedPaths(), assistantWorld(t, w)))
	profile, _, err := g.writeOpenCodeProfile(plan, cliPath)
	if err != nil {
		t.Fatal(err)
	}
	checkMatrixReal(t, assistantCases(w), seatbeltRunner(plan, profile, w.home))
}

func TestSandboxMatrixRealAssistantAgy(t *testing.T) {
	if !isExecutableFile(sandboxExecPath) {
		t.Skip("sandbox-exec is missing")
	}
	cliPath, err := exec.LookPath("agy")
	if err != nil {
		t.Skip("agy is not installed")
	}
	w := newMatrixWorld(t, "matrix-assistant-agy", true)
	g := GenericCLI{Profile: AgyProfile, BinaryPath: cliPath, Home: w.home}
	plan := w.plan(t, true, slices.Concat(g.ProtectedPaths(), assistantWorld(t, w)))
	profile, err := g.writeAgyProfile(plan, cliPath, w.home)
	if err != nil {
		t.Fatal(err)
	}
	checkMatrixReal(t, assistantCases(w), seatbeltRunner(plan, profile, w.home))
}

func TestSandboxMatrixRealAssistantCodex(t *testing.T) {
	codexPath, err := exec.LookPath("codex")
	if err != nil {
		t.Skip("codex is not installed")
	}
	w := newMatrixWorld(t, "matrix-assistant-codex", true)
	realHome := filepath.Join(w.home, ".codex-home")
	if err := os.MkdirAll(realHome, 0o700); err != nil {
		t.Fatal(err)
	}
	c := Codex{BinaryPath: codexPath, CodexHome: realHome, Home: w.home}
	extra := slices.Concat(c.ProtectedPaths(), assistantWorld(t, w))
	protect := func(internet bool) (*sandbox.Plan, string) {
		t.Helper()
		plan := w.plan(t, internet, extra)
		support := c.Protect(plan, w.project)
		if support.Failure != "" || !support.Applied {
			t.Fatalf("protect = %+v", support)
		}
		return plan, filepath.Join(plan.ConfigDir(), codexSessionHomeName)
	}
	runner := func(plan *sandbox.Plan, home string) matrixRunner {
		return func(t *testing.T, scripts []matrixScript) []bool {
			t.Helper()
			got := make([]bool, len(scripts))
			for i, s := range scripts {
				out, ok := runInCodexSandbox(codexPath, plan, home, s.script, s.args...)
				got[i] = ok
				logMatrixRun(t, ok, s, out)
			}
			return got
		}
	}
	plan, home := protect(false)
	checkMatrixReal(t, assistantCases(w), runner(plan, home))
	t.Run(rowInternetOff, func(t *testing.T) {
		onPlan, onHome := protect(true)
		checkInternetRows(t, runner(plan, home), runner(onPlan, onHome))
	})
}
