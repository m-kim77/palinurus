package template

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// ErrNotProtected means the folder's Claude settings are not the ones Init
// generates: the guard hook or the deny rules are missing.
var ErrNotProtected = errors.New("workspace is missing the Palinurus protection")

type settingsFile struct {
	Permissions     Permissions `json:"permissions"`
	Hooks           HooksConfig `json:"hooks"`
	DisableAllHooks bool        `json:"disableAllHooks"`
}

// Verify checks that an assistant folder carries what Init generates for the
// essentials: the guard PreToolUse hook, every deny rule, and an executable
// guard script. Extra user rules are fine. Nothing is written.
func Verify(dir string) error {
	if err := regularFile(filepath.Join(dir, ".claude", "hooks", "guard"), true); err != nil {
		return err
	}
	settingsPath := filepath.Join(dir, ".claude", "settings.json")
	if err := regularFile(settingsPath, false); err != nil {
		return err
	}
	raw, err := os.ReadFile(settingsPath)
	if err != nil {
		return ErrNotProtected
	}
	var found settingsFile
	if err := json.Unmarshal(raw, &found); err != nil || found.DisableAllHooks {
		return ErrNotProtected
	}
	want, err := BuildSettings(nil)
	if err != nil {
		return err
	}
	for _, rule := range want.Permissions.Deny {
		if !slices.Contains(found.Permissions.Deny, rule) {
			return ErrNotProtected
		}
	}
	if !registersGuard(found.Hooks.PreToolUse) {
		return ErrNotProtected
	}
	return nil
}

// regularFile requires a plain file, not a symlink, that is executable when asked.
func regularFile(path string, executable bool) error {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return ErrNotProtected
	}
	if executable && info.Mode().Perm()&0o111 == 0 {
		return ErrNotProtected
	}
	return nil
}

func registersGuard(matchers []HookMatcher) bool {
	for _, matcher := range matchers {
		if !coversGuardedTools(matcher.Matcher) {
			continue
		}
		for _, hook := range matcher.Hooks {
			if hook.Type == "command" && hook.Command == guardHookCommand {
				return true
			}
		}
	}
	return false
}

// coversGuardedTools accepts the generated matcher or any matcher that names
// every guarded tool (or all tools).
func coversGuardedTools(matcher string) bool {
	switch strings.TrimSpace(matcher) {
	case "", "*", ".*":
		return true
	}
	names := strings.Split(matcher, "|")
	for _, tool := range strings.Split(preToolUseMatcher, "|") {
		if !slices.Contains(names, tool) {
			return false
		}
	}
	return true
}
