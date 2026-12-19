package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/m-kim77/palinurus/helper/adapter"
	"github.com/m-kim77/palinurus/helper/audit"
	"github.com/m-kim77/palinurus/helper/mcpserver"
	"github.com/m-kim77/palinurus/helper/preset"
	"github.com/m-kim77/palinurus/helper/workspace"
	"github.com/m-kim77/palinurus/helper/workspace/template"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) > 0 {
		switch args[0] {
		case preset.FakeEchoCommand:
			if len(args) != 1 || !preset.FakeEchoEnabled() {
				return errors.New("fake-echo is disabled or its arguments are invalid")
			}
			return preset.RunEcho(os.Stdin, os.Stdout)
		case "mcp":
			ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
			defer stop()
			return mcpserver.Run(ctx, version)
		case "version", "--version":
			fmt.Println(version)
			return nil
		case "install-manifest":
			return installCurrentManifest(args[1:])
		case "guard":
			if len(args) != 1 {
				return errors.New("usage: palinurus-helper guard")
			}
			return template.RunGuard(os.Stdin, os.Stdout)
		default:
			// Chrome passes the extension origin as the host's only argument on macOS.
			if len(args) != 1 || !strings.HasPrefix(args[0], "chrome-extension://") {
				return errors.New("unknown palinurus-helper command")
			}
		}
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	// A disconnected stdout must go through the same cleanup as stdin EOF.
	signal.Ignore(syscall.SIGPIPE)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	tempParent := os.TempDir()
	tempRoot, err := openTempRoot(tempParent, os.Getpid(), processAlive)
	if err != nil {
		return err
	}
	defer os.RemoveAll(tempRoot)
	return serve(ctx, os.Stdin, os.Stdout, hostConfig{
		workspaces: workspace.NewStore(workspace.DefaultPath(home), home),
		folders:    e2eFolders(workspace.Finder{Home: home}),
		audit:      audit.New(audit.DefaultPath(home)),
		home:       home,
		tempRoot:   tempRoot,
		tempParent: tempParent,
		presets:    defaultPresets(tempRoot),
	})
}

// defaultPresets lists the agents this binary can start. Test-only presets
// come from e2ePresets, which is empty unless the binary is built with -tags e2e.
// Session files that hold the MCP token go under tempRoot.
func defaultPresets(tempRoot string) []agentPreset {
	presets := []agentPreset{
		{id: preset.FakeEchoID, name: "Fake Echo", adapter: preset.FakeEcho{}},
		{id: "claude", name: adapter.ClaudeName, adapter: adapter.Claude{TempDir: tempRoot}},
		{id: adapter.CodexID, name: adapter.CodexName, adapter: adapter.Codex{TempDir: tempRoot}},
	}
	for _, profile := range adapter.GenericProfiles() {
		presets = append(presets, agentPreset{
			id:      profile.ID,
			name:    profile.Name,
			adapter: adapter.GenericCLI{Profile: profile, TempDir: tempRoot},
		})
	}
	return append(presets, e2ePresets()...)
}
