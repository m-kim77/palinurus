package adapter

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

func installPathsOf(paths []sandbox.OwnedPath) []string {
	var out []string
	for _, path := range paths {
		out = append(out, path.Path)
	}
	return out
}

func fakeInstall(t *testing.T, home string, files ...string) {
	t.Helper()
	for _, file := range files {
		path := filepath.Join(home, file)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("#!/bin/sh\n"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
}

func link(t *testing.T, target, at string) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(at), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, at); err != nil {
		t.Fatal(err)
	}
	return at
}

func TestBinaryInstallPathsCoverWhatTheBinaryRuns(t *testing.T) {
	home, _ := filepath.EvalSymlinks(t.TempDir())
	fakeInstall(t, home,
		".local/share/claude/versions/bundles/2.1.348@x/claude.app/Contents/MacOS/claude",
		".npm-global/lib/node_modules/@openai/codex/bin/codex.js",
		".npm-global/lib/node_modules/@openai/codex-darwin-arm64/vendor/codex",
		".npm-global/lib/node_modules/opencode-ai/bin/opencode",
		".npm-global/lib/node_modules/opencode-ai-darwin-arm64/bin/opencode",
		".nvm/versions/node/v22.1.0/bin/node",
		".volta/bin/volta-shim",
		".local/share/mise/installs/node/22/bin/node",
		"brew/Cellar/omp/19.7.0/bin/omp",
		"tools/agy",
	)
	link(t, "bundles/2.1.348@x/claude.app/Contents/MacOS/claude", filepath.Join(home, ".local/share/claude/versions/2.1.348"))
	for _, tc := range []struct {
		name, binary string
		want         []string
	}{
		{"Claude Code versions", link(t, filepath.Join(home, ".local/share/claude/versions/2.1.348"), filepath.Join(home, ".local/bin/claude")),
			[]string{".local/share/claude"}},
		{"scoped npm package", link(t, "../lib/node_modules/@openai/codex/bin/codex.js", filepath.Join(home, ".npm-global/bin/codex")),
			[]string{".npm-global/lib/node_modules/@openai"}},
		{"npm package and its platform sibling", link(t, "../lib/node_modules/opencode-ai/bin/opencode", filepath.Join(home, ".npm-global/bin/opencode")),
			[]string{".npm-global/lib/node_modules/opencode-ai", ".npm-global/lib/node_modules/opencode-ai-darwin-arm64"}},
		{"nvm node", filepath.Join(home, ".nvm/versions/node/v22.1.0/bin/node"), []string{".nvm/versions/node/v22.1.0"}},
		{"volta shim", link(t, "volta-shim", filepath.Join(home, ".volta/bin/node")), []string{".volta/tools/image", ".volta/bin"}},
		{"mise node", filepath.Join(home, ".local/share/mise/installs/node/22/bin/node"), []string{".local/share/mise/installs/node/22"}},
		{"Homebrew keg", link(t, "../Cellar/omp/19.7.0/bin/omp", filepath.Join(home, "brew/bin/omp")), []string{"brew/Cellar/omp/19.7.0"}},
		{"plain file", filepath.Join(home, "tools/agy"), []string{"tools"}},
	} {
		var want []string
		for _, rel := range tc.want {
			want = append(want, filepath.Join(home, rel))
		}
		if got := installPathsOf(binaryInstallPaths(tc.binary)); !slices.Equal(got, want) {
			t.Errorf("%s: %q; want %q", tc.name, got, want)
		}
	}
	if got := binaryInstallPaths(""); got != nil {
		t.Fatalf("no binary: %+v", got)
	}
}

// Each adapter reports its own binary's install folder and node's.
func TestAdaptersReportInstallFolders(t *testing.T) {
	home, _ := filepath.EvalSymlinks(t.TempDir())
	fakeInstall(t, home, "lib/node_modules/@openai/codex/bin/codex.js", ".nvm/versions/node/v22.1.0/bin/node")
	bin := filepath.Join(home, "bin")
	link(t, "../lib/node_modules/@openai/codex/bin/codex.js", filepath.Join(bin, "codex"))
	link(t, "../.nvm/versions/node/v22.1.0/bin/node", filepath.Join(bin, "node"))
	t.Setenv("PATH", bin)
	paths := installPathsOf(Codex{BinaryPath: filepath.Join(bin, "codex"), SearchDirs: []string{bin}, CodexHome: t.TempDir()}.ProtectedPaths())
	for _, want := range []string{bin, filepath.Join(home, "lib/node_modules/@openai"), filepath.Join(home, ".nvm/versions/node/v22.1.0")} {
		if !slices.Contains(paths, want) {
			t.Errorf("paths %q miss %q", paths, want)
		}
	}
}

func TestEveryDetectedBinaryNameIsInTheSharedList(t *testing.T) {
	for _, name := range []string{"codex", "claude", "node", AgyProfile.Binary, OpenCodeProfile.Binary, OmpProfile.Binary} {
		if !slices.Contains(sandbox.CLIBinaryNames, name) {
			t.Errorf("%s is not in sandbox.CLIBinaryNames", name)
		}
	}
}

// The node denied is the node the CLI really runs: its own folder comes
// first on the PATH it is launched with, before the shell PATH.
func TestLaunchNodeFollowsTheLaunchPathOrder(t *testing.T) {
	home, _ := filepath.EvalSymlinks(t.TempDir())
	fakeInstall(t, home, "shell/bin/node", "cli/bin/node", "cli/bin/codex", "solo/bin/codex")
	shellBin, cliBin := filepath.Join(home, "shell/bin"), filepath.Join(home, "cli/bin")
	t.Setenv("PATH", shellBin)
	shell := map[string]string{"PATH": shellBin}
	if got := launchNode(filepath.Join(cliBin, "codex"), []string{shellBin}, shell); got != filepath.Join(cliBin, "node") {
		t.Fatalf("node = %q; want the one beside the CLI", got)
	}
	if got := launchNode(filepath.Join(home, "solo/bin/codex"), []string{shellBin}, shell); got != filepath.Join(shellBin, "node") {
		t.Fatalf("node = %q; want the shell PATH one", got)
	}
}
