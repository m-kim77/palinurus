package workspace

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

type FolderAccess interface {
	Choose(context.Context) (string, error)
	Open(context.Context, string) error
}

type Finder struct{ Home string }

var ErrFolderSelectionCancelled = errors.New("folder selection cancelled")

func (f Finder) Choose(ctx context.Context) (string, error) {
	if runtime.GOOS != "darwin" {
		return "", errors.New("folder selection requires macOS")
	}
	suggestion := filepath.Join(f.Home, "Palinurus")
	if info, err := os.Stat(suggestion); err != nil || !info.IsDir() {
		suggestion = f.Home
	}
	const script = `on run argv
  set suggestedFolder to (POSIX file (item 1 of argv)) as alias
  try
    set workspaceFolder to choose folder with prompt "Choose a Palinurus workspace folder" default location suggestedFolder
  on error number -128
    return ""
  end try
  return POSIX path of workspaceFolder
end run`
	data, err := exec.CommandContext(ctx, "/usr/bin/osascript", "-e", script, suggestion).Output()
	if err != nil {
		return "", err
	}
	path := strings.TrimSuffix(string(data), "\n")
	if path == "" {
		return "", ErrFolderSelectionCancelled
	}
	return path, nil
}

func (Finder) Open(ctx context.Context, path string) error {
	if runtime.GOOS != "darwin" {
		return errors.New("opening folders requires macOS")
	}
	return exec.CommandContext(ctx, "/usr/bin/open", path).Run()
}
