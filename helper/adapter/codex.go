package adapter

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode"

	"github.com/m-kim77/palinurus/helper/session"
)

const (
	CodexID   = "codex"
	CodexName = "Codex"

	codexToolTimeoutSec = DefaultToolTimeoutMs / 1000
	codexConfigName     = "config.toml"
	codexNoDaemonFlag   = "--no-daemon"
)

// codexPrivateEntries are CODEX_HOME entries the session home must not link:
// Codex 0.177+ keeps its shared app-server daemon's sockets and locks there,
// refuses a linked folder, and a link would also join the user's own daemon,
// which has no palinurus server. Codex creates them fresh in the session home.
var codexPrivateEntries = []string{"app-server-daemon", "app-server-control"}

// Codex implements session.Adapter for the experimental Codex CLI.
//
// Codex only takes MCP env values through config.toml or through -c, and -c
// values show up in `ps`. So the adapter points CODEX_HOME at a private
// temporary folder: a copy of the user's config.toml plus a palinurus table,
// with every other entry linked back to the real folder (login, history).
// The user's own files are never written.
type Codex struct {
	session.PTYAdapter

	// Optional overrides used in tests; zero values resolve from the host OS.
	BinaryPath string
	HelperPath string
	Home       string
	CodexHome  string
	SearchDirs []string
	TempDir    string
}

// Capabilities: assistant is offered because the six conditions of decision
// 2-1 hold (profile sandbox, write-denied protected files, session
// developer_instructions, never-ask approvals with Palinurus's own confirm
// card, no hooks in the workspace, Verify per CLI).
func (Codex) Capabilities() session.Capabilities {
	return session.Capabilities{
		Tier:     "experimental",
		Modes:    []string{"developer", "assistant"},
		Features: []string{"mcp", "resume"},
	}
}

func (c Codex) Detect() (session.Detection, error) {
	dirs := c.knownDirs()
	return detectCLI(lookupBinary("codex", c.BinaryPath, dirs), dirs, CodexName, parseCodexVersion)
}

func (c Codex) ConfigureMcp(s *session.Session) (session.LaunchSpec, error) {
	return c.BuildLaunchSpec(c.paramsFromSession(s))
}

func (c Codex) Start(s *session.Session) (session.LaunchSpec, error) { return c.ConfigureMcp(s) }

func (c Codex) Resume(s *session.Session, sessionID string) (session.LaunchSpec, error) {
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

func (c Codex) paramsFromSession(s *session.Session) LaunchParams {
	var spec session.LaunchSpec
	if s != nil {
		s.PrepareMCP(&spec)
		return LaunchParams{Mode: s.Mode, HelperPath: c.HelperPath, MCPEnv: spec.MCPEnv, Plan: s.Plan, WorkDir: s.Dir, Effort: s.Effort}
	}
	return LaunchParams{HelperPath: c.HelperPath, MCPEnv: spec.MCPEnv}
}

// errCodexResumeProtected refuses to continue an older thread in a protected
// session: its saved sandbox and approval settings could come back.
var errCodexResumeProtected = session.NewUserError("codex_resume_protected",
	"폴더 보호가 적용된 세션에서는 이전 Codex 대화를 이어 갈 수 없습니다. "+
		"이전 대화에 저장된 권한 설정이 되살아날 수 있기 때문입니다. 새 대화로 시작해 주세요.")

func (c Codex) BuildLaunchSpec(params LaunchParams) (session.LaunchSpec, error) {
	if params.Plan != nil && (params.Continue || params.ResumeSessionID != "") {
		return session.LaunchSpec{}, errCodexResumeProtected
	}
	if params.ResumeSessionID != "" {
		if err := validateResumeSessionID(params.ResumeSessionID); err != nil {
			return session.LaunchSpec{}, err
		}
	}
	codexPath, err := absoluteBinary(CodexName, c.BinaryPath, func() (string, error) {
		det, err := c.Detect()
		return det.Path, err
	})
	if err != nil {
		return session.LaunchSpec{}, err
	}
	cliEnv, searchPath, err := cliEnvironment(codexPath, c.knownDirs(), CodexName, shellEnvironment())
	if err != nil {
		return session.LaunchSpec{}, err
	}

	helperPath, err := helperExecutable(c.HelperPath, params.HelperPath)
	if err != nil {
		return session.LaunchSpec{}, err
	}
	if exe := params.Plan.HelperExe(); exe != "" {
		// The profile re-opens the binary by its canonical path.
		helperPath = exe
	}
	env, err := cleanMCPEnv(params.MCPEnv)
	if err != nil {
		return session.LaunchSpec{}, err
	}

	realHome, err := c.realCodexHome()
	if err != nil {
		return session.LaunchSpec{}, err
	}
	// The assistant's top-level instructions go into the session's own
	// config.toml, never into the workspace.
	instructions := ""
	if params.Mode == "assistant" {
		instructions = SystemPrompt("assistant")
	}
	var tempHome string
	if params.Plan != nil {
		// The home and config Protect checked; the settings folder is never
		// opened to the CLI, so it cannot change its own rules.
		tempHome, err = codexLaunchHome(params.Plan, realHome, codexServerTable(helperPath, env), params.WorkDir, instructions)
	} else {
		tempHome, err = buildCodexHome(c.TempDir, realHome, codexServerTable(helperPath, env), instructions)
	}
	if err != nil {
		return session.LaunchSpec{}, err
	}

	// Root options go before the resume subcommand.
	args := codexEffortArgs(params.Effort)
	switch {
	case params.ResumeSessionID != "":
		args = append(args, "resume", params.ResumeSessionID)
	case params.Continue:
		args = append(args, "resume", "--last")
	}
	// Codex 0.177+ otherwise starts a shared app-server daemon from the session's
	// CODEX_HOME that outlives the session and the deleted temporary folder.
	if helpOffers(codexPath, codexNoDaemonFlag, cliEnv, searchPath) {
		args = append(args, codexNoDaemonFlag)
	}
	var transcript session.Transcript
	if params.Plan != nil && params.Plan.ConfigDir() != "" {
		transcript = codexTranscript(filepath.Join(params.Plan.ConfigDir(), codexSessionHomeName))
	}
	return session.LaunchSpec{
		Transcript: transcript,
		Path:       codexPath,
		Args:       args,
		Env:        append([]string{"CODEX_HOME=" + tempHome}, cliEnv...),
		TempFiles:  []string{tempHome},
	}, nil
}

func (c Codex) realCodexHome() (string, error) {
	if c.CodexHome != "" {
		return c.CodexHome, nil
	}
	if env, inherited := os.LookupEnv("CODEX_HOME"); inherited {
		if env != "" {
			return env, nil
		}
	} else if env := shellEnvironment()["CODEX_HOME"]; env != "" {
		return env, nil
	}
	home := c.Home
	if home == "" {
		var err error
		if home, err = os.UserHomeDir(); err != nil {
			return "", err
		}
	}
	return filepath.Join(home, ".codex"), nil
}

func (c Codex) knownDirs() []string {
	if len(c.SearchDirs) > 0 {
		return c.SearchDirs
	}
	home := c.Home
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	return homeKnownDirs(home)
}

// buildCodexHome creates a private CODEX_HOME whose config.toml is the user's
// config (minus any palinurus server of its own) followed by the session's
// palinurus table, and links the rest of realHome except the daemon state.
func buildCodexHome(tempRoot, realHome, serverTable, instructions string) (string, error) {
	return writeCodexHome(tempRoot, realHome, func(user []byte) ([]byte, error) {
		config := slices.Concat(user, []byte(serverTable))
		if instructions == "" {
			return config, nil
		}
		withInstructions, err := withDeveloperInstructions(string(config), instructions)
		return []byte(withInstructions), err
	})
}

// readCodexUserConfig returns the user's config.toml without a palinurus
// server of its own; a missing file is empty.
func readCodexUserConfig(realHome string) ([]byte, error) {
	userConfig, err := os.ReadFile(filepath.Join(realHome, codexConfigName))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	return withoutPalinurusServer(userConfig)
}

// writeCodexHome makes a private CODEX_HOME in tempRoot whose config.toml is
// compose(the user's config without a palinurus server), and links the rest
// of realHome except the daemon state.
func writeCodexHome(tempRoot, realHome string, compose func([]byte) ([]byte, error)) (string, error) {
	userConfig, err := readCodexUserConfig(realHome)
	if err != nil {
		return "", err
	}
	config, err := compose(userConfig)
	if err != nil {
		return "", err
	}
	entries, err := os.ReadDir(realHome)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", err
	}

	tempHome, err := os.MkdirTemp(tempRoot, "palinurus-codex-*")
	if err != nil {
		return "", err
	}
	fail := func(cause error) (string, error) {
		_ = os.RemoveAll(tempHome)
		return "", cause
	}
	if err := os.Chmod(tempHome, 0700); err != nil {
		return fail(err)
	}
	for _, entry := range entries {
		if entry.Name() == codexConfigName || slices.Contains(codexPrivateEntries, entry.Name()) {
			continue
		}
		if err := os.Symlink(filepath.Join(realHome, entry.Name()), filepath.Join(tempHome, entry.Name())); err != nil {
			return fail(err)
		}
	}

	if err := os.WriteFile(filepath.Join(tempHome, codexConfigName), config, 0600); err != nil {
		return fail(err)
	}
	return tempHome, nil
}

func codexServerTable(helperPath string, env map[string]string) string {
	names := make([]string, 0, len(env))
	for name := range env {
		names = append(names, name)
	}
	slices.Sort(names)

	var b strings.Builder
	b.WriteString("\n[mcp_servers.palinurus]\n")
	fmt.Fprintf(&b, "command = %s\nargs = [\"mcp\"]\ntool_timeout_sec = %d\n", tomlString(helperPath), codexToolTimeoutSec)
	b.WriteString("\n[mcp_servers.palinurus.env]\n")
	for _, name := range names {
		fmt.Fprintf(&b, "%s = %s\n", name, tomlString(env[name]))
	}
	return b.String()
}

// tomlString renders a TOML basic string.
func tomlString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch {
		case r == '"' || r == '\\':
			b.WriteByte('\\')
			b.WriteRune(r)
		case r == '\n':
			b.WriteString(`\n`)
		case r == '\t':
			b.WriteString(`\t`)
		case unicode.IsControl(r):
			fmt.Fprintf(&b, `\u%04X`, r)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}

// parseCodexVersion reads "codex-cli 0.177.1".
func parseCodexVersion(raw string) string {
	return parseClaudeVersion(raw)
}

func withoutPalinurusServer(config []byte) ([]byte, error) {
	cleaned, err := dropPalinurusServer(string(config))
	return []byte(cleaned), err
}

// RealCodexHome is the user's real CODEX_HOME as a session's launch resolves
// it (the Codex.CodexHome field, the inherited variable, the login shell's,
// then ~/.codex). The helper reads Codex's rate limits from there.
func (c Codex) RealCodexHome() (string, error) { return c.realCodexHome() }

// LaunchEnv is the environment this CLI is launched with on top of the
// helper's own (login-shell PATH, proxy and the profile's ForwardEnv keys),
// for the helper's own runs of the CLI such as `agy usage`.
func (g GenericCLI) LaunchEnv(cliPath string) ([]string, error) {
	env, _, err := cliEnvironmentWithKeys(cliPath, g.knownDirs(), g.Profile.Name, shellEnvironment(), g.Profile.ForwardEnv)
	return env, err
}
