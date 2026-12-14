package template

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestBuildSettingsClassifiesAllToolCategories(t *testing.T) {
	tools := []ToolSpec{
		{Name: "get_page", Category: "read"},
		{Name: "get_page_text", Category: "읽기"},
		{Name: "memory_log", Category: "memory"},
		{Name: "task_create", Category: "기억"},
		{Name: "ask_user_info", Category: "ask_user"},
		{Name: "wait_user", Category: "묻기"},
		{Name: "click", Category: "action"},
		{Name: "fill_personal", Category: "일반 동작"},
		{Name: "list_requests", Category: "raw"},
		{Name: "get_console", Category: "원문"},
		{Name: "evaluate_js", Category: "high_risk"},
		{Name: "upload_file", Category: "고위험"},
		{Name: "mystery_future_tool", Category: ""},
		{Name: "unrecognized_cat_tool", Category: "experimental_new"},
	}

	settings, err := BuildSettings(tools)
	if err != nil {
		t.Fatal(err)
	}

	for _, wantAllow := range []string{
		"Read(memory/*.md)",
		"Read(tasks/*.md)",
		"Edit(memory/preferences.md)",
		"Edit(tasks/*.md)",
		"mcp__palinurus__get_page",
		"mcp__palinurus__get_page_text",
		"mcp__palinurus__memory_log",
		"mcp__palinurus__task_create",
		"mcp__palinurus__ask_user_info",
		"mcp__palinurus__wait_user",
		"mcp__palinurus__click",
		"mcp__palinurus__fill_personal",
	} {
		if !slices.Contains(settings.Permissions.Allow, wantAllow) {
			t.Errorf("permissions.allow = %v; missing %q", settings.Permissions.Allow, wantAllow)
		}
	}

	for _, mustNotAllow := range []string{
		"Bash",
		"mcp__palinurus__list_requests",
		"mcp__palinurus__get_console",
		"mcp__palinurus__evaluate_js",
		"mcp__palinurus__upload_file",
		"mcp__palinurus__mystery_future_tool",
		"mcp__palinurus__unrecognized_cat_tool",
	} {
		if slices.Contains(settings.Permissions.Allow, mustNotAllow) {
			t.Errorf("permissions.allow unexpectedly contained %q", mustNotAllow)
		}
	}

	for _, wantAsk := range []string{
		"Bash",
		"mcp__palinurus__list_requests",
		"mcp__palinurus__get_console",
		"mcp__palinurus__evaluate_js",
		"mcp__palinurus__upload_file",
		"mcp__palinurus__mystery_future_tool",
		"mcp__palinurus__unrecognized_cat_tool",
	} {
		if !slices.Contains(settings.Permissions.Ask, wantAsk) {
			t.Errorf("permissions.ask = %v; missing %q", settings.Permissions.Ask, wantAsk)
		}
	}

	for _, wantDeny := range []string{
		"Edit(memory/active.md)",
		"Edit(*.db*)",
		"Edit(**/*.db*)",
		"Edit(AGENTS.md)",
		"Edit(CLAUDE.md)",
		"Edit(.claude/**)",
		"Edit(.agents/**)",
	} {
		if !slices.Contains(settings.Permissions.Deny, wantDeny) {
			t.Errorf("permissions.deny = %v; missing %q", settings.Permissions.Deny, wantDeny)
		}
	}

	// Claude Code 2.1.346 ignores Write(path) rules with a warning because Edit(path) covers all file-editing tools.
	for _, list := range [][]string{settings.Permissions.Allow, settings.Permissions.Ask, settings.Permissions.Deny} {
		for _, rule := range list {
			if strings.HasPrefix(rule, "Write(") {
				t.Errorf("unexpected Write(...) permission rule %q", rule)
			}
		}
	}

	if len(settings.Hooks.PreToolUse) != 1 || len(settings.Hooks.PreToolUse[0].Hooks) != 1 {
		t.Fatalf("PreToolUse hooks = %+v", settings.Hooks.PreToolUse)
	}
	hook := settings.Hooks.PreToolUse[0]
	for _, tool := range []string{"Bash", "Edit", "Write"} {
		if !strings.Contains(hook.Matcher, tool) {
			t.Errorf("PreToolUse matcher %q missing %q", hook.Matcher, tool)
		}
	}
	if !strings.Contains(hook.Hooks[0].Command, ".claude/hooks/guard") {
		t.Errorf("PreToolUse command = %q", hook.Hooks[0].Command)
	}
}

func TestBuildSettingsRejectsUnsafeToolNames(t *testing.T) {
	for _, bad := range []string{"", "*", "click)*", "Bash(rm -rf *)", "foo bar", "a/b"} {
		if _, err := BuildSettings([]ToolSpec{{Name: bad, Category: "read"}}); err == nil {
			t.Errorf("accepted unsafe tool name %q", bad)
		}
	}
}

func TestInitAssistantWorkspaceCreatesTemplateAndPreservesExistingFiles(t *testing.T) {
	dir := t.TempDir()
	helperPath := "/Applications/Palinurus/palinurus-helper"
	tools := []ToolSpec{
		{Name: "get_page", Category: "read"},
		{Name: "click", Category: "action"},
		{Name: "evaluate_js", Category: "high_risk"},
	}

	if err := Init(Options{
		Dir:        dir,
		Mode:       "assistant",
		Tools:      tools,
		HelperPath: helperPath,
	}); err != nil {
		t.Fatal(err)
	}

	// Required directories and files.
	for _, relDir := range []string{"memory", "tasks", ".claude", ".claude/hooks", ".claude/skills/palinurus-assistant"} {
		info, err := os.Stat(filepath.Join(dir, relDir))
		if err != nil || !info.IsDir() {
			t.Fatalf("expected directory %s: %v", relDir, err)
		}
	}

	claudeMD, err := os.ReadFile(filepath.Join(dir, "CLAUDE.md"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(claudeMD)) != "@AGENTS.md" {
		t.Fatalf("CLAUDE.md = %q; want @AGENTS.md", claudeMD)
	}

	agentsMD, err := os.ReadFile(filepath.Join(dir, "AGENTS.md"))
	if err != nil {
		t.Fatal(err)
	}
	for _, needle := range []string{"memory/active.md", "task_create", "task_update", "memory_log", "ask_user_info"} {
		if !strings.Contains(string(agentsMD), needle) {
			t.Errorf("AGENTS.md missing %q", needle)
		}
	}

	if _, err := os.Stat(filepath.Join(dir, "memory", "preferences.md")); err != nil {
		t.Fatalf("missing memory/preferences.md: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".claude", "skills", "palinurus-assistant", "SKILL.md")); err != nil {
		t.Fatalf("missing assistant SKILL.md: %v", err)
	}

	guardInfo, err := os.Stat(filepath.Join(dir, ".claude", "hooks", "guard"))
	if err != nil {
		t.Fatalf("missing .claude/hooks/guard: %v", err)
	}
	if guardInfo.Mode()&0111 == 0 {
		t.Fatalf(".claude/hooks/guard mode = %04o; want executable", guardInfo.Mode().Perm())
	}

	rawSettings, err := os.ReadFile(filepath.Join(dir, ".claude", "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	var parsed ClaudeSettings
	if err := json.Unmarshal(rawSettings, &parsed); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(parsed.Permissions.Allow, "mcp__palinurus__click") ||
		!slices.Contains(parsed.Permissions.Ask, "mcp__palinurus__evaluate_js") {
		t.Fatalf("settings.json permissions = %+v", parsed.Permissions)
	}

	// Must NOT create GEMINI.md, memory/active.md, or memory/history.db during init_workspace.
	for _, forbidden := range []string{"GEMINI.md", "memory/active.md", "memory/history.db"} {
		if _, err := os.Stat(filepath.Join(dir, forbidden)); !os.IsNotExist(err) {
			t.Fatalf("%s must not be created by init_workspace", forbidden)
		}
	}

	// Existing user files must never be overwritten on subsequent Init calls.
	customAgents := "# Custom user rules\nDo not touch.\n"
	customSettings := "{\"custom\":true}\n"
	customPrefs := "# My custom preferences\n"
	if err := os.WriteFile(filepath.Join(dir, "AGENTS.md"), []byte(customAgents), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".claude", "settings.json"), []byte(customSettings), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "memory", "preferences.md"), []byte(customPrefs), 0600); err != nil {
		t.Fatal(err)
	}
	// Remove CLAUDE.md only, to verify missing files are still filled while existing files stay intact.
	if err := os.Remove(filepath.Join(dir, "CLAUDE.md")); err != nil {
		t.Fatal(err)
	}

	if err := Init(Options{
		Dir:        dir,
		Mode:       "assistant",
		Tools:      []ToolSpec{{Name: "open_tab", Category: "action"}},
		HelperPath: helperPath,
	}); err != nil {
		t.Fatal(err)
	}

	if got, _ := os.ReadFile(filepath.Join(dir, "AGENTS.md")); string(got) != customAgents {
		t.Fatalf("AGENTS.md was overwritten: %q", got)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, ".claude", "settings.json")); string(got) != customSettings {
		t.Fatalf(".claude/settings.json was overwritten: %q", got)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "memory", "preferences.md")); string(got) != customPrefs {
		t.Fatalf("memory/preferences.md was overwritten: %q", got)
	}
	if got, err := os.ReadFile(filepath.Join(dir, "CLAUDE.md")); err != nil || strings.TrimSpace(string(got)) != "@AGENTS.md" {
		t.Fatalf("missing CLAUDE.md was not recreated: %q, %v", got, err)
	}
}

func TestInitDeveloperWorkspaceCreatesZeroFiles(t *testing.T) {
	dir := t.TempDir()
	if err := Init(Options{
		Dir:  dir,
		Mode: "developer",
		Tools: []ToolSpec{
			{Name: "get_page", Category: "read"},
			{Name: "evaluate_js", Category: "high_risk"},
		},
	}); err != nil {
		t.Fatal(err)
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("developer mode created %d entries in workspace folder: %v", len(entries), entries)
	}
}

func TestInitRejectsSymlinkEscapeInsideWorkspace(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(dir, "memory")); err != nil {
		t.Fatal(err)
	}
	if err := Init(Options{Dir: dir, Mode: "assistant"}); err == nil {
		t.Fatal("Init allowed writing through symlinked subdirectory")
	}
	if entries, _ := os.ReadDir(outside); len(entries) != 0 {
		t.Fatalf("wrote into outside symlink target: %v", entries)
	}
}
