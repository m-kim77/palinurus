package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestInstallManifest(t *testing.T) {
	home := t.TempDir()
	executable := filepath.Join(home, "Library", "Application Support", "Palinurus", "bin", "palinurus-helper")
	manifestPath := filepath.Join(home, "Library", "Application Support", "Google", "Chrome",
		"NativeMessagingHosts", "com.palinurus.helper.json")
	devID := "abcdefghijklmnopabcdefghijklmnop"
	storeOrigin := "chrome-extension://miecandkblgfibcpkblefnkpolennldb/"

	for _, test := range []struct {
		args    []string
		origins []string
	}{
		{nil, []string{storeOrigin}},
		{[]string{"--dev-id", devID}, []string{storeOrigin, "chrome-extension://" + devID + "/"}},
		{[]string{"--dev-id", storeExtensionID}, []string{storeOrigin}},
	} {
		if err := installManifest(test.args, home, executable); err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(manifestPath)
		if err != nil {
			t.Fatal(err)
		}
		var manifest nativeManifest
		if err := json.Unmarshal(raw, &manifest); err != nil {
			t.Fatal(err)
		}
		if manifest.Name != "com.palinurus.helper" || manifest.Description != "Palinurus helper" ||
			manifest.Path != executable || manifest.Type != "stdio" || !slices.Equal(manifest.AllowedOrigins, test.origins) {
			t.Fatalf("manifest = %+v", manifest)
		}
	}
	if err := installManifest([]string{"--dev-id", "not-a-chrome-id"}, home, executable); err == nil {
		t.Fatal("invalid development ID accepted")
	}
	if err := installManifest(nil, home, "relative/path"); err == nil {
		t.Fatal("relative executable path accepted")
	}
}
