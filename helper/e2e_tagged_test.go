//go:build e2e

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestE2EBuildOffersFakeCLIOnlyWithItsScript(t *testing.T) {
	var fake *agentPreset
	for _, p := range defaultPresets(t.TempDir()) {
		if p.id == "fake-cli" {
			fake = &p
		}
	}
	if fake == nil {
		t.Fatal("e2e build lacks the fake-cli preset")
	}
	t.Setenv("PALINURUS_E2E_CLI", "")
	if d, _ := fake.adapter.Detect(); d.Installed {
		t.Fatal("fake-cli detected without PALINURUS_E2E_CLI")
	}
	script := filepath.Join(t.TempDir(), "cli")
	if err := os.WriteFile(script, []byte("#!/bin/sh\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PALINURUS_E2E_CLI", script)
	if d, _ := fake.adapter.Detect(); !d.Installed || d.Path != script {
		t.Fatalf("detection = %+v", d)
	}
}
