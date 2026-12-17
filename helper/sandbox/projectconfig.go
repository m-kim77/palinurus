package sandbox

import (
	"bufio"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// ProjectConfigDirs and ProjectConfigFiles are names a wrapped CLI may read
// but not write anywhere inside a read-write folder, at any depth: the
// repository itself and the project settings, hooks, plugins and MCP
// servers of every CLI, which a later unprotected run of any of them would
// load and execute. One list for every wrapper.
//
// .vscode is on it because its tasks and settings can start programs when
// the folder is opened; the cost is that a protected session cannot edit
// .vscode/settings.json (it can still read it).
var (
	ProjectConfigDirs = []string{
		".git", ".agents", ".agent", ".gemini", ".antigravity", ".antigravitycli", ".antigravity-plugin",
		".gemini-plugin", ".claude", ".codex", ".opencode", ".omp", ".cursor", ".vscode",
	}
	ProjectConfigFiles = []string{".mcp.json", "opencode.json", "opencode.jsonc", ".envrc"}
)

const (
	hooksSearchDepth   = 4
	hooksSearchEntries = 20000
)

var hooksSearchSkips = map[string]bool{"node_modules": true, "vendor": true, ".venv": true, "target": true, "Pods": true}

// HooksPathTargets are the folders core.hooksPath points to, when they are
// inside a read-write folder: git runs the hooks there on the user's next
// commit. It reads each read-write folder's repository config (also those
// of repositories found a few levels down) and globalConfig.
func HooksPathTargets(plan *Plan, globalConfig string) []string {
	var targets []string
	global, _ := hooksPathOf(globalConfig)
	for _, root := range plan.ReadWrite() {
		for _, repo := range findRepos(root) {
			value, _ := hooksPathOf(repoConfig(repo))
			if value == "" {
				value = global
			}
			if path := hooksTarget(value, repo); path != "" && insideAny(path, plan.ReadWrite()) {
				targets = append(targets, path)
			}
		}
		if global != "" && !insideRepo(root) {
			if path := hooksTarget(global, root); path != "" && insideAny(path, plan.ReadWrite()) {
				targets = append(targets, path)
			}
		}
	}
	return targets
}

// insideRepo reports whether root itself is a repository's work tree.
func insideRepo(root string) bool {
	_, err := os.Lstat(filepath.Join(root, ".git"))
	return err == nil
}

// hooksTarget resolves a hooksPath value: ~ and relative paths (against the
// work tree) are expanded, the result is made canonical. "" when it cannot.
func hooksTarget(value, workTree string) string {
	if value == "" {
		return ""
	}
	if rest, ok := strings.CutPrefix(value, "~/"); ok {
		home, err := os.UserHomeDir()
		if err != nil {
			return ""
		}
		value = filepath.Join(home, rest)
	}
	if !filepath.IsAbs(value) {
		value = filepath.Join(workTree, value)
	}
	canonical, err := canonicalMaybeMissing(filepath.Clean(value))
	if err != nil {
		return ""
	}
	return canonical
}

// findRepos returns work-tree folders under root (root included) that hold
// a .git, searched a few levels deep, without following symlinks.
func findRepos(root string) []string {
	var repos []string
	seen := 0
	_ = filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		seen++
		if seen > hooksSearchEntries {
			return fs.SkipAll
		}
		if !entry.IsDir() {
			return nil
		}
		rel, _ := filepath.Rel(root, path)
		depth := 0
		if rel != "." {
			depth = strings.Count(rel, string(filepath.Separator)) + 1
		}
		if depth > hooksSearchDepth || (depth > 0 && hooksSearchSkips[entry.Name()]) || entry.Name() == ".git" {
			return fs.SkipDir
		}
		if _, err := os.Lstat(filepath.Join(path, ".git")); err == nil {
			repos = append(repos, path)
		}
		return nil
	})
	return repos
}

// repoConfig is the config file of the repository whose work tree is dir:
// .git/config, or for a .git file (a worktree) its common dir's config.
func repoConfig(dir string) string {
	dotGit := filepath.Join(dir, ".git")
	info, err := os.Lstat(dotGit)
	switch {
	case err != nil:
		return ""
	case info.IsDir():
		return filepath.Join(dotGit, "config")
	case info.Mode().IsRegular():
		gitDir := gitFileTarget(dotGit)
		if gitDir == "" {
			return ""
		}
		if common := gitCommonDir(gitDir); common != "" {
			return filepath.Join(common, "config")
		}
		return filepath.Join(gitDir, "config")
	}
	return ""
}

// hooksPathOf reads core.hooksPath from a git config file: the last value
// in a [core] section. A missing or large file gives "".
func hooksPathOf(path string) (string, bool) {
	if path == "" {
		return "", false
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 1<<20 {
		return "", false
	}
	file, err := os.Open(path)
	if err != nil {
		return "", false
	}
	defer file.Close()
	var value string
	inCore := false
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if strings.HasPrefix(line, "[") {
			section, _, _ := strings.Cut(strings.TrimPrefix(line, "["), "]")
			inCore = strings.EqualFold(strings.TrimSpace(section), "core")
			if inCore {
				if _, rest, ok := strings.Cut(line, "]"); ok {
					line = strings.TrimSpace(rest)
				}
			} else {
				continue
			}
		}
		if !inCore {
			continue
		}
		key, val, ok := strings.Cut(line, "=")
		if ok && strings.EqualFold(strings.TrimSpace(key), "hookspath") {
			value = strings.Trim(strings.TrimSpace(val), `"`)
		}
	}
	return value, value != ""
}

// insideReadWrite keeps the paths that are inside a read-write folder.
func insideReadWrite(plan *Plan, paths []string) []string {
	var kept []string
	for _, path := range paths {
		if insideAny(path, plan.ReadWrite()) {
			kept = append(kept, path)
		}
	}
	return kept
}

// insideAny reports whether path is strictly inside one of roots (a root
// itself is never denied this way).
func insideAny(path string, roots []string) bool {
	for _, root := range roots {
		if within(path, root) {
			return true
		}
	}
	return false
}

// ProjectConfigTargets are the places outside the name patterns that a
// profile still has to deny by path: the git folders a top-level .git file
// or link leads to, and the core.hooksPath targets.
func ProjectConfigTargets(plan *Plan, globalConfig string) []string {
	var targets []string
	for _, path := range slices.Concat(rootGitTargets(plan), HooksPathTargets(plan, globalConfig)) {
		if !slices.Contains(targets, path) {
			targets = append(targets, path)
		}
	}
	return targets
}

// ProjectConfigPaths is ProjectConfigDirs and ProjectConfigFiles as concrete
// paths, for a profile that cannot take name patterns: each read-write
// folder's own entries (also those not made yet, so they cannot be created),
// the ones found a few levels down (the same bounded search as
// HooksPathTargets) and ProjectConfigTargets. What a session creates deeper
// or later is not covered. A symlink entry carries the canonical path it
// leads to in LinkTarget.
func ProjectConfigPaths(plan *Plan, globalConfig string) []OwnedPath {
	var paths []OwnedPath
	seen := map[string]bool{}
	add := func(path string) {
		if seen[path] {
			return
		}
		seen[path] = true
		entry := OwnedPath{Path: path}
		if info, err := os.Lstat(path); err == nil && info.Mode()&os.ModeSymlink != 0 {
			entry.LinkTarget = resolvedCanonical(path)
		}
		paths = append(paths, entry)
	}
	names := slices.Concat(ProjectConfigDirs, ProjectConfigFiles)
	for _, root := range plan.ReadWrite() {
		for _, name := range names {
			add(filepath.Join(root, name))
		}
		for _, found := range findProjectConfig(root, names) {
			add(found)
		}
	}
	for _, target := range ProjectConfigTargets(plan, globalConfig) {
		add(target)
	}
	return paths
}

// findProjectConfig returns the entries named in names under root, searched
// a few levels deep without following symlinks. It does not look inside a
// match.
func findProjectConfig(root string, names []string) []string {
	var found []string
	seen := 0
	_ = filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		seen++
		if seen > hooksSearchEntries {
			return fs.SkipAll
		}
		if path == root {
			return nil
		}
		rel, _ := filepath.Rel(root, path)
		depth := strings.Count(rel, string(filepath.Separator)) + 1
		if slices.Contains(names, entry.Name()) {
			found = append(found, path)
			if entry.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if entry.IsDir() && (depth >= hooksSearchDepth || hooksSearchSkips[entry.Name()]) {
			return fs.SkipDir
		}
		return nil
	})
	return found
}
