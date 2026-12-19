//go:build !darwin

package sandbox

import (
	"errors"
	"io"
	"os"
	"path/filepath"
)

var errNotDirectory = errors.New("not a directory")

// openCanonical is a best-effort fallback: folder protection is only built
// for macOS (design §9), where F_GETPATH gives the canonical path.
func openCanonical(path string, needRead bool) (string, error) {
	dir, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer dir.Close()
	info, err := dir.Stat()
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", errNotDirectory
	}
	if needRead {
		if _, err := dir.Readdirnames(1); err != nil && !errors.Is(err, io.EOF) {
			return "", err
		}
	}
	return filepath.EvalSymlinks(path)
}
