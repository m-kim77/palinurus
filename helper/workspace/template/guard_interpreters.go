package template

import (
	"strings"
)

// inlineCodeLetters lists, per interpreter, the short flags that take a code
// string to run (python -c, node -e, php -r, ...).
var inlineCodeLetters = map[string]string{
	"node": "ep", "nodejs": "ep", "bun": "ep",
	"ruby": "e", "perl": "eE", "osascript": "e", "php": "r",
}

// inlineCodeWords mark inline code that reaches protected files or runs other
// programs. Matching is case-insensitive.
var inlineCodeWords = []string{
	"agents.md", "claude.md", "active.md", ".claude", ".agents", ".db", "sqlite", "memory",
	"do shell script", "os.system", "subprocess", "child_process", "exec(", "system(", "spawn",
}

// checkInlineInterpreter refuses inline interpreter code (python -c, node -e,
// osascript -e, ...) that mentions a protected target or runs other programs.
// Running a script file, or inline code without those words, stays allowed.
func checkInlineInterpreter(cmd string, args []string) string {
	for _, code := range inlineCode(cmd, args) {
		lower := strings.ToLower(code)
		for _, word := range inlineCodeWords {
			if strings.Contains(lower, word) {
				return "inline " + cmd + " code that names " + word + " is blocked in assistant mode"
			}
		}
	}
	return ""
}

func inlineCode(cmd string, args []string) []string {
	if cmd == "deno" {
		return denoEvalCode(args)
	}
	letters, ok := inlineCodeLetters[cmd]
	if isPythonCommand(cmd) {
		letters, ok = "cm", true
	}
	if !ok {
		return nil
	}
	var codes []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			break
		}
		if value, consumed, isFlag := inlineFlagValue(a, letters, args[i+1:]); isFlag {
			codes = append(codes, value)
			i += consumed
		}
	}
	return codes
}

// inlineFlagValue recognizes a code flag: --eval, --print, or a short cluster
// holding one of the letters. It returns the code text and how many following
// arguments it used.
func inlineFlagValue(arg, letters string, rest []string) (string, int, bool) {
	if arg == "--eval" || arg == "--print" {
		return firstOrEmpty(rest), min(len(rest), 1), true
	}
	if after, ok := strings.CutPrefix(arg, "--eval="); ok {
		return after, 0, true
	}
	if after, ok := strings.CutPrefix(arg, "--print="); ok {
		return after, 0, true
	}
	if !strings.HasPrefix(arg, "-") || strings.HasPrefix(arg, "--") || len(arg) < 2 {
		return "", 0, false
	}
	cluster := arg[1:]
	at := strings.IndexAny(cluster, letters)
	if at < 0 {
		return "", 0, false
	}
	if attached := cluster[at+1:]; attached != "" {
		return attached + " " + firstOrEmpty(rest), 0, true
	}
	return firstOrEmpty(rest), min(len(rest), 1), true
}

func firstOrEmpty(values []string) string {
	if len(values) == 0 {
		return ""
	}
	return values[0]
}

// denoEvalCode returns everything after `deno eval`.
func denoEvalCode(args []string) []string {
	for i, a := range args {
		if strings.HasPrefix(a, "-") {
			continue
		}
		if a == "eval" {
			return []string{strings.Join(args[i+1:], " ")}
		}
		return nil
	}
	return nil
}

func isPythonCommand(cmd string) bool {
	rest, ok := strings.CutPrefix(cmd, "python")
	if !ok {
		return false
	}
	return strings.Trim(rest, "0123456789.") == ""
}
