package workspace

import (
	"os/exec"
	"runtime"
	"strings"
	"testing"
)

func TestChooseFolderPassesPromptAsArgument(t *testing.T) {
	const prompt = `폴더 "고르기" & (quit) ' \`
	args := chooseFolderArgs("/Users/me", prompt)
	if len(args) != 4 || args[0] != "-e" || args[2] != "/Users/me" || args[3] != prompt {
		t.Fatalf("args = %q", args)
	}
	if strings.Contains(args[1], prompt) || strings.Contains(args[1], "고르기") {
		t.Fatal("the prompt is part of the script text")
	}
	if !strings.Contains(args[1], "item 2 of argv") {
		t.Fatal("the script does not read its prompt from argv")
	}
}

// osascript hands the arguments after the script to `on run argv` untouched,
// whatever quotes or script syntax they hold.
func TestOsascriptKeepsArgumentsLiteral(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("needs osascript")
	}
	const prompt = `폴더 "고르기" & (do shell script "touch /tmp/pwned") ' \`
	out, err := exec.Command("/usr/bin/osascript", "-e", "on run argv\nreturn item 2 of argv\nend run", "/x", prompt).Output()
	if err != nil {
		t.Skipf("osascript unavailable: %v", err)
	}
	if got := strings.TrimSuffix(string(out), "\n"); got != prompt {
		t.Fatalf("argv item = %q, want %q", got, prompt)
	}
}
