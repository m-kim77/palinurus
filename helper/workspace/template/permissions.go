package template

import (
	"errors"
	"regexp"
	"strings"
)

var (
	ErrInvalidTools = errors.New("invalid workspace tool specification")
	toolNamePattern = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
)

type ToolSpec struct {
	Name     string `json:"name"`
	Category string `json:"category"`
}

type Permissions struct {
	Allow []string `json:"allow"`
	Ask   []string `json:"ask"`
	Deny  []string `json:"deny"`
}

type HookCommand struct {
	Type    string `json:"type"`
	Command string `json:"command"`
}

type HookMatcher struct {
	Matcher string        `json:"matcher"`
	Hooks   []HookCommand `json:"hooks"`
}

type HooksConfig struct {
	PreToolUse []HookMatcher `json:"PreToolUse"`
}

type ClaudeSettings struct {
	Permissions Permissions `json:"permissions"`
	Hooks       HooksConfig `json:"hooks"`
}

const (
	preToolUseMatcher = "Bash|Edit|Write|MultiEdit|NotebookEdit"
	guardHookCommand  = `"${CLAUDE_PROJECT_DIR:-.}"/.claude/hooks/guard`
)

// ValidateTools verifies that every tool specification uses a safe MCP tool identifier.
func ValidateTools(tools []ToolSpec) error {
	for _, tool := range tools {
		if !toolNamePattern.MatchString(tool.Name) {
			return ErrInvalidTools
		}
	}
	return nil
}

// BuildSettings generates Claude Code's .claude/settings.json for assistant mode.
// In Claude Code 2.1+, Edit(path) rules match all file-editing tools (Edit, Write,
// MultiEdit, NotebookEdit), whereas Write(path) is ignored with a startup warning.
func BuildSettings(tools []ToolSpec) (ClaudeSettings, error) {
	if err := ValidateTools(tools); err != nil {
		return ClaudeSettings{}, err
	}

	allow := []string{
		"Read(memory/*.md)",
		"Read(tasks/*.md)",
		"Edit(memory/preferences.md)",
		"Edit(tasks/*.md)",
	}
	ask := []string{
		"Bash",
	}
	deny := []string{
		"Edit(memory/active.md)",
		"Edit(*.db*)",
		"Edit(**/*.db*)",
		"Edit(AGENTS.md)",
		"Edit(CLAUDE.md)",
		"Edit(.claude/**)",
		"Edit(.agents/**)",
	}

	var allowTools, askTools []string
	seenAllow := make(map[string]bool)
	seenAsk := make(map[string]bool)

	for _, tool := range tools {
		rule := "mcp__palinurus__" + tool.Name
		if isAllowCategory(tool.Category) {
			if !seenAllow[rule] {
				seenAllow[rule] = true
				allowTools = append(allowTools, rule)
			}
		} else {
			if !seenAsk[rule] {
				seenAsk[rule] = true
				askTools = append(askTools, rule)
			}
		}
	}

	// If a tool was listed under both allow and ask, ask wins.
	for _, rule := range allowTools {
		if !seenAsk[rule] {
			allow = append(allow, rule)
		}
	}
	ask = append(ask, askTools...)

	return ClaudeSettings{
		Permissions: Permissions{
			Allow: allow,
			Ask:   ask,
			Deny:  deny,
		},
		Hooks: HooksConfig{
			PreToolUse: []HookMatcher{
				{
					Matcher: preToolUseMatcher,
					Hooks: []HookCommand{
						{
							Type:    "command",
							Command: guardHookCommand,
						},
					},
				},
			},
		},
	}, nil
}

func isAllowCategory(category string) bool {
	switch strings.TrimSpace(category) {
	case "read", "읽기",
		"memory", "기억",
		"ask_user", "묻기",
		"action", "일반 동작":
		return true
	default:
		// "raw" / "원문", "high_risk" / "고위험", and any unclassified category default to ask.
		return false
	}
}
