//go:build !e2e

package main

import (
	"testing"

	"github.com/m-kim77/palinurus/helper/workspace"
)

// A release build must not know the e2e agent, even if someone sets its environment.
func TestReleaseBuildHasNoE2EPreset(t *testing.T) {
	t.Setenv("PALINURUS_E2E_CLI", "/bin/sh")
	t.Setenv("PALINURUS_E2E_FOLDER", t.TempDir())
	for _, p := range defaultPresets(t.TempDir()) {
		if p.id == "fake-cli" {
			t.Fatalf("release presets include %q", p.id)
		}
	}
	real := workspace.Finder{Home: "/nonexistent"}
	if got := e2eFolders(real); got != workspace.FolderAccess(real) {
		t.Fatalf("release folder chooser = %#v, want the real Finder", got)
	}
}
