//go:build e2e

package preset

import (
	"context"
	"encoding/json"
	"errors"
	"os"

	"github.com/m-kim77/palinurus/helper/session"
)

// FakeCLIID names the e2e-only agent. This file is compiled only with -tags e2e,
// so release binaries do not contain the preset and reject the id as unknown.
const FakeCLIID = "fake-cli"

// FakeCLI runs the script named by $PALINURUS_E2E_CLI in the session's PTY.
// The script gets the generated MCP env block as a file, exactly the values an
// adapter would write into a CLI's MCP config, plus the helper's own path so it
// can start `palinurus-helper mcp` the way the CLI would.
type FakeCLI struct{ session.PTYAdapter }

func (FakeCLI) Detect() (session.Detection, error) {
	path := os.Getenv("PALINURUS_E2E_CLI")
	if info, err := os.Stat(path); path == "" || err != nil || info.IsDir() {
		return session.Detection{}, nil
	}
	return session.Detection{Installed: true, Path: path, Version: "e2e"}, nil
}

func (FakeCLI) Capabilities() session.Capabilities {
	return session.Capabilities{Tier: "experimental", Modes: []string{"developer"}}
}

func (a FakeCLI) ConfigureMcp(s *session.Session) (session.LaunchSpec, error) { return a.Start(s) }

func (a FakeCLI) Resume(s *session.Session, _ string) (session.LaunchSpec, error) { return a.Start(s) }

func (a FakeCLI) Start(s *session.Session) (session.LaunchSpec, error) {
	detection, err := a.Detect()
	if err != nil || !detection.Installed {
		return session.LaunchSpec{}, errors.New("fake-cli: PALINURUS_E2E_CLI is not set to an existing script")
	}
	executable, err := os.Executable()
	if err != nil {
		return session.LaunchSpec{}, err
	}
	spec := session.LaunchSpec{Path: detection.Path}
	s.PrepareMCP(&spec)
	file, err := os.CreateTemp("", "palinurus-e2e-mcp-*.json")
	if err != nil {
		return session.LaunchSpec{}, err
	}
	defer file.Close()
	spec.TempFiles = []string{file.Name()}
	if err := os.Chmod(file.Name(), 0600); err != nil {
		return spec, err
	}
	if err := json.NewEncoder(file).Encode(spec.MCPEnv); err != nil {
		return spec, err
	}
	spec.Args = []string{file.Name(), os.Getenv("PALINURUS_E2E_DIR"), executable}
	return spec, nil
}

// FakeFolders answers every folder dialog with Path.
type FakeFolders struct{ Path string }

func (f FakeFolders) Choose(context.Context) (string, error) { return f.Path, nil }
func (FakeFolders) Open(context.Context, string) error       { return nil }
