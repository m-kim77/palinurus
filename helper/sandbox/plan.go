package sandbox

import (
	"path/filepath"
	"slices"
	"strings"
)

// Plan is the resolved folder layout of one protected session, grouped as in
// §4.1. It is read-only after Build: every accessor returns a copy. Per-CLI
// protection settings are built from it in later steps.
//
// The groups are disjoint. Nested folders keep their own right (the deeper
// path wins), so a read-only folder inside a read-write one is listed in
// ReadOnly and its parent in ReadWrite; CLIs whose rules do not already let
// the deeper path win must add a write deny for it.
type Plan struct {
	folders          []Folder
	readWrite        []string
	readOnly         []string
	off              []string
	offInsideAllowed []string
	denies           Denies
	dirs             SessionDirs
	startDir         string
	internet         bool
}

// Build merges and groups canonical folders. dirs are the session's own
// folders, already created; denies are the mandatory denies.
func Build(folders []Folder, internet bool, dirs SessionDirs, denies Denies) *Plan {
	merged := mergeDuplicates(folders)
	denies = Denies{Full: slices.Clone(denies.Full), Write: slices.Clone(denies.Write), HelperExe: denies.HelperExe}
	p := &Plan{folders: merged, dirs: dirs, internet: internet, denies: denies}
	for _, folder := range merged {
		switch {
		case folder.Access == ReadWrite:
			p.readWrite = append(p.readWrite, folder.Path)
		case folder.Access == ReadOnly:
			p.readOnly = append(p.readOnly, folder.Path)
		case insideAllowed(folder.Path, merged):
			p.offInsideAllowed = append(p.offInsideAllowed, folder.Path)
		default:
			p.off = append(p.off, folder.Path)
		}
	}
	p.startDir = startDir(p)
	return p
}

// mergeDuplicates keeps the first position of a path and its strictest right.
func mergeDuplicates(folders []Folder) []Folder {
	merged := make([]Folder, 0, len(folders))
	index := make(map[string]int, len(folders))
	for _, folder := range folders {
		at, seen := index[folder.Path]
		if !seen {
			index[folder.Path] = len(merged)
			merged = append(merged, folder)
			continue
		}
		if folder.Access.strictness() > merged[at].Access.strictness() {
			merged[at].Access = folder.Access
		}
	}
	return merged
}

// insideAllowed reports whether the nearest listed ancestor of path is a
// folder the CLI may read, so an explicit deny is needed.
func insideAllowed(path string, folders []Folder) bool {
	nearest := ""
	var access Access
	for _, folder := range folders {
		if within(path, folder.Path) && len(folder.Path) > len(nearest) {
			nearest, access = folder.Path, folder.Access
		}
	}
	return nearest != "" && access.allowed()
}

// within reports whether child is strictly inside parent.
func within(child, parent string) bool {
	prefix := parent
	if !strings.HasSuffix(prefix, string(filepath.Separator)) {
		prefix += string(filepath.Separator)
	}
	return strings.HasPrefix(child, prefix)
}

// startDir follows §4.4: the first read-write folder, else the first
// read-only folder, else the session temp folder.
func startDir(p *Plan) string {
	if len(p.readWrite) > 0 {
		return p.readWrite[0]
	}
	if len(p.readOnly) > 0 {
		return p.readOnly[0]
	}
	return p.dirs.Temp
}

// Folders returns every folder after merging, in the user's order.
func (p *Plan) Folders() []Folder { return slices.Clone(p.folders) }

// ReadWrite returns the folders the CLI may read and write.
func (p *Plan) ReadWrite() []string { return slices.Clone(p.readWrite) }

// ReadOnly returns the folders the CLI may only read.
func (p *Plan) ReadOnly() []string { return slices.Clone(p.readOnly) }

// Off returns folders set to off that are not inside an allowed folder; the
// allow-list already keeps them out.
func (p *Plan) Off() []string { return slices.Clone(p.off) }

// OffInsideAllowed returns folders set to off inside an allowed folder; each
// needs an explicit deny rule (§4.1).
func (p *Plan) OffInsideAllowed() []string { return slices.Clone(p.offInsideAllowed) }

// MandatoryDenies returns folders the CLI must neither read nor write, even
// inside a granted folder: Palinurus's state, the browsers'
// NativeMessagingHosts folders and the whole temp parent (every helper root
// and every session folder, ConfigDir included). Each per-CLI step must add
// them as explicit read and write denies, then re-open DenyExceptions on top.
func (p *Plan) MandatoryDenies() []string { return slices.Clone(p.denies.Full) }

// WriteDenies returns paths the CLI must not write even inside a granted
// folder, while reads still follow the grants: the folder holding the helper
// binary, shell startup files, launch agents, the supported CLIs' settings
// and the folders the helper finds CLI binaries in. Some are shared folders
// such as /usr/local/bin, so they must never become read denies.
func (p *Plan) WriteDenies() []string {
	paths := make([]string, 0, len(p.denies.Write))
	for _, write := range p.denies.Write {
		paths = append(paths, write.Path)
	}
	return paths
}

// WriteDenyEntries returns the write denies with their owner, and for a
// symlink entry the canonical path it leads to (OwnedPath.LinkTarget).
func (p *Plan) WriteDenyEntries() []OwnedPath { return slices.Clone(p.denies.Write) }

// OwnWriteDenies returns the write denies that are owner's own state. A CLI
// wrapped whole by sandbox-exec must write them, so its per-CLI step
// re-opens exactly these; every other CLI keeps them write-denied. Symlink
// entries are left out: no CLI needs to repoint its own folder's link.
func (p *Plan) OwnWriteDenies(owner string) []string {
	var paths []string
	for _, write := range p.denies.Write {
		if owner != "" && write.Owner == owner && write.LinkTarget == "" {
			paths = append(paths, write.Path)
		}
	}
	return paths
}

// HelperExe returns the canonical helper binary, or "" when unknown or for
// a nil Plan.
func (p *Plan) HelperExe() string {
	if p == nil {
		return ""
	}
	return p.denies.HelperExe
}

// DenyExceptions returns the paths inside the denies that this session
// still uses, with their right: TempDir read-write, MCPDir read-only and the
// helper binary read-only (read and exec, so the CLI can start the Palinurus
// MCP server). Rules for them must win over the denies (more specific path).
func (p *Plan) DenyExceptions() []Folder {
	exceptions := []Folder{{Path: p.dirs.Temp, Access: ReadWrite}, {Path: p.dirs.MCP, Access: ReadOnly}}
	if p.denies.HelperExe != "" {
		exceptions = append(exceptions, Folder{Path: p.denies.HelperExe, Access: ReadOnly})
	}
	return exceptions
}

// ConfigDir returns the folder for this session's CLI protection settings.
// It is never granted to the CLI and is covered by MandatoryDenies.
// A nil Plan has none.
func (p *Plan) ConfigDir() string {
	if p == nil {
		return ""
	}
	return p.dirs.Config
}

// MCPDir returns the folder holding this session's session-env.json for
// the Palinurus MCP server. The CLI may read it but never write it.
func (p *Plan) MCPDir() string {
	if p == nil {
		return ""
	}
	return p.dirs.MCP
}

// SessionDir returns the folder holding TempDir, ConfigDir and MCPDir; it is removed
// when the session ends. A nil Plan has none.
func (p *Plan) SessionDir() string {
	if p == nil {
		return ""
	}
	return p.dirs.Root
}

// TempDir returns the session temp folder, passed to the CLI as TMPDIR. A
// nil Plan (no protection requested) has none.
func (p *Plan) TempDir() string {
	if p == nil {
		return ""
	}
	return p.dirs.Temp
}

// StartDir returns the CLI start folder of §4.4.
func (p *Plan) StartDir() string { return p.startDir }

// Internet reports whether the user allowed internet access for the session.
func (p *Plan) Internet() bool { return p.internet }
