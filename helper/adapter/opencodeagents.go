package adapter

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/m-kim77/palinurus/helper/session"
)

// OpenCode resolves permissions per agent: an agent's own `permission`
// (from the user's global or project settings, or an agent file) comes
// after the top-level rules and wins over them, so a top-level `bash: ask`
// alone does not make the shell ask (verified with OpenCode 2.5.1 and a
// fake model server). An assistant session therefore sets the shell rule on
// every agent and then reads back what OpenCode resolved.

// openCodeBuiltinAgents are OpenCode 2.5.1's own agents.
var openCodeBuiltinAgents = []string{"build", "compaction", "explore", "general", "plan", "summary", "title"}

// openCodeShellAction is the permission action of the shell tool in
// OpenCode 2.5.1 (the config key `bash` is read as it).
const openCodeShellAction = "shell"

// openCodeAgentsTimeout bounds one `opencode debug agents` run.
var openCodeAgentsTimeout = 15 * time.Second

// openCodeAgentsTries bounds how often the agent list is read: once with the
// built-in agents covered, once more when the user has agents of their own.
const openCodeAgentsTries = 2

var errOpenCodeAgentsUnverified = session.NewUserError("assistant_permission_unverified",
	"OpenCode의 에이전트별 권한을 확인하지 못해 비서 모드로 시작하지 않습니다. OpenCode를 업데이트하거나 개발자 모드로 시작해 주세요.")

type openCodeRule struct {
	Action   string `json:"action"`
	Resource string `json:"resource"`
	Effect   string `json:"effect"`
}

type openCodeAgent struct {
	ID          string         `json:"id"`
	Permissions []openCodeRule `json:"permissions"`
}

// parseOpenCodeAgents reads `opencode debug agents` output.
func parseOpenCodeAgents(raw []byte) ([]openCodeAgent, error) {
	var agents []openCodeAgent
	if err := json.Unmarshal(bytes.TrimSpace(raw), &agents); err != nil {
		return nil, err
	}
	if len(agents) == 0 {
		return nil, errors.New("no agents listed")
	}
	for _, agent := range agents {
		if strings.TrimSpace(agent.ID) == "" {
			return nil, errors.New("an agent has no id")
		}
	}
	return agents, nil
}

// openCodeWildcard matches OpenCode's permission patterns: `*` is any run of
// characters and `?` one character; the whole name must match.
func openCodeWildcard(pattern, name string) bool {
	quoted := regexp.QuoteMeta(pattern)
	quoted = strings.ReplaceAll(quoted, `\*`, ".*")
	quoted = strings.ReplaceAll(quoted, `\?`, ".")
	matched, err := regexp.MatchString("^"+quoted+"$", name)
	return err == nil && matched
}

// openCodeShellRule is the agent's rule that decides every shell command:
// the last one whose action matches the shell (last match wins).
func openCodeShellRule(agent openCodeAgent) (openCodeRule, bool) {
	for i := len(agent.Permissions) - 1; i >= 0; i-- {
		if openCodeWildcard(agent.Permissions[i].Action, openCodeShellAction) {
			return agent.Permissions[i], true
		}
	}
	return openCodeRule{}, false
}

// checkOpenCodeShellAsks refuses when any agent may run a shell command
// without asking: its deciding rule must cover every command and ask or deny.
func checkOpenCodeShellAsks(agents []openCodeAgent) error {
	for _, agent := range agents {
		rule, ok := openCodeShellRule(agent)
		if !ok || rule.Resource != "*" || (rule.Effect != "ask" && rule.Effect != "deny") {
			return session.NewUserError("assistant_shell_not_asking",
				fmt.Sprintf("OpenCode 설정의 에이전트 %q가 셸 명령을 묻지 않고 실행하게 되어 있어 비서 모드로 시작하지 않습니다. "+
					"그 에이전트의 permission에서 bash 허용을 지우거나 개발자 모드로 시작해 주세요.", agent.ID))
		}
	}
	return nil
}

// openCodeAgentIDs lists the agents' ids.
func openCodeAgentIDs(agents []openCodeAgent) []string {
	ids := make([]string, 0, len(agents))
	for _, agent := range agents {
		ids = append(ids, agent.ID)
	}
	return ids
}

// listOpenCodeAgents runs `opencode debug agents` with one candidate config.
type listOpenCodeAgents func(config string) ([]byte, error)

// settleOpenCodeAssistant returns the assistant session config whose every
// agent asks before a shell command, as OpenCode itself resolves it. Agents
// of the user's own are found by a first read and covered by a second.
func settleOpenCodeAssistant(base, instructionsFile string, list listOpenCodeAgents) (string, error) {
	covered := slices.Clone(openCodeBuiltinAgents)
	for range openCodeAgentsTries {
		config, err := withOpenCodeAssistant(base, instructionsFile, covered)
		if err != nil {
			return "", err
		}
		raw, err := list(config)
		if err != nil {
			return "", errOpenCodeAgentsUnverified
		}
		agents, err := parseOpenCodeAgents(raw)
		if err != nil {
			return "", errOpenCodeAgentsUnverified
		}
		missing := slices.DeleteFunc(openCodeAgentIDs(agents), func(id string) bool { return slices.Contains(covered, id) })
		if len(missing) == 0 {
			if err := checkOpenCodeShellAsks(agents); err != nil {
				return "", err
			}
			return config, nil
		}
		covered = append(covered, missing...)
	}
	return "", errOpenCodeAgentsUnverified
}

// runOpenCodeAgents runs `<path> <args...> debug agents --standalone` in dir
// with env (the session's own, with config as OPENCODE_CONFIG_CONTENT) and a
// short deadline. stdout is the agent list; stderr is only logs.
func runOpenCodeAgents(path string, args []string, dir string, env []string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), openCodeAgentsTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, slices.Concat(args, []string{"debug", "agents", openCodeStandaloneFlag})...)
	cmd.Dir = dir
	cmd.Env = env
	cmd.WaitDelay = time.Second
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return nil, fmt.Errorf("timed out after %s", openCodeAgentsTimeout)
	}
	return out, err
}

// withConfigContent returns env with OPENCODE_CONFIG_CONTENT set to config
// (every earlier value dropped).
func withConfigContent(env []string, config string) []string {
	next := slices.DeleteFunc(slices.Clone(env), func(kv string) bool {
		return strings.HasPrefix(kv, "OPENCODE_CONFIG_CONTENT=")
	})
	return append(next, "OPENCODE_CONFIG_CONTENT="+config)
}

// settleOpenCodeAssistantEnv settles the assistant config by running
// `<path> <args...> debug agents` in dir with env, and returns env with the
// settled config. The check's own config switches the Palinurus MCP server
// off: `debug agents` starts MCP servers, and this run is not the session.
func settleOpenCodeAssistantEnv(base, instructionsFile string, env []string, path string, args []string, dir string) ([]string, error) {
	config, err := settleOpenCodeAssistant(base, instructionsFile, func(candidate string) ([]byte, error) {
		checkConfig, err := withPalinurusMCPOff(candidate)
		if err != nil {
			return nil, err
		}
		return runOpenCodeAgents(path, args, dir, withConfigContent(env, checkConfig))
	})
	if err != nil {
		return nil, err
	}
	return withConfigContent(env, config), nil
}

// withPalinurusMCPOff returns config with a disabled Palinurus MCP entry.
// OpenCode 2.5.1 ignores `enabled: false` alone; a whole local entry replaces
// the one in the user's global settings.
func withPalinurusMCPOff(config string) (string, error) {
	decoder := json.NewDecoder(strings.NewReader(config))
	decoder.UseNumber()
	var object map[string]any
	if err := decoder.Decode(&object); err != nil || object == nil {
		return "", errors.New("session config is not a JSON object")
	}
	servers, _ := object["mcp"].(map[string]any)
	next := make(map[string]any, len(servers)+1)
	for name, entry := range servers {
		next[name] = entry
	}
	next[genericServerName] = map[string]any{"type": "local", "command": []string{"/usr/bin/false"}, "enabled": false}
	object["mcp"] = next
	raw, err := json.Marshal(object)
	return string(raw), err
}
