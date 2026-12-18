package adapter

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

const (
	// codexSessionHomeName is a protected session's CODEX_HOME inside the
	// plan's settings folder; Protect makes it and the launch reuses it.
	codexSessionHomeName = "codex-home"
	// codexBaseConfigName keeps the checked config.toml, before the
	// Palinurus server is added, beside the session home.
	codexBaseConfigName = "codex-base.toml"
	codexRulesName      = "rules"
)

// codexLinkedNames and codexLinkedPatterns are the only entries of the real
// CODEX_HOME a protected session links: login and logs. They hold data
// Codex writes, never settings that run something or widen the profile.
// Everything else is left out and Codex makes fresh ones as it needs:
// rules (an allow rule runs a command outside the sandbox), plugins, skills,
// profile files, the app server's state, and the past threads (sessions,
// history, the state databases), so neither a resume option nor /resume can
// bring back an older thread's sandbox or approval settings.
var (
	codexLinkedNames    = []string{"auth.json", "auth.json.lock", "auth.lock", "installation_id", "log"}
	codexLinkedPatterns = []string{"logs_*.sqlite*"}
	// codexCopiedNames are settings the session keeps, copied once so the
	// file Protect checked is the file Codex reads.
	codexCopiedNames = []string{"hooks.json", "AGENTS.md"}
)

// codexSettingsTargets returns write denies for the settings files the
// session copies when they are symlinks out of the real CODEX_HOME, and the
// names of those files.
func codexSettingsTargets(realHome string) ([]sandbox.OwnedPath, []string) {
	files := []string{filepath.Join(realHome, codexConfigName)}
	for _, name := range codexCopiedNames {
		files = append(files, filepath.Join(realHome, name))
	}
	return sandbox.ConfigFileTargets(realHome, files)
}

func codexLinked(name string) bool {
	if slices.Contains(codexLinkedNames, name) {
		return true
	}
	for _, pattern := range codexLinkedPatterns {
		if ok, _ := filepath.Match(pattern, name); ok {
			return true
		}
	}
	return false
}

// prepareCodexSessionHome makes the protected session's CODEX_HOME in the
// plan's settings folder, which no CLI sandbox opens: the checked config,
// the copied settings, the linked data entries and an empty rules folder.
func prepareCodexSessionHome(plan *sandbox.Plan, realHome, workDir string) (string, error) {
	return prepareCodexSessionHomeScanned(plan, realHome, workDir, codexProjectConfig(plan))
}

// prepareCodexSessionHomeScanned is prepareCodexSessionHome with the
// project-config scan already made.
func prepareCodexSessionHomeScanned(plan *sandbox.Plan, realHome, workDir string, scan codexProjectConfigScan) (string, error) {
	if plan.ConfigDir() == "" {
		return "", errors.New("protected session has no settings folder")
	}
	if codexOddPathScanned(plan, canonicalCodexHome(realHome), scan) != "" {
		return "", errors.New("a protected folder name has characters Codex cannot take")
	}
	userConfig, err := readCodexUserConfig(realHome)
	if err != nil {
		return "", err
	}
	config, err := protectedCodexConfigScanned(string(userConfig), plan, realHome, scan, workDir)
	if err != nil {
		return "", err
	}
	entries, err := os.ReadDir(realHome)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	home := filepath.Join(plan.ConfigDir(), codexSessionHomeName)
	if err := os.RemoveAll(home); err != nil {
		return "", err
	}
	fail := func(cause error) (string, error) {
		_ = os.RemoveAll(home)
		return "", cause
	}
	if err := os.Mkdir(home, 0o700); err != nil {
		return "", err
	}
	// Codex runs a command outside the sandbox when an allow rule here
	// matches it, so the session gets none.
	if err := os.Mkdir(filepath.Join(home, codexRulesName), 0o700); err != nil {
		return fail(err)
	}
	for _, entry := range entries {
		name := entry.Name()
		switch {
		case codexLinked(name):
			if err := os.Symlink(filepath.Join(realHome, name), filepath.Join(home, name)); err != nil {
				return fail(err)
			}
		case slices.Contains(codexCopiedNames, name):
			if err := copyRegularFile(filepath.Join(realHome, name), filepath.Join(home, name)); err != nil {
				return fail(err)
			}
		}
	}
	for _, path := range []string{filepath.Join(plan.ConfigDir(), codexBaseConfigName), filepath.Join(home, codexConfigName)} {
		if err := os.WriteFile(path, []byte(config), 0o600); err != nil {
			return fail(err)
		}
	}
	return home, nil
}

// codexLaunchHome returns the protected session's CODEX_HOME with the
// Palinurus server added to the checked config. A home Protect did not make
// (a direct adapter call) is made now.
func codexLaunchHome(plan *sandbox.Plan, realHome, serverTable, workDir, instructions string) (string, error) {
	home := filepath.Join(plan.ConfigDir(), codexSessionHomeName)
	base, err := os.ReadFile(filepath.Join(plan.ConfigDir(), codexBaseConfigName))
	if errors.Is(err, os.ErrNotExist) {
		if home, err = prepareCodexSessionHome(plan, realHome, workDir); err != nil {
			return "", err
		}
		base, err = os.ReadFile(filepath.Join(plan.ConfigDir(), codexBaseConfigName))
	}
	if err != nil {
		return "", err
	}
	config := string(base) + serverTable
	if instructions != "" {
		if config, err = withDeveloperInstructions(config, instructions); err != nil {
			return "", err
		}
	}
	if err := os.WriteFile(filepath.Join(home, codexConfigName), []byte(config), 0o600); err != nil {
		return "", err
	}
	return home, nil
}

// copyRegularFile copies a file's content (through a symlink) as 0600; a
// folder or other special file is skipped.
func copyRegularFile(from, to string) error {
	info, err := os.Stat(from)
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	content, err := os.ReadFile(from)
	if err != nil {
		return err
	}
	return os.WriteFile(to, content, 0o600)
}

// canonicalCodexHome is the real CODEX_HOME as the denies name it, or "".
func canonicalCodexHome(realHome string) string {
	if !filepath.IsAbs(realHome) {
		return ""
	}
	canonical, err := sandbox.CanonicalPath(realHome)
	if err != nil {
		return filepath.Clean(realHome)
	}
	return canonical
}

// gitMainRoot returns the main repository's root when dir is inside a git
// worktree (the parent of `git rev-parse --git-common-dir`), else "". It
// reads the .git file and commondir instead of running git.
func gitMainRoot(dir string) string {
	if !filepath.IsAbs(dir) {
		return ""
	}
	for current := filepath.Clean(dir); ; current = filepath.Dir(current) {
		dotGit := filepath.Join(current, ".git")
		if info, err := os.Lstat(dotGit); err == nil {
			if info.IsDir() || !info.Mode().IsRegular() {
				return ""
			}
			return worktreeMainRoot(current, dotGit)
		}
		if current == filepath.Dir(current) {
			return ""
		}
	}
}

func worktreeMainRoot(worktree, dotGit string) string {
	content, err := os.ReadFile(dotGit)
	if err != nil {
		return ""
	}
	gitDir, found := strings.CutPrefix(strings.TrimSpace(string(content)), "gitdir:")
	if !found {
		return ""
	}
	gitDir = strings.TrimSpace(gitDir)
	if !filepath.IsAbs(gitDir) {
		gitDir = filepath.Join(worktree, gitDir)
	}
	common := gitDir
	if raw, err := os.ReadFile(filepath.Join(gitDir, "commondir")); err == nil {
		common = strings.TrimSpace(string(raw))
		if !filepath.IsAbs(common) {
			common = filepath.Join(gitDir, common)
		}
	}
	root := filepath.Dir(filepath.Clean(common))
	if real, err := filepath.EvalSymlinks(root); err == nil {
		root = real
	}
	return root
}
