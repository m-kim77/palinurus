package adapter

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"unicode"

	"github.com/google/uuid"
	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/session"
)

const (
	ClaudeID   = "claude"
	ClaudeName = "Claude Code"

	// DefaultToolTimeoutMs sets mcpServers.palinurus.timeout to 15 minutes so
	// Claude Code does not abort 10-minute human approval/input waits (#36).
	DefaultToolTimeoutMs = 900_000

	// mcpAutoBackgroundEnv is the Claude Code variable that moves MCP tool
	// calls running longer than 2 minutes to the background. Approval waits
	// can last 10 minutes, so the CLI gets 0 (disabled) unless the user set it.
	// It is not a secret, so it belongs in the CLI env, not the MCP env block.
	mcpAutoBackgroundEnv = "CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS"
)

// LaunchParams carries the runtime inputs required to build Claude Code's
// LaunchSpec without exposing Palinurus secrets to the CLI environment or argv.
type LaunchParams struct {
	Mode            string
	HelperPath      string
	MCPEnv          map[string]string
	Continue        bool
	ResumeSessionID string
	// SessionEnvDir is a protected session's own MCP folder. When set,
	// session-env.json goes there instead of the helper temp root.
	SessionEnvDir string
	// Plan is the session's folder protection; nil keeps today's launch.
	// Files the CLI itself reads at launch, before any sandbox applies, go
	// to its ConfigDir, which the CLI's sandbox never opens.
	Plan *sandbox.Plan
	// WorkDir is the folder the CLI starts in.
	WorkDir string
	// Effort is the thinking depth (--effort); empty keeps the CLI's own.
	Effort string
}

// Claude implements session.Adapter for Claude Code.
type Claude struct {
	session.PTYAdapter

	// Optional overrides used in tests; zero values resolve from the host OS.
	BinaryPath string
	HelperPath string
	Home       string
	SearchDirs []string
	TempDir    string
	// ConfigDir is an account's CLAUDE_CONFIG_DIR; empty means the helper's
	// own environment or ~/.claude.
	ConfigDir string
}

// configDirOrDefault is the Claude folder this adapter reads: the account's
// when set.
func (c Claude) configDirOrDefault() string {
	return c.claudeConfigDir()
}

func (Claude) Capabilities() session.Capabilities {
	return session.Capabilities{
		Tier:     "full",
		Modes:    []string{"assistant", "developer"},
		Features: []string{"mcp", "resume", "system_prompt", "permissions", "hooks"},
	}
}

func (c Claude) Detect() (session.Detection, error) {
	dirs := c.knownDirs()
	return detectCLI(lookupBinary("claude", c.BinaryPath, dirs), dirs, ClaudeName, parseClaudeVersion)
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
	mode := "developer"
	var spec session.LaunchSpec
	if s != nil {
		if s.Mode != "" {
			mode = s.Mode
		}
		s.PrepareMCP(&spec)
		return LaunchParams{Mode: mode, HelperPath: c.HelperPath, MCPEnv: spec.MCPEnv, Plan: s.Plan, WorkDir: s.Dir, Effort: s.Effort}
	}
	return LaunchParams{Mode: mode, HelperPath: c.HelperPath, MCPEnv: spec.MCPEnv}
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
	cliEnv, searchPath, err := cliEnvironment(claudePath, c.knownDirs(), ClaudeName, shellEnvironment())
	if err != nil {
		return session.LaunchSpec{}, err
	}

	helperPath, err := c.resolveHelperPath(params.HelperPath)
	if err != nil {
		return session.LaunchSpec{}, err
	}
	var transcript session.Transcript
	var protectedArgs []string
	if params.Plan != nil {
		// The settings Protect checked; the settings folder is never opened
		// to the CLI, so it cannot change its own rules.
		resume := params.ResumeSessionID
		if resume == "" && params.Continue {
			// The newest conversation started in this very folder, or a
			// new one: --continue could pick another folder's (shared slug).
			if cwd, err := claudeStartDir(params.Plan, params.WorkDir); err == nil {
				resume = claudeLatestConversation(c.configDirOrDefault(), cwd)
			}
		}
		launch, err := claudeProtectedLaunch(params.Plan, params.Mode, resume)
		if err != nil {
			return session.LaunchSpec{}, err
		}
		if cwd, err := claudeStartDir(params.Plan, params.WorkDir); err == nil {
			transcript = claudeTranscript(c.configDirOrDefault(), cwd, launch.args[len(launch.args)-1])
		}
		protectedArgs = append([]string{"--settings", launch.settings, "--strict-mcp-config"}, launch.args...)
		if params.Mode != "assistant" && helpOffers(claudePath, "--setting-sources", cliEnv, searchPath) {
			// Project and local settings in a granted folder could add
			// hooks or folders; an assistant folder's are the guard the
			// workspace template checked before start.
			protectedArgs = append(protectedArgs, "--setting-sources", "user")
		}
		for _, dir := range claudeAddDirs(params.Plan) {
			protectedArgs = append(protectedArgs, "--add-dir", dir)
		}
	}

	serverEnv, err := cleanMCPEnv(params.MCPEnv)
	if err != nil {
		return session.LaunchSpec{}, err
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

	// Claude Code reads both files as launch arguments, before its sandbox
	// applies, so a protected session keeps them in its settings folder.
	fileDir := c.TempDir
	if dir := params.Plan.ConfigDir(); dir != "" {
		fileDir = dir
	}
	mcpPath, err := writePrivateTempFile(fileDir, "palinurus-claude-mcp-*.json", mcpJSON)
	if err != nil {
		return session.LaunchSpec{}, err
	}
	promptPath, err := writePrivateTempFile(fileDir, "palinurus-claude-prompt-*.md", []byte(SystemPrompt(params.Mode)))
	if err != nil {
		_ = os.Remove(mcpPath)
		return session.LaunchSpec{}, err
	}

	args := []string{
		"--mcp-config", mcpPath,
		"--append-system-prompt-file", promptPath,
	}
	args = append(args, protectedArgs...)
	args = append(args, effortFlagArgs(ClaudeID, params.Effort)...)
	// Claude Code 2.1 can start in auto mode, where a classifier approves tools
	// that no rule names. The assistant start check requires the default mode.
	if params.Mode == "assistant" {
		args = append(args, "--permission-mode", "default")
	}
	switch {
	case params.Plan != nil:
		// claudeProtectedLaunch already chose the session arguments.
	case params.ResumeSessionID != "":
		args = append(args, "--resume", params.ResumeSessionID)
	case params.Continue:
		args = append(args, "--continue")
	case filepath.IsAbs(params.WorkDir):
		// Bind a fresh interactive launch to one transcript even in the classic UI.
		// Never infer an existing --continue thread from other projects or accounts.
		id := uuid.NewString()
		args = append(args, "--session-id", id)
		cwd := params.WorkDir
		if real, err := filepath.EvalSymlinks(cwd); err == nil {
			cwd = real
		}
		transcript = claudeTranscript(c.configDirOrDefault(), cwd, id)
	}

	if _, userSet := os.LookupEnv(mcpAutoBackgroundEnv); !userSet {
		cliEnv = append(cliEnv, mcpAutoBackgroundEnv+"=0")
	}

	return session.LaunchSpec{
		Transcript: transcript,
		Path:       claudePath,
		Args:       args,
		Env:        cliEnv,
		TempFiles:  []string{mcpPath, promptPath},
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
		return "", errCLINotInstalled(ClaudeName)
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

func (c Claude) knownDirs() []string {
	if len(c.SearchDirs) > 0 {
		return c.SearchDirs
	}
	home := c.Home
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	if home == "" {
		return homeKnownDirs(home)
	}
	return homeKnownDirs(home, filepath.Join(home, ".claude", "local"),
		filepath.Join(home, ".claude", "local", "node_modules", ".bin"))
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
