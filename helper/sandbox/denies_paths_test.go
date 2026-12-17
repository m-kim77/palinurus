package sandbox

import (
	"path/filepath"
	"slices"
	"testing"
)

func TestMandatoryDenyPathsListsEveryHomeRelativeFolder(t *testing.T) {
	// Arrange
	home := "/Users/someone"

	// Act
	paths := MandatoryDenyPaths(home)

	// Assert
	want := []string{systemChromeHostsDir, filepath.Join(home, palinurusStateDir), filepath.Join(home, "Library/Keychains")}
	for _, rel := range chromeHostDirs {
		want = append(want, filepath.Join(home, rel))
	}
	if !slices.Equal(paths, want) {
		t.Fatalf("paths = %q; want %q", paths, want)
	}
}

func TestMandatoryDenyPathsWithoutHomeKeepsTheSystemFolder(t *testing.T) {
	// Act
	paths := MandatoryDenyPaths("")

	// Assert
	if !slices.Equal(paths, []string{systemChromeHostsDir}) {
		t.Fatalf("paths = %q", paths)
	}
}

func TestPrepareDeniesExactlyTheMandatoryDenyPaths(t *testing.T) {
	// Arrange
	env := newTestEnv(t)

	// Act
	plan, err := prepare(t, env.Env)
	if err != nil {
		t.Fatal(err)
	}

	// Assert
	for _, path := range MandatoryDenyPaths(env.home) {
		canonical, err := CanonicalPath(path)
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Contains(plan.MandatoryDenies(), canonical) {
			t.Errorf("%s is not among the plan's mandatory denies %q", canonical, plan.MandatoryDenies())
		}
	}
}
