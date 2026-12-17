package sandbox

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// sbRule is one parsed rule of a generated profile.
type sbRule struct {
	action, ops string
	filters     []string
}

// parseProfile reads back the rules SeatbeltProfile writes: a rule opens
// with "(allow" or "(deny", one filter per line, closed by ")"; one-line
// rules keep their filters on the same line.
func parseProfile(t *testing.T, profile string) []sbRule {
	t.Helper()
	var rules []sbRule
	var open *sbRule
	for _, line := range strings.Split(profile, "\n") {
		switch {
		case line == "" || strings.HasPrefix(line, ";") || line == "(version 1)":
		case open != nil && line == ")":
			rules = append(rules, *open)
			open = nil
		case open != nil:
			open.filters = append(open.filters, strings.TrimSpace(line))
		case strings.HasPrefix(line, "(allow ") || strings.HasPrefix(line, "(deny "):
			head, rest, _ := strings.Cut(line[1:], " ")
			ops, filters, oneLine := strings.Cut(rest, " (")
			rule := sbRule{action: head, ops: strings.TrimSuffix(ops, ")")}
			if !oneLine && strings.HasSuffix(rest, ")") {
				rules = append(rules, rule)
				continue
			}
			if !oneLine {
				open = &rule
				continue
			}
			rule.filters = splitFilters("(" + strings.TrimSuffix(filters, ")"))
			rules = append(rules, rule)
		default:
			t.Fatalf("unexpected profile line %q", line)
		}
	}
	if open != nil {
		t.Fatal("unclosed rule")
	}
	return rules
}

func splitFilters(text string) []string {
	var out []string
	depth, start := 0, 0
	inString, escaped := false, false
	for i, r := range text {
		switch {
		case inString && escaped:
			escaped = false
		case inString && r == '\\':
			escaped = true
		case r == '"':
			inString = !inString
		case !inString && r == '(':
			if depth == 0 {
				start = i
			}
			depth++
		case !inString && r == ')':
			depth--
			if depth == 0 {
				out = append(out, text[start:i+1])
			}
		}
	}
	return out
}

func unquoteSBPL(t *testing.T, quoted string) string {
	t.Helper()
	if !strings.HasPrefix(quoted, `"`) || !strings.HasSuffix(quoted, `"`) {
		t.Fatalf("not a string: %s", quoted)
	}
	var b strings.Builder
	escaped := false
	for _, r := range quoted[1 : len(quoted)-1] {
		switch {
		case escaped:
			b.WriteRune(r)
			escaped = false
		case r == '\\':
			escaped = true
		case r == '"':
			t.Fatalf("unescaped quote in %s", quoted)
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

func filterMatches(t *testing.T, filter, path string) bool {
	kind, arg, _ := strings.Cut(strings.Trim(filter, "()"), " ")
	switch kind {
	case "literal":
		return unquoteSBPL(t, arg) == path
	case "subpath":
		dir := unquoteSBPL(t, arg)
		return path == dir || strings.HasPrefix(path, strings.TrimSuffix(dir, "/")+"/")
	case "regex":
		pattern := strings.TrimPrefix(arg, "#")
		if !strings.HasPrefix(arg, "#") {
			pattern = unquoteSBPL(t, arg)
		} else {
			pattern = strings.Trim(pattern, `"`)
		}
		return regexp.MustCompile(pattern).MatchString(path)
	}
	return false
}

// decide evaluates the profile the way Seatbelt does: the last rule for
// the operation that matches the path wins.
func decide(t *testing.T, rules []sbRule, op, path string) string {
	t.Helper()
	result := ""
	for _, rule := range rules {
		if !strings.Contains(" "+rule.ops+" ", " "+op+" ") && !(rule.ops == "default") {
			continue
		}
		if rule.ops == "default" || len(rule.filters) == 0 {
			result = rule.action
			continue
		}
		for _, filter := range rule.filters {
			if filterMatches(t, filter, path) {
				result = rule.action
			}
		}
	}
	return result
}

// ruleIndex is the index of the last rule with action and ops that names path.
func ruleIndex(t *testing.T, rules []sbRule, action, ops, path string) int {
	t.Helper()
	at := -1
	for i, rule := range rules {
		if rule.action != action || rule.ops != ops {
			continue
		}
		for _, filter := range rule.filters {
			kind, arg, _ := strings.Cut(strings.Trim(filter, "()"), " ")
			if (kind == "literal" || kind == "subpath") && unquoteSBPL(t, arg) == path {
				at = i
			}
		}
	}
	return at
}

type seatbeltFixture struct {
	plan                                                *Plan
	spec                                                SeatbeltSpec
	home, proj, docs, out, secret, shared, photos, temp string
	exe, exeDir, zshrc, config, data, cache, install    string
	link, linkTarget, other, otherState                 string
	private, snapshot, systemOff, cacheBin, secret2     string
}

// newSeatbeltFixture builds a plan by hand with every group: nested
// grants (read-only inside read-write inside read-only inside read-write),
// an off folder inside a grant with a grant inside it, mandatory denies
// over the session folders and the helper, write denies with owners and a
// symlink entry, and OpenCode's own state.
func newSeatbeltFixture(t *testing.T) seatbeltFixture {
	t.Helper()
	root, err := openCanonical(t.TempDir(), true)
	if err != nil {
		t.Fatal(err)
	}
	f := seatbeltFixture{home: filepath.Join(root, "home")}
	f.proj = mkdir(t, filepath.Join(f.home, "proj"))
	f.docs = mkdir(t, filepath.Join(f.proj, "docs"))
	f.out = mkdir(t, filepath.Join(f.docs, "out"))
	f.secret = mkdir(t, filepath.Join(f.proj, "secret"))
	f.shared = mkdir(t, filepath.Join(f.secret, "shared"))
	f.photos = mkdir(t, filepath.Join(f.home, "사진 \"x\" \\ y"))
	f.temp = mkdir(t, filepath.Join(root, "T"))
	sessionRoot := mkdir(t, filepath.Join(f.temp, "pal-s-1-abcdef"))
	dirs := SessionDirs{
		Root: sessionRoot, Temp: mkdir(t, filepath.Join(sessionRoot, "t")),
		Config: mkdir(t, filepath.Join(sessionRoot, "c")), MCP: mkdir(t, filepath.Join(sessionRoot, "m")),
	}
	state := filepath.Join(f.home, palinurusStateDir)
	f.exeDir = mkdir(t, filepath.Join(state, "bin"))
	f.exe = filepath.Join(f.exeDir, "palinurus-helper")
	if err := os.WriteFile(f.exe, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	f.zshrc = filepath.Join(f.home, ".zshrc")
	f.config = mkdir(t, filepath.Join(f.home, ".config", "opencode"))
	f.data = mkdir(t, filepath.Join(f.home, ".local", "share", "opencode"))
	f.cache = filepath.Join(f.home, ".cache", "opencode")
	f.install = mkdir(t, filepath.Join(root, "Cellar", "opencode", "2.5.1"))
	f.linkTarget = mkdir(t, filepath.Join(f.home, "dotfiles", "codex"))
	f.link = filepath.Join(f.home, ".codex")
	if err := os.Symlink(f.linkTarget, f.link); err != nil {
		t.Fatal(err)
	}
	f.private = mkdir(t, filepath.Join(f.home, "private"))
	f.snapshot = mkdir(t, filepath.Join(f.data, "snapshot"))
	f.systemOff = "/opt/homebrew/var"
	f.cacheBin = filepath.Join(f.cache, "bin")
	f.secret2 = filepath.Join(f.data, "service.json")
	f.other = filepath.Join(f.home, ".claude")
	f.otherState = filepath.Join(f.proj, ".omp")
	f.plan = Build([]Folder{
		{Path: f.proj, Access: ReadWrite},
		{Path: f.docs, Access: ReadOnly},
		{Path: f.out, Access: ReadWrite},
		{Path: f.secret, Access: Off},
		{Path: f.shared, Access: ReadOnly},
		{Path: f.photos, Access: ReadOnly},
		{Path: f.private, Access: Off},
		{Path: f.snapshot, Access: Off},
		{Path: f.systemOff, Access: Off},
	}, true, dirs, Denies{
		Full: []string{state, f.temp, dirs.Config},
		Write: []OwnedPath{
			{Path: f.exeDir}, {Path: f.zshrc},
			{Path: f.config, Owner: OwnerOpenCode}, {Path: f.data, Owner: OwnerOpenCode},
			{Path: f.linkTarget, Owner: OwnerCodex}, {Path: f.link, Owner: OwnerCodex, LinkTarget: f.linkTarget},
			{Path: f.other, Owner: OwnerClaude}, {Path: f.otherState, Owner: OwnerOmp},
		},
		HelperExe: f.exe,
	})
	f.spec = SeatbeltSpec{
		Owner: OwnerOpenCode, StateRead: []string{f.config, f.cacheBin}, StateWrite: []string{f.data, f.cache},
		Reads: []string{f.install}, Hidden: []string{f.secret2}, Needs: []string{f.install, f.config, f.data},
	}
	return f
}

func TestSeatbeltProfileDecidesEveryGroup(t *testing.T) {
	f := newSeatbeltFixture(t)
	profile, err := SeatbeltProfile(f.plan, f.spec)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("profile:\n%s", profile)
	if !strings.HasPrefix(profile, "(version 1)\n(allow default)\n") {
		t.Fatalf("profile must start with the version and allow default:\n%s", profile)
	}
	if strings.Contains(profile, "~") {
		t.Fatal("profile names a path with ~")
	}
	rules := parseProfile(t, profile)
	read, write := "file-read-data", "file-write*"
	for _, tc := range []struct {
		name, path  string
		read, write string
	}{
		{"root folder", "/", "allow", "deny"},
		{"system", "/usr/bin/env", "allow", "deny"},
		{"homebrew", "/opt/homebrew/bin/x", "allow", "deny"},
		{"/dev/null", "/dev/null", "allow", "allow"},
		{"other device", "/dev/disk0", "allow", "deny"},
		{"/private/tmp", "/private/tmp/x", "deny", "deny"},
		{"home itself", f.home, "deny", "deny"},
		{"outside the grants", filepath.Join(f.home, "other", "x"), "deny", "deny"},
		{"read-write", filepath.Join(f.proj, "a.txt"), "allow", "allow"},
		{"read-only inside read-write", filepath.Join(f.docs, "a.txt"), "allow", "deny"},
		{"read-write inside that", filepath.Join(f.out, "a.txt"), "allow", "allow"},
		{"off inside a grant", filepath.Join(f.secret, "a.txt"), "deny", "deny"},
		{"read-only inside the off folder", filepath.Join(f.shared, "a.txt"), "allow", "deny"},
		{"read-only with quotes", filepath.Join(f.photos, "p.jpg"), "allow", "deny"},
		{"own settings", filepath.Join(f.config, "opencode.json"), "allow", "deny"},
		{"own data", filepath.Join(f.data, "auth.json"), "allow", "allow"},
		{"own cache, not made yet", filepath.Join(f.cache, "x"), "allow", "allow"},
		{"install folder", filepath.Join(f.install, "bin", "opencode"), "allow", "deny"},
		{"shell startup file", f.zshrc, "deny", "deny"},
		{"another CLI's settings", filepath.Join(f.other, "settings.json"), "deny", "deny"},
		{"another CLI's state inside a grant", filepath.Join(f.otherState, "mcp.json"), "allow", "deny"},
		{"symlink entry", f.link, "deny", "deny"},
		{"its target", filepath.Join(f.linkTarget, "config.toml"), "deny", "deny"},
		{"session temp", filepath.Join(f.plan.TempDir(), "x"), "allow", "allow"},
		{"session MCP folder", filepath.Join(f.plan.MCPDir(), "session-env.json"), "allow", "deny"},
		{"session settings folder", filepath.Join(f.plan.ConfigDir(), "opencode.sb"), "deny", "deny"},
		{"another session", filepath.Join(f.temp, "pal-s-2-zzzzzz", "t", "x"), "deny", "deny"},
		{"helper binary", f.exe, "allow", "deny"},
		{"helper folder", filepath.Join(f.exeDir, "other"), "deny", "deny"},
		{"/dev/ptmx", "/dev/ptmx", "allow", "allow"},
		{"off folder outside the grants", filepath.Join(f.private, "x"), "deny", "deny"},
		{"off folder inside own state", filepath.Join(f.snapshot, "x"), "deny", "deny"},
		{"off folder under a system path", filepath.Join(f.systemOff, "x"), "deny", "deny"},
		{"own cache's code folder", filepath.Join(f.cacheBin, "opencode-pty"), "allow", "deny"},
		{"hidden service secret", f.secret2, "deny", "deny"},
	} {
		if got := decide(t, rules, read, tc.path); got != tc.read {
			t.Errorf("%s: read = %s; want %s", tc.name, got, tc.read)
		}
		if got := decide(t, rules, write, tc.path); got != tc.write {
			t.Errorf("%s: write = %s; want %s", tc.name, got, tc.write)
		}
	}
	// A grant inside home over the helper folder is still write-denied.
	if !strings.Contains(profile, `(regex #"^/dev/ttys[0-9]+$")`) || !strings.Contains(profile, `(subpath "/dev/fd")`) {
		t.Fatal("terminal devices are not writable")
	}
	for _, want := range []string{
		"(deny lsopen)", "(deny appleevent-send)", "(deny job-creation)",
		"(deny mach-lookup)", `(global-name "com.apple.system.opendirectoryd.libinfo")`, `(global-name "com.apple.trustd.agent")`,
		"(deny iokit-open)", "(deny process-info*)", "(allow process-info* (target same-sandbox))",
		`(deny sysctl-read (sysctl-name-prefix "kern.procargs"))`,
		"(deny signal)", "(allow signal (target same-sandbox))",
		"(deny network-outbound (remote unix-socket))",
		`(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))`,
		`(deny network-outbound (remote ip "localhost:*"))`,
	} {
		if !strings.Contains(profile, want+"\n") && !strings.Contains(profile, want) {
			t.Errorf("profile lacks %s", want)
		}
	}
	for _, tool := range []string{"/usr/bin/open", "/usr/bin/osascript", "/usr/bin/osacompile"} {
		if decide(t, rules, "process-exec", tool) != "deny" {
			t.Errorf("%s can run", tool)
		}
	}
	if decide(t, rules, "process-exec", "/bin/ls") != "allow" {
		t.Error("other tools cannot run")
	}
	for _, service := range []string{"pasteboard", "SecurityServer", "securityd", "coreservices", "launchservices", "appleevents", "cfprefsd", "FSEvents"} {
		if strings.Contains(strings.ToLower(profile), strings.ToLower(service)) {
			t.Errorf("profile names %s", service)
		}
	}
	at := func(text string) int { return strings.Index(profile, text) }
	if at("(deny mach-lookup)") > at("(allow mach-lookup") || at("(deny network-outbound (remote unix-socket))") > at("mDNSResponder") {
		t.Error("an allow-list comes before its deny")
	}
	spec := f.spec
	spec.Loopback = true
	open, err := SeatbeltProfile(f.plan, spec)
	if err != nil || strings.Contains(open, "localhost") {
		t.Errorf("loopback stays denied: %v", err)
	}
}

func TestSeatbeltProfileOrder(t *testing.T) {
	f := newSeatbeltFixture(t)
	profile, err := SeatbeltProfile(f.plan, f.spec)
	if err != nil {
		t.Fatal(err)
	}
	rules := parseProfile(t, profile)
	rw, readOnly := "file-read-data file-write*", "file-read-data"
	at := func(action, ops, path string) int {
		t.Helper()
		i := ruleIndex(t, rules, action, ops, path)
		if i < 0 {
			t.Fatalf("no (%s %s) rule for %s", action, ops, path)
		}
		return i
	}
	before := func(name string, a, b int) {
		t.Helper()
		if a >= b {
			t.Errorf("%s: rule %d is not before %d", name, a, b)
		}
	}
	denyRead, denyWrite := -1, -1
	for i, rule := range rules {
		if rule.action == "deny" && rule.ops == "file-read-data" && len(rule.filters) == 0 && denyRead < 0 {
			denyRead = i
		}
		if rule.action == "deny" && rule.ops == "file-write*" && len(rule.filters) == 0 && denyWrite < 0 {
			denyWrite = i
		}
	}
	if denyRead < 0 || denyWrite < denyRead {
		t.Fatalf("the allow-lists do not start with bare denies: %d %d", denyRead, denyWrite)
	}
	before("system reads after the read deny", denyRead, at("allow", readOnly, "/usr"))
	before("grants after the write deny", denyWrite, at("allow", rw, f.proj))
	before("outer grant first", at("allow", rw, f.proj), at("deny", "file-write*", f.docs))
	before("deeper read-write after the read-only around it", at("deny", "file-write*", f.docs), at("allow", rw, f.out))
	before("own state after the grants", at("allow", rw, f.out), at("allow", "file-write*", f.data))
	before("off re-deny after own state", at("allow", "file-write*", f.data), at("deny", rw, f.secret))
	before("plain off after own state", at("allow", "file-write*", f.data), at("deny", rw, f.private))
	before("off inside own state after it", at("allow", "file-write*", f.data), at("deny", rw, f.snapshot))
	before("grant in an off folder after it", at("deny", rw, f.secret), at("allow", readOnly, f.shared))
	before("mandatory after the grants", at("allow", readOnly, f.shared), at("deny", rw, f.temp))
	before("write denies after the grants", at("allow", rw, f.proj), at("deny", "file-write*", f.zshrc))
	before("temp exception after the deny over it", at("deny", rw, f.temp), at("allow", "file-write*", f.plan.TempDir()))
	before("MCP exception after the deny over it", at("deny", rw, f.temp), at("allow", readOnly, f.plan.MCPDir()))
	before("helper exception after its folder deny", at("deny", "file-write*", f.exeDir), at("allow", readOnly, f.exe))
	// Own write denies are re-opened only where the state is written.
	if ruleIndex(t, rules, "deny", "file-write*", f.data) >= 0 {
		t.Error("own data folder is write-denied")
	}
	if ruleIndex(t, rules, "deny", "file-write*", f.config) < 0 {
		t.Error("own settings folder is writable")
	}
	if !strings.Contains(profile, "(literal "+mustQuote(t, f.exe)+")") || !strings.Contains(profile, "(literal "+mustQuote(t, f.link)+")") {
		t.Error("files and symlinks must be named with literal")
	}
	if !strings.Contains(profile, "(subpath "+mustQuote(t, f.proj)+")") || !strings.Contains(profile, "(subpath "+mustQuote(t, f.cache)+")") {
		t.Error("folders and missing paths must be named with subpath")
	}
}

func mustQuote(t *testing.T, path string) string {
	t.Helper()
	quoted, err := sbplString(path)
	if err != nil {
		t.Fatal(err)
	}
	return quoted
}

func TestSeatbeltStringEscaping(t *testing.T) {
	for path, want := range map[string]string{
		"/Users/me/plain":         `"/Users/me/plain"`,
		`/Users/me/say "hi"`:      `"/Users/me/say \"hi\""`,
		`/Users/me/back\slash`:    `"/Users/me/back\\slash"`,
		`/Users/me/\"`:            `"/Users/me/\\\""`,
		"/Users/me/상품 사진":         `"/Users/me/상품 사진"`,
		"/Users/me/e\u0301 (nfd)": "\"/Users/me/e\u0301 (nfd)\"",
		"/Users/me/a;b)(c #\"x\"": `"/Users/me/a;b)(c #\"x\""`,
	} {
		got, err := sbplString(path)
		if err != nil || got != want {
			t.Errorf("%q: %s, %v; want %s", path, got, err, want)
			continue
		}
		if back := unquoteSBPL(t, got); back != path {
			t.Errorf("%q round-trips to %q", path, back)
		}
	}
	for _, path := range []string{
		"relative/path", "", "/Users/me/new\nline", "/Users/me/tab\there", "/Users/me/nul\x00",
		"/Users/me/del\x7f", "/Users/me/c1\u0085", "/Users/me/bad\xff", "/Users/me/../x", "/Users/me/x/",
	} {
		var odd *SeatbeltPathError
		if _, err := sbplString(path); !errors.As(err, &odd) || odd.Path != path {
			t.Errorf("%q: err = %v; want a SeatbeltPathError", path, err)
		}
	}
}

func TestSeatbeltProfileRefusesOddPaths(t *testing.T) {
	f := newSeatbeltFixture(t)
	odd := mkdir(t, filepath.Join(f.home, "new\nline"))
	plan := Build([]Folder{{Path: odd, Access: ReadOnly}}, true, f.plan.dirs, f.plan.denies)
	var bad *SeatbeltPathError
	if _, err := SeatbeltProfile(plan, f.spec); !errors.As(err, &bad) || bad.Path != odd {
		t.Fatalf("err = %v; want the odd folder", err)
	}
	spec := f.spec
	spec.Reads = []string{"/opt/x\ty"}
	if _, err := SeatbeltProfile(f.plan, spec); !errors.As(err, &bad) {
		t.Fatalf("odd read: err = %v", err)
	}
}

func TestSeatbeltOwnStateMustBeTheOwners(t *testing.T) {
	f := newSeatbeltFixture(t)
	for name, write := range map[string]string{
		"another CLI's settings": f.other,
		"inside a write deny":    filepath.Join(f.exeDir, "x"),
		"a shell startup file":   f.zshrc,
		"inside a mandatory":     filepath.Join(f.plan.ConfigDir(), "x"),
	} {
		spec := f.spec
		spec.StateWrite = append([]string{write}, spec.StateWrite...)
		if _, err := SeatbeltProfile(f.plan, spec); err == nil {
			t.Errorf("%s: own state %s was re-opened", name, write)
		}
	}
	spec := f.spec
	spec.Owner = OwnerClaude
	if _, err := SeatbeltProfile(f.plan, spec); err == nil {
		t.Error("another owner re-opened OpenCode's data folder")
	}
}

func TestSeatbeltOffCoveringNeedsIsRefused(t *testing.T) {
	f := newSeatbeltFixture(t)
	for name, off := range map[string]string{
		"install folder":    filepath.Dir(f.install),
		"own settings":      filepath.Dir(f.config),
		"own data":          f.data,
		"system libraries":  "/usr",
		"the session temp":  f.plan.TempDir(),
		"the helper binary": f.exeDir,
	} {
		folders := append(f.plan.Folders(), Folder{Path: off, Access: Off})
		plan := Build(folders, true, f.plan.dirs, f.plan.denies)
		var refused *SeatbeltOffError
		if _, err := SeatbeltProfile(plan, f.spec); !errors.As(err, &refused) || refused.Off != off {
			t.Errorf("%s: err = %v", name, err)
		}
	}
}

func TestSeatbeltSocketRule(t *testing.T) {
	rule, err := SeatbeltSocketRule("/tmp/palinurus-abc/ctl")
	if err != nil {
		t.Fatal(err)
	}
	if rule != `(allow network-outbound (remote unix-socket (path-literal "/private/tmp/palinurus-abc/ctl")))`+"\n" {
		t.Fatalf("rule = %q", rule)
	}
	if _, err := SeatbeltSocketRule("ctl"); err == nil {
		t.Fatal("relative socket accepted")
	}
	if _, err := SeatbeltSocketRule("/private/tmp/x\"y\n"); err == nil {
		t.Fatal("odd socket accepted")
	}
}

func TestSeatbeltRootDeniesReachNestedReposAndWorktrees(t *testing.T) {
	f := newSeatbeltFixture(t)
	mkdir(t, filepath.Join(f.proj, ".git"))
	// A worktree in the nested read-write folder: its .git file names the
	// worktree's git folder, whose commondir names the main repository's.
	mainGit := mkdir(t, filepath.Join(f.home, "main", ".git"))
	worktreeGit := mkdir(t, filepath.Join(mainGit, "worktrees", "out"))
	if err := os.WriteFile(filepath.Join(worktreeGit, "commondir"), []byte("../..\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(f.out, ".git"), []byte("gitdir: "+worktreeGit+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// A .git symlink in the read-only-within-read-write photo folder would
	// not matter; one in a read-write root leads elsewhere.
	linked := mkdir(t, filepath.Join(f.home, "elsewhere", "repo.git"))
	odd := mkdir(t, filepath.Join(f.home, "a.b (x)+[y] \"q\" 한글 $z^\\w"))
	if err := os.Symlink(linked, filepath.Join(odd, ".git")); err != nil {
		t.Fatal(err)
	}
	// A sibling whose name the root's regex would match if "." were not
	// escaped.
	sibling := mkdir(t, filepath.Join(f.home, "aXb (x)+[y] \"q\" 한글 $z^\\w"))
	plan := Build(append(f.plan.Folders(), Folder{Path: odd, Access: ReadWrite}, Folder{Path: sibling, Access: ReadOnly}),
		true, f.plan.dirs, f.plan.denies)
	spec := f.spec
	spec.RootDenyDirs, spec.RootDenyFiles = []string{".git", ".opencode"}, []string{"opencode.json", "opencode.jsonc"}
	profile, err := SeatbeltProfile(plan, spec)
	if err != nil {
		t.Fatal(err)
	}
	rules := parseProfile(t, profile)
	for _, tc := range []struct {
		path        string
		read, write string
	}{
		{filepath.Join(f.proj, ".git", "config"), "allow", "deny"},
		{filepath.Join(f.proj, ".git"), "allow", "deny"},
		{filepath.Join(f.proj, "main", ".git", "config"), "allow", "deny"},
		{filepath.Join(f.proj, "a", "b", ".git", "hooks", "pre-commit"), "allow", "deny"},
		{filepath.Join(f.proj, "sub", ".opencode", "plugins", "p.js"), "allow", "deny"},
		{filepath.Join(f.proj, "opencode.json"), "allow", "deny"},
		{filepath.Join(f.proj, "sub", "opencode.jsonc"), "allow", "deny"},
		{filepath.Join(f.proj, "sub", "opencode.json.bak"), "allow", "allow"},
		{filepath.Join(f.proj, "sub", "x.git", "y"), "allow", "allow"},
		{filepath.Join(f.proj, "sub", ".github", "workflow.yml"), "allow", "allow"},
		{filepath.Join(f.proj, "src.go"), "allow", "allow"},
		{filepath.Join(f.out, ".git"), "allow", "deny"},
		{filepath.Join(worktreeGit, "HEAD"), "deny", "deny"},
		{filepath.Join(mainGit, "hooks", "post-checkout"), "deny", "deny"},
		{filepath.Join(odd, "file"), "allow", "allow"},
		{filepath.Join(odd, ".git"), "allow", "deny"},
		{filepath.Join(odd, "n", ".opencode", "x"), "allow", "deny"},
		{filepath.Join(linked, "config"), "deny", "deny"},
		{filepath.Join(sibling, "x"), "allow", "deny"},
	} {
		if got := decide(t, rules, "file-read-data", tc.path); got != tc.read {
			t.Errorf("%s: read = %s; want %s", tc.path, got, tc.read)
		}
		if got := decide(t, rules, "file-write*", tc.path); got != tc.write {
			t.Errorf("%s: write = %s; want %s", tc.path, got, tc.write)
		}
	}
	for _, path := range []string{worktreeGit, mainGit, linked} {
		if ruleIndex(t, rules, "deny", "file-write*", path) < 0 {
			t.Errorf("%s is not write-denied by name", path)
		}
	}
	// The odd root's regexes match only inside it: with "." or the
	// brackets left unescaped they would also match the sibling.
	only := Build([]Folder{{Path: odd, Access: ReadWrite}}, true, f.plan.dirs, f.plan.denies)
	regexes, err := rootDenyRegexes(only, spec.RootDenyDirs, spec.RootDenyFiles)
	if err != nil {
		t.Fatal(err)
	}
	for _, quoted := range regexes {
		re := regexp.MustCompile(unquoteSBPL(t, quoted))
		if re.MatchString(filepath.Join(sibling, ".git", "x")) || re.MatchString(filepath.Join(sibling, "opencode.json")) {
			t.Errorf("%s matches the sibling", quoted)
		}
		if !re.MatchString(filepath.Join(odd, ".git", "x")) && !re.MatchString(filepath.Join(odd, "opencode.json")) {
			t.Errorf("%s does not match its root", quoted)
		}
	}
	if !strings.Contains(profile, `한글`) || !strings.Contains(profile, `a\\.b \\(x\\)\\+\\[y\\] \"q\" 한글 \\$z\\^\\\\w/(.+/)?`) {
		t.Errorf("root not escaped as expected:\n%s", profile)
	}
}

func TestSeatbeltLoopbackDenyPorts(t *testing.T) {
	f := newSeatbeltFixture(t)
	spec := f.spec
	spec.Loopback, spec.LoopbackDenyPorts, spec.AnyHostDenyPorts = true, []int{5432}, []int{9222, 49374}
	profile, err := SeatbeltProfile(f.plan, spec)
	if err != nil {
		t.Fatal(err)
	}
	for _, rule := range []string{`"localhost:5432"`, `"*:9222"`, `"*:49374"`} {
		if !strings.Contains(profile, `(deny network-outbound (remote ip `+rule+`))`+"\n") {
			t.Errorf("%s is open", rule)
		}
	}
	if strings.Contains(profile, `"localhost:*"`) {
		t.Error("all of loopback is denied")
	}
	spec.LoopbackDenyPorts = []int{0}
	if _, err := SeatbeltProfile(f.plan, spec); err == nil {
		t.Error("port 0 accepted")
	}
	if _, err := SeatbeltLoopbackDeny(70000); err == nil {
		t.Error("port 70000 accepted")
	}
	if _, err := SeatbeltPortDeny(0); err == nil {
		t.Error("port 0 accepted")
	}
}

func TestSeatbeltBridgeRule(t *testing.T) {
	rule, err := SeatbeltBridgeRule(18741, "/h/palinurus-helper")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		`(deny network-bind (require-all (local ip "*:18741") (require-not (process-path "/h/palinurus-helper"))))`,
		`(deny network-inbound (require-all (local ip "*:18741") (require-not (process-path "/h/palinurus-helper"))))`,
	} {
		if !strings.Contains(rule, want) {
			t.Errorf("rule lacks %s:\n%s", want, rule)
		}
	}
	// Without a helper path nobody may listen.
	if rule, err = SeatbeltBridgeRule(18741, ""); err != nil || strings.Contains(rule, "process-path") ||
		!strings.Contains(rule, `(deny network-bind (local ip "*:18741"))`) {
		t.Errorf("no helper path: %q, %v", rule, err)
	}
	for _, port := range []int{0, -1, 65536} {
		if _, err := SeatbeltBridgeRule(port, "/h"); err == nil {
			t.Errorf("port %d accepted", port)
		}
	}
	if _, err := SeatbeltBridgeRule(18741, "relative"); err == nil {
		t.Error("a relative helper path was accepted")
	}
	if rule, err = SeatbeltBridgeRule(18741, `/h/a"b\c`); err != nil || !strings.Contains(rule, `"/h/a\"b\\c"`) {
		t.Errorf("quoting: %q, %v", rule, err)
	}
}
