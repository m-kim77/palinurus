package sandbox

import (
	"slices"
	"testing"
)

func TestBuildGroupsNestedOffInsideReadWrite(t *testing.T) {
	plan := Build([]Folder{
		{Path: "/Users/me/storefront", Access: ReadWrite},
		{Path: "/Users/me/storefront/주문 내역", Access: Off},
		{Path: "/Users/me/상품 사진", Access: ReadOnly},
		{Path: "/Users/me/개인", Access: Off},
	}, true, SessionDirs{Temp: "/t/s-1"}, Denies{})
	check := func(name string, got, want []string) {
		t.Helper()
		if !slices.Equal(got, want) {
			t.Errorf("%s = %q; want %q", name, got, want)
		}
	}
	check("rw", plan.ReadWrite(), []string{"/Users/me/storefront"})
	check("ro", plan.ReadOnly(), []string{"/Users/me/상품 사진"})
	check("off inside", plan.OffInsideAllowed(), []string{"/Users/me/storefront/주문 내역"})
	check("off", plan.Off(), []string{"/Users/me/개인"})
	if !plan.Internet() || plan.TempDir() != "/t/s-1" {
		t.Fatalf("internet %v, temp %q", plan.Internet(), plan.TempDir())
	}
}

func TestBuildDeeperPathWins(t *testing.T) {
	plan := Build([]Folder{
		{Path: "/p/off", Access: Off},
		{Path: "/p/off/inner", Access: ReadWrite},
		{Path: "/p/off/inner/secret", Access: Off},
		{Path: "/p/ro", Access: ReadOnly},
		{Path: "/p/ro/out", Access: ReadWrite},
		{Path: "/p/ro-sibling", Access: Off},
	}, false, SessionDirs{Temp: "/t"}, Denies{})
	if got := plan.ReadWrite(); !slices.Equal(got, []string{"/p/off/inner", "/p/ro/out"}) {
		t.Errorf("rw = %q", got)
	}
	if got := plan.OffInsideAllowed(); !slices.Equal(got, []string{"/p/off/inner/secret"}) {
		t.Errorf("off inside = %q", got)
	}
	// /p/ro-sibling shares a prefix with /p/ro but is not inside it.
	if got := plan.Off(); !slices.Equal(got, []string{"/p/off", "/p/ro-sibling"}) {
		t.Errorf("off = %q", got)
	}
}

func TestBuildMergesDuplicatesToStricterRight(t *testing.T) {
	plan := Build([]Folder{
		{Path: "/a", Access: ReadWrite},
		{Path: "/b", Access: ReadWrite},
		{Path: "/a", Access: ReadOnly},
		{Path: "/b", Access: Off},
		{Path: "/b", Access: ReadWrite},
	}, false, SessionDirs{Temp: "/t"}, Denies{})
	want := []Folder{{Path: "/a", Access: ReadOnly}, {Path: "/b", Access: Off}}
	if got := plan.Folders(); !slices.Equal(got, want) {
		t.Fatalf("folders = %+v; want %+v", got, want)
	}
}

func TestStartDirOrder(t *testing.T) {
	for _, tc := range []struct {
		name    string
		folders []Folder
		want    string
	}{
		{"first rw", []Folder{{"/ro", ReadOnly}, {"/rw1", ReadWrite}, {"/rw2", ReadWrite}}, "/rw1"},
		{"first ro", []Folder{{"/off", Off}, {"/ro1", ReadOnly}, {"/ro2", ReadOnly}}, "/ro1"},
		{"temp when only off", []Folder{{"/off", Off}}, "/t/s-1"},
		{"temp when no folders", nil, "/t/s-1"},
	} {
		if got := Build(tc.folders, false, SessionDirs{Temp: "/t/s-1"}, Denies{}).StartDir(); got != tc.want {
			t.Errorf("%s: start = %q; want %q", tc.name, got, tc.want)
		}
	}
}

func TestPlanReturnsCopies(t *testing.T) {
	denies := []string{"/deny"}
	plan := Build([]Folder{{"/a", ReadWrite}}, false, SessionDirs{Temp: "/t"}, Denies{Full: denies})
	plan.ReadWrite()[0] = "/"
	plan.Folders()[0].Access = Off
	plan.MandatoryDenies()[0] = "/"
	denies[0] = "/"
	if plan.ReadWrite()[0] != "/a" || plan.Folders()[0].Access != ReadWrite || plan.MandatoryDenies()[0] != "/deny" {
		t.Fatal("a caller changed the plan")
	}
	var none *Plan
	if none.TempDir() != "" || none.SessionDir() != "" {
		t.Fatal("nil plan has session folders")
	}
}
