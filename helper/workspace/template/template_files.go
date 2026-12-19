package template

import (
	"encoding/json"
	"os"
	"path/filepath"
)

type templateFile struct {
	relPath string
	content []byte
	perm    os.FileMode
}

// commonDirs and commonFiles are what every CLI's assistant folder holds:
// the memory and task folders and the shared instructions (AGENTS.md).
func commonDirs() []string { return []string{"memory", "tasks"} }

func commonFiles() []templateFile {
	return []templateFile{
		{relPath: "AGENTS.md", content: []byte(agentsMarkdown), perm: 0600},
		{relPath: filepath.Join("memory", "preferences.md"), content: []byte(preferencesMarkdown), perm: 0600},
	}
}

// claudeTemplate is what only Claude Code reads: its settings, the guard
// hook, the skill and CLAUDE.md (which imports AGENTS.md).
func claudeTemplate(tools []ToolSpec, helperPath string) ([]string, []templateFile, error) {
	settings, err := BuildSettings(tools)
	if err != nil {
		return nil, nil, err
	}
	settingsJSON, err := json.MarshalIndent(settings, "", "  ")
	if err != nil {
		return nil, nil, err
	}
	settingsJSON = append(settingsJSON, '\n')
	dirs := []string{
		".claude",
		filepath.Join(".claude", "hooks"),
		filepath.Join(".claude", "skills", "palinurus-assistant"),
	}
	files := []templateFile{
		{relPath: "CLAUDE.md", content: []byte("@AGENTS.md\n"), perm: 0600},
		{relPath: filepath.Join(".claude", "settings.json"), content: settingsJSON, perm: 0600},
		{relPath: filepath.Join(".claude", "hooks", "guard"), content: []byte(guardScript(helperPath)), perm: 0755},
		{relPath: filepath.Join(".claude", "skills", "palinurus-assistant", "SKILL.md"), content: []byte(assistantSkillMarkdown), perm: 0600},
	}
	return dirs, files, nil
}
