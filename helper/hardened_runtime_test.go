package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// The sandbox lets the helper binary bind the bridge port. DYLD_INSERT_LIBRARIES
// would let a sandboxed CLI run its own code under that path, so the helper must
// be signed with the hardened runtime, which makes dyld ignore DYLD_* variables.

func requireDarwinTools(t *testing.T, tools ...string) {
	t.Helper()
	if runtime.GOOS != "darwin" {
		t.Skip("macOS only")
	}
	for _, tool := range tools {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s not available", tool)
		}
	}
}

func TestBuildScriptSignsWithHardenedRuntime(t *testing.T) {
	requireDarwinTools(t, "codesign", "go")
	if testing.Short() {
		t.Skip("builds the helper")
	}
	out := filepath.Join(t.TempDir(), "palinurus-helper")
	if msg, err := exec.Command("sh", "scripts/build.sh", out).CombinedOutput(); err != nil {
		t.Fatalf("build.sh: %v\n%s", err, msg)
	}
	info, err := exec.Command("codesign", "-dv", out).CombinedOutput()
	if err != nil {
		t.Fatalf("codesign -dv: %v\n%s", err, info)
	}
	if !strings.Contains(string(info), "runtime") {
		t.Fatalf("helper is not signed with the hardened runtime:\n%s", info)
	}
}

func TestInstallScriptResignsWithoutHardenedRuntime(t *testing.T) {
	text, err := os.ReadFile("../install.sh")
	if err != nil {
		t.Skip("install.sh not next to the helper")
	}
	if !strings.Contains(string(text), "codesign -s - --force --options runtime") {
		t.Fatal("install.sh must sign ad hoc with --options runtime")
	}
}

func TestHardenedRuntimeIgnoresDyldInsertLibraries(t *testing.T) {
	requireDarwinTools(t, "clang", "codesign")
	dir := t.TempDir()
	write := func(name, body string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		return path
	}
	marker := filepath.Join(dir, "injected")
	lib := write("inject.c", `#include <stdio.h>
__attribute__((constructor)) static void init(void) { FILE *f = fopen("`+marker+`", "w"); if (f) fclose(f); }
`)
	prog := write("prog.c", "int main(void) { return 0; }\n")
	dylib := filepath.Join(dir, "inject.dylib")
	for _, args := range [][]string{{"-dynamiclib", "-o", dylib, lib}, {"-o", filepath.Join(dir, "plain"), prog}} {
		if msg, err := exec.Command("clang", args...).CombinedOutput(); err != nil {
			t.Fatalf("clang: %v\n%s", err, msg)
		}
	}
	signed := func(name string, signArgs ...string) string {
		path := filepath.Join(dir, name)
		data, err := os.ReadFile(filepath.Join(dir, "plain"))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0o755); err != nil {
			t.Fatal(err)
		}
		args := append([]string{"-s", "-", "--force"}, signArgs...)
		if msg, err := exec.Command("codesign", append(args, path)...).CombinedOutput(); err != nil {
			t.Fatalf("codesign: %v\n%s", err, msg)
		}
		return path
	}
	runInjected := func(path string) bool {
		_ = os.Remove(marker)
		cmd := exec.Command(path)
		cmd.Env = append(os.Environ(), "DYLD_INSERT_LIBRARIES="+dylib)
		_ = cmd.Run()
		_, err := os.Stat(marker)
		return err == nil
	}
	if !runInjected(signed("soft")) {
		t.Skip("this system ignores DYLD_INSERT_LIBRARIES even without the hardened runtime")
	}
	if runInjected(signed("hard", "--options", "runtime")) {
		t.Fatal("DYLD_INSERT_LIBRARIES ran code in a hardened-runtime binary")
	}
}
