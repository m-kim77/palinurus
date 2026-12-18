package template

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// RunsHooksError means the folder holds project settings that make the chosen
// CLI run something of the folder's (a hook, plugin, tool or MCP server). The
// session does not start.
type RunsHooksError struct {
	CLI  string
	Path string
}

func (e *RunsHooksError) Error() string {
	return e.CLI + " would run code from " + e.Path + " in this folder"
}

// cliProject describes what one CLI reads from a project folder.
type cliProject struct {
	name string
	// settings exist only because someone put them there; any one is an
	// orange warning (entries relative to the folder).
	settings []string
	// runsCode entries mean the CLI runs the folder's code.
	runsCode []string
	// configFile is a settings file (JSON, JSONC or TOML) and codeKeys are the
	// keys in it that run code.
	configFiles []string
	codeKeys    []string
	// configDir is searched a few levels deep for nestedCode names.
	configDir  string
	nestedCode []string
}

var cliProjects = map[string]cliProject{
	"codex": {
		name:        "Codex",
		settings:    []string{".codex"},
		runsCode:    []string{filepath.Join(".codex", "hooks.json")},
		configFiles: []string{filepath.Join(".codex", "config.toml")},
		codeKeys:    []string{"hooks"},
		configDir:   ".codex",
		nestedCode:  []string{"hooks.json", "hooks"},
	},
	"opencode": {
		name:        "OpenCode",
		settings:    []string{".opencode", "opencode.json", "opencode.jsonc"},
		configFiles: []string{"opencode.json", "opencode.jsonc"},
		codeKeys:    []string{"plugin", "mcp", "formatter", "lsp"},
		configDir:   ".opencode",
		nestedCode:  []string{"plugin", "plugins", "tool", "tools"},
	},
	"agy": {
		name:       "agy",
		settings:   []string{".agents"},
		runsCode:   []string{filepath.Join(".agents", "hooks.json"), filepath.Join(".agents", "mcp_config.json")},
		configDir:  ".agents",
		nestedCode: []string{"hooks.json", "hooks", "mcp_config.json", "plugins", "plugins.json"},
	},
}

const searchDepth = 3

// VerifyCLI checks the files the chosen CLI reads from an assistant folder.
// Claude Code gets Verify exactly (a failure is a refusal, there are no
// warnings). For the other CLIs nothing is required, because their own
// settings live in the session folder; project settings that exist anyway
// come back as warnings (the user confirms before start), and settings that
// would make the CLI run the folder's code are a *RunsHooksError.
func VerifyCLI(dir, helperPath, cli string) (warnings []string, err error) {
	if cli == "" || cli == CLIClaude {
		return nil, Verify(dir, helperPath)
	}
	project, known := cliProjects[cli]
	if !known {
		return nil, nil
	}
	for _, rel := range project.runsCode {
		if present(dir, rel) {
			return nil, &RunsHooksError{CLI: project.name, Path: rel}
		}
	}
	if rel := project.codeInConfig(dir); rel != "" {
		return nil, &RunsHooksError{CLI: project.name, Path: rel}
	}
	if rel := project.codeNested(dir); rel != "" {
		return nil, &RunsHooksError{CLI: project.name, Path: rel}
	}
	for _, rel := range project.settings {
		if present(dir, rel) {
			warnings = append(warnings, "이 폴더에 "+project.name+" 프로젝트 설정("+rel+")이 있습니다. 설정이 범위를 넓히지 않는지 확인하세요")
		}
	}
	return warnings, nil
}

// present reports whether rel exists (a dangling symlink counts).
func present(dir, rel string) bool {
	_, err := os.Lstat(filepath.Join(dir, rel))
	return err == nil
}

// codeInConfig returns the settings file when it is unreadable or sets one of
// the code-running keys. Unreadable counts: its content is unknown. It is
// searched as text, so JSONC and TOML need no parser; a key name inside a
// string is a false alarm, which only refuses.
func (p cliProject) codeInConfig(dir string) string {
	for _, rel := range p.configFiles {
		info, err := os.Lstat(filepath.Join(dir, rel))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil || !info.Mode().IsRegular() {
			return rel
		}
		raw, err := os.ReadFile(filepath.Join(dir, rel))
		if err != nil {
			return rel
		}
		text := strings.ToLower(string(raw))
		for _, key := range p.codeKeys {
			if strings.Contains(text, `"`+key+`"`) || strings.Contains(text, "["+key) || strings.Contains(text, key+" =") {
				return rel
			}
		}
	}
	return ""
}

// codeNested searches the settings folder a few levels deep for names that
// run code. A symlinked settings folder leads somewhere unknown: refused.
func (p cliProject) codeNested(dir string) string {
	root := filepath.Join(dir, p.configDir)
	info, err := os.Lstat(root)
	if errors.Is(err, os.ErrNotExist) {
		return ""
	}
	if err != nil || info.Mode()&os.ModeSymlink != 0 {
		return p.configDir
	}
	found := ""
	_ = filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			found = p.configDir
			return fs.SkipAll
		}
		rel, _ := filepath.Rel(dir, path)
		if strings.Count(rel, string(filepath.Separator)) > searchDepth {
			return fs.SkipDir
		}
		for _, name := range p.nestedCode {
			if entry.Name() == name && path != root {
				found = rel
				return fs.SkipAll
			}
		}
		return nil
	})
	return found
}
