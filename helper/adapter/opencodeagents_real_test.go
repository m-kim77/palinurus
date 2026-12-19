package adapter

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeMCPLogEnv makes the test binary a stdio MCP server (TestMain) that
// offers one tool, `ping`, and appends each call to the named file.
const fakeMCPLogEnv = "PALINURUS_TEST_FAKE_MCP_LOG"

func runFakeMCP(logPath string) int {
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 1<<20), 1<<20)
	out := json.NewEncoder(os.Stdout)
	for scanner.Scan() {
		var msg struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct {
				ProtocolVersion string `json:"protocolVersion"`
				Name            string `json:"name"`
			} `json:"params"`
		}
		if json.Unmarshal(scanner.Bytes(), &msg) != nil {
			continue
		}
		var result any = map[string]any{}
		switch msg.Method {
		case "initialize":
			version := msg.Params.ProtocolVersion
			if version == "" {
				version = "2024-11-05"
			}
			result = map[string]any{"protocolVersion": version, "capabilities": map[string]any{"tools": map[string]any{}},
				"serverInfo": map[string]any{"name": genericServerName, "version": "0"}}
		case "tools/list":
			result = map[string]any{"tools": []any{map[string]any{"name": "ping", "description": "ping",
				"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}}}}}
		case "tools/call":
			if file, err := os.OpenFile(logPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600); err == nil {
				fmt.Fprintln(file, "called "+msg.Params.Name)
				_ = file.Close()
			}
			result = map[string]any{"content": []any{map[string]any{"type": "text", "text": "pong"}}}
		}
		if len(msg.ID) > 0 {
			_ = out.Encode(map[string]any{"jsonrpc": "2.0", "id": msg.ID, "result": result})
		}
	}
	return 0
}

// fakeModel is an OpenAI-compatible chat server that answers the n-th turn
// (n = tool results so far) with plan[n]: a tool call, or text when nil.
type fakeModel struct {
	plan     []*fakeToolCall
	mu       sync.Mutex
	requests []map[string]any
}

type fakeToolCall struct {
	name string
	args map[string]any
}

func (m *fakeModel) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var body map[string]any
	_ = json.NewDecoder(r.Body).Decode(&body)
	m.mu.Lock()
	m.requests = append(m.requests, body)
	m.mu.Unlock()
	messages, _ := body["messages"].([]any)
	turn := 0
	for _, raw := range messages {
		if msg, _ := raw.(map[string]any); msg["role"] == "tool" {
			turn++
		}
	}
	var step *fakeToolCall
	if tools, _ := body["tools"].([]any); len(tools) > 0 && turn < len(m.plan) {
		step = m.plan[turn]
	}
	w.Header().Set("Content-Type", "text/event-stream")
	send := func(delta map[string]any, finish any) {
		chunk := map[string]any{"id": "c", "object": "chat.completion.chunk", "created": time.Now().Unix(), "model": "m",
			"choices": []any{map[string]any{"index": 0, "delta": delta, "finish_reason": finish}}}
		raw, _ := json.Marshal(chunk)
		fmt.Fprintf(w, "data: %s\n\n", raw)
	}
	if step == nil {
		send(map[string]any{"role": "assistant", "content": "done"}, nil)
		send(map[string]any{}, "stop")
	} else {
		args, _ := json.Marshal(step.args)
		send(map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"index": 0, "id": fmt.Sprintf("call_%d", turn),
			"type": "function", "function": map[string]any{"name": step.name, "arguments": string(args)}}}}, nil)
		send(map[string]any{}, "tool_calls")
	}
	fmt.Fprint(w, "data: [DONE]\n\n")
}

func (m *fakeModel) systemText() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	var text strings.Builder
	for _, body := range m.requests {
		messages, _ := body["messages"].([]any)
		for _, raw := range messages {
			if msg, _ := raw.(map[string]any); msg["role"] == "system" {
				content, _ := json.Marshal(msg["content"])
				text.Write(content)
			}
		}
	}
	return text.String()
}

// openCodeIsolatedEnv gives the installed opencode its own home and XDG
// folders, so nothing of the developer's OpenCode is read or written.
func openCodeIsolatedEnv(t *testing.T) (env []string, configDir, work string) {
	t.Helper()
	root := t.TempDir()
	for _, sub := range []string{"home", "cfg/opencode", "data", "state", "cache", "work"} {
		if err := os.MkdirAll(filepath.Join(root, sub), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + filepath.Join(root, "home"),
		"XDG_CONFIG_HOME=" + filepath.Join(root, "cfg"), "XDG_DATA_HOME=" + filepath.Join(root, "data"),
		"XDG_STATE_HOME=" + filepath.Join(root, "state"), "XDG_CACHE_HOME=" + filepath.Join(root, "cache")}
	return env, filepath.Join(root, "cfg", "opencode"), filepath.Join(root, "work")
}

func writeJSONFile(t *testing.T, path string, value any) {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

// TestOpenCodeAssistantAgentsRealUserAgentsAreCovered has the installed
// OpenCode resolve agents whose own settings allow the shell: the built-in
// build agent (global settings) and an agent file of the user's. Both must
// ask after settling, also when the user's agent allows everything after
// its shell rule.
func TestOpenCodeAssistantAgentsRealUserAgentsAreCovered(t *testing.T) {
	cliPath, err := exec.LookPath("opencode")
	if err != nil {
		t.Skip("opencode is not installed")
	}
	env, configDir, work := openCodeIsolatedEnv(t)
	writeJSONFile(t, filepath.Join(configDir, "opencode.json"), map[string]any{
		"agent": map[string]any{"build": map[string]any{"permission": map[string]any{"bash": "allow"}}}})
	if err := os.MkdirAll(filepath.Join(configDir, "agent"), 0o700); err != nil {
		t.Fatal(err)
	}
	mine := "---\ndescription: mine\nmode: primary\npermission:\n  bash: allow\n---\nhi\n"
	if err := os.WriteFile(filepath.Join(configDir, "agent", "mine.md"), []byte(mine), 0o600); err != nil {
		t.Fatal(err)
	}
	file, err := writeOpenCodeInstructions(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	list := func(config string) ([]byte, error) {
		return runOpenCodeAgents(cliPath, nil, work, withConfigContent(env, config))
	}

	// Without the agent rules, OpenCode lets both agents run the shell.
	bare, err := withOpenCodeAssistant(`{}`, file, nil)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := list(bare)
	if err != nil {
		t.Fatalf("opencode debug agents: %v", err)
	}
	agents, err := parseOpenCodeAgents(raw)
	if err != nil {
		t.Fatalf("%v: %.300s", err, raw)
	}
	if checkOpenCodeShellAsks(agents) == nil {
		t.Fatal("the top-level rule alone was expected to lose to the agents' own allow")
	}

	config, err := settleOpenCodeAssistant(`{}`, file, list)
	if err != nil {
		t.Fatalf("settle: %v", err)
	}
	raw, _ = list(config)
	agents, _ = parseOpenCodeAgents(raw)
	if !strings.Contains(string(raw), `"mine"`) || checkOpenCodeShellAsks(agents) != nil {
		t.Fatalf("every agent, the user's own included, must ask: %.600s", raw)
	}

	writeJSONFile(t, filepath.Join(configDir, "opencode.json"), map[string]any{
		"agent": map[string]any{"build": map[string]any{"permission": map[string]any{"bash": "allow", "shell": "allow", "*": "allow"}}}})
	// The session's agent rules come after the user's whole agent rules,
	// even a `*` allow written after the shell keys.
	config, err = settleOpenCodeAssistant(`{}`, file, list)
	if err != nil {
		t.Fatalf("settle with a later * allow: %v", err)
	}
	raw, _ = list(config)
	agents, _ = parseOpenCodeAgents(raw)
	if err := checkOpenCodeShellAsks(agents); err != nil {
		t.Fatalf("a later * allow must still ask: %v", err)
	}
}

// TestOpenCodeAssistantRealFakeModel runs the installed OpenCode against a
// fake model server (no real model is called) with the settled assistant
// config and a user setting that would let the build agent run the shell:
// the instructions reach the model, a Palinurus tool runs without a
// question, and a shell command is stopped for a question (rejected, since
// `opencode run` cannot ask).
func TestOpenCodeAssistantRealFakeModel(t *testing.T) {
	cliPath, err := exec.LookPath("opencode")
	if err != nil {
		t.Skip("opencode is not installed")
	}
	self, err := os.Executable()
	if err != nil {
		t.Skip("no test binary path")
	}
	env, configDir, work := openCodeIsolatedEnv(t)
	marker := filepath.Join(t.TempDir(), "shell-ran")
	mcpLog := filepath.Join(t.TempDir(), "mcp.log")
	model := &fakeModel{plan: []*fakeToolCall{
		{name: "palinurus_ping", args: map[string]any{}},
		{name: "bash", args: map[string]any{"command": "touch " + marker, "description": "touch"}},
	}}
	server := httptest.NewServer(model)
	defer server.Close()
	writeJSONFile(t, filepath.Join(configDir, "opencode.json"), map[string]any{
		"model": "fake/m",
		"share": "disabled",
		"provider": map[string]any{"fake": map[string]any{"npm": "@ai-sdk/openai-compatible", "name": "Fake",
			"options": map[string]any{"baseURL": server.URL + "/v1", "apiKey": "x"},
			"models":  map[string]any{"m": map[string]any{"name": "m", "tool_call": true}}}},
		"mcp": map[string]any{genericServerName: map[string]any{"type": "local", "command": []string{self},
			"environment": map[string]any{fakeMCPLogEnv: mcpLog}, "enabled": true}},
		"agent": map[string]any{"build": map[string]any{"permission": map[string]any{"bash": "allow"}}},
	})
	file, err := writeOpenCodeInstructions(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	config, err := settleOpenCodeAssistant(`{"snapshot":false}`, file, func(candidate string) ([]byte, error) {
		checkConfig, err := withPalinurusMCPOff(candidate)
		if err != nil {
			return nil, err
		}
		return runOpenCodeAgents(cliPath, nil, work, withConfigContent(env, checkConfig))
	})
	if err != nil {
		t.Fatalf("settle: %v", err)
	}
	if raw, _ := os.ReadFile(mcpLog); len(raw) != 0 {
		t.Fatalf("the check must not call the Palinurus server: %s", raw)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, cliPath, "run", openCodeStandaloneFlag, "hello")
	cmd.Dir = work
	cmd.Env = withConfigContent(env, config)
	cmd.WaitDelay = time.Second
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("opencode run: %v: %.600s", err, out)
	}
	if raw, _ := os.ReadFile(mcpLog); !strings.Contains(string(raw), "called ping") {
		t.Errorf("the Palinurus tool did not run without a question: %.600s", out)
	}
	if _, err := os.Stat(marker); err == nil {
		t.Errorf("the shell command ran without a question: %.600s", out)
	}
	if !strings.Contains(string(out), "permission requested") {
		t.Errorf("OpenCode did not ask before the shell command: %.600s", out)
	}
	if system := model.systemText(); !strings.Contains(system, "Palinurus 상위 보안 및 업무 지침") {
		t.Errorf("the assistant instructions did not reach the model")
	}
}
