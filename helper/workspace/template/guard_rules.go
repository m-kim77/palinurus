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

		if tokens[i].kind == tokRParen {
			return "unexpected ')' in shell command"
		}

		if tokens[i].kind == tokLParen {
			end := findMatchingParen(tokens, i)
			if end < 0 {
				return "unmatched '(' in shell command"
			}
			subState := *state
			if reason := analyzeTokens(tokens[i+1:end], &subState, depth+1); reason != "" {
				return reason
			}
			i = end + 1
			// Any redirections directly attached to a subshell: (cmd) > target
			var subRedirs []redirSpec
			for i < n && tokens[i].kind == tokRedir {
				op := tokens[i].op
				hd := tokens[i].heredoc
				i++
				if i >= n || tokens[i].kind != tokWord {
					return "missing redirection target after " + op
				}
				subRedirs = append(subRedirs, redirSpec{op: op, target: tokens[i], heredoc: hd})
				i++
			}
			if reason := checkRedirections(subRedirs, state, depth); reason != "" {
				return reason
			}
			fromPipe = false
			continue
		}

		var words []shellToken
		var redirs []redirSpec
		for i < n && tokens[i].kind != tokSep {
			switch tokens[i].kind {
			case tokLParen, tokRParen:
				return "unexpected parentheses inside simple command"
			case tokRedir:
				op := tokens[i].op
				hd := tokens[i].heredoc
				i++
				if i >= n || tokens[i].kind != tokWord {
					return "missing redirection target after " + op
				}
				redirs = append(redirs, redirSpec{op: op, target: tokens[i], heredoc: hd})
				i++
			case tokWord:
				words = append(words, tokens[i])
				i++
			}
		}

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
		if len(words) > 0 {
			argv := make([]string, len(words))
			for idx, w := range words {
				argv[idx] = w.text
			}
			if reason := analyzeSimpleCommand(argv, redirs, fromPipe, state, depth); reason != "" {
				return reason
			}
		}
		fromPipe = false
	}
	return ""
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

func analyzeSimpleCommand(argv []string, redirs []redirSpec, fromPipe bool, state *guardState, depth int) string {
	// Strip leading VAR=VALUE assignments and transparent command wrappers.
	cmdState := state
	localCopy := *state

	for len(argv) > 0 {
		if isEnvAssignment(argv[0]) {
			argv = argv[1:]
			continue
		}
		base := strings.ToLower(filepath.Base(argv[0]))
		switch base {
		case "builtin", "exec", "nohup", "time":
			argv = argv[1:]
			continue
		case "command":
			// command -v / -V only looks up command paths and executes nothing.
			rest := argv[1:]
			onlyLookup := false
			for len(rest) > 0 && strings.HasPrefix(rest[0], "-") && rest[0] != "--" {
				if strings.ContainsAny(rest[0][1:], "vV") {
					onlyLookup = true
				}
				rest = rest[1:]
			}
			if len(rest) > 0 && rest[0] == "--" {
				rest = rest[1:]
			}
			if onlyLookup {
				return ""
			}
			argv = rest
			continue
		case "env":
			rest := argv[1:]
			for len(rest) > 0 {
				arg := rest[0]
				if arg == "--" {
					rest = rest[1:]
					break
				}
				if isEnvAssignment(arg) || arg == "-i" || arg == "-0" || arg == "-" {
					rest = rest[1:]
					continue
				}
				if (arg == "-u" || arg == "--unset") && len(rest) >= 2 {
					rest = rest[2:]
					continue
				}
				if (arg == "-C" || arg == "--chdir") && len(rest) >= 2 {
					if errReason := applyChdir(&localCopy, rest[1]); errReason != "" {
						return errReason
					}
					cmdState = &localCopy
					rest = rest[2:]
					continue
				}
				if after, ok := strings.CutPrefix(arg, "--chdir="); ok {
					if errReason := applyChdir(&localCopy, after); errReason != "" {
						return errReason
					}
					cmdState = &localCopy
					rest = rest[1:]
					continue
				}
				if strings.HasPrefix(arg, "-") {
					rest = rest[1:]
					continue
				}
				break
			}
			argv = rest
			continue
		case "nice":
			rest := argv[1:]
			if len(rest) >= 2 && rest[0] == "-n" {
				rest = rest[2:]
			} else if len(rest) >= 1 && strings.HasPrefix(rest[0], "-") {
				rest = rest[1:]
			}
			argv = rest
			continue
		case "xargs":
			rest := skipXargsFlags(argv[1:])
			if len(rest) == 0 {
				return ""
			}
			argv = rest
			continue
		}
		break
	}

	if len(argv) == 0 {
		return ""
	}

	if strings.ContainsAny(argv[0], "$`") {
		return "command name cannot be resolved statically and is blocked: " + argv[0]
	}
	cmd := strings.ToLower(filepath.Base(argv[0]))
	args := argv[1:]

	if reason := checkInlineInterpreter(cmd, args); reason != "" {
		return reason
	}

	switch cmd {
	case "sudo", "su", "doas", "pkexec", "sudoedit":
		return "privileged command " + cmd + " is blocked in assistant mode"

	case "sqlite3", "sqlite":
		return "direct sqlite3 execution is blocked; use Palinurus memory/task tools"

	case "eval":
		if len(args) == 0 {
			return ""
		}
		return analyzeShellScript(strings.Join(args, " "), cmdState, depth+1)

	case "sh", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish", ".", "source":
		return analyzeSubshellInvocation(cmd, args, redirs, fromPipe, cmdState, depth)

	case "cd", "pushd":
		target := cmdState.homeDir
		for _, a := range args {
			if a == "--" || strings.HasPrefix(a, "-") {
				continue
			}
			target = a
			break
		}
		return applyChdir(state, target)

	case "find":
		return analyzeFind(args, cmdState, depth)

	case "rm":
		return analyzeRM(args, cmdState)

	case "rmdir":
		if reason := checkDirRemovals(args, cmdState); reason != "" {
			return reason
		}
		return checkOperandWritePaths(args, nil, cmdState, true)

	case "unlink", "shred", "truncate":
		return checkOperandWritePaths(args, nil, cmdState, true)

	case "git":
		return analyzeGit(args, cmdState)

	case "chmod", "chown", "chgrp":
		return analyzePermChange(cmd, args, cmdState)

	case "touch", "mkdir":
		return checkOperandWritePaths(args, map[string]bool{"-m": true, "-d": true, "-r": true, "-t": true}, cmdState, false)

	case "tee":
		return checkOperandWritePaths(args, nil, cmdState, false)

	case "cp", "install", "ln":
		return analyzeDestCommand(cmd, args, cmdState)

	case "mv":
		return analyzeMV(args, cmdState)

	case "dd":
		for _, a := range args {
			if out, ok := strings.CutPrefix(a, "of="); ok {
				if reason := cmdState.checkWritePath(out, false); reason != "" {
					return reason
				}
			}
		}
		return ""

	case "sed", "perl":
		return analyzeInPlaceEdit(cmd, args, cmdState)

	case "curl":
		return analyzeCurl(args, cmdState)

	case "wget":
		return analyzeWget(args, cmdState)

	case "tar":
		return analyzeTar(args, cmdState)

	case "unzip":
		return analyzeUnzip(args, cmdState)

	case "ditto":
		return analyzeDitto(args, cmdState)

	case "cpio":
		return analyzeCpio(args, cmdState)

	case "gzip", "gunzip", "bzip2", "bunzip2", "xz", "unxz", "zstd", "unzstd":
		return analyzeCompressor(args, cmdState)

	case "patch":
		return analyzePatch(args, cmdState)

	case "vi", "vim", "nvim", "vimdiff", "ex", "ed", "nano", "pico", "emacs":
		return analyzeEditor(args, cmdState)

	case "rsync":
		return analyzeRsync(args, cmdState)
	}

	return ""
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
