package adapter

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/m-kim77/palinurus/helper/session"
)

const (
	genericServerName  = "palinurus"
	sessionEnvFileName = "session-env.json"
)

// MCPConfigFormat selects how a CLI's global MCP config file registers a local
// stdio server.
type MCPConfigFormat string

const (
	// MCPFormatStandardJSON uses { "mcpServers": { "palinurus": { "command": ..., "args": ["mcp"], "disabled": false } } }.
	MCPFormatStandardJSON MCPConfigFormat = "mcpServers"

	// MCPFormatOpenCodeJSON uses { "mcp": { "palinurus": { "type": "local", "command": [helperPath, "mcp"], "enabled": true } } }.
	MCPFormatOpenCodeJSON MCPConfigFormat = "opencode"
)

// GenericProfile declaratively describes a CLI harness that connects to
// Palinurus via a secret-free global MCP entry (`palinurus-helper mcp`) plus
// the helper's private 0600 session-env.json ancestor-PID lookup.
type GenericProfile struct {
	ID               string
	Name             string
	Binary           string
	ConfigRelPath    string          // Path relative to $HOME; empty skips auto-registration.
	ConfigFormat     MCPConfigFormat // Defaults to MCPFormatStandardJSON when ConfigRelPath != "".
	ContinueArgs     []string        // Args used when resuming the latest session.
	ResumeArgsPrefix []string        // Args prepended before a specific session ID.
	ForwardEnv       []string        // Optional login-shell env vars to forward to the CLI.
}

// Built-in declarative profiles for CLIs that share the session-env.json path.
var (
	AgyProfile = GenericProfile{
		ID:               "agy",
		Name:             "Antigravity",
		Binary:           "agy",
		ConfigRelPath:    filepath.Join(".gemini", "config", "mcp_config.json"),
		ConfigFormat:     MCPFormatStandardJSON,
		ContinueArgs:     []string{"--continue"},
		ResumeArgsPrefix: []string{"--conversation"},
		ForwardEnv:       []string{"GEMINI_API_KEY", "GOOGLE_API_KEY"},
	}
	OpenCodeProfile = GenericProfile{
		ID:               "opencode",
		Name:             "OpenCode",
		Binary:           "opencode",
		ConfigRelPath:    filepath.Join(".config", "opencode", "opencode.json"),
		ConfigFormat:     MCPFormatOpenCodeJSON,
		ContinueArgs:     []string{"--continue"},
		ResumeArgsPrefix: []string{"--session"},
	}
	OmpProfile = GenericProfile{
		ID:            "omp",
		Name:          "omp",
		Binary:        "omp",
		ConfigRelPath: filepath.Join(".omp", "agent", "mcp.json"),
		ConfigFormat:  MCPFormatStandardJSON,
		ContinueArgs:  []string{"--continue"},
	}
)

// GenericProfiles returns all built-in declarative CLI profiles in display order.
func GenericProfiles() []GenericProfile {
	return []GenericProfile{AgyProfile, OpenCodeProfile, OmpProfile}
}

// GenericCLI implements session.Adapter for any CLI harness described by a
// GenericProfile. Secrets are never written into global config files, argv, or
// the CLI's environment: they live solely in a 0600 session-env.json file in
// the session's own folder (pal-s-<pid>-*/m), which `palinurus-helper mcp`
// finds through PALINURUS_SESSION_DIR. The shared helper root
// (palinurus-helper-<pid>-*, TempDir) is only the fallback, used when no
// private folder can be made.
type GenericCLI struct {
	session.PTYAdapter

	Profile GenericProfile

	// Optional overrides used in tests; zero values resolve from the host OS.
	BinaryPath string
	HelperPath string
	Home       string
	SearchDirs []string
	TempDir    string
	// AccountHome is an agy account's HOME: its .gemini is the real login
	// and settings folder. Binaries, git settings and the helper's own
	// search folders still come from the user's home (Home, or the OS).
	AccountHome string
	// HiddenHomes are the other accounts' whole folders a protected agy
	// session may neither read nor write (set from the start's account_folders).
	HiddenHomes []string
}

func (g GenericCLI) Capabilities() session.Capabilities {
	features := []string{"mcp"}
	if len(g.Profile.ContinueArgs) > 0 || len(g.Profile.ResumeArgsPrefix) > 0 {
		features = append(features, "resume")
	}
	return session.Capabilities{
		Tier:     "experimental",
		Modes:    g.modes(),
		Features: features,
	}
}

// modes lists the workspace modes this CLI may start in. Assistant mode is
// on only where decision 2-1's conditions were verified with the real CLI:
// OpenCode (session instructions and approvals, every agent asking before a
// shell command, checked again at each start). agy's instructions cannot be
// verified without a model call, so agy stays developer-only, as does omp.
func (g GenericCLI) modes() []string {
	if g.Profile.ID == OpenCodeProfile.ID {
		return []string{"developer", "assistant"}
	}
	return []string{"developer"}
}

func (g GenericCLI) Detect() (session.Detection, error) {
	dirs := g.knownDirs()
	return detectCLI(lookupBinary(g.Profile.Binary, g.BinaryPath, dirs), dirs, g.Profile.Name, parseGenericVersion)
}

func (g GenericCLI) ConfigureMcp(s *session.Session) (session.LaunchSpec, error) {
	return g.BuildLaunchSpec(g.paramsFromSession(s))
}

func (g GenericCLI) Start(s *session.Session) (session.LaunchSpec, error) { return g.ConfigureMcp(s) }

func (g GenericCLI) Resume(s *session.Session, sessionID string) (session.LaunchSpec, error) {
	params := g.paramsFromSession(s)
	trimmed := strings.TrimSpace(sessionID)
	if trimmed == "" {
		params.Continue = true
	} else {
		if err := validateResumeSessionID(trimmed); err != nil {
			return session.LaunchSpec{}, err
		}
		params.ResumeSessionID = trimmed
	}
	return g.BuildLaunchSpec(params)
}

func (g GenericCLI) paramsFromSession(s *session.Session) LaunchParams {
	var spec session.LaunchSpec
	params := LaunchParams{HelperPath: g.HelperPath}
	if s != nil {
		s.PrepareMCP(&spec)
		params.SessionEnvDir = s.Plan.MCPDir()
		params.Plan, params.WorkDir = s.Plan, s.Dir
		params.Effort = s.Effort
		params.Mode = s.Mode
	}
	params.MCPEnv = spec.MCPEnv
	return params
}

func (g GenericCLI) BuildLaunchSpec(params LaunchParams) (session.LaunchSpec, error) {
	if params.ResumeSessionID != "" {
		if err := validateResumeSessionID(params.ResumeSessionID); err != nil {
			return session.LaunchSpec{}, err
		}
	}
	cliPath, err := absoluteBinary(g.Profile.Name, g.BinaryPath, func() (string, error) {
		det, err := g.Detect()
		return det.Path, err
	})
	if err != nil {
		return session.LaunchSpec{}, err
	}
	forward := g.Profile.ForwardEnv
	wrapOpenCode := params.Plan != nil && g.Profile.ID == OpenCodeProfile.ID
	wrapAgy := params.Plan != nil && g.Profile.ID == AgyProfile.ID
	if wrapOpenCode {
		forward = slices.Concat(forward, openCodeEnvKeys)
	}
	cliEnv, _, err := cliEnvironmentWithKeys(cliPath, g.knownDirs(), g.Profile.Name, shellEnvironment(), forward)
	if err != nil {
		return session.LaunchSpec{}, err
	}
	helperPath, err := helperExecutable(g.HelperPath, params.HelperPath)
	if err != nil {
		return session.LaunchSpec{}, err
	}
	if exe := params.Plan.HelperExe(); (wrapOpenCode || wrapAgy) && exe != "" {
		// The profile re-opens the binary by its canonical path.
		helperPath = exe
	}
	env, err := cleanMCPEnv(params.MCPEnv)
	if err != nil {
		return session.LaunchSpec{}, err
	}

	if g.Profile.ConfigRelPath != "" {
		home, err := g.geminiHome()
		if err != nil {
			return session.LaunchSpec{}, err
		}
		format := g.Profile.ConfigFormat
		if format == "" {
			format = MCPFormatStandardJSON
		}
		if wrapAgy {
			// A protected agy runs in its own home, so the global config
			// file it reads is that home's; the user's is left alone.
			home = agySessionHome(params.Plan)
		}
		configPath := filepath.Join(home, g.Profile.ConfigRelPath)
		if g.Profile.ID == OpenCodeProfile.ID {
			// OpenCode reads its settings from its XDG folder, not always ~/.config.
			if dirs, err := g.openCodePaths(); err == nil {
				configPath = filepath.Join(dirs.config, filepath.Base(g.Profile.ConfigRelPath))
			}
		}
		if err := ensureGenericMCPConfig(configPath, format, helperPath, g.Profile.Name); err != nil {
			return session.LaunchSpec{}, err
		}
	}

	envDir := g.TempDir
	if params.SessionEnvDir != "" {
		envDir = params.SessionEnvDir
	}
	sessionEnvPath, err := writeSessionEnvFile(envDir, env)
	if err != nil {
		return session.LaunchSpec{}, err
	}

	var args []string
	switch {
	case params.ResumeSessionID != "" && len(g.Profile.ResumeArgsPrefix) > 0:
		args = append(slices.Clone(g.Profile.ResumeArgsPrefix), params.ResumeSessionID)
	case params.Continue && len(g.Profile.ContinueArgs) > 0:
		args = slices.Clone(g.Profile.ContinueArgs)
	}
	if g.Profile.ID == AgyProfile.ID {
		args = append(args, effortFlagArgs(AgyProfile.ID, params.Effort)...)
	}
	if wrapAgy {
		// agy's own sandbox cannot start inside a profile, so the whole
		// process runs under the session's Seatbelt profile (§5.3).
		wrapped, profile, err := g.agyLaunch(params.Plan, cliPath, args, env, params.WorkDir)
		if err != nil {
			_ = os.Remove(sessionEnvPath)
			return session.LaunchSpec{}, err
		}
		return session.LaunchSpec{
			Path:      sandboxExecPath,
			Args:      wrapped,
			Env:       append(cliEnv, agySessionEnv(params.Plan, g.userHomeOrEmpty())...),
			TempFiles: []string{sessionEnvPath, profile},
		}, nil
	}
	assistantOpenCode := g.Profile.ID == OpenCodeProfile.ID && params.Mode == "assistant"
	assistantBase, instructionsFile := "", ""
	if assistantOpenCode {
		// Top-level instructions and approvals go through the session's own
		// config, never the workspace.
		assistantBase, instructionsFile, err = g.openCodeAssistantBase(envDir)
		if err != nil {
			_ = os.Remove(sessionEnvPath)
			return session.LaunchSpec{}, err
		}
	}
	if wrapOpenCode {
		// OpenCode has no sandbox of its own: the whole process runs under
		// the session's Seatbelt profile (§5.4).
		config, _ := openCodeSessionConfig(envValue(g.openCodeEnv(), "OPENCODE_CONFIG_CONTENT"))
		wrapped, profile, err := g.openCodeLaunch(params.Plan, cliPath, args, env, params.WorkDir)
		if err != nil {
			_ = os.Remove(sessionEnvPath)
			return session.LaunchSpec{}, err
		}
		launchEnv := append(cliEnv, openCodeSessionEnv(params.Plan, config)...)
		if assistantOpenCode {
			// The agents are read under the same profile and settings
			// the session gets.
			launchEnv, err = settleOpenCodeAssistantEnv(assistantBase, instructionsFile, launchEnv,
				sandboxExecPath, []string{"-f", profile, cliPath}, openCodeStartDir(params.Plan, params.WorkDir))
			if err != nil {
				_ = os.Remove(sessionEnvPath)
				_ = os.Remove(profile)
				return session.LaunchSpec{}, err
			}
		}
		return session.LaunchSpec{
			Path:      sandboxExecPath,
			Args:      wrapped,
			Env:       launchEnv,
			TempFiles: []string{sessionEnvPath, profile},
		}, nil
	}
	if g.Profile.ID == OpenCodeProfile.ID {
		// Without --standalone, opencode attaches to the user's background
		// service, whose MCP servers start with the service's old environment
		// (no PALINURUS_SESSION_DIR, no session TMPDIR). Protected sessions
		// get the flag in openCodeLaunch, so it is never doubled.
		args = slices.Concat([]string{openCodeStandaloneFlag}, args)
	}
	launchEnv, tempFiles := cliEnv, []string{sessionEnvPath}
	if assistantOpenCode {
		tempFiles = append(tempFiles, instructionsFile)
		launchEnv, err = settleOpenCodeAssistantEnv(assistantBase, instructionsFile, cliEnv,
			cliPath, nil, params.WorkDir)
		if err != nil {
			for _, file := range tempFiles {
				_ = os.Remove(file)
			}
			return session.LaunchSpec{}, err
		}
	}
	return session.LaunchSpec{
		Path:      cliPath,
		Args:      args,
		Env:       launchEnv,
		TempFiles: tempFiles,
	}, nil
}

func (g GenericCLI) userHome() (string, error) {
	if g.Home != "" {
		return g.Home, nil
	}
	return os.UserHomeDir()
}

// geminiHome is the folder whose .gemini holds agy's login and settings: the
// account's HOME, else the user's home.
func (g GenericCLI) geminiHome() (string, error) {
	if g.AccountHome != "" {
		return g.AccountHome, nil
	}
	return g.userHome()
}

func (g GenericCLI) knownDirs() []string {
	if len(g.SearchDirs) > 0 {
		return g.SearchDirs
	}
	home, _ := g.userHome()
	return homeKnownDirs(home)
}

func errCLIConfigInvalid(name string) error {
	return session.NewUserError("cli_config_invalid",
		name+"'s MCP config file is not a valid JSON object. Fix or remove it, then start again.")
}

// ensureGenericMCPConfig guarantees a secret-free "palinurus" stdio entry in
// the CLI's global JSON config while preserving every other MCP server and any
// user-configured env block on palinurus for external CLI runs.
func ensureGenericMCPConfig(configPath string, format MCPConfigFormat, helperPath, cliName string) error {
	raw, err := os.ReadFile(configPath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}

	root := make(map[string]any)
	if len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, &root); err != nil || root == nil {
			return errCLIConfigInvalid(cliName)
		}
	}

	containerKey := "mcpServers"
	if format == MCPFormatOpenCodeJSON {
		containerKey = "mcp"
	}

	var servers map[string]any
	if existing, ok := root[containerKey]; ok && existing != nil {
		m, ok := existing.(map[string]any)
		if !ok {
			return errCLIConfigInvalid(cliName)
		}
		servers = m
	} else {
		servers = make(map[string]any)
		root[containerKey] = servers
	}

	entry := make(map[string]any)
	if existing, ok := servers[genericServerName]; ok && existing != nil {
		if m, ok := existing.(map[string]any); ok {
			if genericEntryMatches(m, format, helperPath) {
				return nil
			}
			for k, v := range m {
				entry[k] = v
			}
		}
	}

	switch format {
	case MCPFormatOpenCodeJSON:
		entry["type"] = "local"
		entry["command"] = []string{helperPath, "mcp"}
		entry["enabled"] = true
	default:
		entry["command"] = helperPath
		entry["args"] = []string{"mcp"}
		entry["disabled"] = false
	}
	servers[genericServerName] = entry

	out, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return err
	}
	out = append(out, '\n')

	dir := filepath.Dir(configPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".palinurus-mcp-cfg-*.json")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := func(cause error) error {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return cause
	}
	if err := tmp.Chmod(0o600); err != nil {
		return cleanup(err)
	}
	if _, err := tmp.Write(out); err != nil {
		return cleanup(err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, configPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func genericEntryMatches(entry map[string]any, format MCPConfigFormat, helperPath string) bool {
	if format == MCPFormatOpenCodeJSON {
		if typ, _ := entry["type"].(string); typ != "local" {
			return false
		}
		if enabled, ok := entry["enabled"].(bool); ok && !enabled {
			return false
		}
		rawCmd, ok := entry["command"].([]any)
		if !ok || len(rawCmd) != 2 {
			return false
		}
		c0, _ := rawCmd[0].(string)
		c1, _ := rawCmd[1].(string)
		return c0 == helperPath && c1 == "mcp"
	}
	cmd, _ := entry["command"].(string)
	if cmd != helperPath {
		return false
	}
	if disabled, ok := entry["disabled"].(bool); ok && disabled {
		return false
	}
	rawArgs, ok := entry["args"].([]any)
	if !ok || len(rawArgs) != 1 {
		return false
	}
	arg0, _ := rawArgs[0].(string)
	return arg0 == "mcp"
}

func writeSessionEnvFile(tempDir string, env map[string]string) (string, error) {
	if tempDir == "" {
		tempDir = os.TempDir()
	}
	if err := os.MkdirAll(tempDir, 0o700); err != nil {
		return "", err
	}
	raw, err := json.Marshal(env)
	if err != nil {
		return "", err
	}
	target := filepath.Join(tempDir, sessionEnvFileName)
	tmp, err := os.CreateTemp(tempDir, ".session-env-*.json")
	if err != nil {
		return "", err
	}
	tmpPath := tmp.Name()
	cleanup := func(cause error) (string, error) {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return "", cause
	}
	if err := tmp.Chmod(0o600); err != nil {
		return cleanup(err)
	}
	if _, err := tmp.Write(raw); err != nil {
		return cleanup(err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return "", err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
		return "", err
	}
	return target, nil
}

// parseGenericVersion extracts the first semver-like token (e.g. "1.5.32", "v0.3.1").
func parseGenericVersion(output string) string {
	for _, field := range strings.Fields(output) {
		trimmed := strings.TrimPrefix(field, "v")
		if len(trimmed) > 0 && trimmed[0] >= '0' && trimmed[0] <= '9' && strings.Contains(trimmed, ".") {
			return trimmed
		}
	}
	return ""
}
