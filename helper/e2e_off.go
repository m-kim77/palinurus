//go:build !e2e

package main

import "github.com/m-kim77/palinurus/helper/workspace"

// Release builds carry no test-only presets and always use the real folder dialog.
func e2ePresets() []agentPreset { return nil }

func e2eFolders(real workspace.FolderAccess) workspace.FolderAccess { return real }
