package sandbox

import (
	"bufio"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

const (
	maxGitConfigSize = 1 << 20
	// maxGitIncludeDepth is git's own include limit.
	maxGitIncludeDepth = 10
	// maxIncludesPerFile and maxIncludeFiles bound what a hostile config can
	// make the helper read.
	maxIncludesPerFile = 32
	maxIncludeFiles    = 256
)

// GlobalGitConfigs are the git config files a session may read as the
// user's global config, in the order git reads them (a later one wins).
// For the process environment and each of extraEnvs (the user's shell
// environment) it takes GIT_CONFIG_GLOBAL alone when it names a file, else
// the XDG config ($XDG_CONFIG_HOME/git/config, default ~/.config/git/config)
// and ~/.gitconfig. The result is the union, so a deny covers whichever
// environment the CLI ends up with.
func GlobalGitConfigs(realHome string, extraEnvs ...map[string]string) []string {
	lookups := []func(string) string{os.Getenv}
	for _, env := range extraEnvs {
		lookups = append(lookups, func(key string) string { return env[key] })
	}
	var configs []string
	// Each path as written and where it leads: a config reached through a
	// symlinked folder is denied at its real place too.
	add := func(path string) {
		if path == "" {
			return
		}
		for _, p := range []string{path, resolvedCanonical(path)} {
			if !slices.Contains(configs, p) {
				configs = append(configs, p)
			}
		}
	}
	for _, lookup := range lookups {
		if path := lookup("GIT_CONFIG_GLOBAL"); filepath.IsAbs(path) {
			add(path)
			continue
		}
		xdg := lookup("XDG_CONFIG_HOME")
		if !filepath.IsAbs(xdg) && realHome != "" {
			xdg = filepath.Join(realHome, ".config")
		}
		if filepath.IsAbs(xdg) {
			add(filepath.Join(xdg, "git", "config"))
		}
		if realHome != "" {
			add(filepath.Join(realHome, ".gitconfig"))
		}
	}
	return configs
}

// gitConfigRead is what a git config file and the files it includes say.
type gitConfigRead struct {
	// hooksPath is the last core.hooksPath value ("" when none).
	hooksPath string
	// files are the included files (also those not made yet), as named and
	// where a symlink leads, canonical.
	files []string
	// unreadable are files that exist but could not be read whole (too
	// large, not a regular file, a read error, too many includes): what
	// they set is unknown.
	unreadable []string
}

// readGitConfig reads core.hooksPath from a git config file (the last value
// wins) and follows [include] and [includeIf] path = entries, relative to
// the including file's folder, up to git's depth limit with each file read
// once; an included file's hooksPath counts at the place of its include
// line. A file with more than maxIncludesPerFile distinct includes, or a
// tree of more than maxIncludeFiles files, is reported unreadable.
func readGitConfig(path string) gitConfigRead {
	reader := &gitConfigReader{visited: map[string]bool{}}
	reader.read(path, 0)
	return reader.result
}

type gitConfigReader struct {
	visited map[string]bool
	result  gitConfigRead
}

func (r *gitConfigReader) addFile(path string) {
	if !slices.Contains(r.result.files, path) {
		r.result.files = append(r.result.files, path)
	}
}

func (r *gitConfigReader) read(path string, depth int) {
	if path == "" || r.visited[path] {
		return
	}
	r.visited[path] = true
	included := map[string]bool{}
	status := scanGitConfig(path, func(section, key, value string) {
		switch {
		case section == "core" && key == "hookspath":
			r.result.hooksPath = value
		case (section == "include" || section == "includeif") && key == "path":
			target := hooksTarget(value, filepath.Dir(path))
			if target == "" || included[target] {
				return
			}
			if len(included) >= maxIncludesPerFile || len(r.visited) >= maxIncludeFiles {
				r.markUnreadable(path)
				return
			}
			included[target] = true
			r.addFile(target)
			final := target
			for _, hop := range linkChain(target) {
				r.addFile(hop)
				final = hop
			}
			if depth+1 < maxGitIncludeDepth {
				r.read(final, depth+1)
			}
		}
	})
	if status == gitConfigUnreadable {
		r.markUnreadable(path)
	}
}

func (r *gitConfigReader) markUnreadable(path string) {
	if !slices.Contains(r.result.unreadable, path) {
		r.result.unreadable = append(r.result.unreadable, path)
	}
}

type gitConfigStatus int

const (
	gitConfigScanned gitConfigStatus = iota
	gitConfigMissing
	gitConfigUnreadable
)

// scanGitConfig calls visit for each key = value line of a git config file
// with the lowercased section name (without its subsection), the lowercased
// key and the parsed value. A file that does not exist is gitConfigMissing;
// one that exists but is not a regular file, is too large, cannot be opened
// or fails mid-read is gitConfigUnreadable (visit may have been called for
// the lines before the failure).
func scanGitConfig(path string, visit func(section, key, value string)) gitConfigStatus {
	info, err := os.Stat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return gitConfigMissing
	}
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxGitConfigSize {
		return gitConfigUnreadable
	}
	file, err := os.Open(path)
	if err != nil {
		return gitConfigUnreadable
	}
	defer file.Close()
	section := ""
	scanner := bufio.NewScanner(file)
	scanner.Buffer(nil, maxGitConfigSize)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if strings.HasPrefix(line, "[") {
			header, rest, _ := strings.Cut(strings.TrimPrefix(line, "["), "]")
			section = gitSectionName(header)
			line = strings.TrimSpace(rest)
		}
		if section == "" || line == "" {
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		if ok {
			visit(section, strings.ToLower(strings.TrimSpace(key)), gitConfigValue(strings.TrimSpace(value)))
		}
	}
	if scanner.Err() != nil {
		return gitConfigUnreadable
	}
	return gitConfigScanned
}

// gitConfigValue parses a value as git does: double quotes group, \" \\ \n
// \t \b are escapes, an unquoted ; or # starts a comment, and unquoted
// trailing white space goes.
func gitConfigValue(raw string) string {
	var b strings.Builder
	keep, quoted := 0, false
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		switch {
		case c == '\\' && i+1 < len(raw):
			i++
			switch raw[i] {
			case 'n':
				b.WriteByte('\n')
			case 't':
				b.WriteByte('\t')
			case 'b':
				b.WriteByte('\b')
			default:
				b.WriteByte(raw[i])
			}
			keep = b.Len()
		case c == '"':
			quoted = !quoted
			keep = b.Len()
		case !quoted && (c == ';' || c == '#'):
			return b.String()[:keep]
		default:
			b.WriteByte(c)
			if quoted || (c != ' ' && c != '\t') {
				keep = b.Len()
			}
		}
	}
	return b.String()[:keep]
}

// gitSectionName is the lowercased section of a header such as
// `core`, `includeIf "gitdir:~/work/"` or `remote.origin`.
func gitSectionName(header string) string {
	header = strings.TrimSpace(header)
	if at := strings.IndexAny(header, " \t\"."); at >= 0 {
		header = header[:at]
	}
	return strings.ToLower(header)
}

// linkChain returns every place the symlink at path leads through, each
// canonical (parents resolved, the last segment kept as the link names it),
// ending with the final target, which may not exist. A path that is not a
// symlink gives nil. A chain longer than 40 hops stops there.
func linkChain(path string) []string {
	var hops []string
	current := path
	for range 40 {
		info, err := os.Lstat(current)
		if err != nil || info.Mode()&os.ModeSymlink == 0 {
			break
		}
		dest, err := os.Readlink(current)
		if err != nil {
			break
		}
		if !filepath.IsAbs(dest) {
			dest = filepath.Join(filepath.Dir(current), dest)
		}
		dest = filepath.Clean(dest)
		parent, err := canonicalMaybeMissing(filepath.Dir(dest))
		if err != nil {
			break
		}
		current = filepath.Join(parent, filepath.Base(dest))
		if dest == "/" {
			current = "/"
		}
		hops = append(hops, current)
	}
	return hops
}
