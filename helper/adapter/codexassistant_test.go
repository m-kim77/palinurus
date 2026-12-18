package adapter

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestWithDeveloperInstructionsPutsTheKeyFirstAndDropsTheUsersOwn(t *testing.T) {
	user := "developer_instructions = \"mine\"\nmodel = \"x\"\n\n[features]\ndeveloper_instructions = \"not root\"\n"
	got, err := withDeveloperInstructions(user, "line1\nline2 \"q\"")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(got, "developer_instructions = \"line1\\nline2 \\\"q\\\"\"\n") {
		t.Fatalf("instructions are not the first root key: %q", got)
	}
	if strings.Count(got, "developer_instructions = \"mine\"") != 0 {
		t.Fatalf("the user's own root key must go (a second one invalidates the file): %q", got)
	}
	if !strings.Contains(got, "model = \"x\"") || !strings.Contains(got, "developer_instructions = \"not root\"") {
		t.Fatalf("everything else stays: %q", got)
	}
}

func TestWithDeveloperInstructionsRefusesUnparsableConfig(t *testing.T) {
	if _, err := withDeveloperInstructions("[unterminated\n", "x"); err == nil {
		t.Fatal("an unparsable config must be refused")
	}
}

func TestBuildCodexHomeAddsInstructionsOnlyWhenGiven(t *testing.T) {
	real := t.TempDir()
	if err := os.WriteFile(filepath.Join(real, codexConfigName), []byte("model = \"x\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, instructions := range []string{"", "ASSISTANT-RULES"} {
		home, err := buildCodexHome(t.TempDir(), real, "\n[mcp_servers.palinurus]\ncommand = \"x\"\n", instructions)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := os.ReadFile(filepath.Join(home, codexConfigName))
		if has := strings.Contains(string(raw), "ASSISTANT-RULES"); has != (instructions != "") {
			t.Errorf("instructions %q: config has them = %v", instructions, has)
		}
	}
}

// TestCodexAssistantInstructionsRealPromptInput asks the installed codex,
// without a model call, what the model would see: `codex debug prompt-input`
// renders it. The assistant instructions must be in it, once.
func TestCodexAssistantInstructionsRealPromptInput(t *testing.T) {
	codexPath, err := exec.LookPath("codex")
	if err != nil {
		t.Skip("codex is not installed")
	}
	real := t.TempDir()
	user := "developer_instructions = \"the user's own\"\n"
	if err := os.WriteFile(filepath.Join(real, codexConfigName), []byte(user), 0o600); err != nil {
		t.Fatal(err)
	}
	home, err := buildCodexHome(t.TempDir(), real, "", SystemPrompt("assistant"))
	if err != nil {
		t.Fatal(err)
	}
	work := t.TempDir()
	cmd := exec.Command(codexPath, "debug", "prompt-input", "hello")
	cmd.Dir = work
	cmd.Env = append(os.Environ(), "CODEX_HOME="+home)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("codex debug prompt-input: %v: %.300s", err, out)
	}
	text := string(out)
	if n := strings.Count(text, "Palinurus 상위 보안 및 업무 지침"); n != 1 {
		t.Fatalf("assistant instructions appear %d times, want 1", n)
	}
	if !strings.Contains(text, "개인 비서 모드") {
		t.Fatal("the assistant role is missing")
	}
	if strings.Contains(text, "the user's own") {
		t.Fatal("the user's root developer_instructions should be replaced in an assistant session")
	}
}
