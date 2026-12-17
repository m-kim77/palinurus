package sandbox

import (
	"crypto/rand"
	"encoding/base32"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	// SessionDirPrefix starts each session folder's name: pal-s-<helper pid>-<6 letters>.
	// The helper's start-up sweep removes those whose helper is gone.
	SessionDirPrefix = "pal-s-"
	// MaxTempDirBytes keeps TMPDIR short enough that a CLI can still make a
	// Unix socket in it: macOS allows 103 bytes for a socket path.
	MaxTempDirBytes = 80

	sessionTempName   = "t"
	sessionConfigName = "c"
	// SessionMCPName is the session's MCP folder; the MCP server finds it
	// as TMPDIR's sibling.
	SessionMCPName = "m"
	// SessionTempName is the session's TMPDIR folder name.
	SessionTempName = sessionTempName
	randomNameLen   = 6
	createAttempts  = 8
)

// sharedTemp lists folders every session and user can see; §10 closes them,
// so a session folder must never be inside one.
var sharedTemp = []string{"/tmp", "/private/tmp"}

var lowerBase32 = base32.NewEncoding("abcdefghijklmnopqrstuvwxyz234567").WithPadding(base32.NoPadding)

// SessionDirs are the folders of one protected session. Root holds both and
// is removed when the session ends.
type SessionDirs struct {
	Root string
	// Temp is the CLI's TMPDIR, the only Palinurus folder it may write.
	Temp string
	// Config holds the CLI's protection settings and is never granted to it.
	Config string
	// MCP holds this session's session-env.json for the Palinurus MCP
	// server. The CLI may read it, never write it.
	MCP string
}

// NewSessionDirs makes Root, Temp, Config and MCP (all 0700) in parent, the folder
// that holds the helper's temp root. They sit beside the root rather than in
// it so TMPDIR stays short.
func NewSessionDirs(parent string, pid int) (SessionDirs, error) {
	canonicalParent, err := safeTempParent(parent)
	if err != nil {
		return SessionDirs{}, tempError(err)
	}
	root, err := makeSessionRoot(canonicalParent, pid)
	if err != nil {
		return SessionDirs{}, tempError(err)
	}
	dirs := SessionDirs{
		Root: root, Temp: filepath.Join(root, sessionTempName),
		Config: filepath.Join(root, sessionConfigName), MCP: filepath.Join(root, SessionMCPName),
	}
	if err := makePrivateDirs(dirs.Temp, dirs.Config, dirs.MCP); err != nil {
		_ = os.RemoveAll(root)
		return SessionDirs{}, tempError(err)
	}
	if len(dirs.Temp) > MaxTempDirBytes {
		_ = os.RemoveAll(root)
		return SessionDirs{}, tempError(fmt.Errorf("session temp path is %d bytes, over %d", len(dirs.Temp), MaxTempDirBytes))
	}
	return dirs, nil
}

func safeTempParent(parent string) (string, error) {
	if parent == "" || !filepath.IsAbs(parent) {
		return "", errors.New("no helper temp folder")
	}
	canonical, err := openCanonical(parent, false)
	if err != nil {
		return "", err
	}
	if inSharedTemp(canonical) {
		return "", errors.New("temp folder is inside the shared /tmp")
	}
	return canonical, nil
}

func makeSessionRoot(parent string, pid int) (string, error) {
	for range createAttempts {
		root := filepath.Join(parent, SessionDirPrefix+strconv.Itoa(pid)+"-"+randomName())
		err := os.Mkdir(root, 0o700)
		if err == nil {
			return root, os.Chmod(root, 0o700)
		}
		if !errors.Is(err, os.ErrExist) {
			return "", err
		}
	}
	return "", errors.New("could not pick a free session folder name")
}

func makePrivateDirs(dirs ...string) error {
	for _, dir := range dirs {
		if err := os.Mkdir(dir, 0o700); err != nil {
			return err
		}
		if err := os.Chmod(dir, 0o700); err != nil {
			return err
		}
	}
	return nil
}

func randomName() string {
	raw := make([]byte, 4)
	_, _ = rand.Read(raw)
	return lowerBase32.EncodeToString(raw)[:randomNameLen]
}

// SessionDirPID reads the helper pid from a session folder name made by
// NewSessionDirs. Any other name is rejected.
func SessionDirPID(name string) (int, bool) {
	rest, found := strings.CutPrefix(name, SessionDirPrefix)
	if !found {
		return 0, false
	}
	digits, suffix, found := strings.Cut(rest, "-")
	if !found || len(suffix) != randomNameLen || strings.Trim(suffix, "abcdefghijklmnopqrstuvwxyz234567") != "" {
		return 0, false
	}
	pid, err := strconv.Atoi(digits)
	return pid, err == nil && pid > 0 && strconv.Itoa(pid) == digits
}

func tempError(err error) error { return &RightsError{Kind: ErrTempFolder, Err: err} }

func inSharedTemp(path string) bool {
	for _, shared := range sharedTemp {
		if path == shared || within(path, shared) {
			return true
		}
	}
	return false
}
