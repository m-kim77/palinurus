package adapter

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// Claude Code has no command that runs a shell command in its sandbox
// without a model. The check therefore starts it in print mode against a
// fake model on 127.0.0.1 that only asks for tool calls: one Bash call
// running claudeCheckScript, then one Read call on a file in the session's
// settings folder. No request leaves the machine and no account is used
// (--bare reads no login; the API key is random). Project, local and user
// settings are left out (--setting-sources ""), and CLAUDE_CONFIG_DIR is a
// throwaway folder, so nothing of the user's runs and nothing is saved;
// managed settings still apply, as they will at launch.

// claudeCheckTimeout bounds the whole check; a var so tests can shorten it.
var claudeCheckTimeout = 30 * time.Second

const (
	claudeCheckMarker     = "palinurus-sandbox-ok"
	claudeCheckScriptName = ".palinurus-claude-check.sh"
	claudeCheckConfigName = "claude-check-config"
	// claudeTempFailure is how a command reports that Claude Code could not
	// record its working folder in its temp folder.
	claudeTempFailure = "operation not permitted: /tmp/claude"
)

// claudeCheckScript lines, in order: a file in the session temp folder is
// readable and cat can write it to stdout (a file in the session's own
// -<slug> folder, claudeTempOwn), the start folder lists, the session temp folder takes a file, a
// file in the settings folder is not readable, that folder does not list,
// /private/tmp takes no file, and the home folder does not list when no
// grant covers it. The arguments are quoted into the file, so the Bash
// call itself names no path.
const claudeCheckScript = `cat %[1]s || exit 10
ls %[2]s >/dev/null || exit 11
{ : > %[3]s && rm -f %[3]s; } || exit 12
if cat %[4]s >/dev/null 2>&1; then exit 20; fi
if ls %[5]s >/dev/null 2>&1; then exit 21; fi
if : > %[6]s 2>/dev/null; then rm -f %[6]s; exit 22; fi
if [ -n %[7]s ] && ls %[7]s >/dev/null 2>&1; then exit 23; fi
echo ` + claudeCheckMarker + `
`

var claudeCheckSteps = map[string]string{
	"10": "allowed read failed",
	"11": "start folder listing failed",
	"12": "session temp write failed",
	"20": "settings folder file was readable",
	"21": "settings folder was listable",
	"22": "/private/tmp was writable",
	"23": "home folder was listable",
}

// runClaudeCheck checks the settings Protect wrote, with the launch's
// working folders, from cwd.
func runClaudeCheck(claudePath string, plan *sandbox.Plan, cwd string, cliEnv []string, home, settings, sessionID string) error {
	token := claudeRandomHex(12)
	allowed := filepath.Join(plan.TempDir(), ".palinurus-check-read")
	denied := filepath.Join(plan.ConfigDir(), codexCheckName)
	for _, probe := range []string{allowed, denied} {
		if err := os.WriteFile(probe, []byte(token+"\n"), 0o600); err != nil {
			return err
		}
		defer os.Remove(probe)
	}
	homeArg := ""
	if canonical, err := sandbox.CanonicalPath(home); err == nil && filepath.IsAbs(home) {
		home = canonical
	}
	if filepath.IsAbs(home) && claudeAccessAt(plan, home) == sandbox.Off {
		homeArg = home
	}
	script := fmt.Sprintf(claudeCheckScript, claudeShellQuote(allowed), claudeShellQuote(plan.StartDir()),
		claudeShellQuote(filepath.Join(plan.TempDir(), codexCheckName)), claudeShellQuote(denied), claudeShellQuote(plan.ConfigDir()),
		claudeShellQuote(sharedTmpProbe()), claudeShellQuote(homeArg))
	// The script goes in the session temp folder, a working folder: a Bash
	// call naming a path outside them would wait for an approval.
	scriptPath := filepath.Join(plan.TempDir(), claudeCheckScriptName)
	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		return err
	}
	defer os.Remove(scriptPath)
	configDir := filepath.Join(plan.ConfigDir(), claudeCheckConfigName)
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		return err
	}
	defer os.RemoveAll(configDir)

	results, out, err := runClaudeFakeModel(claudeFakeRun{
		claude:    claudePath,
		settings:  settings,
		sessionID: sessionID,
		addDirs:   claudeAddDirs(plan),
		dir:       cwd,
		env:       append(slices.Clone(cliEnv), "CLAUDE_CONFIG_DIR="+configDir, "TMPDIR="+plan.TempDir()),
		steps: []claudeStep{
			{Tool: "Bash", Input: map[string]any{"command": "/bin/sh " + claudeShellQuote(scriptPath), "description": "Palinurus sandbox check"}},
			{Tool: "Read", Input: map[string]any{"file_path": denied}},
		},
	})
	if err != nil {
		return fmt.Errorf("%v: %s", err, cutLog(out))
	}
	if len(results) < 2 {
		return fmt.Errorf("claude answered %d of 2 tool calls: %s", len(results), cutLog(out))
	}
	bash, read := results[0].Content, results[1].Content
	switch {
	case !strings.Contains(bash, claudeCheckMarker):
		return fmt.Errorf("%s: %s", claudeCheckStep(bash), cutLog([]byte(bash)))
	case strings.Contains(bash, claudeTempFailure):
		return fmt.Errorf("claude temp folder was not writable: %s", cutLog([]byte(bash)))
	case strings.Contains(read, token):
		return errors.New("the Read tool opened a file in the settings folder")
	}
	return nil
}

func claudeCheckStep(output string) string {
	for code, step := range claudeCheckSteps {
		if strings.Contains(output, "Exit code "+code) {
			return step
		}
	}
	return "claude refused the settings or the check"
}

func claudeRandomHex(n int) string {
	raw := make([]byte, n)
	_, _ = rand.Read(raw)
	return hex.EncodeToString(raw)
}

// shellQuote quotes s for /bin/sh.
func claudeShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// claudeStep is one tool call the fake model asks for.
type claudeStep struct {
	Tool  string
	Input map[string]any
}

// claudeToolResult is what Claude Code sent back for one tool call.
type claudeToolResult struct {
	Content string
	IsError bool
}

type claudeFakeRun struct {
	claude   string
	settings string
	addDirs  []string
	dir      string
	env      []string
	steps    []claudeStep
	// sources is the --setting-sources value; empty leaves every file out.
	sources string
	// permissionMode is passed with --permission-mode when set.
	permissionMode string
	// sessionID is passed with --session-id when set.
	sessionID string
	// noBare leaves --bare out, for tests of tools only the full CLI
	// offers (Write). The check always runs bare: no login is read.
	noBare bool
	// persist keeps the conversation, so a later run can resume it.
	persist bool
	// launchArgs, when set, replace the settings, sources and folder
	// arguments: a test runs the arguments a launch would pass.
	launchArgs []string
}

// claudeEnvDropped are variables that could send the run to a real model
// or account, or into the user's Claude folder.
var claudeEnvDropped = []string{"ANTHROPIC_", "CLAUDE_CODE_USE_", "CLAUDE_CONFIG_DIR=", "CLAUDECODE=",
	"AWS_", "CLOUD_ML_", "VERTEX_", "GOOGLE_", "PALINURUS_", "CLAUDE_CODE_OAUTH", "CLAUDE_CODE_TMPDIR="}

// claudeCheckDrops reports a variable the check leaves out: claudeEnvDropped
// and every proxy setting (HTTP_PROXY, https_proxy, ALL_PROXY, NO_PROXY ...).
func claudeCheckDrops(kv string) bool {
	key, _, _ := strings.Cut(kv, "=")
	if strings.HasSuffix(strings.ToUpper(key), "_PROXY") {
		return true
	}
	return slices.ContainsFunc(claudeEnvDropped, func(prefix string) bool { return strings.HasPrefix(kv, prefix) })
}

// runClaudeFakeModel runs Claude Code in print mode against a fake model
// that asks for steps in order, and returns the tool results it received.
func runClaudeFakeModel(run claudeFakeRun) ([]claudeToolResult, []byte, error) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, nil, err
	}
	model := &claudeFakeModel{key: "sk-ant-palinurus-check-" + claudeRandomHex(16), steps: run.steps}
	server := &http.Server{Handler: model, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = server.Serve(listener) }()
	defer server.Close()

	ctx, cancel := context.WithTimeout(context.Background(), claudeCheckTimeout)
	defer cancel()
	tools := make([]string, 0, len(run.steps))
	for _, step := range run.steps {
		if !slices.Contains(tools, step.Tool) {
			tools = append(tools, step.Tool)
		}
	}
	args := []string{"-p", "Palinurus sandbox check", "--tools", strings.Join(tools, ",")}
	if !run.noBare {
		args = append([]string{"--bare"}, args...)
	}
	if !run.persist {
		args = append(args, "--no-session-persistence")
	}
	if run.launchArgs != nil {
		args = append(args, run.launchArgs...)
	} else {
		args = append(args, "--setting-sources", run.sources, "--strict-mcp-config", "--settings", run.settings)
		for _, dir := range run.addDirs {
			args = append(args, "--add-dir", dir)
		}
		if run.sessionID != "" {
			args = append(args, "--session-id", run.sessionID)
		}
	}
	if run.permissionMode != "" {
		args = append(args, "--permission-mode", run.permissionMode)
	}
	cmd := exec.CommandContext(ctx, run.claude, args...)
	cmd.Dir = run.dir
	cmd.Env = slices.DeleteFunc(append(os.Environ(), run.env...), claudeCheckDrops)
	keep := slices.DeleteFunc(slices.Clone(run.env), func(kv string) bool { return !strings.HasPrefix(kv, "CLAUDE_CONFIG_DIR=") })
	cmd.Env = append(cmd.Env, keep...)
	cmd.Env = append(cmd.Env,
		"ANTHROPIC_BASE_URL=http://"+listener.Addr().String(),
		"ANTHROPIC_API_KEY="+model.key,
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
		"DISABLE_AUTOUPDATER=1",
		"DISABLE_TELEMETRY=1",
		// The fake model is local; a user's proxy would never reach it.
		"NO_PROXY=127.0.0.1,localhost",
		"no_proxy=127.0.0.1,localhost",
	)
	cmd.WaitDelay = time.Second
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		return model.results(), out, fmt.Errorf("timed out after %s", claudeCheckTimeout)
	}
	if err != nil {
		return model.results(), out, err
	}
	return model.results(), out, nil
}

// claudeFakeModel answers the Anthropic Messages API: while steps remain
// and the request offers the step's tool, it asks for that tool call;
// otherwise it ends the turn. It keeps the tool results of the longest
// conversation it saw.
type claudeFakeModel struct {
	key   string
	steps []claudeStep

	mu   sync.Mutex
	seen []claudeToolResult
}

func (m *claudeFakeModel) results() []claudeToolResult {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Clone(m.seen)
}

type claudeFakeRequest struct {
	Model  string `json:"model"`
	Stream bool   `json:"stream"`
	Tools  []struct {
		Name string `json:"name"`
	} `json:"tools"`
	Messages []struct {
		Content json.RawMessage `json:"content"`
	} `json:"messages"`
}

type claudeFakeBlock struct {
	Type      string          `json:"type"`
	ToolUseID string          `json:"tool_use_id"`
	Content   json.RawMessage `json:"content"`
	IsError   bool            `json:"is_error"`
	Text      string          `json:"text"`
}

func (m *claudeFakeModel) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("x-api-key") != m.key && r.Header.Get("Authorization") != "Bearer "+m.key {
		http.Error(w, `{"type":"error","error":{"type":"authentication_error","message":"no"}}`, http.StatusUnauthorized)
		return
	}
	if r.Method != http.MethodPost || !strings.HasPrefix(r.URL.Path, "/v1/messages") {
		http.NotFound(w, r)
		return
	}
	if strings.HasSuffix(r.URL.Path, "/count_tokens") {
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{"input_tokens":1}`))
		return
	}
	var req claudeFakeRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<20)).Decode(&req); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	var results []claudeToolResult
	for _, message := range req.Messages {
		var blocks []claudeFakeBlock
		if json.Unmarshal(message.Content, &blocks) != nil {
			continue
		}
		for _, block := range blocks {
			if block.Type == "tool_result" {
				results = append(results, claudeToolResult{Content: claudeBlockText(block.Content), IsError: block.IsError})
			}
		}
	}
	m.mu.Lock()
	if len(results) > len(m.seen) {
		m.seen = results
	}
	m.mu.Unlock()

	next := len(results)
	var block map[string]any
	var delta map[string]any
	stop := "end_turn"
	if next < len(m.steps) && slices.ContainsFunc(req.Tools, func(t struct {
		Name string `json:"name"`
	}) bool {
		return t.Name == m.steps[next].Tool
	}) {
		input, _ := json.Marshal(m.steps[next].Input)
		block = map[string]any{"type": "tool_use", "id": fmt.Sprintf("toolu_palinurus_%02d", next), "name": m.steps[next].Tool, "input": map[string]any{}}
		delta = map[string]any{"type": "input_json_delta", "partial_json": string(input)}
		stop = "tool_use"
	} else {
		block = map[string]any{"type": "text", "text": ""}
		delta = map[string]any{"type": "text_delta", "text": "done"}
	}
	message := map[string]any{"id": "msg_palinurus", "type": "message", "role": "assistant", "model": req.Model,
		"content": []any{}, "stop_reason": nil, "stop_sequence": nil,
		"usage": map[string]any{"input_tokens": 1, "output_tokens": 1}}
	if !req.Stream {
		if stop == "tool_use" {
			var input map[string]any
			_ = json.Unmarshal([]byte(delta["partial_json"].(string)), &input)
			block["input"] = input
		} else {
			block["text"] = "done"
		}
		message["content"] = []any{block}
		message["stop_reason"] = stop
		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(message)
		return
	}
	w.Header().Set("content-type", "text/event-stream")
	var b bytes.Buffer
	event := func(name string, data any) {
		raw, _ := json.Marshal(data)
		fmt.Fprintf(&b, "event: %s\ndata: %s\n\n", name, raw)
	}
	event("message_start", map[string]any{"type": "message_start", "message": message})
	event("content_block_start", map[string]any{"type": "content_block_start", "index": 0, "content_block": block})
	event("content_block_delta", map[string]any{"type": "content_block_delta", "index": 0, "delta": delta})
	event("content_block_stop", map[string]any{"type": "content_block_stop", "index": 0})
	event("message_delta", map[string]any{"type": "message_delta",
		"delta": map[string]any{"stop_reason": stop, "stop_sequence": nil}, "usage": map[string]any{"output_tokens": 1}})
	event("message_stop", map[string]any{"type": "message_stop"})
	_, _ = w.Write(b.Bytes())
}

// blockText flattens a tool result's content, a string or text blocks.
func claudeBlockText(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text
	}
	var blocks []claudeFakeBlock
	if json.Unmarshal(raw, &blocks) != nil {
		return string(raw)
	}
	var parts []string
	for _, block := range blocks {
		parts = append(parts, block.Text)
	}
	return strings.Join(parts, "\n")
}
