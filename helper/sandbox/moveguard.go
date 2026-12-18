package sandbox

import (
	"path/filepath"
	"slices"
)

// MoveGuards returns the folders that must not be moved, replaced or
// removed so that a protected path (a write deny, a folder the CLI may not
// read) stays where the rules name it. A rule names a path, not a file: with
// a read-write folder around it, "mv grant/dot grant/dot2" followed by
// "ln -s grant/evil grant/dot" puts something else behind the name, or
// carries a denied folder to a name no rule knows. For each protected path
// inside one of roots (the read-write folders), every folder between the
// root (not included) and the path (not included) is returned, canonical
// and sorted. All paths must be canonical.
func MoveGuards(roots, protected []string) []string {
	var guards []string
	for _, path := range protected {
		for _, root := range roots {
			if !within(path, root) {
				continue
			}
			for dir := filepath.Dir(path); within(dir, root); dir = filepath.Dir(dir) {
				if !slices.Contains(guards, dir) {
					guards = append(guards, dir)
				}
			}
		}
	}
	slices.Sort(guards)
	return guards
}
