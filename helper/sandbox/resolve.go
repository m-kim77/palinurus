package sandbox

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
)

// Folder is one folder by its canonical path, with the right that applies to it.
type Folder struct {
	Path   string
	Access Access
}

// refusedRoots expose the whole disk; no right may name them.
var refusedRoots = []string{"/", "/System/Volumes/Data"}

// Resolve validates the rights and replaces every path by its canonical
// path, in the order given. Each folder must exist and be a directory; a
// folder the CLI may use must also be readable by the user.
func Resolve(rights Rights) ([]Folder, error) {
	if err := rights.Validate(); err != nil {
		return nil, err
	}
	folders := make([]Folder, 0, len(rights.Folders))
	for _, right := range rights.Folders {
		canonical, err := canonicalFolder(right.Path, right.Access)
		if err != nil {
			return nil, err
		}
		folders = append(folders, Folder{Path: canonical, Access: right.Access})
	}
	return folders, nil
}

func canonicalFolder(path string, access Access) (string, error) {
	canonical, err := openCanonical(path, access.allowed())
	if err != nil && access == Off && isPermission(err) {
		// The CLI cannot read it either, but it could chmod it back, so it
		// still needs a deny rule under its real name.
		canonical, err = unreadableCanonical(path)
	}
	if err != nil {
		return "", pathError(path, err)
	}
	for _, root := range refusedRoots {
		if canonical == root {
			return "", &RightsError{Kind: ErrRootFolder, Path: path}
		}
	}
	return canonical, nil
}

// unreadableCanonical names a folder that cannot be opened: the canonical
// path of its parent plus the stored name of the entry with the same inode.
func unreadableCanonical(path string) (string, error) {
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	target, err := os.Stat(real)
	if err != nil {
		return "", err
	}
	if !target.IsDir() {
		return "", errNotDirectory
	}
	parent, err := openCanonical(filepath.Dir(real), true)
	if err != nil {
		return "", err
	}
	entries, err := os.ReadDir(parent)
	if err != nil {
		return "", err
	}
	for _, entry := range entries {
		if info, err := os.Lstat(filepath.Join(parent, entry.Name())); err == nil && os.SameFile(info, target) {
			return filepath.Join(parent, entry.Name()), nil
		}
	}
	return "", fs.ErrNotExist
}

func isPermission(err error) bool { return errors.Is(err, fs.ErrPermission) }
