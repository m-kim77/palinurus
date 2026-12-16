package template

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// GuardEnv supplies environment context for PreToolUse evaluation.
type GuardEnv struct {
	ProjectDir string
	HomeDir    string
}

type hookInput struct {
	HookEventName string          `json:"hook_event_name"`
	Cwd           string          `json:"cwd"`
	ToolName      string          `json:"tool_name"`
	ToolInput     json.RawMessage `json:"tool_input"`
}

type hookDenyEnvelope struct {
	HookSpecificOutput hookDenyDecision `json:"hookSpecificOutput"`
}

type hookDenyDecision struct {
	HookEventName            string `json:"hookEventName"`
	PermissionDecision       string `json:"permissionDecision"`
	PermissionDecisionReason string `json:"permissionDecisionReason"`
}

// RunGuard reads a Claude Code PreToolUse JSON payload from input and writes a
// structured deny response when the tool call touches protected files, writes
// outside the assistant workspace, or runs a destructive shell command.
func RunGuard(input io.Reader, output io.Writer) error {
	home, _ := os.UserHomeDir()
	return RunGuardWithEnv(input, output, GuardEnv{
		ProjectDir: os.Getenv("CLAUDE_PROJECT_DIR"),
		HomeDir:    home,
	})
}

// RunGuardWithEnv evaluates a PreToolUse hook payload using explicit environment values.
func RunGuardWithEnv(input io.Reader, output io.Writer, env GuardEnv) error {
	raw, err := io.ReadAll(io.LimitReader(input, 4<<20))
	if err != nil {
		return writeDeny(output, "could not read PreToolUse hook input")
	}
	var payload hookInput
	if err := json.Unmarshal(raw, &payload); err != nil || payload.ToolName == "" {
		return writeDeny(output, "invalid PreToolUse hook JSON input")
	}

	rootCandidate := strings.TrimSpace(env.ProjectDir)
	if rootCandidate == "" {
		rootCandidate = strings.TrimSpace(payload.Cwd)
	}
	if rootCandidate == "" {
		if wd, err := os.Getwd(); err == nil {
			rootCandidate = wd
		}
	}
	if rootCandidate == "" {
		return writeDeny(output, "workspace directory could not be determined")
	}
	absRoot, err := filepath.Abs(rootCandidate)
	if err != nil {
		return writeDeny(output, "workspace directory is invalid")
	}
	workRoot, err := resolvePathFollowSymlinks(absRoot, 0)
	if err != nil {
		return writeDeny(output, "workspace directory symlinks could not be resolved")
	}

	homeDir := strings.TrimSpace(env.HomeDir)
	if homeDir != "" {
		if absHome, err := filepath.Abs(homeDir); err == nil {
			if resolvedHome, err := resolvePathFollowSymlinks(absHome, 0); err == nil {
				homeDir = resolvedHome
			}
		}
	}

	state := &guardState{
		workRoot: workRoot,
		cwd:      workRoot,
		homeDir:  homeDir,
	}
	if strings.TrimSpace(payload.Cwd) != "" {
		if absCwd, err := filepath.Abs(payload.Cwd); err == nil {
			if resolvedCwd, err := resolvePathFollowSymlinks(absCwd, 0); err == nil {
				state.cwd = resolvedCwd
			}
		}
	}

	if reason := evaluateTool(payload.ToolName, payload.ToolInput, state); reason != "" {
		return writeDeny(output, reason)
	}
	return nil
}

func writeDeny(output io.Writer, reason string) error {
	resp := hookDenyEnvelope{
		HookSpecificOutput: hookDenyDecision{
			HookEventName:            "PreToolUse",
			PermissionDecision:       "deny",
			PermissionDecisionReason: reason,
		},
	}
	encoded, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	_, err = output.Write(append(encoded, '\n'))
	return err
}

type guardState struct {
	workRoot string
	cwd      string
	homeDir  string
}

func evaluateTool(toolName string, rawInput json.RawMessage, state *guardState) string {
	switch toolName {
	case "Edit", "Write", "MultiEdit", "NotebookEdit":
		var fields struct {
			FilePath     string `json:"file_path"`
			NotebookPath string `json:"notebook_path"`
			Path         string `json:"path"`
		}
		if err := json.Unmarshal(rawInput, &fields); err != nil {
			return "invalid file tool input"
		}
		target := firstNonEmpty(fields.FilePath, fields.NotebookPath, fields.Path)
		if strings.TrimSpace(target) == "" {
			return "missing target path in file tool input"
		}
		return state.checkWritePath(target, true)

	case "Bash":
		var fields struct {
			Command string `json:"command"`
		}
		if err := json.Unmarshal(rawInput, &fields); err != nil {
			return "invalid Bash tool input"
		}
		return analyzeShellScript(fields.Command, state, 0)

	default:
		return ""
	}
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}
