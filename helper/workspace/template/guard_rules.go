package template

import (
	"os"
	"path/filepath"
	"strings"
	"unicode"
)

func analyzeTokens(tokens []shellToken, state *guardState, depth int) string {
	i := 0
	n := len(tokens)
	fromPipe := false

	for i < n {
		for i < n && tokens[i].kind == tokSep {
			op := tokens[i].op
			fromPipe = (op == "|" || op == "|&")
			i++
		}
		if i >= n {
			break
		}

		switch tokens[i].kind {
		case tokRParen:
			return "unexpected ')' in shell command"
		case tokLParen:
			next, reason := analyzeSubshellGroup(tokens, i, state, depth)
			if reason != "" {
				return reason
			}
			i = next
			fromPipe = false
			continue
		}

		words, redirs, next, reason := readSimpleCommand(tokens, i)
		if reason != "" {
			return reason
		}
		i = next
		if reason := analyzeCommandWords(words, redirs, fromPipe, state, depth); reason != "" {
			return reason
		}
		fromPipe = false
	}
	return ""
}

// analyzeSubshellGroup checks a parenthesised group starting at tokens[start]
// together with redirections attached to it, and returns the next index.
func analyzeSubshellGroup(tokens []shellToken, start int, state *guardState, depth int) (int, string) {
	n := len(tokens)
	end := findMatchingParen(tokens, start)
	if end < 0 {
		return start, "unmatched '(' in shell command"
	}
	subState := *state
	if reason := analyzeTokens(tokens[start+1:end], &subState, depth+1); reason != "" {
		return start, reason
	}
	i := end + 1
	// Any redirections directly attached to a subshell: (cmd) > target
	var subRedirs []redirSpec
	for i < n && tokens[i].kind == tokRedir {
		spec, next, reason := readRedirection(tokens, i)
		if reason != "" {
			return start, reason
		}
		subRedirs = append(subRedirs, spec)
		i = next
	}
	if reason := checkRedirections(subRedirs, state, depth); reason != "" {
		return start, reason
	}
	return i, ""
}

// readRedirection reads the redirection operator at tokens[i] and its target word.
func readRedirection(tokens []shellToken, i int) (redirSpec, int, string) {
	op := tokens[i].op
	hd := tokens[i].heredoc
	i++
	if i >= len(tokens) || tokens[i].kind != tokWord {
		return redirSpec{}, i, "missing redirection target after " + op
	}
	return redirSpec{op: op, target: tokens[i], heredoc: hd}, i + 1, ""
}

// readSimpleCommand collects the words and redirections of one simple command
// starting at tokens[start], stopping at the next separator.
func readSimpleCommand(tokens []shellToken, start int) ([]shellToken, []redirSpec, int, string) {
	var words []shellToken
	var redirs []redirSpec
	i := start
	for i < len(tokens) && tokens[i].kind != tokSep {
		switch tokens[i].kind {
		case tokLParen, tokRParen:
			return nil, nil, i, "unexpected parentheses inside simple command"
		case tokRedir:
			spec, next, reason := readRedirection(tokens, i)
			if reason != "" {
				return nil, nil, i, reason
			}
			redirs = append(redirs, spec)
			i = next
		case tokWord:
			words = append(words, tokens[i])
			i++
		}
	}
	return words, redirs, i, ""
}

// analyzeCommandWords checks substitutions and redirections of a collected
// simple command, then applies the command rules to its argv.
func analyzeCommandWords(words []shellToken, redirs []redirSpec, fromPipe bool, state *guardState, depth int) string {
	// Recursively inspect every command substitution attached to words or redirections.
	for _, w := range words {
		for _, sub := range w.substs {
			subState := *state
			if reason := analyzeShellScript(sub, &subState, depth+1); reason != "" {
				return reason
			}
		}
	}
	if reason := checkRedirections(redirs, state, depth); reason != "" {
		return reason
	}

	words = skipReservedWords(words)
	if len(words) == 0 {
		return ""
	}
	argv := make([]string, len(words))
	for idx, w := range words {
		argv[idx] = w.text
	}
	return analyzeSimpleCommand(argv, redirs, fromPipe, state, depth)
}

// shellReservedWords are keywords and grouping tokens that can start a command
// line without being the command; the real command follows them.
var shellReservedWords = map[string]bool{
	"if": true, "then": true, "elif": true, "else": true, "fi": true,
	"while": true, "until": true, "do": true, "done": true,
	"time": true, "!": true, "{": true, "}": true,
}

func skipReservedWords(words []shellToken) []shellToken {
	for len(words) > 0 && shellReservedWords[words[0].text] {
		words = words[1:]
	}
	return words
}

func findMatchingParen(tokens []shellToken, start int) int {
	depth := 0
	for i := start; i < len(tokens); i++ {
		switch tokens[i].kind {
		case tokLParen:
			depth++
		case tokRParen:
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}

func checkRedirections(redirs []redirSpec, state *guardState, depth int) string {
	for _, r := range redirs {
		for _, sub := range r.target.substs {
			subState := *state
			if reason := analyzeShellScript(sub, &subState, depth+1); reason != "" {
				return reason
			}
		}
		baseOp := strings.TrimLeft(r.op, "0123456789")
		hasDigitPrefix := len(baseOp) != len(r.op)
		switch baseOp {
		case ">", ">>", ">|", "&>", "&>>", "<>":
			if reason := state.checkWritePath(r.target.text, false); reason != "" {
				return reason
			}
		case ">&":
			// 2>&1 / >&2 / 2>&- are file-descriptor operations; >& file (without fd prefix) in bash redirects to a file.
			if isFDTarget(r.target.text) {
				continue
			}
			if hasDigitPrefix {
				return "invalid file descriptor redirection target: " + r.target.text
			}
			if reason := state.checkWritePath(r.target.text, false); reason != "" {
				return reason
			}
		}
	}
	return ""
}

func isFDTarget(target string) bool {
	if target == "-" {
		return true
	}
	if target == "" {
		return false
	}
	for _, r := range target {
		if !unicode.IsDigit(r) {
			return false
		}
	}
	return true
}

func isEnvAssignment(word string) bool {
	eq := strings.IndexByte(word, '=')
	if eq <= 0 {
		return false
	}
	name := word[:eq]
	for i, r := range name {
		if i == 0 {
			if !unicode.IsLetter(r) && r != '_' {
				return false
			}
		} else if !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '_' {
			return false
		}
	}
	return true
}

func applyChdir(state *guardState, rawTarget string) string {
	if rawTarget == "" {
		return ""
	}
	expanded, ok := state.expandPathVars(rawTarget)
	if !ok {
		return "dynamic directory change is blocked: " + rawTarget
	}
	var next string
	if filepath.IsAbs(expanded) {
		next = filepath.Clean(expanded)
	} else {
		next = filepath.Join(state.cwd, expanded)
	}
	if resolved, err := resolvePathFollowSymlinks(next, 0); err == nil {
		state.cwd = resolved
	} else {
		state.cwd = filepath.Clean(next)
	}
	return ""
}

func skipXargsFlags(args []string) []string {
	withArg := map[string]bool{
		"-I": true, "-J": true, "-L": true, "-n": true, "-P": true,
		"-s": true, "-E": true, "-e": true, "-a": true, "-d": true,
	}
	i := 0
	for i < len(args) {
		a := args[i]
		if a == "--" {
			return args[i+1:]
		}
		if !strings.HasPrefix(a, "-") {
			return args[i:]
		}
		if withArg[a] && i+1 < len(args) {
			i += 2
			continue
		}
		i++
	}
	return nil
}

func analyzeSubshellInvocation(shellName string, args []string, redirs []redirSpec, fromPipe bool, state *guardState, depth int) string {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			args = args[i+1:]
			break
		}
		if strings.HasPrefix(a, "-") && !strings.HasPrefix(a, "--") {
			// Flags like -c, -lc, -ic, -ec take the next argument as the command string.
			if strings.ContainsRune(a[1:], 'c') {
				if i+1 >= len(args) {
					return shellName + " -c without command string is blocked"
				}
				subState := *state
				return analyzeShellScript(args[i+1], &subState, depth+1)
			}
			if (a == "-o" || a == "+o") && i+1 < len(args) {
				i++
			}
			continue
		}
		if strings.HasPrefix(a, "--") {
			continue
		}
		// Executing a shell script file: inspect the script if inside the workspace, else block.
		expanded, ok := state.expandPathVars(a)
		if !ok {
			return "executing dynamic shell script path is blocked"
		}
		scriptPath := expanded
		if !filepath.IsAbs(scriptPath) {
			scriptPath = filepath.Join(state.cwd, scriptPath)
		}
		resolved, err := resolvePathFollowSymlinks(scriptPath, 0)
		if err != nil {
			return "executing unresolvable shell script is blocked: " + a
		}
		if _, inside := relativeToRoot(state.workRoot, resolved); !inside {
			return "executing shell script outside the workspace folder is blocked: " + a
		}
		content, err := os.ReadFile(resolved)
		if err != nil {
			return "executing unreadable shell script is blocked: " + a
		}
		subState := *state
		return analyzeShellScript(string(content), &subState, depth+1)
	}

	if fromPipe {
		return "piping commands into " + shellName + " is blocked"
	}
	for _, r := range redirs {
		baseOp := strings.TrimLeft(r.op, "0123456789")
		switch baseOp {
		case "<<", "<<-":
			subState := *state
			if reason := analyzeShellScript(r.heredoc, &subState, depth+1); reason != "" {
				return reason
			}
		case "<<<":
			subState := *state
			if reason := analyzeShellScript(r.target.text, &subState, depth+1); reason != "" {
				return reason
			}
		case "<":
			return "redirecting file input into " + shellName + " is blocked"
		}
	}
	return ""
}
