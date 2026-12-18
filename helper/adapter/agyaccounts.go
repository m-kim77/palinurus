package adapter

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

const (
	agyAccountPrefix = ".agy-account"
	// agyPointerMaxSize bounds the plugin and skill lists read from a project.
	agyPointerMaxSize = 256 << 10
)

// agyPointerFiles are the project lists that point agy at plugin and skill
// folders it loads and runs later.
var agyPointerFiles = []string{"plugins.json", "skills.json"}

// agyHiddenDirs are the .gemini folders a wrapped agy must not see: the
// user's own and those of other agy accounts in the home folder (the
// ~/.agy-account* folders, and any folder holding .gemini/antigravity-cli).
// Each holds a login and the settings, hooks and plugins an unprotected agy
// loads.
func agyHiddenDirs(realHome string) []string {
	hidden := []string{filepath.Join(realHome, ".gemini")}
	entries, err := os.ReadDir(realHome)
	if err != nil {
		return hidden
	}
	for _, entry := range entries {
		if !entry.IsDir() || entry.Name() == ".gemini" {
			continue
		}
		dir := filepath.Join(realHome, entry.Name())
		gemini := filepath.Join(dir, ".gemini")
		if _, err := os.Stat(filepath.Join(gemini, "antigravity-cli")); err == nil || strings.HasPrefix(entry.Name(), agyAccountPrefix) {
			hidden = append(hidden, gemini)
		}
	}
	return hidden
}

// agySettingsTargets returns write denies for agy's settings.json when it is
// a symlink out of root (the real state folder: ~/.gemini, or an account's
// whole home). The folder is hidden from a wrapped agy, but a link's target
// in a granted folder is not: a session that wrote it would change the
// settings an unprotected agy loads later. home is where .gemini lives.
func agySettingsTargets(root, home string) []sandbox.OwnedPath {
	targets, _ := agySettingsLinks(root, home)
	return targets
}

// agyUserFiles are agy's user-level config files, relative to the home
// that holds .gemini: the settings and the MCP config this adapter manages.
var agyUserFiles = []string{
	filepath.Join(agyStateRel, "settings.json"),
	AgyProfile.ConfigRelPath,
}

// agySettingsLinks is agySettingsTargets plus the names of the config
// files that point out of root, for the status reasons.
func agySettingsLinks(root, home string) ([]sandbox.OwnedPath, []string) {
	files := make([]string, 0, len(agyUserFiles))
	for _, rel := range agyUserFiles {
		files = append(files, filepath.Join(home, rel))
	}
	return sandbox.ConfigFileTargets(root, files)
}

// hiddenGemini is agyHiddenDirs for the user's home and, for an account with
// its own HOME, for that folder too: the user's own .gemini and the other
// accounts stay hidden from the account's session, and the account's real
// login from every other.
func (g GenericCLI) hiddenGemini(realHome string) []string {
	hidden := agyHiddenDirs(realHome)
	// Whole folders, not just their .gemini: a folder that can be moved aside
	// and replaced by a link, or that holds .zshenv, .gitconfig or .ssh/config
	// agy or git would read later, is no safer than its .gemini.
	for _, dir := range append([]string{g.AccountHome}, g.HiddenHomes...) {
		if dir != "" && !slices.Contains(hidden, dir) {
			hidden = append(hidden, dir)
		}
	}
	return hidden
}

// agyProjectPointers are the paths, inside the read-write folders, that
// each folder's .agents/plugins.json and .agents/skills.json name: a
// protected session must not change what an unprotected agy loads through
// them. Every string value that is a path is taken, relative ones against
// the folder.
func agyProjectPointers(plan *sandbox.Plan) []string {
	var paths []string
	for _, root := range plan.ReadWrite() {
		for _, name := range agyPointerFiles {
			raw, err := readSmallFileMax(filepath.Join(root, ".agents", name), agyPointerMaxSize)
			if err != nil {
				continue
			}
			var doc any
			if json.Unmarshal(raw, &doc) != nil {
				continue
			}
			for _, value := range jsonStrings(doc, nil) {
				path := value
				if !filepath.IsAbs(path) {
					path = filepath.Join(root, path)
				}
				if path = filepath.Clean(path); path != root && !slices.Contains(paths, path) {
					paths = append(paths, path)
				}
			}
		}
	}
	return paths
}

// jsonStrings collects every string in a decoded JSON document that could
// be a path (no space-only or control text, no URL).
func jsonStrings(node any, found []string) []string {
	switch value := node.(type) {
	case string:
		if value != "" && !strings.Contains(value, "://") && safeSettingText(value) {
			found = append(found, value)
		}
	case []any:
		for _, item := range value {
			found = jsonStrings(item, found)
		}
	case map[string]any:
		for _, item := range value {
			found = jsonStrings(item, found)
		}
	}
	return found
}

// agyHooksInProject reports whether a read-write folder has agy hooks: an
// unprotected agy runs the scripts they name, which a session may change.
func agyHooksInProject(plan *sandbox.Plan) bool {
	for _, root := range plan.ReadWrite() {
		for _, dir := range []string{".agents", ".agent"} {
			if info, err := os.Stat(filepath.Join(root, dir, "hooks.json")); err == nil && info.Mode().IsRegular() {
				return true
			}
		}
	}
	return false
}
