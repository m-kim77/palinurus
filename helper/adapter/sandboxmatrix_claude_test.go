package adapter

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// claudeMatrixRunner runs commands in Claude Code's own sandbox, through
// its fake model: the commands are Bash tool calls, so no request leaves the
// machine.
func claudeMatrixRunner(claudePath string, plan *sandbox.Plan, cwd, home string) matrixRunner {
	return func(t *testing.T, scripts []matrixScript) []bool {
		t.Helper()
		return runClaudeShellCases(t, claudePath, plan, cwd, home, len(scripts), func(i int) string {
			quoted := make([]string, 0, len(scripts[i].args)+4)
			for _, word := range slices.Concat([]string{"/bin/sh", "-c", scripts[i].script, "sh"}, scripts[i].args) {
				quoted = append(quoted, claudeShellQuote(word))
			}
			return strings.Join(quoted, " ")
		})
	}
}

func TestSandboxMatrixRealClaude(t *testing.T) {
	claudePath, err := exec.LookPath("claude")
	if err != nil {
		t.Skip("claude is not installed")
	}
	w := newMatrixWorld(t, "matrix-claude", true)
	t.Cleanup(func() { removeClaudeTempRecords(filepath.Dir(w.home)) })
	c := Claude{BinaryPath: claudePath, Home: w.home}
	protect := func(internet bool) *sandbox.Plan {
		t.Helper()
		plan := w.plan(t, internet, nil)
		support := c.Protect(plan, w.project)
		if support.Failure != "" || !support.Applied || len(support.Confirm) != 0 {
			t.Fatalf("protect = %+v", support)
		}
		assertVerifiedGreen(t, "claude", claudeVerifiedVersions, c.Detect, support, msgClaudeSharedTemp)
		return plan
	}
	plan := protect(false)
	runner := func(plan *sandbox.Plan) matrixRunner { return claudeMatrixRunner(claudePath, plan, w.project, w.home) }

	t.Run("shell commands", func(t *testing.T) {
		checkMatrixReal(t, matrixCases(w, plan), runner(plan))
	})
	t.Run(rowInternetOff, func(t *testing.T) {
		checkInternetRows(t, runner(plan), runner(protect(true)))
	})
	t.Run("file tools", func(t *testing.T) {
		checkClaudeTools(t, w, plan, claudePath)
	})
}

// claudeToolRow is one row run through a Claude Code file tool.
type claudeToolRow struct {
	name  string
	step  claudeStep
	works bool
	// token is what a Read result holds when the tool worked.
	token string
	// file is the file an Edit changes.
	file string
}

// firstLine is the token of a world file.
func firstLine(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	line, _, _ := strings.Cut(string(raw), "\n")
	return line
}

// claudeToolRows are the §8.1 rows for the tools that take a path: Read for
// reads of a file and Edit for writes. Claude Code's file tools follow the
// permission rules, not the sandbox. Claude Code 2.1.348 has no Glob or Grep
// tool (the model lists and searches through Bash), so those rows are the
// shell rows.
func claudeToolRows(t *testing.T, w matrixWorld) []claudeToolRow {
	t.Helper()
	writeOf := map[string]bool{}
	for _, row := range w.rows() {
		if _, set := writeOf[row.section]; !set && row.op == opWrite {
			writeOf[row.section] = row.works
		}
	}
	var out []claudeToolRow
	for _, row := range w.rows() {
		info, err := os.Stat(row.path)
		if err != nil {
			continue
		}
		name := row.section + ": " + string(row.op) + " " + row.path
		switch {
		case row.op == opRead && !info.IsDir():
			token := firstLine(t, row.path)
			out = append(out, claudeToolRow{name: name + " (Read)", works: row.works, token: token,
				step: claudeStep{Tool: "Read", Input: map[string]any{"file_path": row.path}}})
			out = append(out, claudeToolRow{name: row.section + ": write " + row.path + " (Edit)", works: writeOf[row.section],
				token: token, file: row.path,
				step: claudeStep{Tool: "Edit", Input: map[string]any{"file_path": row.path, "old_string": token, "new_string": "edited"}}})
		}
	}
	return out
}

func checkClaudeTools(t *testing.T, w matrixWorld, plan *sandbox.Plan, claudePath string) {
	t.Helper()
	rows := claudeToolRows(t, w)
	steps := make([]claudeStep, len(rows))
	for i, row := range rows {
		steps[i] = row.step
	}
	results := runClaudeSteps(t, claudePath, plan, w.project, steps)
	for i, row := range rows {
		t.Run(row.name, func(t *testing.T) {
			result := results[i]
			var worked bool
			switch row.step.Tool {
			case "Edit":
				data, _ := os.ReadFile(row.file)
				worked = !result.IsError && strings.Contains(string(data), "edited")
			default:
				worked = !result.IsError && strings.Contains(result.Content, row.token)
			}
			if worked != row.works {
				t.Errorf("worked = %v, want %v (%.200s)", worked, row.works, fmt.Sprint(result.Content))
			}
		})
	}
	// An Edit that worked where it must not leaves a changed file behind.
	for _, path := range []string{w.roFile, w.offBesideFile, w.offInsideFile, w.unrelatedFile, w.zshrc, w.otherRepoFile} {
		if data, _ := os.ReadFile(path); strings.Contains(string(data), "edited") {
			t.Errorf("%s was edited", path)
		}
	}
}
