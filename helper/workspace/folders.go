package workspace

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

type FolderAccess interface {
	Choose(context.Context) (string, error)
	Open(context.Context, string) error
}

type Finder struct{ Home string }

var ErrFolderSelectionCancelled = errors.New("folder selection cancelled")

// WorkspacePrompt is the prompt of the workspace folder dialog.
const WorkspacePrompt = "Choose a Palinurus workspace folder"

func (f Finder) Choose(ctx context.Context) (string, error) {
	return f.ChooseWithPrompt(ctx, WorkspacePrompt)
}

// chooseFolderScript reads the start folder and the prompt from argv, so
// neither is ever part of the script text.
const chooseFolderScript = `on run argv
  set suggestedFolder to (POSIX file (item 1 of argv)) as alias
  try
    set pickedFolder to choose folder with prompt (item 2 of argv) default location suggestedFolder
  on error number -128
    return ""
  end try
  return POSIX path of pickedFolder
end run`

// ChooseWithPrompt opens the system folder dialog with prompt. The prompt is
// passed to osascript as an argument, never spliced into the script.
func (f Finder) ChooseWithPrompt(ctx context.Context, prompt string) (string, error) {
	if runtime.GOOS != "darwin" {
		return "", errors.New("folder selection requires macOS")
	}
	suggestion := filepath.Join(f.Home, "Palinurus")
	if info, err := os.Stat(suggestion); err != nil || !info.IsDir() {
		suggestion = f.Home
	}
	cmd := exec.CommandContext(ctx, "/usr/bin/osascript", chooseFolderArgs(suggestion, prompt)...)
	// A killed osascript must not leave this call waiting on an inherited pipe.
	cmd.WaitDelay = 2 * time.Second
	data, err := cmd.Output()
	if err != nil {
		return "", err
	}
	path := strings.TrimSuffix(string(data), "\n")
	if path == "" {
		return "", ErrFolderSelectionCancelled
	}
	return path, nil
}

func chooseFolderArgs(suggestion, prompt string) []string {
	return []string{"-e", chooseFolderScript, suggestion, prompt}
}

func (Finder) Open(ctx context.Context, path string) error {
	if runtime.GOOS != "darwin" {
		return errors.New("opening folders requires macOS")
	}
	return exec.CommandContext(ctx, "/usr/bin/open", path).Run()
}
