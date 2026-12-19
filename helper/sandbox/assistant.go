package sandbox

import (
	"path/filepath"
	"slices"
)

// assistantProtectedNames are the files and folders of an assistant folder
// that a session of any CLI may read but not write: the instructions and
// the generated memory summary, the memory database, and every CLI's project
// settings. Claude Code also has a guard hook for them; the other CLIs get
// only this OS-level deny (decision 2-1, condition 2).
var assistantProtectedNames = []string{
	"AGENTS.md", "CLAUDE.md", "GEMINI.md",
	filepath.Join("memory", "active.md"),
	filepath.Join("memory", "history.db"), filepath.Join("memory", "history.db-wal"),
	filepath.Join("memory", "history.db-shm"), filepath.Join("memory", "history.db-journal"),
}

// assistantDatabaseGlobs match any database file a session could otherwise
// open for writing; only the ones present are listed (a path pattern cannot
// be given to every CLI's rules).
var assistantDatabaseGlobs = []string{"*.db*", filepath.Join("memory", "*.db*"), filepath.Join("tasks", "*.db*")}

// AssistantProtectedPaths lists the write denies of an assistant folder:
// protected files (also those not made yet, so they cannot be created) and
// the folder's own CLI settings. dir is the workspace folder. Settings deeper
// in the folder are covered by ProjectConfigDirs and ProjectConfigFiles, which
// every wrapper already applies to read-write folders.
func AssistantProtectedPaths(dir string) []OwnedPath {
	if !filepath.IsAbs(dir) {
		return nil
	}
	var paths []string
	for _, name := range assistantProtectedNames {
		paths = append(paths, filepath.Join(dir, name))
	}
	for _, name := range slices.Concat(ProjectConfigDirs, ProjectConfigFiles) {
		paths = append(paths, filepath.Join(dir, name))
	}
	for _, pattern := range assistantDatabaseGlobs {
		found, _ := filepath.Glob(filepath.Join(dir, pattern))
		paths = append(paths, found...)
	}
	owned := make([]OwnedPath, 0, len(paths))
	for _, path := range paths {
		if !slices.ContainsFunc(owned, func(have OwnedPath) bool { return have.Path == path }) {
			owned = append(owned, OwnedPath{Path: path})
		}
	}
	return owned
}
