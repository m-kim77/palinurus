package adapter

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/m-kim77/palinurus/helper/session"
)

const (
	ClaudeID   = "claude"
	ClaudeName = "Claude Code"

	// DefaultToolTimeoutMs sets mcpServers.palinurus.timeout to 15 minutes so
	// Claude Code does not abort 10-minute human approval/input waits (#36).
	DefaultToolTimeoutMs = 900_000

	detectTimeout = 3 * time.Second
)

// LaunchParams carries the runtime inputs required to build Claude Code's
// LaunchSpec without exposing Palinurus secrets to the CLI environment or argv.
type LaunchParams struct {
	Mode            string
	HelperPath      string
	MCP             session.MCPConfig
	Continue        bool
	ResumeSessionID string
}

// Claude implements session.Adapter and session.MCPConfigurable for Claude Code.
type Claude struct {
	session.PTYAdapter

	// Optional overrides used in tests; zero values resolve from the host OS.
	BinaryPath string
	HelperPath string
	Home       string
	SearchDirs []string
	TempDir    string

	mcp session.MCPConfig
}

func (c Claude) WithMCP(cfg session.MCPConfig) session.Adapter {
	c.mcp = cfg
	return c
}

func (Claude) Capabilities() session.Capabilities {
	return session.Capabilities{
		Tier:     "full",
		Modes:    []string{"assistant", "developer"},
		Features: []string{"mcp", "resume", "system_prompt", "permissions", "hooks"},
	}
}

func (c Claude) Detect() (session.Detection, error) {
	path := c.findBinary()
	if path == "" {
		return session.Detection{}, nil
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return session.Detection{}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), detectTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, abs, "--version").Output()
	version := parseClaudeVersion(string(out))
	if err != nil && version == "" {
		return session.Detection{}, nil
	}
	return session.Detection{
		Installed: true,
		Path:      abs,
		Version:   version,
	}, nil
}

func (c Claude) ConfigureMcp(s *session.Session) (session.LaunchSpec, error) {
	return c.BuildLaunchSpec(c.paramsFromSession(s))
}

func (c Claude) Start(s *session.Session) (session.LaunchSpec, error) {
	return c.ConfigureMcp(s)
}

func (c Claude) Resume(s *session.Session, sessionID string) (session.LaunchSpec, error) {
	params := c.paramsFromSession(s)
	trimmed := strings.TrimSpace(sessionID)
	if trimmed == "" {
		params.Continue = true
	} else {
		if err := validateResumeSessionID(trimmed); err != nil {
			return session.LaunchSpec{}, err
		}
		params.ResumeSessionID = trimmed
	}
	return c.BuildLaunchSpec(params)
}

func (c Claude) paramsFromSession(s *session.Session) LaunchParams {
	mcp := c.mcp
	if s != nil {
		if mcp.WorkspaceID == "" {
			mcp.WorkspaceID = s.WorkspaceID
		}
		if mcp.SessionID == "" {
			mcp.SessionID = s.ID
		}
		if mcp.TaskID == "" {
			mcp.TaskID = s.TaskID
		}
	}
	mode := "developer"
	if s != nil && s.Mode != "" {
		mode = s.Mode
	}
	return LaunchParams{
		Mode:       mode,
		HelperPath: c.HelperPath,
		MCP:        mcp,
	}
}

type claudeMCPFile struct {
	MCPServers map[string]claudeMCPServer `json:"mcpServers"`
}

type claudeMCPServer struct {
	Type    string            `json:"type"`
	Command string            `json:"command"`
	Args    []string          `json:"args"`
	Timeout int               `json:"timeout"`
	Env     map[string]string `json:"env"`
}

func (c Claude) BuildLaunchSpec(params LaunchParams) (session.LaunchSpec, error) {
	if params.ResumeSessionID != "" {
		if err := validateResumeSessionID(params.ResumeSessionID); err != nil {
			return session.LaunchSpec{}, err
		}
	}

	claudePath, err := c.resolveBinaryPath()
	if err != nil {
		return session.LaunchSpec{}, err
	}
	helperPath, err := c.resolveHelperPath(params.HelperPath)
	if err != nil {
		return session.LaunchSpec{}, err
	}

	token := strings.TrimSpace(params.MCP.Token)
	if token == "" {
		return session.LaunchSpec{}, errors.New("palinurus MCP token is required")
	}
	if params.MCP.Port < 1 || params.MCP.Port > 65535 {
		return session.LaunchSpec{}, errors.New("palinurus MCP port must be between 1 and 65535")
	}

	serverEnv := map[string]string{
		"PALINURUS_TOKEN": token,
		"PALINURUS_PORT":  strconv.Itoa(params.MCP.Port),
	}
	if params.MCP.WorkspaceID != "" {
		serverEnv["PALINURUS_WORKSPACE_ID"] = params.MCP.WorkspaceID
	}
	if params.MCP.SessionID != "" {
		serverEnv["PALINURUS_SESSION_ID"] = params.MCP.SessionID
	}
	if params.MCP.ControlSocket != "" {
		serverEnv["PALINURUS_CTL"] = params.MCP.ControlSocket
	}
	if params.MCP.ControlSecret != "" {
		serverEnv["PALINURUS_CTL_SECRET"] = params.MCP.ControlSecret
	}
	if params.MCP.TaskID != "" {
		serverEnv["PALINURUS_TASK"] = params.MCP.TaskID
	}

	mcpJSON, err := json.MarshalIndent(claudeMCPFile{
		MCPServers: map[string]claudeMCPServer{
			"palinurus": {
				Type:    "stdio",
				Command: helperPath,
				Args:    []string{"mcp"},
				Timeout: DefaultToolTimeoutMs,
				Env:     serverEnv,
			},
		},
	}, "", "  ")
	if err != nil {
		return session.LaunchSpec{}, err
	}
	mcpJSON = append(mcpJSON, '\n')

	mcpPath, err := writePrivateTempFile(c.TempDir, "palinurus-claude-mcp-*.json", mcpJSON)
	if err != nil {
		return session.LaunchSpec{}, err
	}
	promptPath, err := writePrivateTempFile(c.TempDir, "palinurus-claude-prompt-*.md", []byte(SystemPrompt(params.Mode)))
	if err != nil {
		_ = os.Remove(mcpPath)
		return session.LaunchSpec{}, err
	}

	args := []string{
		"--mcp-config", mcpPath,
		"--append-system-prompt-file", promptPath,
	}
	if params.ResumeSessionID != "" {
		args = append(args, "--resume", params.ResumeSessionID)
	} else if params.Continue {
		args = append(args, "--continue")
	}

	return session.LaunchSpec{
		Path:      claudePath,
		Args:      args,
		TempFiles: []string{mcpPath, promptPath},
	}, nil
}

func (c Claude) resolveBinaryPath() (string, error) {
	if c.BinaryPath != "" {
		if !filepath.IsAbs(c.BinaryPath) {
			return "", errors.New("claude binary path must be absolute")
		}
		if !isExecutableFile(c.BinaryPath) {
			return "", errors.New("claude binary is not executable")
		}
		return c.BinaryPath, nil
	}
	det, err := c.Detect()
	if err != nil {
		return "", err
	}
	if !det.Installed || det.Path == "" {
		return "", errors.New("claude CLI is not installed")
	}
	return det.Path, nil
}

func (c Claude) resolveHelperPath(override string) (string, error) {
	helperPath := override
	if helperPath == "" {
		helperPath = c.HelperPath
	}
	if helperPath == "" {
		exe, err := os.Executable()
		if err != nil {
			return "", err
		}
		helperPath = exe
	}
	if !filepath.IsAbs(helperPath) {
		return "", errors.New("helper executable path must be absolute")
	}
	return helperPath, nil
}

func (c Claude) findBinary() string {
	if c.BinaryPath != "" {
		if isExecutableFile(c.BinaryPath) {
			return c.BinaryPath
		}
		return ""
	}
	if found, err := exec.LookPath("claude"); err == nil && isExecutableFile(found) {
		return found
	}
	for _, dir := range c.knownDirs() {
		candidate := filepath.Join(dir, "claude")
		if isExecutableFile(candidate) {
			return candidate
		}
	}
	return ""
}

func (c Claude) knownDirs() []string {
	if len(c.SearchDirs) > 0 {
		return c.SearchDirs
	}
	home := c.Home
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	var dirs []string
	if home != "" {
		dirs = append(dirs,
			filepath.Join(home, ".local", "bin"),
			filepath.Join(home, ".claude", "local"),
			filepath.Join(home, ".claude", "local", "node_modules", ".bin"),
		)
	}
	dirs = append(dirs,
		"/opt/homebrew/bin",
		"/usr/local/bin",
	)
	if home != "" {
		dirs = append(dirs,
			filepath.Join(home, ".npm-global", "bin"),
			filepath.Join(home, ".bun", "bin"),
			filepath.Join(home, ".volta", "bin"),
			filepath.Join(home, ".asdf", "shims"),
			filepath.Join(home, ".mise", "shims"),
		)
	}
	return dirs
}

func isExecutableFile(path string) bool {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return false
	}
	return info.Mode()&0111 != 0
}

func parseClaudeVersion(raw string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(raw), "\n")
	line = strings.TrimSpace(line)
	if line == "" {
		return ""
	}
	// Output format: "2.1.346 (Claude Code)" or "claude 2.1.346".
	fields := strings.Fields(line)
	for _, f := range fields {
		if len(f) > 0 && unicode.IsDigit(rune(f[0])) {
			return f
		}
	}
	return line
}

func validateResumeSessionID(id string) error {
	if id == "" || strings.HasPrefix(id, "-") {
		return errors.New("invalid resume session ID")
	}
	for _, r := range id {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return errors.New("invalid resume session ID")
		}
	}
	return nil
}

func writePrivateTempFile(dir, pattern string, content []byte) (string, error) {
	file, err := os.CreateTemp(dir, pattern)
	if err != nil {
		return "", err
	}
	name := file.Name()
	cleanup := func(cause error) (string, error) {
		_ = file.Close()
		_ = os.Remove(name)
		return "", cause
	}
	if err := file.Chmod(0600); err != nil {
		return cleanup(err)
	}
	if _, err := file.Write(content); err != nil {
		return cleanup(err)
	}
	if err := file.Sync(); err != nil {
		return cleanup(err)
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(name)
		return "", err
	}
	return name, nil
}
