package template

import (
	"path/filepath"
	"strings"
)

// simpleCommand is one resolved command with the state its rules run against.
// cmdState differs from state only after env -C / --chdir.
type simpleCommand struct {
	cmd      string
	args     []string
	redirs   []redirSpec
	fromPipe bool
	state    *guardState
	cmdState *guardState
	depth    int
}

func analyzeSimpleCommand(argv []string, redirs []redirSpec, fromPipe bool, state *guardState, depth int) string {
	argv, cmdState, reason, stop := stripCommandWrappers(argv, state)
	if stop {
		return reason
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

	sc := simpleCommand{
		cmd: cmd, args: args, redirs: redirs, fromPipe: fromPipe,
		state: state, cmdState: cmdState, depth: depth,
	}
	// Command names are disjoint across groups, so group order does not matter.
	if reason, handled := sc.analyzeShellFamily(); handled {
		return reason
	}
	if reason, handled := sc.analyzeFileMutation(); handled {
		return reason
	}
	if reason, handled := sc.analyzeArchiveAndNetwork(); handled {
		return reason
	}
	return ""
}

// stripCommandWrappers removes leading VAR=VALUE assignments and transparent
// wrappers. When stop is true the caller returns reason (possibly empty) at once.
func stripCommandWrappers(argv []string, state *guardState) (rest []string, cmdState *guardState, reason string, stop bool) {
	cmdState = state
	localCopy := *state

	for len(argv) > 0 {
		if isEnvAssignment(argv[0]) {
			argv = argv[1:]
			continue
		}
		switch strings.ToLower(filepath.Base(argv[0])) {
		case "builtin", "exec", "nohup", "time":
			argv = argv[1:]
			continue
		case "command":
			var onlyLookup bool
			argv, onlyLookup = stripCommandBuiltin(argv)
			if onlyLookup {
				return nil, cmdState, "", true
			}
			continue
		case "env":
			var chdirUsed bool
			var errReason string
			argv, chdirUsed, errReason = stripEnvWrapper(argv, &localCopy)
			if errReason != "" {
				return nil, cmdState, errReason, true
			}
			if chdirUsed {
				cmdState = &localCopy
			}
			continue
		case "nice":
			argv = stripNiceWrapper(argv)
			continue
		case "xargs":
			rest := skipXargsFlags(argv[1:])
			if len(rest) == 0 {
				return nil, cmdState, "", true
			}
			argv = rest
			continue
		}
		break
	}
	return argv, cmdState, "", false
}

// stripCommandBuiltin drops "command" and its flags. command -v / -V only
// looks up command paths and executes nothing, which onlyLookup reports.
func stripCommandBuiltin(argv []string) (rest []string, onlyLookup bool) {
	rest = argv[1:]
	for len(rest) > 0 && strings.HasPrefix(rest[0], "-") && rest[0] != "--" {
		if strings.ContainsAny(rest[0][1:], "vV") {
			onlyLookup = true
		}
		rest = rest[1:]
	}
	if len(rest) > 0 && rest[0] == "--" {
		rest = rest[1:]
	}
	return rest, onlyLookup
}

// stripEnvWrapper drops "env" with its options and assignments. -C/--chdir
// updates localCopy and sets chdirUsed.
func stripEnvWrapper(argv []string, localCopy *guardState) (rest []string, chdirUsed bool, reason string) {
	rest = argv[1:]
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
			if errReason := applyChdir(localCopy, rest[1]); errReason != "" {
				return nil, false, errReason
			}
			chdirUsed = true
			rest = rest[2:]
			continue
		}
		if after, ok := strings.CutPrefix(arg, "--chdir="); ok {
			if errReason := applyChdir(localCopy, after); errReason != "" {
				return nil, false, errReason
			}
			chdirUsed = true
			rest = rest[1:]
			continue
		}
		if strings.HasPrefix(arg, "-") {
			rest = rest[1:]
			continue
		}
		break
	}
	return rest, chdirUsed, ""
}

func stripNiceWrapper(argv []string) []string {
	rest := argv[1:]
	if len(rest) >= 2 && rest[0] == "-n" {
		return rest[2:]
	}
	if len(rest) >= 1 && strings.HasPrefix(rest[0], "-") {
		return rest[1:]
	}
	return rest
}

// analyzeShellFamily covers privilege escalation, sqlite, eval, shells and directory changes.
func (sc simpleCommand) analyzeShellFamily() (string, bool) {
	switch sc.cmd {
	case "sudo", "su", "doas", "pkexec", "sudoedit":
		return "privileged command " + sc.cmd + " is blocked in assistant mode", true
	case "sqlite3", "sqlite":
		return "direct sqlite3 execution is blocked; use Palinurus memory/task tools", true
	case "eval":
		if len(sc.args) == 0 {
			return "", true
		}
		return analyzeShellScript(strings.Join(sc.args, " "), sc.cmdState, sc.depth+1), true
	case "sh", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish", ".", "source":
		return analyzeSubshellInvocation(sc.cmd, sc.args, sc.redirs, sc.fromPipe, sc.cmdState, sc.depth), true
	case "cd", "pushd":
		target := sc.cmdState.homeDir
		for _, a := range sc.args {
			if a == "--" || strings.HasPrefix(a, "-") {
				continue
			}
			target = a
			break
		}
		return applyChdir(sc.state, target), true
	}
	return "", false
}

// analyzeFileMutation covers commands that create, change, move or delete files.
func (sc simpleCommand) analyzeFileMutation() (string, bool) {
	cmd, args, st := sc.cmd, sc.args, sc.cmdState
	switch cmd {
	case "find":
		return analyzeFind(args, st, sc.depth), true
	case "rm":
		return analyzeRM(args, st), true
	case "rmdir":
		if reason := checkDirRemovals(args, st); reason != "" {
			return reason, true
		}
		return checkOperandWritePaths(args, nil, st, true), true
	case "unlink", "shred", "truncate":
		return checkOperandWritePaths(args, nil, st, true), true
	case "git":
		return analyzeGit(args, st), true
	case "chmod", "chown", "chgrp":
		return analyzePermChange(cmd, args, st), true
	case "touch", "mkdir":
		return checkOperandWritePaths(args, map[string]bool{"-m": true, "-d": true, "-r": true, "-t": true}, st, false), true
	case "tee":
		return checkOperandWritePaths(args, nil, st, false), true
	case "cp", "install", "ln":
		return analyzeDestCommand(cmd, args, st), true
	case "mv":
		return analyzeMV(args, st), true
	case "dd":
		return analyzeDD(args, st), true
	case "sed", "perl":
		return analyzeInPlaceEdit(cmd, args, st), true
	case "patch":
		return analyzePatch(args, st), true
	case "vi", "vim", "nvim", "vimdiff", "ex", "ed", "nano", "pico", "emacs":
		return analyzeEditor(args, st), true
	}
	return "", false
}

// analyzeArchiveAndNetwork covers downloaders, archivers, compressors and rsync.
func (sc simpleCommand) analyzeArchiveAndNetwork() (string, bool) {
	args, st := sc.args, sc.cmdState
	switch sc.cmd {
	case "curl":
		return analyzeCurl(args, st), true
	case "wget":
		return analyzeWget(args, st), true
	case "tar":
		return analyzeTar(args, st), true
	case "unzip":
		return analyzeUnzip(args, st), true
	case "ditto":
		return analyzeDitto(args, st), true
	case "cpio":
		return analyzeCpio(args, st), true
	case "gzip", "gunzip", "bzip2", "bunzip2", "xz", "unxz", "zstd", "unzstd":
		return analyzeCompressor(args, st), true
	case "rsync":
		return analyzeRsync(args, st), true
	}
	return "", false
}

func analyzeDD(args []string, state *guardState) string {
	for _, a := range args {
		if out, ok := strings.CutPrefix(a, "of="); ok {
			if reason := state.checkWritePath(out, false); reason != "" {
				return reason
			}
		}
	}
	return ""
}
