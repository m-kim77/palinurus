package sandbox

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// seatbeltSystemReads are the system paths of §4.1 every wrapped CLI may
// read (folders, plus the root folder itself as a literal).
var seatbeltSystemReads = []string{
	"/usr", "/bin", "/sbin", "/System", "/Library", "/opt/homebrew", "/private/etc", "/dev", "/private/var/db",
}

// seatbeltDeviceWrites are the only system paths a wrapped CLI may write:
// the null and terminal devices, and /dev/ptmx to open a pseudo-terminal.
const seatbeltDeviceWrites = `(literal "/dev/null") (subpath "/dev/fd") (literal "/dev/tty") (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$")`

// seatbeltMachServices are the only system services a wrapped CLI may look
// up: Codex's base and network Seatbelt policies (after Chromium's) less the
// security server. That is user and group lookup, power state, user folder
// locations, network settings for DNS, and TLS certificate trust. Left out
// on purpose: LaunchServices and AppleEvents (they start apps outside the
// sandbox), the pasteboard, the keychain (securityd), preferences
// (cfprefsd), file system events and notification and log daemons.
var seatbeltMachServices = []string{
	"com.apple.system.opendirectoryd.libinfo",
	"com.apple.system.opendirectoryd.membership",
	"com.apple.PowerManagement.control",
	"com.apple.bsd.dirhelper",
	"com.apple.SystemConfiguration.DNSConfiguration",
	"com.apple.SystemConfiguration.configd",
	"com.apple.networkd",
	"com.apple.trustd.agent",
	"com.apple.ocspd",
}

// seatbeltUnixSockets are the system Unix sockets a wrapped CLI may connect
// to: mDNSResponder answers DNS. A session's control socket is added at
// launch (SeatbeltSocketRule); every other socket is refused.
var seatbeltUnixSockets = []string{"/private/var/run/mDNSResponder"}

// seatbeltDeniedTools start other apps or scripts through services the
// profile refuses anyway; running them fails early and plainly.
var seatbeltDeniedTools = []string{"/usr/bin/open", "/usr/bin/osascript", "/usr/bin/osacompile"}

// seatbeltNeededSystem must stay readable for any wrapped CLI to run.
var seatbeltNeededSystem = []string{"/bin/sh", "/usr/lib", "/System/Library", "/private/etc", "/dev/null"}

// SeatbeltSpec is what a CLI wrapped whole by sandbox-exec needs beside the
// plan. Paths may be symlinks or missing; the profile names them by their
// canonical path. Home is never written as ~.
type SeatbeltSpec struct {
	// Owner names the CLI (an Owner constant). Only its own write denies
	// (Plan.OwnWriteDenies) may be re-opened by StateWrite.
	Owner string
	// StateRead are the CLI's own paths it reads but never writes: its
	// settings folder, and folders inside StateWrite that hold code a later
	// run executes.
	StateRead []string
	// StateWrite are the CLI's own folders it must write: data, state and
	// cache. One covered by a write deny that is not Owner's own, or by a
	// mandatory deny, is refused.
	StateWrite []string
	// Reads are other paths the CLI may read and never write: its install
	// folders, its binary, the outside targets of its settings files and
	// shared tool settings such as git's.
	Reads []string
	// Hidden are files the CLI may neither read nor write even inside its
	// own state, such as a background service's password.
	Hidden []string
	// Needs are paths the CLI cannot run without. An off folder at or
	// above one refuses the profile with an *SeatbeltOffError. The session
	// folders, the helper binary and a few system paths are always needed.
	Needs []string
	// MachServices are extra global service names to allow.
	MachServices []string
	// Loopback keeps TCP to this machine's loopback addresses open; without
	// it a wrapped CLI cannot reach local services outside the sandbox.
	Loopback bool
	// LoopbackDenyPorts are local service ports refused even when Loopback
	// is open (on both 127.0.0.1 and ::1).
	LoopbackDenyPorts []int
	// AnyHostDenyPorts are ports refused on every address, for services
	// that may also listen on the machine's other addresses.
	AnyHostDenyPorts []int
	// RootDenyDirs and RootDenyFiles are names the CLI may read but not
	// write anywhere inside a read-write folder, at any depth, like
	// Codex's .git and .codex: repository data and the CLI's project
	// settings. A top-level .git file (a worktree) also write-denies the
	// git folder it names and that folder's common dir; a .git symlink
	// write-denies its target.
	RootDenyDirs  []string
	RootDenyFiles []string
	// GlobalGitConfigs are the git config files the session reads as the
	// user's global config (GlobalGitConfigs(realHome)), looked at for
	// core.hooksPath and includes.
	GlobalGitConfigs []string
	// ProjectDenies are extra paths the CLI may not write when they are
	// inside a read-write folder (files a CLI's project settings point to).
	ProjectDenies []string
}

// SeatbeltPathError is a path the profile cannot name safely: not absolute,
// not clean, not UTF-8, or with a control character.
type SeatbeltPathError struct{ Path string }

func (e *SeatbeltPathError) Error() string { return "seatbelt: path cannot be written to a profile" }

// SeatbeltOffError is an off folder that covers a path the CLI needs to run.
type SeatbeltOffError struct{ Off, Needed string }

func (e *SeatbeltOffError) Error() string {
	return "seatbelt: an off folder covers a path the CLI needs"
}

// SeatbeltProfile writes the SBPL profile of §5.4 for plan and a wrapped
// CLI. Seatbelt applies the last matching rule, so the order is:
//  1. everything allowed but: starting apps (LaunchServices, AppleEvents,
//     launchd jobs), system services outside an allow-list, devices,
//     other processes' information and signals, Unix sockets and
//     loopback TCP; and file reads and writes, which start from an
//     allow-list of system paths and the terminal devices;
//  2. the granted folders, outer first so a nested folder's own right wins
//     (a read-only folder inside a read-write one is write-denied);
//  3. the CLI's own state, its install folders and other reads;
//  4. the re-denies: every off folder (and grants nested in one, outer
//     first), every mandatory deny, every write deny and symlink entry,
//     the read-only state and reads (write only), and hidden files;
//  5. the session's exceptions inside those denies: TMPDIR read-write, the
//     MCP folder and the helper binary read-only.
func SeatbeltProfile(plan *Plan, spec SeatbeltSpec) (string, error) {
	if plan == nil {
		return "", errors.New("seatbelt: no plan")
	}
	stateRead, err := canonicalAll(spec.StateRead)
	if err != nil {
		return "", err
	}
	stateWrite, err := canonicalAll(spec.StateWrite)
	if err != nil {
		return "", err
	}
	reads, err := canonicalAll(spec.Reads)
	if err != nil {
		return "", err
	}
	hidden, err := canonicalAll(spec.Hidden)
	if err != nil {
		return "", err
	}
	needs, err := canonicalAll(spec.Needs)
	if err != nil {
		return "", err
	}
	skipped, err := ownWriteReopens(plan, spec.Owner, stateWrite)
	if err != nil {
		return "", err
	}
	offs := slices.Concat(plan.Off(), plan.OffInsideAllowed())
	if err := offCoversNeeds(plan, offs, needs); err != nil {
		return "", err
	}

	b := &sbpl{}
	b.line("(version 1)")
	b.line("(allow default)")

	b.line("; no app, script or launchd job started on the CLI's behalf")
	b.line("(deny lsopen)")
	b.line("(deny appleevent-send)")
	b.line("(deny job-creation)")
	b.rule("deny", "process-exec", seatbeltDeniedTools)
	b.line("; system services: allow-list")
	b.line("(deny mach-lookup)")
	b.line("(allow mach-lookup " + machNames(slices.Concat(seatbeltMachServices, spec.MachServices), b) + ")")
	b.line("; devices, other processes")
	b.line("(deny iokit-open)")
	b.line(`(allow iokit-open (iokit-registry-entry-class "RootDomainUserClient"))`)
	b.line("(deny process-info*)")
	b.line("(allow process-info* (target same-sandbox))")
	// Other processes' arguments and environment (API keys); sysctl is not
	// covered by process-info. A process still reads its own.
	b.line(`(deny sysctl-read (sysctl-name-prefix "kern.procargs"))`)
	b.line("(deny signal)")
	b.line("(allow signal (target same-sandbox))")
	b.line("; local sockets and loopback: allow-list")
	b.line("(deny network-outbound (remote unix-socket))")
	var sockets []string
	for _, socket := range seatbeltUnixSockets {
		quoted, err := sbplString(socket)
		if err != nil {
			return "", err
		}
		sockets = append(sockets, "(remote unix-socket (path-literal "+quoted+"))")
	}
	b.line("(allow network-outbound " + strings.Join(sockets, " ") + ")")
	if !spec.Loopback {
		b.line(`(deny network-outbound (remote ip "localhost:*"))`)
	} else if len(spec.LoopbackDenyPorts)+len(spec.AnyHostDenyPorts) > 0 {
		b.line("; local services on known ports")
		for _, port := range spec.LoopbackDenyPorts {
			rule, err := SeatbeltLoopbackDeny(port)
			if err != nil {
				return "", err
			}
			b.WriteString(rule)
		}
		for _, port := range spec.AnyHostDenyPorts {
			rule, err := SeatbeltPortDeny(port)
			if err != nil {
				return "", err
			}
			b.WriteString(rule)
		}
	}

	b.line("; reads: allow-list")
	b.line("(deny file-read-data)")
	system := []string{`(literal "/")`}
	for _, path := range seatbeltSystemReads {
		system = append(system, `(subpath "`+path+`")`)
	}
	b.line("(allow file-read-data " + strings.Join(system, " ") + ")")

	b.line("; writes: allow-list")
	b.line("(deny file-write*)")
	b.line("(allow file-write* " + seatbeltDeviceWrites + ")")

	grants := grantRules(plan)
	if len(grants) > 0 {
		b.line("; granted folders, outer first")
		for _, rule := range grants {
			b.folderRule(rule, grants)
		}
	}

	b.line("; the CLI's own state, install and other reads")
	b.rule("allow", "file-read-data", slices.Concat(stateRead, stateWrite, reads))
	b.rule("allow", "file-write*", stateWrite)

	if rules := offRules(offs, grants); len(rules) > 0 {
		b.line("; off folders win, and grants nested in them")
		for _, rule := range rules {
			b.folderRule(rule, grants)
		}
	}
	b.line("; always denied")
	b.rule("deny", "file-read-data file-write*", slices.Concat(plan.MandatoryDenies(), hidden))
	var writeDenies []string
	for _, deny := range plan.WriteDenyEntries() {
		if !slices.Contains(skipped, deny.Path) {
			writeDenies = append(writeDenies, deny.Path)
		}
	}
	b.line("; write denies, symlink entries, read-only state")
	b.rule("deny", "file-write*", slices.Concat(writeDenies, stateRead, reads))
	b.moveGuards(MoveGuards(slices.Concat(plan.ReadWrite(), stateWrite), slices.Concat(
		plan.MandatoryDenies(), hidden, writeDenies, stateRead, reads, plan.ReadOnly(), offs,
		ProjectConfigTargets(plan, spec.GlobalGitConfigs), insideReadWrite(plan, spec.ProjectDenies))))
	if len(spec.RootDenyDirs)+len(spec.RootDenyFiles) > 0 && len(plan.ReadWrite()) > 0 {
		b.line("; repositories and project settings in read-write folders, at any depth")
		regexes, err := rootDenyRegexes(plan, spec.RootDenyDirs, spec.RootDenyFiles)
		if err != nil {
			return "", err
		}
		b.line("(deny file-write*")
		for _, regex := range regexes {
			b.line("  (regex " + regex + ")")
		}
		b.line(")")
		b.rule("deny", "file-write*", slices.Concat(ProjectConfigTargets(plan, spec.GlobalGitConfigs),
			insideReadWrite(plan, spec.ProjectDenies)))
	}

	b.line("; session folders and the helper binary")
	var readOnly, readWrite []string
	for _, exception := range plan.DenyExceptions() {
		readOnly = append(readOnly, exception.Path)
		if exception.Access == ReadWrite {
			readWrite = append(readWrite, exception.Path)
		}
	}
	b.rule("allow", "file-read-data", readOnly)
	b.rule("allow", "file-write*", readWrite)

	if b.err != nil {
		return "", b.err
	}
	return b.String(), nil
}

// SeatbeltLoopbackDeny refuses TCP to one loopback port. Seatbelt's
// "localhost" covers 127.0.0.1 and ::1.
func SeatbeltLoopbackDeny(port int) (string, error) {
	if port < 1 || port > 65535 {
		return "", fmt.Errorf("seatbelt: bad port")
	}
	return fmt.Sprintf("(deny network-outbound (remote ip \"localhost:%d\"))\n", port), nil
}

// SeatbeltPortDeny refuses TCP to one port on every address.
func SeatbeltPortDeny(port int) (string, error) {
	if port < 1 || port > 65535 {
		return "", fmt.Errorf("seatbelt: bad port")
	}
	return fmt.Sprintf("(deny network-outbound (remote ip \"*:%d\"))\n", port), nil
}

// rootDenyRegexes are quoted SBPL regexes matching dirs (and everything in
// them) and files at any depth under each read-write folder. The root is
// quoted for the regex (regexp.QuoteMeta: \ . + * ? ( ) | [ ] { } ^ $),
// then for the SBPL string, which takes \" and \\. A #"..." literal could
// not hold a double quote.
func rootDenyRegexes(plan *Plan, dirs, files []string) ([]string, error) {
	alternatives := func(names []string) string {
		quoted := make([]string, 0, len(names))
		for _, name := range names {
			quoted = append(quoted, regexp.QuoteMeta(name))
		}
		return "(" + strings.Join(quoted, "|") + ")"
	}
	var regexes []string
	for _, root := range plan.ReadWrite() {
		if err := checkSeatbeltPath(root); err != nil {
			return nil, err
		}
		prefix := "^" + regexp.QuoteMeta(strings.TrimSuffix(root, "/")) + "/(.+/)?"
		if len(dirs) > 0 {
			regexes = append(regexes, sbplQuote(prefix+alternatives(dirs)+"(/|$)"))
		}
		if len(files) > 0 {
			regexes = append(regexes, sbplQuote(prefix+alternatives(files)+"$"))
		}
	}
	return regexes, nil
}

// sbplQuote quotes text as an SBPL string; the caller has checked it has no
// control characters.
func sbplQuote(text string) string {
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(text) + `"`
}

// rootGitTargets are the git folders outside each read-write folder that
// its top-level .git leads to: a symlink's target, and for a .git file
// (a worktree) the folder it names and that folder's common dir (the main
// repository's .git, which holds hooks and config).
func rootGitTargets(plan *Plan) []string {
	var paths []string
	for _, root := range plan.ReadWrite() {
		dotGit := filepath.Join(root, ".git")
		info, err := os.Lstat(dotGit)
		switch {
		case err != nil:
		case info.Mode()&os.ModeSymlink != 0:
			paths = append(paths, resolvedCanonical(dotGit))
		case info.Mode().IsRegular():
			gitDir := gitFileTarget(dotGit)
			if gitDir == "" {
				continue
			}
			paths = append(paths, gitDir)
			if common := gitCommonDir(gitDir); common != "" {
				paths = append(paths, common)
			}
		}
	}
	return paths
}

// gitCommonDir reads <gitDir>/commondir (relative to gitDir) and returns
// that folder canonically, or "".
func gitCommonDir(gitDir string) string {
	return gitPointer(filepath.Join(gitDir, "commondir"), "", gitDir)
}

// gitFileTarget reads "gitdir: <path>" from a .git file and returns that
// folder canonically, or "".
func gitFileTarget(path string) string {
	return gitPointer(path, "gitdir:", filepath.Dir(path))
}

// gitPointer reads a small git pointer file: prefix then a path, relative
// to base unless absolute. It returns the path canonically, or "".
func gitPointer(path, prefix, base string) string {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 4096 {
		return ""
	}
	content, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	dir, found := strings.CutPrefix(strings.TrimSpace(string(content)), prefix)
	if !found {
		return ""
	}
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return ""
	}
	if !filepath.IsAbs(dir) {
		dir = filepath.Join(base, dir)
	}
	canonical, err := canonicalMaybeMissing(filepath.Clean(dir))
	if err != nil {
		return ""
	}
	return canonical
}

// machNames renders global-name filters; a name that cannot be quoted is
// kept in b.err.
func machNames(names []string, b *sbpl) string {
	var filters []string
	for _, name := range names {
		if name == "" || strings.ContainsAny(name, "\"\\") || strings.IndexFunc(name, unicode.IsControl) >= 0 || !utf8.ValidString(name) {
			if b.err == nil {
				b.err = fmt.Errorf("seatbelt: bad service name")
			}
			continue
		}
		filters = append(filters, `(global-name "`+name+`")`)
	}
	return strings.Join(filters, " ")
}

// offCoversNeeds refuses a plan whose off folder is at or above a path the
// CLI needs: off always wins, so the CLI could not run.
func offCoversNeeds(plan *Plan, offs, needs []string) error {
	needs = slices.Concat(needs, seatbeltNeededSystem, []string{plan.TempDir(), plan.MCPDir()})
	if exe := plan.HelperExe(); exe != "" {
		needs = append(needs, exe)
	}
	for _, off := range offs {
		for _, need := range needs {
			if need != "" && (need == off || within(need, off)) {
				return &SeatbeltOffError{Off: off, Needed: need}
			}
		}
	}
	return nil
}

// SeatbeltSocketRule re-opens connecting to one Unix socket, named by its
// canonical path. It goes after the profile's own rules.
func SeatbeltSocketRule(socket string) (string, error) {
	if !filepath.IsAbs(socket) {
		return "", &SeatbeltPathError{Path: socket}
	}
	if dir, err := canonicalMaybeMissing(filepath.Dir(socket)); err == nil {
		socket = filepath.Join(dir, filepath.Base(socket))
	}
	quoted, err := sbplString(socket)
	if err != nil {
		return "", err
	}
	return "(allow network-outbound (remote unix-socket (path-literal " + quoted + ")))\n", nil
}

// SeatbeltBridgeRule keeps every process in the sandbox but the helper binary
// from listening on the Palinurus bridge port, on any address. The bridge
// hub is whoever listens there, and a protected CLI reads the bridge token
// from its own MCP folder; a hostile hub could name any session to the
// panel's relay. The CLI's own MCP server is the helper binary (exe), so it
// can still become the hub; a shell, a script or a binary the CLI wrote
// cannot. exe is the canonical helper path; "" refuses everyone.
func SeatbeltBridgeRule(port int, exe string) (string, error) {
	if port < 1 || port > 65535 {
		return "", fmt.Errorf("seatbelt: bad port")
	}
	filter := fmt.Sprintf(`(local ip "*:%d")`, port)
	if exe != "" {
		quoted, err := sbplString(exe)
		if err != nil {
			return "", err
		}
		filter = "(require-all " + filter + " (require-not (process-path " + quoted + ")))"
	}
	return "(deny network-bind " + filter + ")\n(deny network-inbound " + filter + ")\n", nil
}

// ownWriteReopens returns the write denies the CLI's own state re-opens:
// Owner's own entries at or inside a StateWrite folder. A StateWrite folder
// inside any other write deny or a mandatory deny is an error.
func ownWriteReopens(plan *Plan, owner string, stateWrite []string) ([]string, error) {
	own := plan.OwnWriteDenies(owner)
	var skipped []string
	for _, state := range stateWrite {
		for _, deny := range plan.MandatoryDenies() {
			if state == deny || within(state, deny) {
				return nil, fmt.Errorf("seatbelt: own state is inside a mandatory deny")
			}
		}
		for _, deny := range plan.WriteDenyEntries() {
			if slices.Contains(own, deny.Path) && (deny.Path == state || within(deny.Path, state)) {
				if !slices.Contains(skipped, deny.Path) {
					skipped = append(skipped, deny.Path)
				}
			}
		}
	}
	for _, state := range stateWrite {
		for _, deny := range plan.WriteDenyEntries() {
			if !slices.Contains(skipped, deny.Path) && (state == deny.Path || within(state, deny.Path)) {
				return nil, fmt.Errorf("seatbelt: own state is inside another write deny")
			}
		}
	}
	return skipped, nil
}

// grantRule is one granted or off folder; deeper ones come later.
type grantRule struct {
	path   string
	access Access
}

func grantRules(plan *Plan) []grantRule {
	var rules []grantRule
	for _, path := range plan.ReadWrite() {
		rules = append(rules, grantRule{path, ReadWrite})
	}
	for _, path := range plan.ReadOnly() {
		rules = append(rules, grantRule{path, ReadOnly})
	}
	sortOuterFirst(rules)
	return rules
}

// offRules are every off folder and every grant nested in one, outer
// first, so the deny wins over anything opened before it and a deeper
// grant still wins over the deny.
func offRules(offs []string, grants []grantRule) []grantRule {
	var rules []grantRule
	for _, path := range offs {
		rules = append(rules, grantRule{path, Off})
	}
	for _, grant := range grants {
		if slices.ContainsFunc(offs, func(off string) bool { return within(grant.path, off) }) {
			rules = append(rules, grant)
		}
	}
	sortOuterFirst(rules)
	return rules
}

func sortOuterFirst(rules []grantRule) {
	slices.SortStableFunc(rules, func(a, b grantRule) int {
		return strings.Count(a.path, string(filepath.Separator)) - strings.Count(b.path, string(filepath.Separator))
	})
}

// sbpl builds a profile; the first unsafe path is kept in err.
type sbpl struct {
	strings.Builder
	err error
}

func (b *sbpl) line(text string) {
	b.WriteString(text)
	b.WriteByte('\n')
}

// rule writes (<action> <operations> <filters>) for paths, skipping
// repeats; nothing is written for no paths.
func (b *sbpl) rule(action, operations string, paths []string) {
	var filters []string
	var seen []string
	for _, path := range paths {
		if slices.Contains(seen, path) {
			continue
		}
		seen = append(seen, path)
		filter, err := seatbeltFilter(path)
		if err != nil {
			if b.err == nil {
				b.err = err
			}
			return
		}
		filters = append(filters, filter)
	}
	if len(filters) == 0 {
		return
	}
	b.line("(" + action + " " + operations)
	for _, filter := range filters {
		b.line("  " + filter)
	}
	b.line(")")
}

// moveGuards writes the rule that keeps each folder in place: it cannot be
// renamed away, removed, or created or replaced by something else.
func (b *sbpl) moveGuards(dirs []string) {
	if len(dirs) == 0 {
		return
	}
	b.line("; folders around a denied path stay where they are")
	b.line("(deny file-write-unlink file-write-create")
	for _, dir := range dirs {
		quoted, err := sbplString(dir)
		if err != nil {
			if b.err == nil {
				b.err = err
			}
			return
		}
		b.line("  (literal " + quoted + ")")
	}
	b.line(")")
}

func (b *sbpl) folderRule(rule grantRule, grants []grantRule) {
	switch rule.access {
	case ReadWrite:
		b.rule("allow", "file-read-data file-write*", []string{rule.path})
	case ReadOnly:
		b.rule("allow", "file-read-data", []string{rule.path})
		// Writes are only open under a read-write grant around it.
		if slices.ContainsFunc(grants, func(g grantRule) bool { return g.access == ReadWrite && within(rule.path, g.path) }) {
			b.rule("deny", "file-write*", []string{rule.path})
		}
	default:
		b.rule("deny", "file-read-data file-write*", []string{rule.path})
	}
}

// seatbeltFilter names a folder (or a path that does not exist yet, which
// also covers creating it) with subpath and a file or symlink with literal.
func seatbeltFilter(path string) (string, error) {
	quoted, err := sbplString(path)
	if err != nil {
		return "", err
	}
	if info, err := os.Lstat(path); err == nil && !info.IsDir() {
		return "(literal " + quoted + ")", nil
	}
	return "(subpath " + quoted + ")", nil
}

func checkSeatbeltPath(path string) error {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path ||
		!utf8.ValidString(path) || strings.IndexFunc(path, unicode.IsControl) >= 0 {
		return &SeatbeltPathError{Path: path}
	}
	return nil
}

// sbplString quotes path as an SBPL string. Only a double quote and a
// backslash need escaping; other UTF-8 text is taken as is. A path that is
// not clean, not absolute, not UTF-8 or has a control character is refused.
func sbplString(path string) (string, error) {
	if err := checkSeatbeltPath(path); err != nil {
		return "", err
	}
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range path {
		if r == '"' || r == '\\' {
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	b.WriteByte('"')
	return b.String(), nil
}

// canonicalAll names each path canonically: an existing file by its
// canonical folder and stored name, anything else by its deepest canonical
// folder plus the rest.
func canonicalAll(paths []string) ([]string, error) {
	var out []string
	for _, path := range paths {
		if err := checkSeatbeltPath(path); err != nil {
			return nil, err
		}
		canonical := ""
		if info, err := os.Stat(path); err == nil && !info.IsDir() {
			canonical, _ = canonicalFile(path)
		}
		if canonical == "" {
			var err error
			if canonical, err = canonicalMaybeMissing(path); err != nil {
				return nil, &RightsError{Kind: ErrSetup, Err: err}
			}
		}
		if !slices.Contains(out, canonical) {
			out = append(out, canonical)
		}
	}
	return out, nil
}
