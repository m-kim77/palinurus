package adapter

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

const (
	// openCodeInstructionsName is the assistant instructions file, written
	// into the session's own folder next to session-env.json: the CLI can
	// read it, never write it, and it is removed with the session.
	openCodeInstructionsName = "assistant-instructions.md"
	// openCodeMCPToolPattern is the permission key of every tool of the
	// Palinurus MCP server (OpenCode names an MCP tool <server>_<tool>).
	openCodeMCPToolPattern = genericServerName + "_*"
)

// writeOpenCodeInstructions writes the assistant's top-level instructions
// into dir and returns the file's path.
func writeOpenCodeInstructions(dir string) (string, error) {
	if dir == "" {
		return "", errors.New("no folder for the assistant instructions")
	}
	path := filepath.Join(dir, openCodeInstructionsName)
	if err := os.WriteFile(path, []byte(SystemPrompt("assistant")), 0o600); err != nil {
		return "", err
	}
	return path, nil
}

// withOpenCodeAssistant adds the assistant's session settings to an
// OPENCODE_CONFIG_CONTENT object: `instructions` gets the instructions file
// (the user's own entries stay) and `permission` asks before a shell command
// while every Palinurus tool runs without OpenCode's own question (risky
// ones are stopped by Palinurus's confirmation card). A user's own bash
// rule is replaced; a permission value that is not an object is dropped.
func withOpenCodeAssistant(config, instructionsFile string) (string, error) {
	decoder := json.NewDecoder(bytes.NewReader([]byte(config)))
	decoder.UseNumber()
	var object map[string]any
	if err := decoder.Decode(&object); err != nil || object == nil {
		return "", errors.New("session config is not a JSON object")
	}
	var instructions []any
	if existing, ok := object["instructions"].([]any); ok {
		instructions = existing
	}
	have := false
	for _, entry := range instructions {
		if entry == instructionsFile {
			have = true
		}
	}
	if !have {
		instructions = append(instructions, instructionsFile)
	}
	object["instructions"] = instructions
	permission, _ := object["permission"].(map[string]any)
	next := make(map[string]any, len(permission)+2)
	for key, value := range permission {
		next[key] = value
	}
	next["bash"] = "ask"
	next[openCodeMCPToolPattern] = "allow"
	object["permission"] = next
	raw, err := json.Marshal(object)
	return string(raw), err
}

// openCodeAssistantEnv is the OPENCODE_CONFIG_CONTENT value of an assistant
// session: the user's own (with snapshots off) plus the assistant settings.
func (g GenericCLI) openCodeAssistantConfig(instructionsDir string) (string, error) {
	file, err := writeOpenCodeInstructions(instructionsDir)
	if err != nil {
		return "", err
	}
	base, _ := openCodeSessionConfig(envValue(g.openCodeEnv(), "OPENCODE_CONFIG_CONTENT"))
	return withOpenCodeAssistant(base, file)
}
