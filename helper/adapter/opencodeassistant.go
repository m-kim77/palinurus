package adapter

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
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
// ones are stopped by Palinurus's confirmation card). The same rules go on
// each of agents, since an agent's own permission wins over the top level.
// A user's own shell rule is replaced; a permission value that is not an
// object is dropped.
func withOpenCodeAssistant(config, instructionsFile string, agents []string) (string, error) {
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
	if !slices.Contains(instructions, any(instructionsFile)) {
		instructions = append(instructions, instructionsFile)
	}
	object["instructions"] = instructions
	object["permission"] = withAssistantPermission(object["permission"])
	userAgents, _ := object["agent"].(map[string]any)
	nextAgents := make(map[string]any, len(userAgents)+len(agents))
	for name, value := range userAgents {
		nextAgents[name] = value
	}
	for _, name := range agents {
		agent, _ := nextAgents[name].(map[string]any)
		nextAgent := make(map[string]any, len(agent)+1)
		for key, value := range agent {
			nextAgent[key] = value
		}
		nextAgent["permission"] = withAssistantPermission(agent["permission"])
		nextAgents[name] = nextAgent
	}
	if len(nextAgents) > 0 {
		object["agent"] = nextAgents
	}
	raw, err := json.Marshal(object)
	return string(raw), err
}

// withAssistantPermission returns a copy of a permission object with the
// shell asking (under both of its keys) and every Palinurus tool allowed.
func withAssistantPermission(value any) map[string]any {
	permission, _ := value.(map[string]any)
	next := make(map[string]any, len(permission)+3)
	for key, rule := range permission {
		next[key] = rule
	}
	next["bash"] = "ask"
	next[openCodeShellAction] = "ask"
	next[openCodeMCPToolPattern] = "allow"
	return next
}

// openCodeAssistantBase writes the instructions file into instructionsDir
// and returns the user's own OPENCODE_CONFIG_CONTENT (with snapshots off) and
// the file's path, for settleOpenCodeAssistant.
func (g GenericCLI) openCodeAssistantBase(instructionsDir string) (base, file string, err error) {
	file, err = writeOpenCodeInstructions(instructionsDir)
	if err != nil {
		return "", "", err
	}
	base, _ = openCodeSessionConfig(envValue(g.openCodeEnv(), "OPENCODE_CONFIG_CONTENT"))
	return base, file, nil
}
