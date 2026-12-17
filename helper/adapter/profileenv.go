package adapter

import (
	"path/filepath"
	"slices"

	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/session"
)

// The variables an account may set (the panel's src/lib/accounts.ts list).
const (
	EnvCodexHome   = "CODEX_HOME"
	EnvClaudeDir   = "CLAUDE_CONFIG_DIR"
	EnvHome        = "HOME"
	EnvAgyFileAuth = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE"
)

// ProfileEnvKeys are the account variables the agent's CLI honours, and
// whether each names a folder (true) or is a "1" flag (false). Any other
// variable is refused for that agent, not silently ignored.
func ProfileEnvKeys(agentID string) map[string]bool {
	switch agentID {
	case CodexID:
		return map[string]bool{EnvCodexHome: true}
	case ClaudeID:
		return map[string]bool{EnvClaudeDir: true}
	case AgyProfile.ID:
		return map[string]bool{EnvHome: true, EnvAgyFileAuth: false}
	}
	return nil
}

// claudeProtectedConfigDirChecked says whether Claude.Protect resolves the
// account's folder (Claude.ConfigDir) as well as the helper's own
// CLAUDE_CONFIG_DIR. Until claudesandbox.go's claudeConfigDir() starts with
// `if c.ConfigDir != "" { return c.ConfigDir }`, a protected session of a
// Claude account with a moved folder is refused instead of checking the
// wrong settings.
const claudeProtectedConfigDirChecked = false

// errClaudeAccountProtected refuses a protected start for a moved config folder.
var errClaudeAccountProtected = session.NewUserError("account_protection_unsupported",
	"이 Claude 계정의 설정 폴더로는 아직 폴더 보호를 적용할 수 없습니다. 보호 없이 시작하거나 기본 계정을 쓰세요.")

// WithProfileEnv returns the adapter set to use the account's real login
// folders. The host has checked env against ProfileEnvKeys and the home-folder
// rules. protected says the start carries folder protection.
func (c Codex) WithProfileEnv(env map[string]string, _ bool) (session.Adapter, error) {
	if dir := env[EnvCodexHome]; dir != "" {
		c.CodexHome = dir
	}
	return c, nil
}

func (c Claude) WithProfileEnv(env map[string]string, protected bool) (session.Adapter, error) {
	if dir := env[EnvClaudeDir]; dir != "" {
		if protected && !claudeProtectedConfigDirChecked {
			return nil, errClaudeAccountProtected
		}
		c.ConfigDir = dir
	}
	return c, nil
}

func (g GenericCLI) WithProfileEnv(env map[string]string, _ bool) (session.Adapter, error) {
	if g.Profile.ID == AgyProfile.ID {
		if dir := env[EnvHome]; dir != "" {
			g.AccountHome = dir
		}
	}
	return g, nil
}

// ProfileEnvPaths are the account's own state folders, for the write denies
// of every protected session: a moved Claude folder, the account's .gemini.
// Codex's moved CODEX_HOME is already in Codex.ProtectedPaths.
func (c Claude) ProfileEnvPaths() []sandbox.OwnedPath {
	if c.ConfigDir == "" {
		return nil
	}
	return []sandbox.OwnedPath{{Path: filepath.Clean(c.ConfigDir), Owner: sandbox.OwnerClaude}}
}

func (c Codex) ProfileEnvPaths() []sandbox.OwnedPath {
	if c.CodexHome == "" {
		return nil
	}
	paths := []sandbox.OwnedPath{{Path: filepath.Clean(c.CodexHome), Owner: sandbox.OwnerCodex}}
	targets, _ := codexSettingsTargets(c.CodexHome)
	return append(paths, targets...)
}

func (g GenericCLI) ProfileEnvPaths() []sandbox.OwnedPath {
	if g.AccountHome == "" {
		return nil
	}
	// The whole folder, owned by no CLI: no session re-opens it for writing
	// (a wrapped agy has its own fresh HOME and only copies the login).
	return []sandbox.OwnedPath{{Path: filepath.Clean(g.AccountHome)}}
}

// WithAccountFolders returns the agy adapter set to hide the saved accounts'
// folders whole; other generic CLIs have no profile of this kind.
func (g GenericCLI) WithAccountFolders(folders []string) session.Adapter {
	if g.Profile.ID == AgyProfile.ID {
		g.HiddenHomes = slices.Clone(folders)
	}
	return g
}
