package adapter

import (
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"unicode"
)

// Readers for the files a CLI is given: each says what read and write
// the CLI's own rules leave for a path. They model how the CLI applies its
// rules; the real tests show the real sandbox agrees.

// kernelPath is the path the kernel checks: every link is followed, and a
// path that does not exist yet keeps its name under its resolved parent.
func kernelPath(t *testing.T, path string) string {
	t.Helper()
	if resolved, err := filepath.EvalSymlinks(path); err == nil {
		return resolved
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(path))
	if err != nil {
		t.Fatalf("resolve %s: %v", path, err)
	}
	return filepath.Join(parent, filepath.Base(path))
}

// under reports whether path is dir or inside it.
func under(path, dir string) bool {
	return path == dir || dir == "/" || strings.HasPrefix(path, strings.TrimSuffix(dir, "/")+"/")
}

// codexAccess reads Codex's permission profile: the deepest entry that
// holds the path decides, and a path no entry holds is closed.
func codexAccess(rules []codexRule, path string) (read, write bool) {
	best, access := -1, ""
	for _, rule := range rules {
		if strings.HasPrefix(rule.path, ":") || !under(path, rule.path) {
			continue
		}
		if len(rule.path) > best {
			best, access = len(rule.path), rule.access
		}
	}
	return access == "read" || access == "write", access == "write"
}

// claudeShellAccess reads Claude Code's sandbox.filesystem: the deepest
// allowRead or denyRead decides a read, and a denyWrite wins over every
// allowWrite (§5.2, as tested on 2.1.348).
func claudeShellAccess(fs claudeFilesystem, path string) (read, write bool) {
	best, allowed := -1, false
	for _, dir := range fs.DenyRead {
		if under(path, dir) && len(dir) >= best {
			best, allowed = len(dir), false
		}
	}
	for _, dir := range fs.AllowRead {
		if under(path, dir) && len(dir) > best {
			best, allowed = len(dir), true
		}
	}
	for _, dir := range fs.DenyWrite {
		if under(path, dir) {
			return allowed, false
		}
	}
	for _, dir := range fs.AllowWrite {
		if under(path, dir) {
			return allowed, true
		}
	}
	return allowed, false
}

// claudeToolAccess reads the permissions the file tools follow: nothing
// outside the working folders, and no path a Read or Edit deny names.
func claudeToolAccess(settings claudeSettings, workDirs []string, path string) (read, write bool) {
	inside := false
	for _, dir := range workDirs {
		inside = inside || under(path, dir)
	}
	if !inside {
		return false, false
	}
	denied := func(tool string) bool {
		for _, rule := range settings.Permissions.Deny {
			pattern, ok := strings.CutPrefix(rule, tool+"(//")
			if !ok {
				continue
			}
			pattern = "/" + strings.TrimSuffix(pattern, ")")
			if dir, wide := strings.CutSuffix(pattern, "/**"); wide && under(path, dir) || pattern == path {
				return true
			}
		}
		return false
	}
	return !denied("Read"), !denied("Edit")
}

// sbplRule is one allow or deny of a Seatbelt profile.
type sbplRule struct {
	allow   bool
	ops     []string
	filters []string
}

// parseSBPL reads the allow and deny rules of a profile: forms at the top
// level, comments left out.
func parseSBPL(t *testing.T, profile string) []sbplRule {
	t.Helper()
	var rules []sbplRule
	for _, form := range sbplForms(t, profile) {
		inner := strings.TrimSpace(form[1 : len(form)-1])
		head, rest := inner, ""
		if i := strings.IndexFunc(inner, unicode.IsSpace); i >= 0 {
			head, rest = inner[:i], strings.TrimSpace(inner[i:])
		}
		if head != "allow" && head != "deny" {
			continue
		}
		opsText, filterText, _ := strings.Cut(rest, "(")
		rule := sbplRule{allow: head == "allow", ops: strings.Fields(opsText)}
		if filterText != "" {
			rule.filters = sbplForms(t, "("+filterText)
		}
		rules = append(rules, rule)
	}
	return rules
}

// sbplForms are the parenthesized groups at the top level of text.
func sbplForms(t *testing.T, text string) []string {
	t.Helper()
	var forms []string
	depth, start := 0, 0
	inString, escaped, comment := false, false, false
	for i, r := range text {
		switch {
		case comment:
			comment = r != '\n'
		case inString && escaped:
			escaped = false
		case inString && r == '\\':
			escaped = true
		case r == '"':
			inString = !inString
		case inString:
		case r == ';':
			comment = true
		case r == '(':
			if depth == 0 {
				start = i
			}
			depth++
		case r == ')':
			depth--
			if depth == 0 {
				forms = append(forms, text[start:i+1])
			}
		}
	}
	if depth != 0 || inString {
		t.Fatalf("profile does not parse: depth %d", depth)
	}
	return forms
}

// sbplMatches reports whether one path filter holds the path.
func sbplMatches(t *testing.T, filter, path string) bool {
	t.Helper()
	kind, arg, _ := strings.Cut(strings.Trim(filter, "()"), " ")
	arg = strings.TrimSpace(arg)
	switch kind {
	case "literal":
		return sbplUnquote(t, arg) == path
	case "subpath":
		return under(path, sbplUnquote(t, arg))
	case "regex":
		pattern := strings.TrimSuffix(strings.TrimPrefix(arg, `#"`), `"`)
		if !strings.HasPrefix(arg, `#"`) {
			pattern = sbplUnquote(t, arg)
		}
		return regexp.MustCompile(pattern).MatchString(path)
	}
	t.Fatalf("a file rule with a filter this test cannot read: %s", filter)
	return false
}

func sbplUnquote(t *testing.T, quoted string) string {
	t.Helper()
	if len(quoted) < 2 || quoted[0] != '"' || quoted[len(quoted)-1] != '"' {
		t.Fatalf("not a string: %s", quoted)
	}
	var b strings.Builder
	escaped := false
	for _, r := range quoted[1 : len(quoted)-1] {
		if r == '\\' && !escaped {
			escaped = true
			continue
		}
		escaped = false
		b.WriteRune(r)
	}
	return b.String()
}

// sbplDecides runs a profile the way Seatbelt does: the last rule for the
// operation that holds the path wins.
func sbplDecides(t *testing.T, rules []sbplRule, op, path string) bool {
	t.Helper()
	allowed := false
	for _, rule := range rules {
		matches := false
		for _, name := range rule.ops {
			matches = matches || name == op || name == "default"
		}
		if !matches {
			continue
		}
		if len(rule.filters) == 0 {
			allowed = rule.allow
			continue
		}
		for _, filter := range rule.filters {
			if sbplMatches(t, filter, path) {
				allowed = rule.allow
			}
		}
	}
	return allowed
}

// seatbeltAccess is what a profile leaves for a path.
func seatbeltAccess(t *testing.T, rules []sbplRule, path string) (read, write bool) {
	t.Helper()
	return sbplDecides(t, rules, "file-read-data", path), sbplDecides(t, rules, "file-write*", path)
}
