package sandbox

import (
	"errors"
	"strings"
	"testing"
)

func rightsKind(t *testing.T, err error) ErrorKind {
	t.Helper()
	var rights *RightsError
	if !errors.As(err, &rights) {
		t.Fatalf("error = %v; want *RightsError", err)
	}
	return rights.Kind
}

func TestValidateRejectsBadInput(t *testing.T) {
	tooMany := make([]FolderRight, MaxFolders+1)
	for i := range tooMany {
		tooMany[i] = FolderRight{Path: "/Users/me/p", Access: ReadOnly}
	}
	for _, tc := range []struct {
		name   string
		rights Rights
		want   ErrorKind
	}{
		{"too many", Rights{Folders: tooMany}, ErrTooManyFolders},
		{"unknown access", Rights{Folders: []FolderRight{{Path: "/a", Access: "write"}}}, ErrUnknownAccess},
		{"empty access", Rights{Folders: []FolderRight{{Path: "/a"}}}, ErrUnknownAccess},
		{"relative", Rights{Folders: []FolderRight{{Path: "a/b", Access: ReadWrite}}}, ErrRelativePath},
		{"tilde", Rights{Folders: []FolderRight{{Path: "~/a", Access: ReadWrite}}}, ErrRelativePath},
		{"empty path", Rights{Folders: []FolderRight{{Path: "", Access: ReadWrite}}}, ErrBadPath},
		{"nul", Rights{Folders: []FolderRight{{Path: "/a\x00/b", Access: ReadWrite}}}, ErrBadPath},
		{"bad utf-8", Rights{Folders: []FolderRight{{Path: "/a\xff", Access: ReadWrite}}}, ErrBadPath},
		{"too long", Rights{Folders: []FolderRight{{Path: "/" + strings.Repeat("a", MaxPathBytes), Access: Off}}}, ErrBadPath},
	} {
		if got := rightsKind(t, tc.rights.Validate()); got != tc.want {
			t.Errorf("%s: kind = %q; want %q", tc.name, got, tc.want)
		}
	}
}

func TestValidateAcceptsBoundedList(t *testing.T) {
	folders := make([]FolderRight, MaxFolders)
	for i := range folders {
		folders[i] = FolderRight{Path: "/Users/me/p", Access: []Access{ReadWrite, ReadOnly, Off}[i%3]}
	}
	if err := (Rights{Folders: folders}).Validate(); err != nil {
		t.Fatal(err)
	}
	if err := (Rights{}).Validate(); err != nil {
		t.Fatalf("no folders: %v", err)
	}
}

func TestErrorsNeverShowFullPath(t *testing.T) {
	err := &RightsError{Kind: ErrNotFound, Path: "/Users/someone/secret/주문 내역"}
	if msg := err.UserMessage(); !strings.Contains(msg, "‘주문 내역’") || strings.Contains(msg, "/Users") {
		t.Fatalf("user message = %q", msg)
	}
	if strings.Contains(err.Error(), "/Users") {
		t.Fatalf("log message = %q", err.Error())
	}
	odd := &RightsError{Kind: ErrBadPath, Path: "/a/b\nc"}
	if msg := odd.UserMessage(); strings.Contains(msg, "\n") {
		t.Fatalf("control character in %q", msg)
	}
}
