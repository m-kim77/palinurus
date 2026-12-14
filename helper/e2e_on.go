//go:build e2e

package main

import (
	"os"

	"github.com/m-kim77/palinurus/helper/preset"
	"github.com/m-kim77/palinurus/helper/workspace"
)

// Built only with -tags e2e: the fake CLI preset and a folder chooser that
// answers with $PALINURUS_E2E_FOLDER instead of opening a dialog.
func e2ePresets() []agentPreset {
	return []agentPreset{{id: preset.FakeCLIID, name: "Fake CLI", adapter: preset.FakeCLI{}}}
}

func e2eFolders(real workspace.FolderAccess) workspace.FolderAccess {
	if path := os.Getenv("PALINURUS_E2E_FOLDER"); path != "" {
		return preset.FakeFolders{Path: path}
	}
	return real
}
