package sandbox

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func writeConfig(t *testing.T, dir, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, ".git"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".git", "config"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func rwPlan(t *testing.T, root string) *Plan {
	t.Helper()
	env := newTestEnv(t)
	plan, err := prepare(t, env.Env, FolderRight{Path: root, Access: ReadWrite})
	if err != nil {
		t.Fatal(err)
	}
	return plan
}

func TestHooksPathTargetsFollowRepositoryAndNestedConfigs(t *testing.T) {
	// Arrange
	root := outsideTemp(t)
	writeConfig(t, root, "[core]\n\trepositoryformatversion = 0\n\thooksPath = .husky\n[remote \"o\"]\n\turl = x\n")
	writeConfig(t, filepath.Join(root, "apps", "web"), "[core]\n\thooksPath = \"tools/hooks\"\n")
	writeConfig(t, filepath.Join(root, "apps", "plain"), "[core]\n\tbare = false\n")
	outside := outsideTemp(t)
	writeConfig(t, filepath.Join(root, "apps", "away"), "[core]\n\thooksPath = "+outside+"/hooks\n")
	plan := rwPlan(t, root)

	// Act
	got := HooksPathTargets(plan, nil)

	// Assert
	want := []string{filepath.Join(root, ".husky"), filepath.Join(root, "apps", "web", "tools", "hooks")}
	for _, path := range want {
		if !slices.Contains(got, path) {
			t.Errorf("targets lack %s: %q", path, got)
		}
	}
	if len(got) != len(want) {
		t.Errorf("targets = %q; want only %q", got, want)
	}
}

func TestHooksPathTargetsReadTheGlobalConfigForReposWithoutTheirOwn(t *testing.T) {
	// Arrange
	root := outsideTemp(t)
	writeConfig(t, root, "[core]\n\tbare = false\n")
	global := filepath.Join(outsideTemp(t), "gitconfig")
	if err := os.WriteFile(global, []byte("[core]\n\thooksPath = "+root+"/.githooks\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	plan := rwPlan(t, root)

	// Act
	got := HooksPathTargets(plan, []string{global})

	// Assert
	if !slices.Equal(got, []string{filepath.Join(root, ".githooks")}) {
		t.Fatalf("targets = %q", got)
	}
}

func TestHooksPathTargetsNeverDenyTheWholeFolder(t *testing.T) {
	// Arrange
	root := outsideTemp(t)
	writeConfig(t, root, "[core]\n\thooksPath = .\n")
	plan := rwPlan(t, root)

	// Act
	got := HooksPathTargets(plan, nil)

	// Assert
	if len(got) != 0 {
		t.Fatalf("targets = %q", got)
	}
}

func TestProjectConfigListCoversEveryCLIsProjectSettings(t *testing.T) {
	for _, name := range []string{".git", ".agents", ".gemini", ".claude", ".codex", ".opencode", ".omp", ".cursor", ".vscode", ".antigravity"} {
		if !slices.Contains(ProjectConfigDirs, name) {
			t.Errorf("dirs lack %s", name)
		}
	}
	for _, name := range []string{".mcp.json", "opencode.json", "opencode.jsonc", ".envrc"} {
		if !slices.Contains(ProjectConfigFiles, name) {
			t.Errorf("files lack %s", name)
		}
	}
}

func TestProjectConfigPathsReportTruncatedSearch(t *testing.T) {
	// Arrange
	root := outsideTemp(t)
	for i := 0; i < 12; i++ {
		if err := os.WriteFile(filepath.Join(root, "f"+string(rune('a'+i))), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	plan := rwPlan(t, root)
	old := hooksSearchEntries
	hooksSearchEntries = 5
	t.Cleanup(func() { hooksSearchEntries = old })

	// Act
	cut := ScanProjectConfig(plan, nil).Truncated
	hooksSearchEntries = old
	whole := ScanProjectConfig(plan, nil).Truncated

	// Assert
	if !cut || whole {
		t.Fatalf("truncated = %v with a small limit, %v with the normal one", cut, whole)
	}
}

func TestProjectConfigTargetsFollowNestedWorktreeGitFiles(t *testing.T) {
	// Arrange
	root := outsideTemp(t)
	main := filepath.Join(root, "main")
	gitDir := filepath.Join(main, ".git", "worktrees", "wt")
	if err := os.MkdirAll(gitDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(gitDir, "commondir"), []byte("../..\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	nested := filepath.Join(root, "apps", "wt")
	if err := os.MkdirAll(nested, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nested, ".git"), []byte("gitdir: "+gitDir+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	away := outsideTemp(t)
	farDir := filepath.Join(away, "far")
	if err := os.MkdirAll(filepath.Join(root, "apps", "far"), 0o700); err != nil || os.MkdirAll(farDir, 0o700) != nil {
		t.Fatal("setup")
	}
	if err := os.WriteFile(filepath.Join(root, "apps", "far", ".git"), []byte("gitdir: "+farDir+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	plan := rwPlan(t, root)

	// Act
	got := ProjectConfigTargets(plan, nil)

	// Assert
	for _, want := range []string{gitDir, filepath.Join(main, ".git")} {
		if !slices.Contains(got, want) {
			t.Errorf("targets lack %s: %q", want, got)
		}
	}
	if slices.Contains(got, farDir) {
		t.Errorf("a git folder outside the grants was listed: %q", got)
	}
}

func TestHooksPathFollowsNestedIncludesAndDeniesIncludedFiles(t *testing.T) {
	// Arrange
	root := outsideTemp(t)
	included := filepath.Join(root, ".gitconfig-work")
	deeper := filepath.Join(root, "deeper")
	if err := os.WriteFile(deeper, []byte("[core]\n\thooksPath = .never\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(included, []byte("[core]\n\thooksPath = .work-hooks\n[include]\n\tpath = deeper\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeConfig(t, root, "[include]\n\tpath = ../.gitconfig-work\n[includeIf \"gitdir:~/x/\"]\n\tpath = ../missing-conf\n")
	plan := rwPlan(t, root)

	// Act
	hooks := HooksPathTargets(plan, nil)
	targets := ProjectConfigTargets(plan, nil)

	// Assert
	if !slices.Equal(hooks, []string{filepath.Join(root, ".never")}) {
		t.Errorf("hooks = %q", hooks)
	}
	for _, want := range []string{included, deeper, filepath.Join(root, "missing-conf")} {
		if !slices.Contains(targets, want) {
			t.Errorf("targets lack %s: %q", want, targets)
		}
	}
}

func TestGlobalGitConfigsListXDGAndHomeAndHonorOverride(t *testing.T) {
	// Arrange
	t.Setenv("GIT_CONFIG_GLOBAL", "")
	t.Setenv("XDG_CONFIG_HOME", "")

	// Act
	plain := GlobalGitConfigs("/Users/me")
	t.Setenv("XDG_CONFIG_HOME", "/x/cfg")
	xdg := GlobalGitConfigs("/Users/me")
	t.Setenv("GIT_CONFIG_GLOBAL", "/y/g")
	only := GlobalGitConfigs("/Users/me")

	// Assert
	if !slices.Equal(plain, []string{"/Users/me/.config/git/config", "/Users/me/.gitconfig"}) {
		t.Errorf("plain = %q", plain)
	}
	if xdg[0] != "/x/cfg/git/config" {
		t.Errorf("xdg = %q", xdg)
	}
	if !slices.Equal(only, []string{"/y/g"}) {
		t.Errorf("override = %q", only)
	}
}

func TestHooksPathTargetsReadTheXDGGlobalConfig(t *testing.T) {
	// Arrange
	root := outsideTemp(t)
	writeConfig(t, root, "[core]\n\tbare = false\n")
	xdg := filepath.Join(outsideTemp(t), "config")
	if err := os.WriteFile(xdg, []byte("[core]\n\thooksPath = "+root+"/.xdg-hooks\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	plan := rwPlan(t, root)

	// Act
	got := HooksPathTargets(plan, []string{xdg, filepath.Join(root, "absent")})

	// Assert
	if !slices.Equal(got, []string{filepath.Join(root, ".xdg-hooks")}) {
		t.Fatalf("targets = %q", got)
	}
}

func writeFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestReadGitConfigDedupesAndCapsIncludesAndStopsCycles(t *testing.T) {
	// Arrange
	dir := outsideTemp(t)
	var many strings.Builder
	many.WriteString("[include]\n")
	for i := 0; i < 5000; i++ {
		many.WriteString("\tpath = same\n")
	}
	writeFile(t, filepath.Join(dir, "dup"), many.String())
	writeFile(t, filepath.Join(dir, "same"), "[core]\n\thooksPath = h\n")
	var wide strings.Builder
	for i := 0; i < 40; i++ {
		wide.WriteString("[include]\n\tpath = f" + string(rune('a'+i%26)) + string(rune('a'+i/26)) + "\n")
	}
	writeFile(t, filepath.Join(dir, "wide"), wide.String())
	writeFile(t, filepath.Join(dir, "loop1"), "[include]\n\tpath = loop2\n")
	writeFile(t, filepath.Join(dir, "loop2"), "[include]\n\tpath = loop1\n[core]\n\thooksPath = loophooks\n")

	// Act
	dup := readGitConfig(filepath.Join(dir, "dup"))
	wideRead := readGitConfig(filepath.Join(dir, "wide"))
	loop := readGitConfig(filepath.Join(dir, "loop1"))

	// Assert
	if len(dup.files) != 1 || dup.hooksPath != "h" || len(dup.unreadable) != 0 {
		t.Errorf("dup = %+v", dup)
	}
	if len(wideRead.files) != maxIncludesPerFile || len(wideRead.unreadable) != 1 {
		t.Errorf("wide: %d files, unreadable %q", len(wideRead.files), wideRead.unreadable)
	}
	if loop.hooksPath != "loophooks" || len(loop.files) != 2 {
		t.Errorf("loop = %+v", loop)
	}
}

func TestReadGitConfigFollowsIncludesTenLevelsDeep(t *testing.T) {
	// Arrange
	dir := outsideTemp(t)
	for i := 0; i < 12; i++ {
		body := "[include]\n\tpath = c" + string(rune('a'+i+1)) + "\n"
		if i == 11 {
			body = "[core]\n\thooksPath = deep\n"
		}
		writeFile(t, filepath.Join(dir, "c"+string(rune('a'+i))), body)
	}

	// Act
	read := readGitConfig(filepath.Join(dir, "ca"))

	// Assert
	if read.hooksPath != "" || len(read.files) != maxGitIncludeDepth {
		t.Errorf("hooksPath %q, %d files; git stops after %d levels", read.hooksPath, len(read.files), maxGitIncludeDepth)
	}
}

func TestReadGitConfigReportsUnreadableFilesInsteadOfNoHooksPath(t *testing.T) {
	// Arrange
	dir := outsideTemp(t)
	big := filepath.Join(dir, "big")
	writeFile(t, big, "[core]\n\thooksPath = h\n"+strings.Repeat("# pad\n", maxGitConfigSize/6+10))
	longLine := filepath.Join(dir, "long")
	writeFile(t, longLine, "[core]\n\tx = "+strings.Repeat("a", 200000)+"\n\thooksPath = h\n")
	asDir := filepath.Join(dir, "asdir")
	if err := os.Mkdir(asDir, 0o700); err != nil {
		t.Fatal(err)
	}

	// Act
	bigRead := readGitConfig(big)
	longRead := readGitConfig(longLine)
	dirRead := readGitConfig(asDir)
	missing := readGitConfig(filepath.Join(dir, "absent"))

	// Assert
	if !slices.Equal(bigRead.unreadable, []string{big}) || !slices.Equal(dirRead.unreadable, []string{asDir}) {
		t.Errorf("big %+v dir %+v", bigRead, dirRead)
	}
	if len(longRead.unreadable) != 0 || longRead.hooksPath != "h" {
		t.Errorf("a long line under the limit = %+v", longRead)
	}
	if len(missing.unreadable) != 0 {
		t.Errorf("a missing file is not unreadable: %+v", missing)
	}
}

func TestGitConfigValueParsing(t *testing.T) {
	for raw, want := range map[string]string{
		`.hooks`:           ".hooks",
		`.hooks ; comment`: ".hooks",
		`.hooks # comment`: ".hooks",
		`"a b" # c`:        "a b",
		`"a;b"`:            "a;b",
		`"a \"q\" b"`:      `a "q" b`,
		`a\\b`:             `a\b`,
		`"x  "  `:          "x  ",
		`  `:               "",
		`dir\;semi`:        "dir;semi",
	} {
		if got := gitConfigValue(strings.TrimSpace(raw)); got != want {
			t.Errorf("gitConfigValue(%q) = %q, want %q", raw, got, want)
		}
	}
}

func TestHooksTargetSkipsUserHomeSyntax(t *testing.T) {
	root := outsideTemp(t)
	for _, value := range []string{"~bob/hooks", "~", "~x"} {
		if got := hooksTarget(value, root); got != "" {
			t.Errorf("hooksTarget(%q) = %q", value, got)
		}
	}
	if got := hooksTarget("~bob/h", root); got != "" {
		t.Errorf("got %q", got)
	}
}

func TestIncludedAndGlobalConfigSymlinksAreDeniedWhereTheyLead(t *testing.T) {
	// Arrange
	root := outsideTemp(t)
	real := filepath.Join(root, "real-config")
	writeFile(t, real, "[core]\n\tbare = false\n")
	globalLink := filepath.Join(outsideTemp(t), "gitconfig")
	if err := os.Symlink(real, globalLink); err != nil {
		t.Fatal(err)
	}
	includedLink := filepath.Join(root, "inc-link")
	if err := os.Symlink(filepath.Join(root, "not-yet"), includedLink); err != nil {
		t.Fatal(err)
	}
	writeConfig(t, root, "[include]\n\tpath = ../inc-link\n")
	plan := rwPlan(t, root)

	// Act
	got := ProjectConfigTargets(plan, []string{globalLink})

	// Assert
	for _, want := range []string{real, includedLink, filepath.Join(root, "not-yet")} {
		if !slices.Contains(got, want) {
			t.Errorf("targets lack %s: %q", want, got)
		}
	}
}

func TestGlobalGitConfigsTakeTheUnionOfEnvironments(t *testing.T) {
	// Arrange
	t.Setenv("GIT_CONFIG_GLOBAL", "")
	t.Setenv("XDG_CONFIG_HOME", "")

	// Act
	got := GlobalGitConfigs("/Users/me", map[string]string{"GIT_CONFIG_GLOBAL": "/shell/g"}, map[string]string{"XDG_CONFIG_HOME": "/shell/x"})

	// Assert
	want := []string{"/Users/me/.config/git/config", "/Users/me/.gitconfig", "/shell/g", "/shell/x/git/config"}
	if !slices.Equal(got, want) {
		t.Errorf("got %q, want %q", got, want)
	}
}

func TestProjectConfigTargetsCoverLinksThatLeadInsideTheGrant(t *testing.T) {
	// Arrange
	root := outsideTemp(t)
	writeFile(t, filepath.Join(root, "real", "tasks.json"), "{}")
	writeFile(t, filepath.Join(root, "cfg.json"), "{}")
	writeFile(t, filepath.Join(root, ".claude", "keep"), "")
	for link, target := range map[string]string{
		filepath.Join(root, ".vscode"):                  "real",
		filepath.Join(root, ".cursor"):                  "missing",
		filepath.Join(root, ".claude", "settings.json"): "../cfg.json",
		filepath.Join(root, "apps", ".Agents"):          "../real",
	} {
		if err := os.MkdirAll(filepath.Dir(link), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(root, "gd", "hooks"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "sub"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../gd", filepath.Join(root, "sub", ".git")); err != nil {
		t.Fatal(err)
	}
	plan := rwPlan(t, root)

	// Act
	got := ProjectConfigTargets(plan, nil)

	// Assert
	for _, want := range []string{
		filepath.Join(root, "real"), filepath.Join(root, "missing"), filepath.Join(root, "cfg.json"), filepath.Join(root, "gd"),
	} {
		if !slices.Contains(got, want) {
			t.Errorf("targets lack %s: %q", want, got)
		}
	}
}

func TestFindProjectConfigMatchesNamesWithoutCase(t *testing.T) {
	// Arrange
	root := outsideTemp(t)
	writeFile(t, filepath.Join(root, "a", ".VSCode", "x"), "")
	writeFile(t, filepath.Join(root, "a", "OpenCode.JSON"), "{}")

	// Act
	found := findProjectConfig(root, slices.Concat(ProjectConfigDirs, ProjectConfigFiles))

	// Assert
	want := []string{filepath.Join(root, "a", ".VSCode"), filepath.Join(root, "a", "OpenCode.JSON")}
	if !slices.Equal(found.paths, want) {
		t.Errorf("found %q", found.paths)
	}
}

func TestGlobalGitConfigsIncludeTheRealPlaceBehindALinkedFolder(t *testing.T) {
	// Arrange: the global config is named through a symlinked folder.
	base := t.TempDir()
	real := filepath.Join(base, "real")
	if err := os.Mkdir(real, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(real, "gitconfig"), []byte("[user]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "link")
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", filepath.Join(link, "gitconfig"))

	// Act
	configs := GlobalGitConfigs("")

	// Assert: both the written path and its canonical target are listed.
	want := resolvedCanonical(filepath.Join(real, "gitconfig"))
	if !slices.Contains(configs, want) || !slices.Contains(configs, filepath.Join(link, "gitconfig")) {
		t.Fatalf("configs = %v; want the link path and %s", configs, want)
	}
}
