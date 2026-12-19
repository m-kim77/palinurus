package adapter

import (
	"path/filepath"
	"strings"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// binaryInstallPaths returns the folders that hold the code a CLI binary
// really runs, so a protected session cannot change what the next launch
// runs outside any sandbox. binary is followed through its symlinks:
//   - an npm package: node_modules/<pkg>, or the whole node_modules/@scope
//     (Codex keeps its native binary in a sibling @openai/codex-<platform>),
//     plus unscoped siblings named <pkg>-* (opencode-ai's platform package);
//   - an nvm node: versions/node/<version>; asdf and mise: installs/<tool>/<version>;
//   - volta: its tools/image folder (shims in volta/bin hide the real path);
//   - a Homebrew keg: Cellar/<formula>/<version>;
//   - a tool keeping versions in a versions folder (Claude Code's
//     ~/.local/share/claude/versions/...): the folder holding versions;
//   - anything else: the folder of the real file.
//
// "Home or above" never becomes a deny; sandbox drops such paths.
func binaryInstallPaths(binary string) []sandbox.OwnedPath {
	if binary == "" || !filepath.IsAbs(binary) {
		return nil
	}
	real, err := filepath.EvalSymlinks(binary)
	if err != nil {
		return nil
	}
	if canonical, err := sandbox.CanonicalPath(real); err == nil {
		real = canonical
	}
	parts := strings.Split(real, string(filepath.Separator))
	at := func(i int) string { return string(filepath.Separator) + filepath.Join(parts[:i+1]...) }
	var paths []string
	if voltaAt := indexOf(parts, ".volta"); voltaAt >= 0 {
		paths = append(paths, filepath.Join(at(voltaAt), "tools", "image"))
	}
	modules, nvm, installs, cellar, versions := indexOf(parts, "node_modules"), nvmVersion(parts),
		installsVersion(parts), indexOf(parts, "Cellar"), indexOf(parts, "versions")
	switch {
	case modules >= 0 && modules+1 < len(parts)-1:
		pkg := parts[modules+1]
		paths = append(paths, at(modules+1))
		if !strings.HasPrefix(pkg, "@") {
			siblings, _ := filepath.Glob(filepath.Join(at(modules), pkg+"-*"))
			paths = append(paths, siblings...)
		}
	case nvm > 0:
		paths = append(paths, at(nvm))
	case installs > 0:
		paths = append(paths, at(installs))
	case cellar >= 0 && cellar+2 < len(parts)-1:
		paths = append(paths, at(cellar+2))
	case versions > 1:
		paths = append(paths, at(versions-1))
	default:
		paths = append(paths, filepath.Dir(real))
	}
	out := make([]sandbox.OwnedPath, 0, len(paths))
	for _, path := range paths {
		out = append(out, sandbox.OwnedPath{Path: path})
	}
	return out
}

func indexOf(parts []string, name string) int {
	for i, part := range parts {
		if part == name {
			return i
		}
	}
	return -1
}

// nvmVersion finds .nvm/versions/node/<version> and returns the index of
// <version>, or -1.
func nvmVersion(parts []string) int {
	at := indexOf(parts, ".nvm")
	if at < 0 || at+3 >= len(parts)-1 || parts[at+1] != "versions" {
		return -1
	}
	return at + 3
}

// installsVersion finds installs/<tool>/<version> (asdf, mise) and returns
// the index of <version>, or -1.
func installsVersion(parts []string) int {
	at := indexOf(parts, "installs")
	if at < 0 || at+2 >= len(parts)-1 {
		return -1
	}
	return at + 2
}

// cliInstallPaths covers a CLI's own binary and node, which runs every
// npm-installed CLI.
func cliInstallPaths(name, override string, known []string) []sandbox.OwnedPath {
	binary := lookupBinary(name, override, known)
	paths := binaryInstallPaths(binary)
	return append(paths, binaryInstallPaths(launchNode(binary, known, shellEnvironment()))...)
}

// launchNode is the node a CLI at binary really runs: the first one on the
// PATH it is launched with (launchSearchDirs), its own folder first.
// Without a binary it is the first node in the known folders.
func launchNode(binary string, known []string, shell map[string]string) string {
	if binary == "" {
		return lookupBinary("node", "", known)
	}
	for _, dir := range launchSearchDirs(binary, known, shell) {
		if candidate := filepath.Join(dir, "node"); isExecutableFile(candidate) {
			return candidate
		}
	}
	return ""
}
