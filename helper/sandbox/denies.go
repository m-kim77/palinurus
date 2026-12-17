package sandbox

import (
	"errors"
	"io/fs"
	"path/filepath"
	"syscall"
)

// Env is where Palinurus keeps its own files on this machine.
type Env struct {
	Home string
	// TempParent holds the helper's temp root and the session folders.
	TempParent string
	// HelperRoot is the helper's private temp root (MCP tokens).
	HelperRoot string
	// HelperExe is the running helper binary; its folder is denied so a dev
	// build inside a granted project cannot be replaced. Empty skips it.
	HelperExe string
	PID       int
}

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

// mandatoryDenies lists folders the CLI must never read or write, even
// inside a folder the user granted. Paths are canonical; a folder that does
// not exist yet keeps its canonical parent so a later create is still denied.
func mandatoryDenies(env Env, dirs SessionDirs) ([]string, error) {
	if !filepath.IsAbs(env.Home) || !filepath.IsAbs(env.HelperRoot) || !filepath.IsAbs(env.TempParent) {
		return nil, &RightsError{Kind: ErrSetup, Err: errors.New("home or helper temp folders are not set")}
	}
	paths := []string{filepath.Join(env.Home, palinurusStateDir)}
	for _, rel := range chromeHostDirs {
		paths = append(paths, filepath.Join(env.Home, rel))
	}
	// TempParent covers other helpers' roots and other sessions' folders;
	// the helper root and ConfigDir are listed too in case they move.
	paths = append(paths, systemChromeHostsDir, env.TempParent, env.HelperRoot, dirs.Config)
	if env.HelperExe != "" {
		exe, err := filepath.EvalSymlinks(env.HelperExe)
		if err != nil {
			return nil, &RightsError{Kind: ErrSetup, Err: err}
		}
		paths = append(paths, filepath.Dir(exe))
	}
	denies := make([]string, 0, len(paths))
	for _, path := range paths {
		canonical, err := canonicalMaybeMissing(path)
		if err != nil {
			return nil, &RightsError{Kind: ErrSetup, Err: err}
		}
		denies = append(denies, canonical)
	}
	return denies, nil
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

// refuseProtected rejects a granted folder that is, or is inside, a
// mandatory deny. A grant above one stays allowed; the deny covers it.
func refuseProtected(folders []Folder, denies []string) error {
	for _, folder := range folders {
		if !folder.Access.allowed() {
			continue
		}
		for _, deny := range denies {
			if folder.Path == deny || within(folder.Path, deny) {
				return &RightsError{Kind: ErrProtected, Path: folder.Path}
			}
		}
	}
	return nil
}
