package adapter

import (
	"slices"
	"strings"

	"github.com/m-kim77/palinurus/helper/session"
)

// effortLevels are the thinking depths each CLI's own flag or setting takes
// (checked against codex 0.178, claude 2.1.348 and agy 1.6.0 --help).
// OpenCode has no such flag: its depth is a model "variant" the user picks
// in its own model list.
var effortLevels = map[string][]string{
	CodexID:  {"minimal", "low", "medium", "high", "xhigh"},
	ClaudeID: {"low", "medium", "high", "xhigh", "max"},
	"agy":    {"none", "low", "medium", "high", "xhigh", "max"},
}

// ValidateEffort refuses an effort the agent's CLI cannot take. An empty
// effort is always fine: the CLI keeps its own setting.
func ValidateEffort(agentID, effort string) error {
	if effort == "" {
		return nil
	}
	levels, ok := effortLevels[agentID]
	if !ok {
		return session.NewUserError("effort_unsupported", "이 CLI는 생각 깊이를 시작할 때 정할 수 없습니다. CLI 안에서 직접 바꿔 주세요.")
	}
	if !slices.Contains(levels, effort) {
		return session.NewUserError("invalid_effort",
			"이 CLI에서 쓸 수 있는 생각 깊이는 "+strings.Join(levels, ", ")+" 입니다.")
	}
	return nil
}

// codexEffortArgs is Codex's setting as a -c override, a TOML string.
func codexEffortArgs(effort string) []string {
	if effort == "" || ValidateEffort(CodexID, effort) != nil {
		return nil
	}
	return []string{"-c", "model_reasoning_effort=" + tomlString(effort)}
}

// effortFlagArgs is the --effort flag Claude Code and agy share.
func effortFlagArgs(agentID, effort string) []string {
	if effort == "" || ValidateEffort(agentID, effort) != nil {
		return nil
	}
	return []string{"--effort", effort}
}
