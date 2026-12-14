package template

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

var virtualProtectedPaths = []string{
	"AGENTS.md",
	"CLAUDE.md",
	"active.md",
	"memory/active.md",
	"history.db",
	"memory/history.db",
	".claude/settings.json",
	".agents/hooks.json",
}

func (s *guardState) checkWritePath(rawPath string, disallowRoot bool) string {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return "empty write target path"
	}
	if trimmed == "/dev/null" || trimmed == "/dev/stdout" || trimmed == "/dev/stderr" {
		return ""
	}

	expanded, ok := s.expandPathVars(trimmed)
	if !ok {
		return "dynamic shell expansion in write target path is blocked: " + trimmed
	}

	var candidate string
	if filepath.IsAbs(expanded) {
		candidate = filepath.Clean(expanded)
	} else {
		candidate = filepath.Join(s.cwd, expanded)
	}

	// If the path contains shell wildcards (*, ?, [), verify the base directory is
	// inside the workspace and test whether the pattern can match any protected file.
	if strings.ContainsAny(candidate, "*?[") {
		return s.checkWildcardWrite(candidate)
	}

	resolved, err := resolvePathFollowSymlinks(candidate, 0)
	if err != nil {
		return "could not resolve target path safely: " + trimmed
	}

	rel, inside := relativeToRoot(s.workRoot, resolved)
	if !inside {
		return "writing or modifying files outside the workspace folder is blocked: " + trimmed
	}
	if rel == "." {
		if disallowRoot {
			return "modifying or deleting the workspace root folder is blocked"
		}
		return ""
	}
	if reason := checkProtectedRelPath(rel); reason != "" {
		return reason
	}
	return ""
}

func (s *guardState) checkWildcardWrite(patternPath string) string {
	// Strip wildcard segments from the tail to validate the concrete parent directory.
	dir := patternPath
	for strings.ContainsAny(dir, "*?[") {
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	resolvedDir, err := resolvePathFollowSymlinks(dir, 0)
	if err != nil {
		return "could not resolve wildcard target directory"
	}
	relDir, inside := relativeToRoot(s.workRoot, resolvedDir)
	if !inside {
		return "wildcard target escapes the workspace folder"
	}

	// Reconstruct the normalized workspace-relative glob pattern.
	suffix, err := filepath.Rel(dir, patternPath)
	if err != nil || strings.HasPrefix(suffix, "..") {
		return "wildcard target escapes the workspace folder"
	}
	relPattern := filepath.ToSlash(filepath.Join(relDir, suffix))
	lowerPattern := strings.ToLower(relPattern)

	for _, vp := range virtualProtectedPaths {
		lowerVP := strings.ToLower(vp)
		if ok, err := filepath.Match(lowerPattern, lowerVP); err != nil || ok {
			return "wildcard operation matches protected file: " + vp
		}
	}
	if matches, err := filepath.Glob(filepath.Join(s.workRoot, filepath.FromSlash(relPattern))); err == nil {
		for _, m := range matches {
			resolvedMatch, err := resolvePathFollowSymlinks(m, 0)
			if err != nil {
				return "could not resolve wildcard match"
			}
			relMatch, ok := relativeToRoot(s.workRoot, resolvedMatch)
			if !ok {
				return "wildcard match escapes the workspace folder"
			}
			if reason := checkProtectedRelPath(relMatch); reason != "" {
				return reason
			}
		}
	}
	return ""
}

func (s *guardState) expandPathVars(raw string) (string, bool) {
	p := raw
	if p == "~" {
		if s.homeDir == "" {
			return "", false
		}
		p = s.homeDir
	} else if strings.HasPrefix(p, "~/") {
		if s.homeDir == "" {
			return "", false
		}
		p = filepath.Join(s.homeDir, p[2:])
	} else if strings.HasPrefix(p, "~") {
		// ~otheruser paths always lie outside the workspace.
		return "", false
	}

	replacerArgs := []string{
		"${CLAUDE_PROJECT_DIR}", s.workRoot,
		"$CLAUDE_PROJECT_DIR", s.workRoot,
		"${PWD}", s.cwd,
		"$PWD", s.cwd,
	}
	if s.homeDir != "" {
		replacerArgs = append(replacerArgs,
			"${HOME}", s.homeDir,
			"$HOME", s.homeDir,
		)
	}
	p = strings.NewReplacer(replacerArgs...).Replace(p)

	if strings.ContainsAny(p, "$`") {
		return "", false
	}
	return p, true
}

func relativeToRoot(root, target string) (string, bool) {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return "", false
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return rel, true
}

func checkProtectedRelPath(rel string) string {
	slash := filepath.ToSlash(filepath.Clean(rel))
	lowerRel := strings.ToLower(slash)
	lowerBase := strings.ToLower(filepath.Base(slash))

	if lowerBase == "agents.md" || lowerBase == "claude.md" {
		return "modifying protected instruction file is blocked: " + slash
	}
	if lowerBase == "active.md" || lowerRel == "memory/active.md" {
		return "modifying read-only task summary active.md is blocked: " + slash
	}
	if lowerRel == ".claude" || strings.HasPrefix(lowerRel, ".claude/") || strings.Contains(lowerRel, "/.claude/") {
		return "modifying .claude configuration or hooks is blocked: " + slash
	}
	if lowerRel == ".agents" || strings.HasPrefix(lowerRel, ".agents/") || strings.Contains(lowerRel, "/.agents/") {
		return "modifying .agents configuration or hooks is blocked: " + slash
	}
	if matched, _ := filepath.Match("*.db*", lowerBase); matched {
		return "directly modifying SQLite database files is blocked: " + slash
	}
	return ""
}

func resolvePathFollowSymlinks(absPath string, depth int) (string, error) {
	if depth > 32 {
		return "", errors.New("too many symlink levels")
	}
	cleaned := filepath.Clean(absPath)
	if !filepath.IsAbs(cleaned) {
		return "", errors.New("path must be absolute")
	}
	if cleaned == string(filepath.Separator) {
		return cleaned, nil
	}

	parts := strings.Split(strings.TrimPrefix(cleaned, string(filepath.Separator)), string(filepath.Separator))
	cur := string(filepath.Separator)
	for i, part := range parts {
		if part == "" || part == "." {
			continue
		}
		next := filepath.Join(cur, part)
		info, err := os.Lstat(next)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				cur = next
				continue
			}
			return "", err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			target, err := os.Readlink(next)
			if err != nil {
				return "", err
			}
			if !filepath.IsAbs(target) {
				target = filepath.Join(cur, target)
			}
			if i+1 < len(parts) {
				target = filepath.Join(append([]string{target}, parts[i+1:]...)...)
			}
			return resolvePathFollowSymlinks(target, depth+1)
		}
		cur = next
	}
	return cur, nil
}

// ---------- Shell Tokenizer & Recursive Command Analyzer ----------
