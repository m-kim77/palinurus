package sandbox

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
)

// Env is where Palinurus keeps its own files on this machine.
type Env struct {
	Home string
	// TempParent holds the helper's temp root and the session folders.
	TempParent string
	// HelperRoot is the helper's private temp root (MCP tokens).
	HelperRoot string
	// HelperExe is the running helper binary. The CLI starts it as the
	// Palinurus MCP server inside its sandbox, so the file stays readable
	// while its folder is write-denied: a dev build inside a granted project
	// cannot be replaced. Empty skips it.
	HelperExe string
	PID       int
	// ExtraWriteDenies are write-denied paths only the caller knows: the
	// CLIs' real state folders when moved by the environment (CODEX_HOME)
	// and the folders the helper searches for CLI binaries, so a fake CLI
	// cannot be planted there.
	ExtraWriteDenies []OwnedPath
	// ExtraFullDenies are folders the CLI may neither read nor write, only
	// the caller knows: the login folders of the user's other saved
	// accounts. They join Denies.Full, so every CLI's rules carry them like
	// the other mandatory denies. A relative path is skipped.
	ExtraFullDenies []string
}

// OwnedPath is a write-denied path. Owner names the CLI whose own state it
// is (one of the Owner constants), or is empty.
type OwnedPath struct {
	Path  string
	Owner string
	// Search marks a folder the helper searches for CLI binaries. When it is
	// home or above, only the CLI binary names inside it are write-denied
	// (a file-level deny that also blocks creating them).
	Search bool
	// LinkTarget is set on a symlink entry (canonical parent + its own name)
	// met while resolving a denied path; it is the canonical path the link
	// leads to. The entry itself must not be written, or the link could be
	// pointed elsewhere. A CLI whose rules follow links must not open reads
	// on the entry beyond what the target already has.
	LinkTarget string
}

// CLIBinaryNames are the binaries the helper's CLI detection looks for, and
// the tools those CLIs start through.
var CLIBinaryNames = []string{"codex", "claude", "node", "npm", "npx", "opencode", "agy", "gemini", "omp"}

// Owners of CLI state folders. A CLI wrapped whole by sandbox-exec must
// write its own state; its per-CLI step re-opens Plan.OwnWriteDenies(owner).
const (
	OwnerCodex    = "codex"
	OwnerClaude   = "claude"
	OwnerAgy      = "agy"
	OwnerOpenCode = "opencode"
	OwnerOmp      = "omp"
)

// persistencePaths, relative to home, run code or set rules for a later
// process outside this sandbox: shell startup files, launch agents and the
// supported CLIs' own settings. The CLI may not write them.
var persistencePaths = []struct{ Path, Owner string }{
	{".zshrc", ""}, {".zprofile", ""}, {".zshenv", ""}, {".zlogin", ""},
	{".bashrc", ""}, {".bash_profile", ""}, {".profile", ""}, {".config/fish", ""},
	{"Library/LaunchAgents", ""},
	{".codex", OwnerCodex},
	{".claude", OwnerClaude}, {".claude.json", OwnerClaude},
	{".gemini", OwnerAgy}, {".agents", OwnerAgy},
	{".config/opencode", OwnerOpenCode}, {".local/share/opencode", OwnerOpenCode},
	{".omp", OwnerOmp},
}

// PersistenceHomeNames are the children of the home that hold a persistence
// path (".zshrc", ".config", "Library", ".claude.json" …), once each.
func PersistenceHomeNames() []string {
	var names []string
	for _, p := range persistencePaths {
		name, _, _ := strings.Cut(p.Path, "/")
		if !slices.Contains(names, name) {
			names = append(names, name)
		}
	}
	return names
}

// agyAccountGlob matches agy account homes; those present at start are denied.
const agyAccountGlob = ".agy-account*"

// chromeHostDirs are the browsers' NativeMessagingHosts folders, relative to
// home. A CLI that could write there could replace the helper.
var chromeHostDirs = []string{
	"Library/Application Support/Google/Chrome/NativeMessagingHosts",
	"Library/Application Support/Google/Chrome Beta/NativeMessagingHosts",
	"Library/Application Support/Google/Chrome Dev/NativeMessagingHosts",
	"Library/Application Support/Google/Chrome Canary/NativeMessagingHosts",
	"Library/Application Support/Chromium/NativeMessagingHosts",
}

const (
	palinurusStateDir    = "Library/Application Support/Palinurus"
	systemChromeHostsDir = "/Library/Google/Chrome/NativeMessagingHosts"
)

// MandatoryDenyPaths are the folders of §4.1 that are never given to a CLI,
// whatever the user grants, apart from the temp folders (which depend on
// the helper's own place): Palinurus's state, the browsers'
// NativeMessagingHosts folders under home, and the system-wide one. They are
// not canonical. Without a home folder only the system-wide one is listed.
// The folder picker refuses these and Prepare denies them, from this one
// list.
// keychainsDir holds the user's keychain files; no CLI needs them.
const keychainsDir = "Library/Keychains"

func MandatoryDenyPaths(home string) []string {
	paths := []string{systemChromeHostsDir}
	if home == "" {
		return paths
	}
	paths = append(paths, filepath.Join(home, palinurusStateDir), filepath.Join(home, keychainsDir))
	for _, rel := range chromeHostDirs {
		paths = append(paths, filepath.Join(home, rel))
	}
	return paths
}

// Denies are the always-denied paths of §4.1, all canonical.
type Denies struct {
	// Full lists folders the CLI must neither read nor write, even inside a
	// folder the user granted.
	Full []string
	// Write lists paths the CLI must not write but may read when a grant
	// covers them: the folder holding the helper binary, the persistence
	// paths and the CLI search folders. Some are shared folders such as
	// /usr/local/bin, whose tools the CLI still runs.
	Write []OwnedPath
	// HelperExe is the helper binary file. It is re-opened read-only (read
	// and exec) on top of every deny, so the CLI can start the MCP server.
	HelperExe string
}

// mandatoryDenies lists folders the CLI must never read or write, even
// inside a folder the user granted, and the helper's own folder and file.
// Paths are canonical; a folder that does not exist yet keeps its canonical
// parent so a later create is still denied.
func mandatoryDenies(env Env, dirs SessionDirs) (Denies, error) {
	if !filepath.IsAbs(env.Home) || !filepath.IsAbs(env.HelperRoot) || !filepath.IsAbs(env.TempParent) {
		return Denies{}, &RightsError{Kind: ErrSetup, Err: errors.New("home or helper temp folders are not set")}
	}
	paths := MandatoryDenyPaths(env.Home)
	// TempParent covers other helpers' roots and other sessions' folders;
	// the helper root and ConfigDir are listed too in case they move.
	paths = append(paths, env.TempParent, env.HelperRoot, dirs.Config)
	for _, extra := range env.ExtraFullDenies {
		if filepath.IsAbs(extra) {
			paths = append(paths, extra)
		}
	}
	var denies Denies
	for _, path := range paths {
		canonical, err := canonicalMaybeMissing(path)
		if err != nil {
			return Denies{}, &RightsError{Kind: ErrSetup, Err: err}
		}
		denies.Full = append(denies.Full, canonical)
	}
	if env.HelperExe != "" {
		exe, err := canonicalFile(env.HelperExe)
		if err != nil {
			return Denies{}, &RightsError{Kind: ErrSetup, Err: err}
		}
		denies.Write = []OwnedPath{{Path: filepath.Dir(exe)}}
		denies.HelperExe = exe
	}
	write, err := writeDenies(env)
	if err != nil {
		return Denies{}, err
	}
	for _, path := range write {
		if !slices.ContainsFunc(denies.Write, func(have OwnedPath) bool { return have.Path == path.Path }) {
			denies.Write = append(denies.Write, path)
		}
	}
	return denies, nil
}

// writeDenies lists the persistence paths under home, the agy account
// homes present now and the caller's extra paths, canonical. A path that
// covers home itself (a PATH entry such as $HOME or /) is skipped: it would
// refuse every write grant.
func writeDenies(env Env) ([]OwnedPath, error) {
	var paths []OwnedPath
	for _, rel := range persistencePaths {
		paths = append(paths, OwnedPath{Path: filepath.Join(env.Home, rel.Path), Owner: rel.Owner})
	}
	accounts, _ := filepath.Glob(filepath.Join(env.Home, agyAccountGlob))
	for _, account := range accounts {
		paths = append(paths, OwnedPath{Path: account, Owner: OwnerAgy})
	}
	paths = append(paths, env.ExtraWriteDenies...)
	home, err := canonicalMaybeMissing(env.Home)
	if err != nil {
		return nil, &RightsError{Kind: ErrSetup, Err: err}
	}
	out := make([]OwnedPath, 0, len(paths))
	for _, path := range paths {
		if !filepath.IsAbs(path.Path) {
			continue
		}
		canonical, err := canonicalMaybeMissing(path.Path)
		if err != nil {
			return nil, &RightsError{Kind: ErrSetup, Err: err}
		}
		var found []OwnedPath
		var unresolved []string
		switch {
		case canonical != home && !within(home, canonical):
			found = []OwnedPath{{Path: canonical, Owner: path.Owner}}
			unresolved = []string{path.Path}
		case path.Search:
			for _, name := range CLIBinaryNames {
				found = append(found, OwnedPath{Path: filepath.Join(canonical, name), Owner: path.Owner})
				unresolved = append(unresolved, filepath.Join(path.Path, name))
			}
		}
		// Each symlink on the way is denied too, at its own place.
		for _, original := range unresolved {
			for _, link := range linkEntries(original) {
				if link.Path != home && !within(home, link.Path) && filepath.Clean(env.Home) != link.Path &&
					!within(filepath.Clean(env.Home), link.Path) {
					link.Owner = path.Owner
					found = append(found, link)
				}
			}
		}
		found = append(found, linkTargetDenies(path)...)
		for _, add := range found {
			if !slices.ContainsFunc(out, func(have OwnedPath) bool { return have.Path == add.Path }) {
				out = append(out, add)
			}
		}
	}
	return out, nil
}

// linkTargetDenies names where each symlink met on a denied path leads (a
// file link, a chain, a dangling link), as plain denies of the same owner:
// Seatbelt judges the resolved path, so the link's own name is not enough.
func linkTargetDenies(path OwnedPath) []OwnedPath {
	if path.Search {
		return nil
	}
	var out []OwnedPath
	for _, link := range linkEntries(path.Path) {
		if target := followedTarget(link.Path); target != "" && target != link.Path {
			out = append(out, OwnedPath{Path: target, Owner: path.Owner})
		}
	}
	return out
}

// followedTarget follows link through its chain, also when the end is
// missing, and returns the canonical path it ends at.
func followedTarget(link string) string {
	current := link
	for hops := 0; hops < maxLinkHops; hops++ {
		info, err := os.Lstat(current)
		if err != nil || info.Mode()&os.ModeSymlink == 0 {
			break
		}
		target, err := os.Readlink(current)
		if err != nil {
			return ""
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(filepath.Dir(current), target)
		}
		current = target
	}
	canonical, err := canonicalMaybeMissing(current)
	if err != nil {
		return ""
	}
	if file, err := canonicalFile(canonical); err == nil {
		return file
	}
	return canonical
}

// maxLinkHops bounds the symlinks followed while resolving one path.
const maxLinkHops = 40

// ConfigFileTargets follows each settings file of a CLI through its
// symlinks. Every symlink entry met on the way (a file or a folder link,
// also in the middle of a chain) that lies outside root (the CLI's real
// settings folder), and the final file, is returned as a write deny: a
// session that could change or repoint it would change the CLI's settings
// for a later run. Links met while resolving root itself are left to root's
// own deny. outside names the files that point out of root, for the status
// reasons. A file that does not exist is skipped.
func ConfigFileTargets(root string, files []string) (paths []OwnedPath, outside []string) {
	canonicalRoot, err := canonicalMaybeMissing(root)
	if err != nil {
		return nil, nil
	}
	rootLinks := linkEntries(root)
	inRoot := func(path string) bool {
		if path == canonicalRoot || within(path, canonicalRoot) {
			return true
		}
		return slices.ContainsFunc(rootLinks, func(link OwnedPath) bool { return link.Path == path })
	}
	add := func(hop OwnedPath) {
		if !slices.ContainsFunc(paths, func(have OwnedPath) bool { return have.Path == hop.Path }) {
			paths = append(paths, hop)
		}
	}
	for _, file := range files {
		final, err := filepath.EvalSymlinks(file)
		if err != nil {
			continue
		}
		if final, err = canonicalFile(final); err != nil {
			continue
		}
		left := false
		for _, hop := range append(linkEntries(file), OwnedPath{Path: final}) {
			if inRoot(hop.Path) {
				continue
			}
			left = true
			add(hop)
		}
		if left {
			outside = append(outside, filepath.Base(file))
		}
	}
	return paths, outside
}

// linkEntries resolves path one name at a time and returns every symlink
// met on the way, in the middle or at the end, including links inside link
// targets. Each is named by its folder's canonical path plus its own name,
// with the canonical path it leads to. Resolution stops at the first name
// that does not exist.
func linkEntries(path string) []OwnedPath {
	if !filepath.IsAbs(path) {
		return nil
	}
	var links []OwnedPath
	pending := splitPath(path)
	current := string(filepath.Separator)
	for hops := 0; len(pending) > 0; {
		name := pending[0]
		pending = pending[1:]
		if name == ".." {
			current = filepath.Dir(current)
			continue
		}
		next := filepath.Join(current, name)
		info, err := os.Lstat(next)
		if err != nil {
			break
		}
		if info.Mode()&os.ModeSymlink == 0 {
			current = next
			continue
		}
		if hops++; hops > maxLinkHops {
			break
		}
		target, err := os.Readlink(next)
		if err != nil {
			break
		}
		if folder, err := openCanonical(current, false); err == nil {
			resolved := resolvedCanonical(next)
			links = append(links, OwnedPath{Path: filepath.Join(folder, name), LinkTarget: resolved})
		}
		if filepath.IsAbs(target) {
			current = string(filepath.Separator)
		}
		pending = append(splitPath(target), pending...)
	}
	return links
}

// resolvedCanonical is where path leads after every symlink, canonical; a
// dangling link keeps the canonical form of what it names.
func resolvedCanonical(path string) string {
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		real = path
	}
	if info, err := os.Stat(real); err == nil && !info.IsDir() {
		if file, err := canonicalFile(real); err == nil {
			return file
		}
	}
	canonical, err := canonicalMaybeMissing(real)
	if err != nil {
		return real
	}
	return canonical
}

func splitPath(path string) []string {
	var parts []string
	for _, part := range strings.Split(path, string(filepath.Separator)) {
		if part != "" && part != "." {
			parts = append(parts, part)
		}
	}
	return parts
}

// canonicalMaybeMissing canonicalizes the deepest folder of path that can be
// opened and appends the rest unchanged. A missing part, a part the user
// cannot open, or a file where a folder should be does not fail: the deny
// still names the right place under its canonical parent.
func canonicalMaybeMissing(path string) (string, error) {
	rest := ""
	for dir := filepath.Clean(path); ; dir = filepath.Dir(dir) {
		canonical, err := openCanonical(dir, false)
		if err == nil {
			return filepath.Join(canonical, rest), nil
		}
		if !climbable(err) || dir == filepath.Dir(dir) {
			return "", err
		}
		rest = filepath.Join(filepath.Base(dir), rest)
	}
}

func climbable(err error) bool {
	return errors.Is(err, fs.ErrNotExist) || errors.Is(err, fs.ErrPermission) ||
		errors.Is(err, syscall.ENOTDIR) || errors.Is(err, errNotDirectory)
}

// canonicalFile names an existing file by the canonical path of its folder
// and the name stored on disk, after following symlinks.
func canonicalFile(path string) (string, error) {
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(real)
	if err != nil {
		return "", err
	}
	if info.IsDir() {
		return "", errors.New("helper executable is a folder")
	}
	dir, err := openCanonical(filepath.Dir(real), false)
	if err != nil {
		return "", err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return filepath.Join(dir, filepath.Base(real)), nil
	}
	for _, entry := range entries {
		if found, err := os.Stat(filepath.Join(dir, entry.Name())); err == nil && os.SameFile(found, info) {
			return filepath.Join(dir, entry.Name()), nil
		}
	}
	return filepath.Join(dir, filepath.Base(real)), nil
}

// refuseProtected rejects a granted folder that is, or is inside, a
// mandatory deny, and a write grant at or inside a write deny. A grant above
// one stays allowed; the deny covers it.
func refuseProtected(folders []Folder, denies Denies) error {
	for _, folder := range folders {
		if !folder.Access.allowed() {
			continue
		}
		for _, deny := range denies.Full {
			if folder.Path == deny || within(folder.Path, deny) {
				return &RightsError{Kind: ErrProtected, Path: folder.Path}
			}
		}
		if folder.Access != ReadWrite {
			continue
		}
		for _, write := range denies.Write {
			if folder.Path == write.Path || within(folder.Path, write.Path) {
				return &RightsError{Kind: ErrWriteProtected, Path: folder.Path}
			}
		}
	}
	return nil
}

// CanonicalPath names path as the denies do: the canonical path of its
// deepest folder that can be opened, plus the rest unchanged.
func CanonicalPath(path string) (string, error) { return canonicalMaybeMissing(path) }
