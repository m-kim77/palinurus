package template

import (
	"strings"
)

func analyzeFind(args []string, state *guardState, depth int) string {
	var searchRoots []string
	readingRoots := true
	hasDelete := false

	for i := 0; i < len(args); i++ {
		a := args[i]
		if readingRoots {
			if a == "!" || a == "(" || strings.HasPrefix(a, "-") {
				readingRoots = false
			} else {
				searchRoots = append(searchRoots, a)
				continue
			}
		}
		switch a {
		case "-delete":
			hasDelete = true
		case "-exec", "-execdir", "-ok", "-okdir":
			end := i + 1
			for end < len(args) && args[end] != ";" && args[end] != "+" {
				end++
			}
			inner := make([]string, 0, end-(i+1))
			for _, tok := range args[i+1 : end] {
				if tok == "{}" {
					if len(searchRoots) > 0 {
						inner = append(inner, searchRoots[0])
					} else {
						inner = append(inner, ".")
					}
				} else {
					inner = append(inner, tok)
				}
			}
			subState := *state
			if reason := analyzeSimpleCommand(inner, nil, false, &subState, depth+1); reason != "" {
				return reason
			}
			i = end
		}
	}

	if hasDelete {
		if len(searchRoots) == 0 {
			searchRoots = []string{"."}
		}
		for _, root := range searchRoots {
			if reason := state.checkWritePath(root, true); reason != "" {
				return reason
			}
			if reason := state.checkDirRemoval(root); reason != "" {
				return reason
			}
		}
	}
	return ""
}

func analyzeRM(args []string, state *guardState) string {
	recursive := false
	force := false
	var operands []string
	endOpts := false

	for _, a := range args {
		if !endOpts && a == "--" {
			endOpts = true
			continue
		}
		if !endOpts && strings.HasPrefix(a, "--") {
			switch a {
			case "--recursive":
				recursive = true
			case "--force":
				force = true
			case "--no-preserve-root":
				return "rm --no-preserve-root is blocked"
			}
			continue
		}
		if !endOpts && strings.HasPrefix(a, "-") && len(a) > 1 {
			for _, ch := range a[1:] {
				switch ch {
				case 'r', 'R':
					recursive = true
				case 'f':
					force = true
				}
			}
			continue
		}
		operands = append(operands, a)
	}

	if recursive && force {
		return "destructive rm -rf is blocked in assistant mode"
	}
	for _, op := range operands {
		if reason := state.checkWritePath(op, true); reason != "" {
			return reason
		}
	}
	return checkDirRemovals(operands, state)
}

func analyzeGit(args []string, state *guardState) string {
	gitState := *state
	i := 0
	for i < len(args) {
		a := args[i]
		if a == "--" {
			i++
			break
		}
		if a == "-C" && i+1 < len(args) {
			if reason := applyChdir(&gitState, args[i+1]); reason != "" {
				return reason
			}
			i += 2
			continue
		}
		if (a == "-c" || a == "--git-dir" || a == "--work-tree" || a == "--namespace") && i+1 < len(args) {
			i += 2
			continue
		}
		if strings.HasPrefix(a, "-") {
			i++
			continue
		}
		break
	}
	if i >= len(args) {
		return ""
	}

	subcmd := args[i]
	subArgs := args[i+1:]
	if subcmd == "push" {
		endOpts := false
		for _, a := range subArgs {
			if !endOpts && a == "--" {
				endOpts = true
				continue
			}
			if !endOpts && strings.HasPrefix(a, "--") {
				if a == "--force" ||
					a == "--force-with-lease" || strings.HasPrefix(a, "--force-with-lease=") ||
					a == "--force-if-includes" || a == "--mirror" {
					return "git push --force is blocked in assistant mode"
				}
				continue
			}
			if !endOpts && strings.HasPrefix(a, "-") && len(a) > 1 {
				if strings.ContainsRune(a[1:], 'f') {
					return "git push -f is blocked in assistant mode"
				}
				continue
			}
			// A leading '+' on a refspec forces non-fast-forward pushes.
			if strings.HasPrefix(a, "+") && len(a) > 1 {
				return "forced git push refspec (" + a + ") is blocked in assistant mode"
			}
		}
	}
	return ""
}

func analyzePermChange(cmd string, args []string, state *guardState) string {
	var operands []string
	endOpts := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		if !endOpts && a == "--" {
			endOpts = true
			continue
		}
		if !endOpts && strings.HasPrefix(a, "--") {
			if a == "--recursive" {
				return "recursive " + cmd + " is blocked in assistant mode"
			}
			if strings.HasPrefix(a, "--reference=") {
				continue
			}
			continue
		}
		// Note: chmod modes can begin with '-', e.g. chmod -w file; '-R' always means recursive.
		if !endOpts && strings.HasPrefix(a, "-") && len(a) > 1 {
			if strings.ContainsRune(a[1:], 'R') {
				return "recursive " + cmd + " -R is blocked in assistant mode"
			}
			continue
		}
		operands = append(operands, a)
	}
	// First operand is the mode (for chmod) or owner[:group] (for chown/chgrp); remaining operands are file paths.
	if len(operands) <= 1 {
		return ""
	}
	for _, target := range operands[1:] {
		if reason := state.checkWritePath(target, true); reason != "" {
			return reason
		}
	}
	return ""
}

func checkOperandWritePaths(args []string, flagsWithValue map[string]bool, state *guardState, disallowRoot bool) string {
	endOpts := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		if !endOpts && a == "--" {
			endOpts = true
			continue
		}
		if !endOpts && strings.HasPrefix(a, "-") && a != "-" {
			if flagsWithValue[a] && i+1 < len(args) {
				i++
			}
			continue
		}
		if reason := state.checkWritePath(a, disallowRoot); reason != "" {
			return reason
		}
	}
	return ""
}

func analyzeDestCommand(cmd string, args []string, state *guardState) string {
	var operands []string
	var targetDir string
	endOpts := false

	for i := 0; i < len(args); i++ {
		a := args[i]
		if !endOpts && a == "--" {
			endOpts = true
			continue
		}
		if !endOpts && (a == "-t" || a == "--target-directory") && i+1 < len(args) {
			targetDir = args[i+1]
			i++
			continue
		}
		if !endOpts && strings.HasPrefix(a, "--target-directory=") {
			targetDir = strings.TrimPrefix(a, "--target-directory=")
			continue
		}
		if !endOpts && cmd == "install" && (a == "-m" || a == "-o" || a == "-g") && i+1 < len(args) {
			i++
			continue
		}
		if !endOpts && strings.HasPrefix(a, "-") && a != "-" {
			continue
		}
		operands = append(operands, a)
	}

	if targetDir != "" {
		return state.checkWritePath(targetDir, false)
	}
	if len(operands) == 0 {
		return ""
	}
	dest := operands[len(operands)-1]
	return state.checkWritePath(dest, false)
}

func analyzeMV(args []string, state *guardState) string {
	var operands []string
	var targetDir string
	endOpts := false

	for i := 0; i < len(args); i++ {
		a := args[i]
		if !endOpts && a == "--" {
			endOpts = true
			continue
		}
		if !endOpts && (a == "-t" || a == "--target-directory") && i+1 < len(args) {
			targetDir = args[i+1]
			i++
			continue
		}
		if !endOpts && strings.HasPrefix(a, "--target-directory=") {
			targetDir = strings.TrimPrefix(a, "--target-directory=")
			continue
		}
		if !endOpts && strings.HasPrefix(a, "-") && a != "-" {
			continue
		}
		operands = append(operands, a)
	}

	if targetDir != "" {
		if reason := state.checkWritePath(targetDir, false); reason != "" {
			return reason
		}
	}
	// Every source and destination of mv is modified/removed or overwritten.
	for _, op := range operands {
		if reason := state.checkWritePath(op, true); reason != "" {
			return reason
		}
	}
	// Moving a directory that holds protected files away defeats the file rules.
	// The last operand is the destination (a directory is fine) unless -t was given.
	sources := operands
	if targetDir == "" && len(sources) > 0 {
		sources = sources[:len(sources)-1]
	}
	return checkDirRemovals(sources, state)
}

func analyzeInPlaceEdit(cmd string, args []string, state *guardState) string {
	inPlace := false
	bsdSedBackupConsumed := false
	var operands []string
	var scripts int
	hasExplicitExpr := false
	endOpts := false

	for i := 0; i < len(args); i++ {
		a := args[i]
		if !endOpts && a == "--" {
			endOpts = true
			continue
		}
		if !endOpts && (a == "-e" || a == "-f") && i+1 < len(args) {
			hasExplicitExpr = true
			i++
			continue
		}
		if !endOpts && (a == "--in-place" || strings.HasPrefix(a, "--in-place=")) {
			inPlace = true
			continue
		}
		if !endOpts && strings.HasPrefix(a, "-") && len(a) > 1 {
			if cmd == "sed" && a == "-i" {
				inPlace = true
				// On macOS (BSD sed), -i takes a separate backup-extension token (often '').
				if i+1 < len(args) && (args[i+1] == "" || strings.HasPrefix(args[i+1], ".")) {
					bsdSedBackupConsumed = true
					i++
				}
				continue
			}
			if strings.ContainsRune(a[1:], 'i') {
				inPlace = true
			}
			if strings.ContainsRune(a[1:], 'e') && i+1 < len(args) {
				hasExplicitExpr = true
				i++
			}
			continue
		}
		_ = bsdSedBackupConsumed
		operands = append(operands, a)
	}

	if !inPlace {
		return ""
	}
	// Without -e/-f, the first positional argument to sed/perl is the script expression and the rest are files.
	if !hasExplicitExpr && len(operands) > 0 {
		scripts = 1
	}
	for _, target := range operands[scripts:] {
		if reason := state.checkWritePath(target, true); reason != "" {
			return reason
		}
	}
	return ""
}

func analyzeCurl(args []string, state *guardState) string {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if (a == "-o" || a == "--output") && i+1 < len(args) {
			if reason := state.checkWritePath(args[i+1], false); reason != "" {
				return reason
			}
			i++
			continue
		}
		if after, ok := strings.CutPrefix(a, "--output="); ok {
			if reason := state.checkWritePath(after, false); reason != "" {
				return reason
			}
			continue
		}
		if a == "-O" || a == "--remote-name" {
			if _, inside := relativeToRoot(state.workRoot, state.cwd); !inside {
				return "downloading files outside the workspace folder is blocked"
			}
		}
	}
	return ""
}

func analyzeWget(args []string, state *guardState) string {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if (a == "-O" || a == "--output-document" || a == "-P" || a == "--directory-prefix") && i+1 < len(args) {
			if reason := state.checkWritePath(args[i+1], false); reason != "" {
				return reason
			}
			i++
			continue
		}
		if after, ok := strings.CutPrefix(a, "--output-document="); ok {
			if reason := state.checkWritePath(after, false); reason != "" {
				return reason
			}
		}
	}
	return ""
}

// checkDirRemovals applies checkDirRemoval to every non-option operand.
func checkDirRemovals(operands []string, state *guardState) string {
	for _, op := range operands {
		if strings.HasPrefix(op, "-") && op != "-" {
			continue
		}
		if reason := state.checkDirRemoval(op); reason != "" {
			return reason
		}
	}
	return ""
}
