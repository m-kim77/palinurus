package template

import (
	"path/filepath"
	"strings"
)

// compressorSuffixes are what decompressing strips from a file name.
var compressorSuffixes = []string{".gz", ".bz2", ".xz", ".zst", ".z"}

// analyzeCompressor covers gzip, bzip2, xz and zstd, which replace or remove
// their operand. Writing to standard output, testing and listing are fine.
func analyzeCompressor(args []string, state *guardState) string {
	var operands []string
	readOnly, endOpts := false, false
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case !endOpts && a == "--":
			endOpts = true
		case !endOpts && (a == "--stdout" || a == "--to-stdout" || a == "--test" || a == "--list"):
			readOnly = true
		case !endOpts && a == "-o" && i+1 < len(args):
			if reason := state.checkWritePath(args[i+1], false); reason != "" {
				return reason
			}
			i++
		case !endOpts && strings.HasPrefix(a, "-") && len(a) > 1:
			readOnly = readOnly || (!strings.HasPrefix(a, "--") && strings.ContainsAny(a[1:], "ctl"))
		default:
			operands = append(operands, a)
		}
	}
	if readOnly {
		return ""
	}
	for _, op := range operands {
		if reason := state.checkWritePath(op, true); reason != "" {
			return reason
		}
		for _, suffix := range compressorSuffixes {
			if trimmed, ok := strings.CutSuffix(op, suffix); ok && trimmed != "" {
				if reason := state.checkWritePath(trimmed, true); reason != "" {
					return reason
				}
			}
		}
	}
	return ""
}

// analyzePatch checks the files patch writes. Without a file operand patch
// takes its targets from the diff, which cannot be checked here.
func analyzePatch(args []string, state *guardState) string {
	withValue := map[string]bool{"-i": true, "-d": true, "-p": true, "-F": true, "-V": true, "-B": true, "-z": true, "-Y": true, "-D": true, "-r": true}
	operands := 0
	endOpts := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case !endOpts && a == "--":
			endOpts = true
		case !endOpts && (a == "-o" || a == "--output") && i+1 < len(args):
			if reason := state.checkWritePath(args[i+1], false); reason != "" {
				return reason
			}
			i++
		case !endOpts && strings.HasPrefix(a, "--output="):
			if reason := state.checkWritePath(strings.TrimPrefix(a, "--output="), false); reason != "" {
				return reason
			}
		case !endOpts && strings.HasPrefix(a, "-") && len(a) > 1:
			if withValue[a] && i+1 < len(args) {
				i++
			}
		default:
			operands++
			if reason := state.checkWritePath(a, true); reason != "" {
				return reason
			}
		}
	}
	if operands == 0 {
		return "patch without a target file takes its targets from the diff and is blocked in assistant mode"
	}
	return ""
}

// analyzeEditor checks the files an editor is asked to open and the ex
// commands passed with -c or +cmd.
func analyzeEditor(args []string, state *guardState) string {
	endOpts := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case !endOpts && a == "--":
			endOpts = true
		case !endOpts && strings.HasPrefix(a, "+") && len(a) > 1:
			if reason := checkEditorCommand(a[1:]); reason != "" {
				return reason
			}
		case !endOpts && (a == "--cmd" || (strings.HasPrefix(a, "-") && !strings.HasPrefix(a, "--") && strings.ContainsRune(a, 'c'))):
			// The next argument is an ex command; it is also checked as a path.
			if i+1 < len(args) {
				if reason := checkEditorCommand(args[i+1]); reason != "" {
					return reason
				}
				if reason := state.checkWritePath(args[i+1], true); reason != "" {
					return reason
				}
				i++
			}
		case !endOpts && strings.HasPrefix(a, "-") && len(a) > 1:
		default:
			if reason := state.checkWritePath(a, true); reason != "" {
				return reason
			}
		}
	}
	return ""
}

// checkEditorCommand refuses an ex command that names a protected file.
func checkEditorCommand(command string) string {
	fields := strings.FieldsFunc(command, func(r rune) bool {
		return strings.ContainsRune(" \t|;:!\"'", r)
	})
	for _, field := range fields {
		if reason := checkProtectedRelPath(field); reason != "" {
			return reason
		}
	}
	return ""
}

var rsyncValueFlags = map[string]bool{
	"--rsh": true, "--exclude": true, "--include": true, "--exclude-from": true, "--include-from": true,
	"--filter": true, "--partial-dir": true, "--backup-dir": true, "--link-dest": true, "--compare-dest": true,
	"--copy-dest": true, "--temp-dir": true, "--files-from": true, "--log-file": true, "--rsync-path": true,
	"--port": true, "--bwlimit": true, "--max-size": true, "--min-size": true, "--chmod": true, "--chown": true,
	"--timeout": true, "--suffix": true, "--max-delete": true, "--out-format": true, "--info": true, "--debug": true,
}

// analyzeRsync refuses a local destination that is protected, or is the
// workspace root, memory/, .claude/ or .agents/ (where --delete would wipe
// protected files and a copy could overwrite them).
func analyzeRsync(args []string, state *guardState) string {
	var operands []string
	removeSource := false
	endOpts := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case !endOpts && a == "--":
			endOpts = true
		case !endOpts && strings.HasPrefix(a, "--"):
			name, _, hasValue := strings.Cut(a, "=")
			removeSource = removeSource || name == "--remove-source-files"
			if rsyncValueFlags[name] && !hasValue {
				i++
			}
		case !endOpts && strings.HasPrefix(a, "-") && len(a) > 1:
			if strings.ContainsRune("efTMB@", rune(a[len(a)-1])) {
				i++
			}
		default:
			operands = append(operands, a)
		}
	}
	if len(operands) < 2 {
		return ""
	}
	if removeSource {
		for _, src := range operands[:len(operands)-1] {
			if !isRemoteSpec(src) {
				if reason := state.checkExtractDir(src); reason != "" {
					return reason
				}
			}
		}
	}
	dest := operands[len(operands)-1]
	if isRemoteSpec(dest) {
		return ""
	}
	return state.checkExtractDir(dest)
}

// isRemoteSpec reports host:path and rsync:// operands.
func isRemoteSpec(operand string) bool {
	colon := strings.IndexByte(operand, ':')
	return colon > 0 && !strings.Contains(operand[:colon], "/")
}

// analyzeTar refuses extracting into the workspace root, memory/, .claude/ or
// .agents/ (the archive could carry protected names), and keeps the check on
// every -C directory.
func analyzeTar(args []string, state *guardState) string {
	extract := false
	var dirs []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--extract" || a == "--get":
			extract = true
		case (a == "-C" || a == "--directory") && i+1 < len(args):
			dirs = append(dirs, args[i+1])
			i++
		case strings.HasPrefix(a, "--directory="):
			dirs = append(dirs, strings.TrimPrefix(a, "--directory="))
		case strings.HasPrefix(a, "--"):
		case strings.HasPrefix(a, "-") && len(a) > 1:
			extract = extract || strings.ContainsRune(a[1:], 'x')
			if strings.ContainsRune(a[1:], 'C') && i+1 < len(args) {
				dirs = append(dirs, args[i+1])
				i++
			}
		case i == 0 && strings.Trim(a, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ") == "":
			extract = strings.ContainsRune(a, 'x')
		}
	}
	return checkExtractTargets(extract, dirs, state)
}

// checkExtractTargets checks each directory an extraction writes into; with
// none given it writes into the current directory.
func checkExtractTargets(extract bool, dirs []string, state *guardState) string {
	for _, dir := range dirs {
		if reason := state.checkWritePath(dir, false); reason != "" {
			return reason
		}
	}
	if !extract {
		return ""
	}
	if len(dirs) == 0 {
		dirs = []string{"."}
	}
	for _, dir := range dirs {
		if reason := state.checkExtractDir(dir); reason != "" {
			return reason
		}
	}
	return ""
}

func analyzeUnzip(args []string, state *guardState) string {
	extract := true
	var dirs []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "-d" && i+1 < len(args):
			dirs = append(dirs, args[i+1])
			i++
		case strings.HasPrefix(a, "-") && !strings.HasPrefix(a, "--") && len(a) > 1:
			if strings.ContainsAny(a[1:], "ltpvZ") {
				extract = false
			}
		}
	}
	return checkExtractTargets(extract, dirs, state)
}

// analyzeDitto checks the destination, the last operand, whether it copies a
// folder or extracts an archive.
func analyzeDitto(args []string, state *guardState) string {
	var operands []string
	for _, a := range args {
		if !strings.HasPrefix(a, "-") || a == "-" {
			operands = append(operands, a)
		}
	}
	if len(operands) < 2 {
		return ""
	}
	return state.checkExtractDir(operands[len(operands)-1])
}

func analyzeCpio(args []string, state *guardState) string {
	extract, pass, list := false, false, false
	var dirs, operands []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--extract":
			extract = true
		case a == "--pass-through":
			pass = true
		case a == "--list":
			list = true
		case a == "-D" && i+1 < len(args):
			dirs = append(dirs, args[i+1])
			i++
		case strings.HasPrefix(a, "--directory="):
			dirs = append(dirs, strings.TrimPrefix(a, "--directory="))
		case strings.HasPrefix(a, "--"):
		case strings.HasPrefix(a, "-") && len(a) > 1:
			extract = extract || strings.ContainsRune(a[1:], 'i')
			pass = pass || strings.ContainsRune(a[1:], 'p')
			list = list || strings.ContainsRune(a[1:], 't')
		default:
			operands = append(operands, a)
		}
	}
	if pass && len(operands) > 0 {
		dirs = append(dirs, operands[len(operands)-1])
		extract = true
	}
	return checkExtractTargets(extract && !list, dirs, state)
}

// checkExtractDir refuses a directory that an archive or a folder copy must not
// be unpacked into: the workspace root, memory/, .claude/ and .agents/.
func (s *guardState) checkExtractDir(raw string) string {
	if reason := s.checkWritePath(raw, false); reason != "" {
		return reason
	}
	expanded, ok := s.expandPathVars(strings.TrimSpace(raw))
	if !ok {
		return "dynamic directory path is blocked: " + raw
	}
	target := expanded
	if !filepath.IsAbs(target) {
		target = filepath.Join(s.cwd, target)
	}
	if strings.ContainsAny(target, "*?[") {
		return s.checkDirGlobRemoval(target)
	}
	resolved, err := resolvePathFollowSymlinks(target, 0)
	if err != nil {
		return ""
	}
	rel, inside := relativeToRoot(s.workRoot, resolved)
	if !inside {
		return ""
	}
	switch strings.ToLower(filepath.ToSlash(rel)) {
	case ".", "memory", ".claude", ".agents":
		return "writing a folder or archive into the workspace root, memory/, .claude/ or .agents/ is blocked because it can replace protected files"
	}
	return ""
}

// checkGitSubcommand blocks git operations that delete remote branches or
// discard work, beyond the force-push rules.
func checkGitSubcommand(subcmd string, args []string) string {
	switch subcmd {
	case "push":
		return checkGitPush(args)
	case "clean":
		for _, a := range args {
			if a == "--" {
				break
			}
			if a == "-f" || isLongOptionPrefix(a, "--force", 4) || (!strings.HasPrefix(a, "--") && strings.HasPrefix(a, "-") && strings.ContainsRune(a[1:], 'f')) {
				return "git clean -f is blocked in assistant mode"
			}
		}
	case "reset":
		for _, a := range args {
			if isLongOptionPrefix(a, "--hard", 4) {
				return "git reset --hard is blocked in assistant mode"
			}
		}
	}
	return ""
}

// isLongOptionPrefix matches an option or any unambiguous abbreviation of it
// that git accepts (at least minLen characters, including the dashes).
func isLongOptionPrefix(arg, full string, minLen int) bool {
	name, _, _ := strings.Cut(arg, "=")
	return len(name) >= minLen && strings.HasPrefix(full, name)
}

func checkGitPush(args []string) string {
	endOpts := false
	for _, a := range args {
		switch {
		case !endOpts && a == "--":
			endOpts = true
		case !endOpts && strings.HasPrefix(a, "--"):
			if isLongOptionPrefix(a, "--force", 4) || isLongOptionPrefix(a, "--force-with-lease", 4) ||
				isLongOptionPrefix(a, "--force-if-includes", 4) || isLongOptionPrefix(a, "--mirror", 4) {
				return "git push --force is blocked in assistant mode"
			}
			if isLongOptionPrefix(a, "--delete", 4) || isLongOptionPrefix(a, "--prune", 5) {
				return "git push --delete and --prune remove remote branches and are blocked in assistant mode"
			}
		case !endOpts && strings.HasPrefix(a, "-") && len(a) > 1:
			if strings.ContainsRune(a[1:], 'f') {
				return "git push -f is blocked in assistant mode"
			}
			if strings.ContainsRune(a[1:], 'd') {
				return "git push -d removes a remote branch and is blocked in assistant mode"
			}
		case strings.HasPrefix(a, "+") && len(a) > 1:
			// A leading '+' on a refspec forces non-fast-forward pushes.
			return "forced git push refspec (" + a + ") is blocked in assistant mode"
		case strings.HasPrefix(a, ":") && len(a) > 1:
			return "git push refspec " + a + " deletes a remote branch and is blocked in assistant mode"
		}
	}
	return ""
}
