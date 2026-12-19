// Package sandbox turns the folder rights a user picked for one CLI session
// into a plan that per-CLI protection settings are built from
// (design/0.1.3-cli-sandbox.ko.md §4, §7).
package sandbox

import (
	"path/filepath"
	"strings"
	"unicode/utf8"
)

// Access is the right the user gave one folder for one session.
type Access string

const (
	ReadWrite Access = "rw"
	ReadOnly  Access = "ro"
	Off       Access = "off"
)

const (
	// MaxFolders bounds the folder list in one start message.
	MaxFolders = 64
	// MaxPathBytes matches macOS PATH_MAX.
	MaxPathBytes = 1024
)

// FolderRight is one entry of the start message's rights list.
type FolderRight struct {
	Path   string `json:"path"`
	Access Access `json:"access"`
}

// Rights is the optional `rights` object of the start message.
type Rights struct {
	Folders  []FolderRight `json:"folders"`
	Internet bool          `json:"internet"`
}

func (a Access) valid() bool { return a == ReadWrite || a == ReadOnly || a == Off }

// allowed reports whether the CLI may read the folder.
func (a Access) allowed() bool { return a == ReadWrite || a == ReadOnly }

// strictness orders rights for merging duplicates: the higher one wins.
func (a Access) strictness() int {
	switch a {
	case Off:
		return 2
	case ReadOnly:
		return 1
	default:
		return 0
	}
}

// Validate checks the rights as received, before touching the filesystem.
func (r Rights) Validate() error {
	if len(r.Folders) > MaxFolders {
		return &RightsError{Kind: ErrTooManyFolders}
	}
	for _, folder := range r.Folders {
		if err := folder.validate(); err != nil {
			return err
		}
	}
	return nil
}

func (f FolderRight) validate() error {
	if !f.Access.valid() {
		return &RightsError{Kind: ErrUnknownAccess, Path: f.Path}
	}
	switch {
	case f.Path == "", len(f.Path) > MaxPathBytes, strings.ContainsRune(f.Path, 0), !utf8.ValidString(f.Path):
		return &RightsError{Kind: ErrBadPath, Path: f.Path}
	case !filepath.IsAbs(f.Path):
		return &RightsError{Kind: ErrRelativePath, Path: f.Path}
	}
	return nil
}
