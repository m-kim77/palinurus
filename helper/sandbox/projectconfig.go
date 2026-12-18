package sandbox

import (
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

// hooksSearchEntries is a var so tests can make the limit small.
var hooksSearchEntries = 20000

const (
	hooksSearchDepth = 4
	// searchReadChunk is how many entries of a folder are read at a time, so
	// one huge folder is not read whole when the search budget is spent.
	searchReadChunk = 256
)

var hooksSearchSkips = map[string]bool{"node_modules": true, "vendor": true, ".venv": true, "target": true, "Pods": true}

// searchAction tells boundedWalk what to do with a visited entry.
type searchAction int

const (
	searchInto searchAction = iota
	searchSkip
)

// boundedWalk visits the entries under root (depth 1 for root's own
// children) without following symlinks, reading each folder in chunks, and
// stops after hooksSearchEntries entries. visit returns searchSkip for a
// folder it does not want entered. truncated reports that the budget ran
// out, so entries may be missing.
func boundedWalk(root string, visit func(path string, entry fs.DirEntry, depth int) searchAction) (truncated bool) {
	seen := 0
	var walk func(dir string, depth int) bool
	walk = func(dir string, depth int) bool {
		f, err := os.Open(dir)
		if err != nil {
			return true
		}
		defer f.Close()
		for {
			entries, err := f.ReadDir(searchReadChunk)
			for _, entry := range entries {
				seen++
				if seen > hooksSearchEntries {
					return false
				}
				path := filepath.Join(dir, entry.Name())
				if visit(path, entry, depth) == searchInto && entry.IsDir() {
					if !walk(path, depth+1) {
						return false
					}
				}
			}
			if err != nil {
				return true
			}
		}
	}
	return !walk(root, 1)
}

// HooksPathTargets are the folders core.hooksPath points to, when they are
// inside a read-write folder: git runs the hooks there on the user's next
// commit. It reads each read-write folder's repository config (also those
// of repositories found a few levels down) and globalConfigs.
func HooksPathTargets(plan *Plan, globalConfigs []string) []string {
	return scanGitPlaces(plan, globalConfigs).hooks
}

// gitPlaces is what the git configs of a plan's read-write folders point to.
type gitPlaces struct {
	// hooks are core.hooksPath folders inside a read-write folder.
	hooks []string
	// files are config files git also reads (global configs and included
	// files, also where a symlink leads) and the git folders of nested
	// worktrees, inside a read-write folder: a session that could write
	// them could set core.hooksPath or core.fsmonitor, or point a worktree
	// elsewhere.
	files      []string
	truncated  bool
	unreadable []string
}

func scanGitPlaces(plan *Plan, globalConfigs []string) gitPlaces {
	var places gitPlaces
	readWrite := plan.ReadWrite()
	addFile := func(path string) {
		if path != "" && insideAny(path, readWrite) && !slices.Contains(places.files, path) {
			places.files = append(places.files, path)
		}
	}
	addUnreadable := func(paths []string) {
		for _, path := range paths {
			if !slices.Contains(places.unreadable, path) {
				places.unreadable = append(places.unreadable, path)
			}
		}
	}
	addConfig := func(path string, read gitConfigRead) {
		addUnreadable(read.unreadable)
		for _, file := range read.files {
			addFile(file)
		}
	}
	// Every candidate global config counts; a repository without its own
	// hooksPath takes whichever of them sets one.
	var globals []string
	for _, config := range globalConfigs {
		read := readGitConfig(config)
		addConfig(config, read)
		addFile(config)
		for _, hop := range linkChain(config) {
			addFile(hop)
		}
		if value := read.hooksPath; value != "" && !slices.Contains(globals, value) {
			globals = append(globals, value)
		}
	}
	for _, root := range readWrite {
		repos, truncated := findRepos(root)
		places.truncated = places.truncated || truncated
		for _, repo := range repos {
			config := repoConfig(repo)
			read := readGitConfig(config)
			addConfig(config, read)
			values := globals
			if read.hooksPath != "" {
				values = []string{read.hooksPath}
			}
			for _, value := range values {
				if path := hooksTarget(value, repo); path != "" && insideAny(path, readWrite) && !slices.Contains(places.hooks, path) {
					places.hooks = append(places.hooks, path)
				}
			}
			if repo != root {
				addFile(nestedGitDir(repo))
				addFile(nestedCommonDir(repo))
			}
		}
		if !insideRepo(root) {
			for _, value := range globals {
				if path := hooksTarget(value, root); path != "" && insideAny(path, readWrite) && !slices.Contains(places.hooks, path) {
					places.hooks = append(places.hooks, path)
				}
			}
		}
	}
	return places
}

// nestedGitDir is the git folder a nested work tree's .git file names.
func nestedGitDir(repo string) string {
	dotGit := filepath.Join(repo, ".git")
	if info, err := os.Lstat(dotGit); err != nil || !info.Mode().IsRegular() {
		return ""
	}
	return gitFileTarget(dotGit)
}

// nestedCommonDir is that git folder's common dir (the main repository's).
func nestedCommonDir(repo string) string {
	gitDir := nestedGitDir(repo)
	if gitDir == "" {
		return ""
	}
	return gitCommonDir(gitDir)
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
	if strings.HasPrefix(value, "~") && !strings.HasPrefix(value, "~/") {
		// ~user/ (and a bare ~) cannot be resolved here.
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
// a .git, searched a few levels deep, without following symlinks. truncated
// reports that the search stopped at its entry limit.
func findRepos(root string) (repos []string, truncated bool) {
	if _, err := os.Lstat(filepath.Join(root, ".git")); err == nil {
		repos = append(repos, root)
	}
	truncated = boundedWalk(root, func(path string, entry fs.DirEntry, depth int) searchAction {
		name := entry.Name()
		if !entry.IsDir() || depth > hooksSearchDepth || hooksSearchSkips[name] || name == ".git" {
			return searchSkip
		}
		if _, err := os.Lstat(filepath.Join(path, ".git")); err == nil {
			repos = append(repos, path)
		}
		return searchInto
	})
	slices.Sort(repos)
	return repos, truncated
}

// repoConfig is the config file of the repository whose work tree is dir:
// .git/config, or for a .git file (a worktree) its common dir's config.
func repoConfig(dir string) string {
	dotGit := filepath.Join(dir, ".git")
	info, err := os.Stat(dotGit)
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

// ProjectConfigScan is what ScanProjectConfig found.
type ProjectConfigScan struct {
	// Paths are ProjectConfigDirs and ProjectConfigFiles as concrete paths,
	// for a profile that cannot take name patterns: each read-write
	// folder's own entries (also those not made yet, so they cannot be
	// created), the ones found a few levels down and Targets. A symlink
	// entry carries the canonical path its chain ends at in LinkTarget.
	Paths []OwnedPath
	// Targets are the places outside the name patterns that a profile still
	// has to deny by path: the git folders a top-level .git file or link
	// leads to, the git folders of nested worktrees inside a read-write
	// folder, the core.hooksPath targets, the config files git also reads
	// (global and included, also where a symlink leads) that sit inside a
	// read-write folder, and where config-named symlinks (and symlinks one
	// level inside config folders) lead inside a read-write folder: the
	// sandbox checks the resolved path, so a name pattern misses them.
	Targets []string
	// Truncated: a search stopped at its entry limit, so more may be missing.
	Truncated bool
	// Unreadable are git config files that exist but could not be read
	// whole: what they set (core.hooksPath, includes) is unknown.
	Unreadable []string
}

// ScanProjectConfig runs the bounded searches once. What a session creates
// deeper or later is not covered.
func ScanProjectConfig(plan *Plan, globalConfigs []string) ProjectConfigScan {
	scan := ProjectConfigScan{}
	places := scanGitPlaces(plan, globalConfigs)
	scan.Truncated, scan.Unreadable = places.truncated, places.unreadable
	readWrite := plan.ReadWrite()
	targets := slices.Concat(rootGitTargets(plan), places.hooks, places.files)
	seen := map[string]bool{}
	var paths []string
	names := slices.Concat(ProjectConfigDirs, ProjectConfigFiles)
	for _, root := range readWrite {
		for _, name := range names {
			paths = append(paths, filepath.Join(root, name))
		}
		found := findProjectConfig(root, names)
		scan.Truncated = scan.Truncated || found.truncated
		paths = append(paths, found.paths...)
		for _, link := range found.links {
			for _, hop := range linkChain(link) {
				if insideAny(hop, readWrite) {
					targets = append(targets, hop)
				}
			}
		}
	}
	scan.Targets = uniquePaths(targets)
	for _, path := range slices.Concat(paths, scan.Targets) {
		if seen[path] {
			continue
		}
		seen[path] = true
		entry := OwnedPath{Path: path}
		if chain := linkChain(path); len(chain) > 0 {
			entry.LinkTarget = chain[len(chain)-1]
		}
		scan.Paths = append(scan.Paths, entry)
	}
	return scan
}

// ProjectConfigTargets are ScanProjectConfig's Targets.
func ProjectConfigTargets(plan *Plan, globalConfigs []string) []string {
	return ScanProjectConfig(plan, globalConfigs).Targets
}

func uniquePaths(paths []string) []string {
	var unique []string
	for _, path := range paths {
		if !slices.Contains(unique, path) {
			unique = append(unique, path)
		}
	}
	return unique
}

// configSearch is what findProjectConfig found under one folder.
type configSearch struct {
	// paths are the entries named in the name list (compared without case).
	paths []string
	// links are the symlinks among them and the symlinks one level inside a
	// matched folder.
	links     []string
	truncated bool
}

// findProjectConfig returns the entries named in names under root (compared
// without case), searched a few levels deep without following symlinks. It
// does not look inside a match except for symlinks one level in. The
// searches share the entry limit.
func findProjectConfig(root string, names []string) configSearch {
	var result configSearch
	inner := 0
	result.truncated = boundedWalk(root, func(path string, entry fs.DirEntry, depth int) searchAction {
		if slices.ContainsFunc(names, func(name string) bool { return strings.EqualFold(name, entry.Name()) }) {
			result.paths = append(result.paths, path)
			switch {
			case entry.Type()&fs.ModeSymlink != 0:
				result.links = append(result.links, path)
			case entry.IsDir():
				links, read := symlinksIn(path, hooksSearchEntries-inner)
				result.links = append(result.links, links...)
				inner += read
				result.truncated = result.truncated || inner >= hooksSearchEntries
			}
			return searchSkip
		}
		if depth >= hooksSearchDepth || hooksSearchSkips[entry.Name()] {
			return searchSkip
		}
		return searchInto
	})
	slices.Sort(result.paths)
	slices.Sort(result.links)
	return result
}

// symlinksIn lists the symlinks directly inside dir, reading at most limit
// entries; read is how many it looked at.
func symlinksIn(dir string, limit int) (links []string, read int) {
	f, err := os.Open(dir)
	if err != nil {
		return nil, 0
	}
	defer f.Close()
	for read < limit {
		entries, err := f.ReadDir(min(searchReadChunk, limit-read))
		for _, entry := range entries {
			read++
			if entry.Type()&fs.ModeSymlink != 0 {
				links = append(links, filepath.Join(dir, entry.Name()))
			}
		}
		if err != nil {
			break
		}
	}
	return links, read
}
