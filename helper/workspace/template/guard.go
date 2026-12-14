package template

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"unicode"
)

// GuardEnv supplies environment context for PreToolUse evaluation.
type GuardEnv struct {
	ProjectDir string
	HomeDir    string
}

type hookInput struct {
	HookEventName string          `json:"hook_event_name"`
	Cwd           string          `json:"cwd"`
	ToolName      string          `json:"tool_name"`
	ToolInput     json.RawMessage `json:"tool_input"`
}

type hookDenyEnvelope struct {
	HookSpecificOutput hookDenyDecision `json:"hookSpecificOutput"`
}

type hookDenyDecision struct {
	HookEventName            string `json:"hookEventName"`
	PermissionDecision       string `json:"permissionDecision"`
	PermissionDecisionReason string `json:"permissionDecisionReason"`
}

// RunGuard reads a Claude Code PreToolUse JSON payload from input and writes a
// structured deny response when the tool call touches protected files, writes
// outside the assistant workspace, or runs a destructive shell command.
func RunGuard(input io.Reader, output io.Writer) error {
	home, _ := os.UserHomeDir()
	return RunGuardWithEnv(input, output, GuardEnv{
		ProjectDir: os.Getenv("CLAUDE_PROJECT_DIR"),
		HomeDir:    home,
	})
}

// RunGuardWithEnv evaluates a PreToolUse hook payload using explicit environment values.
func RunGuardWithEnv(input io.Reader, output io.Writer, env GuardEnv) error {
	raw, err := io.ReadAll(io.LimitReader(input, 4<<20))
	if err != nil {
		return writeDeny(output, "could not read PreToolUse hook input")
	}
	var payload hookInput
	if err := json.Unmarshal(raw, &payload); err != nil || payload.ToolName == "" {
		return writeDeny(output, "invalid PreToolUse hook JSON input")
	}

	rootCandidate := strings.TrimSpace(env.ProjectDir)
	if rootCandidate == "" {
		rootCandidate = strings.TrimSpace(payload.Cwd)
	}
	if rootCandidate == "" {
		if wd, err := os.Getwd(); err == nil {
			rootCandidate = wd
		}
	}
	if rootCandidate == "" {
		return writeDeny(output, "workspace directory could not be determined")
	}
	absRoot, err := filepath.Abs(rootCandidate)
	if err != nil {
		return writeDeny(output, "workspace directory is invalid")
	}
	workRoot, err := resolvePathFollowSymlinks(absRoot, 0)
	if err != nil {
		return writeDeny(output, "workspace directory symlinks could not be resolved")
	}

	homeDir := strings.TrimSpace(env.HomeDir)
	if homeDir != "" {
		if absHome, err := filepath.Abs(homeDir); err == nil {
			if resolvedHome, err := resolvePathFollowSymlinks(absHome, 0); err == nil {
				homeDir = resolvedHome
			}
		}
	}

	state := &guardState{
		workRoot: workRoot,
		cwd:      workRoot,
		homeDir:  homeDir,
	}
	if strings.TrimSpace(payload.Cwd) != "" {
		if absCwd, err := filepath.Abs(payload.Cwd); err == nil {
			if resolvedCwd, err := resolvePathFollowSymlinks(absCwd, 0); err == nil {
				state.cwd = resolvedCwd
			}
		}
	}

	if reason := evaluateTool(payload.ToolName, payload.ToolInput, state); reason != "" {
		return writeDeny(output, reason)
	}
	return nil
}

func writeDeny(output io.Writer, reason string) error {
	resp := hookDenyEnvelope{
		HookSpecificOutput: hookDenyDecision{
			HookEventName:            "PreToolUse",
			PermissionDecision:       "deny",
			PermissionDecisionReason: reason,
		},
	}
	encoded, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	_, err = output.Write(append(encoded, '\n'))
	return err
}

type guardState struct {
	workRoot string
	cwd      string
	homeDir  string
}

func evaluateTool(toolName string, rawInput json.RawMessage, state *guardState) string {
	switch toolName {
	case "Edit", "Write", "MultiEdit", "NotebookEdit":
		var fields struct {
			FilePath     string `json:"file_path"`
			NotebookPath string `json:"notebook_path"`
			Path         string `json:"path"`
		}
		if err := json.Unmarshal(rawInput, &fields); err != nil {
			return "invalid file tool input"
		}
		target := firstNonEmpty(fields.FilePath, fields.NotebookPath, fields.Path)
		if strings.TrimSpace(target) == "" {
			return "missing target path in file tool input"
		}
		return state.checkWritePath(target, true)

	case "Bash":
		var fields struct {
			Command string `json:"command"`
		}
		if err := json.Unmarshal(rawInput, &fields); err != nil {
			return "invalid Bash tool input"
		}
		return analyzeShellScript(fields.Command, state, 0)

	default:
		return ""
	}
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

var virtualProtectedPaths = []string{
	"AGENTS.md",
	"CLAUDE.md",
	"active.md",
	"memory/active.md",
	"history.db",
	"memory/history.db",
	".claude/settings.json",
	".agents/hooks.json",
}

func (s *guardState) checkWritePath(rawPath string, disallowRoot bool) string {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return "empty write target path"
	}
	if trimmed == "/dev/null" || trimmed == "/dev/stdout" || trimmed == "/dev/stderr" {
		return ""
	}

	expanded, ok := s.expandPathVars(trimmed)
	if !ok {
		return "dynamic shell expansion in write target path is blocked: " + trimmed
	}

	var candidate string
	if filepath.IsAbs(expanded) {
		candidate = filepath.Clean(expanded)
	} else {
		candidate = filepath.Join(s.cwd, expanded)
	}

	// If the path contains shell wildcards (*, ?, [), verify the base directory is
	// inside the workspace and test whether the pattern can match any protected file.
	if strings.ContainsAny(candidate, "*?[") {
		return s.checkWildcardWrite(candidate)
	}

	resolved, err := resolvePathFollowSymlinks(candidate, 0)
	if err != nil {
		return "could not resolve target path safely: " + trimmed
	}

	rel, inside := relativeToRoot(s.workRoot, resolved)
	if !inside {
		return "writing or modifying files outside the workspace folder is blocked: " + trimmed
	}
	if rel == "." {
		if disallowRoot {
			return "modifying or deleting the workspace root folder is blocked"
		}
		return ""
	}
	if reason := checkProtectedRelPath(rel); reason != "" {
		return reason
	}
	return ""
}

func (s *guardState) checkWildcardWrite(patternPath string) string {
	// Strip wildcard segments from the tail to validate the concrete parent directory.
	dir := patternPath
	for strings.ContainsAny(dir, "*?[") {
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	resolvedDir, err := resolvePathFollowSymlinks(dir, 0)
	if err != nil {
		return "could not resolve wildcard target directory"
	}
	relDir, inside := relativeToRoot(s.workRoot, resolvedDir)
	if !inside {
		return "wildcard target escapes the workspace folder"
	}

	// Reconstruct the normalized workspace-relative glob pattern.
	suffix, err := filepath.Rel(dir, patternPath)
	if err != nil || strings.HasPrefix(suffix, "..") {
		return "wildcard target escapes the workspace folder"
	}
	relPattern := filepath.ToSlash(filepath.Join(relDir, suffix))
	lowerPattern := strings.ToLower(relPattern)

	for _, vp := range virtualProtectedPaths {
		lowerVP := strings.ToLower(vp)
		if ok, err := filepath.Match(lowerPattern, lowerVP); err != nil || ok {
			return "wildcard operation matches protected file: " + vp
		}
	}
	if matches, err := filepath.Glob(filepath.Join(s.workRoot, filepath.FromSlash(relPattern))); err == nil {
		for _, m := range matches {
			resolvedMatch, err := resolvePathFollowSymlinks(m, 0)
			if err != nil {
				return "could not resolve wildcard match"
			}
			relMatch, ok := relativeToRoot(s.workRoot, resolvedMatch)
			if !ok {
				return "wildcard match escapes the workspace folder"
			}
			if reason := checkProtectedRelPath(relMatch); reason != "" {
				return reason
			}
		}
	}
	return ""
}

func (s *guardState) expandPathVars(raw string) (string, bool) {
	p := raw
	if p == "~" {
		if s.homeDir == "" {
			return "", false
		}
		p = s.homeDir
	} else if strings.HasPrefix(p, "~/") {
		if s.homeDir == "" {
			return "", false
		}
		p = filepath.Join(s.homeDir, p[2:])
	} else if strings.HasPrefix(p, "~") {
		// ~otheruser paths always lie outside the workspace.
		return "", false
	}

	replacerArgs := []string{
		"${CLAUDE_PROJECT_DIR}", s.workRoot,
		"$CLAUDE_PROJECT_DIR", s.workRoot,
		"${PWD}", s.cwd,
		"$PWD", s.cwd,
	}
	if s.homeDir != "" {
		replacerArgs = append(replacerArgs,
			"${HOME}", s.homeDir,
			"$HOME", s.homeDir,
		)
	}
	p = strings.NewReplacer(replacerArgs...).Replace(p)

	if strings.ContainsAny(p, "$`") {
		return "", false
	}
	return p, true
}

func relativeToRoot(root, target string) (string, bool) {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return "", false
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return rel, true
}

func checkProtectedRelPath(rel string) string {
	slash := filepath.ToSlash(filepath.Clean(rel))
	lowerRel := strings.ToLower(slash)
	lowerBase := strings.ToLower(filepath.Base(slash))

	if lowerBase == "agents.md" || lowerBase == "claude.md" {
		return "modifying protected instruction file is blocked: " + slash
	}
	if lowerBase == "active.md" || lowerRel == "memory/active.md" {
		return "modifying read-only task summary active.md is blocked: " + slash
	}
	if lowerRel == ".claude" || strings.HasPrefix(lowerRel, ".claude/") || strings.Contains(lowerRel, "/.claude/") {
		return "modifying .claude configuration or hooks is blocked: " + slash
	}
	if lowerRel == ".agents" || strings.HasPrefix(lowerRel, ".agents/") || strings.Contains(lowerRel, "/.agents/") {
		return "modifying .agents configuration or hooks is blocked: " + slash
	}
	if matched, _ := filepath.Match("*.db*", lowerBase); matched {
		return "directly modifying SQLite database files is blocked: " + slash
	}
	return ""
}

func resolvePathFollowSymlinks(absPath string, depth int) (string, error) {
	if depth > 32 {
		return "", errors.New("too many symlink levels")
	}
	cleaned := filepath.Clean(absPath)
	if !filepath.IsAbs(cleaned) {
		return "", errors.New("path must be absolute")
	}
	if cleaned == string(filepath.Separator) {
		return cleaned, nil
	}

	parts := strings.Split(strings.TrimPrefix(cleaned, string(filepath.Separator)), string(filepath.Separator))
	cur := string(filepath.Separator)
	for i, part := range parts {
		if part == "" || part == "." {
			continue
		}
		next := filepath.Join(cur, part)
		info, err := os.Lstat(next)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				cur = next
				continue
			}
			return "", err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			target, err := os.Readlink(next)
			if err != nil {
				return "", err
			}
			if !filepath.IsAbs(target) {
				target = filepath.Join(cur, target)
			}
			if i+1 < len(parts) {
				target = filepath.Join(append([]string{target}, parts[i+1:]...)...)
			}
			return resolvePathFollowSymlinks(target, depth+1)
		}
		cur = next
	}
	return cur, nil
}

// ---------- Shell Tokenizer & Recursive Command Analyzer ----------

type shellTokenKind int

const (
	tokWord shellTokenKind = iota
	tokSep
	tokLParen
	tokRParen
	tokRedir
)

type shellToken struct {
	kind    shellTokenKind
	text    string
	op      string
	substs  []string
	heredoc string
}

type pendingHeredoc struct {
	delim      string
	stripTabs  bool
	tokenIndex int
}

func analyzeShellScript(script string, state *guardState, depth int) string {
	if depth > 8 {
		return "nested shell evaluation depth exceeded"
	}
	tokens, err := tokenizeShell(script)
	if err != nil {
		return "unparseable shell syntax blocked by security guard: " + err.Error()
	}
	return analyzeTokens(tokens, state, depth)
}

func tokenizeShell(src string) ([]shellToken, error) {
	var tokens []shellToken
	var cur strings.Builder
	var curSubsts []string
	hasWord := false
	var heredocs []pendingHeredoc

	flushWord := func() {
		if hasWord {
			tokens = append(tokens, shellToken{
				kind:   tokWord,
				text:   cur.String(),
				substs: curSubsts,
			})
			cur.Reset()
			curSubsts = nil
			hasWord = false
		}
	}

	i := 0
	n := len(src)
	for i < n {
		ch := src[i]

		if ch == ' ' || ch == '\t' || ch == '\r' {
			flushWord()
			i++
			continue
		}

		if ch == '\n' {
			flushWord()
			i++
			if len(heredocs) > 0 {
				for _, hd := range heredocs {
					body, nextIdx := readHeredocBody(src, i, hd.delim, hd.stripTabs)
					i = nextIdx
					if hd.tokenIndex >= 0 && hd.tokenIndex < len(tokens) {
						tokens[hd.tokenIndex].heredoc = body
					}
				}
				heredocs = nil
			}
			tokens = append(tokens, shellToken{kind: tokSep, op: "\n"})
			continue
		}

		if ch == '#' && !hasWord {
			for i < n && src[i] != '\n' {
				i++
			}
			continue
		}

		// File-descriptor prefixed redirection when cur is absent and current char is a single digit before < or >.
		if !hasWord && ch >= '0' && ch <= '9' && i+1 < n && (src[i+1] == '>' || src[i+1] == '<') {
			op, nextIdx := scanRedirOp(src, i+1)
			fdOp := string(ch) + op
			tokens = append(tokens, shellToken{kind: tokRedir, op: fdOp})
			redirIdx := len(tokens) - 1
			i = nextIdx
			if op == "<<" || op == "<<-" {
				delim, afterDelim, err := scanHeredocDelim(src, i)
				if err != nil {
					return nil, err
				}
				i = afterDelim
				tokens = append(tokens, shellToken{kind: tokWord, text: delim})
				heredocs = append(heredocs, pendingHeredoc{
					delim:      delim,
					stripTabs:  op == "<<-",
					tokenIndex: redirIdx,
				})
			}
			continue
		}

		if ch == '>' || ch == '<' {
			flushWord()
			op, nextIdx := scanRedirOp(src, i)
			tokens = append(tokens, shellToken{kind: tokRedir, op: op})
			redirIdx := len(tokens) - 1
			i = nextIdx
			if op == "<<" || op == "<<-" {
				delim, afterDelim, err := scanHeredocDelim(src, i)
				if err != nil {
					return nil, err
				}
				i = afterDelim
				tokens = append(tokens, shellToken{kind: tokWord, text: delim})
				heredocs = append(heredocs, pendingHeredoc{
					delim:      delim,
					stripTabs:  op == "<<-",
					tokenIndex: redirIdx,
				})
			}
			continue
		}

		if ch == '&' {
			flushWord()
			if i+2 < n && src[i+1] == '>' && src[i+2] == '>' {
				tokens = append(tokens, shellToken{kind: tokRedir, op: "&>>"})
				i += 3
				continue
			}
			if i+1 < n && src[i+1] == '>' {
				tokens = append(tokens, shellToken{kind: tokRedir, op: "&>"})
				i += 2
				continue
			}
			if i+1 < n && src[i+1] == '&' {
				tokens = append(tokens, shellToken{kind: tokSep, op: "&&"})
				i += 2
				continue
			}
			tokens = append(tokens, shellToken{kind: tokSep, op: "&"})
			i++
			continue
		}

		if ch == '|' {
			flushWord()
			if i+1 < n && src[i+1] == '|' {
				tokens = append(tokens, shellToken{kind: tokSep, op: "||"})
				i += 2
				continue
			}
			if i+1 < n && src[i+1] == '&' {
				tokens = append(tokens, shellToken{kind: tokSep, op: "|&"})
				i += 2
				continue
			}
			tokens = append(tokens, shellToken{kind: tokSep, op: "|"})
			i++
			continue
		}

		if ch == ';' {
			flushWord()
			tokens = append(tokens, shellToken{kind: tokSep, op: ";"})
			i++
			continue
		}

		if ch == '(' {
			flushWord()
			tokens = append(tokens, shellToken{kind: tokLParen, op: "("})
			i++
			continue
		}

		if ch == ')' {
			flushWord()
			tokens = append(tokens, shellToken{kind: tokRParen, op: ")"})
			i++
			continue
		}

		if ch == '\\' {
			if i+1 >= n {
				return nil, errors.New("trailing backslash")
			}
			if src[i+1] == '\n' {
				i += 2
				continue
			}
			hasWord = true
			cur.WriteByte(src[i+1])
			i += 2
			continue
		}

		if ch == '\'' {
			hasWord = true
			end := strings.IndexByte(src[i+1:], '\'')
			if end < 0 {
				return nil, errors.New("unterminated single quote")
			}
			cur.WriteString(src[i+1 : i+1+end])
			i += end + 2
			continue
		}

		if ch == '$' && i+1 < n && src[i+1] == '\'' {
			hasWord = true
			decoded, nextIdx, err := parseANSICString(src, i+2)
			if err != nil {
				return nil, err
			}
			cur.WriteString(decoded)
			i = nextIdx
			continue
		}

		if ch == '"' {
			hasWord = true
			text, substs, nextIdx, err := parseDoubleQuoted(src, i+1)
			if err != nil {
				return nil, err
			}
			cur.WriteString(text)
			curSubsts = append(curSubsts, substs...)
			i = nextIdx
			continue
		}

		if ch == '$' && i+1 < n && src[i+1] == '(' {
			hasWord = true
			inner, nextIdx, err := extractCommandSubst(src, i+2)
			if err != nil {
				return nil, err
			}
			curSubsts = append(curSubsts, inner)
			cur.WriteString("$(" + inner + ")")
			i = nextIdx
			continue
		}

		if ch == '`' {
			hasWord = true
			inner, nextIdx, err := extractBacktickSubst(src, i+1)
			if err != nil {
				return nil, err
			}
			curSubsts = append(curSubsts, inner)
			cur.WriteString("`" + inner + "`")
			i = nextIdx
			continue
		}

		hasWord = true
		cur.WriteByte(ch)
		i++
	}

	flushWord()
	return tokens, nil
}

func scanRedirOp(src string, i int) (string, int) {
	n := len(src)
	if src[i] == '>' {
		if i+1 < n {
			switch src[i+1] {
			case '>', '|', '&':
				return src[i : i+2], i + 2
			}
		}
		return ">", i + 1
	}
	// src[i] == '<'
	if i+2 < n && src[i+1] == '<' && src[i+2] == '-' {
		return "<<-", i + 3
	}
	if i+2 < n && src[i+1] == '<' && src[i+2] == '<' {
		return "<<<", i + 3
	}
	if i+1 < n {
		switch src[i+1] {
		case '<', '&', '>':
			return src[i : i+2], i + 2
		}
	}
	return "<", i + 1
}

func scanHeredocDelim(src string, i int) (string, int, error) {
	n := len(src)
	for i < n && (src[i] == ' ' || src[i] == '\t') {
		i++
	}
	if i >= n || src[i] == '\n' {
		return "", i, errors.New("missing heredoc delimiter")
	}
	var b strings.Builder
	for i < n && src[i] != ' ' && src[i] != '\t' && src[i] != '\n' && src[i] != ';' && src[i] != '&' && src[i] != '|' {
		switch src[i] {
		case '\'':
			end := strings.IndexByte(src[i+1:], '\'')
			if end < 0 {
				return "", i, errors.New("unterminated quote in heredoc delimiter")
			}
			b.WriteString(src[i+1 : i+1+end])
			i += end + 2
		case '"':
			end := strings.IndexByte(src[i+1:], '"')
			if end < 0 {
				return "", i, errors.New("unterminated quote in heredoc delimiter")
			}
			b.WriteString(src[i+1 : i+1+end])
			i += end + 2
		case '\\':
			if i+1 >= n {
				return "", i, errors.New("trailing backslash in heredoc delimiter")
			}
			b.WriteByte(src[i+1])
			i += 2
		default:
			b.WriteByte(src[i])
			i++
		}
	}
	if b.Len() == 0 {
		return "", i, errors.New("empty heredoc delimiter")
	}
	return b.String(), i, nil
}

func readHeredocBody(src string, i int, delim string, stripTabs bool) (string, int) {
	var body strings.Builder
	n := len(src)
	for i < n {
		lineEnd := strings.IndexByte(src[i:], '\n')
		var line string
		var next int
		if lineEnd < 0 {
			line = src[i:]
			next = n
		} else {
			line = src[i : i+lineEnd]
			next = i + lineEnd + 1
		}
		trimmedLine := strings.TrimSuffix(line, "\r")
		if stripTabs {
			trimmedLine = strings.TrimLeft(trimmedLine, "\t")
		}
		if trimmedLine == delim {
			return body.String(), next
		}
		body.WriteString(line)
		body.WriteByte('\n')
		i = next
	}
	return body.String(), n
}

func parseANSICString(src string, i int) (string, int, error) {
	var b strings.Builder
	n := len(src)
	for i < n {
		ch := src[i]
		if ch == '\'' {
			return b.String(), i + 1, nil
		}
		if ch != '\\' {
			b.WriteByte(ch)
			i++
			continue
		}
		i++
		if i >= n {
			return "", i, errors.New("unterminated ANSI-C string")
		}
		esc := src[i]
		i++
		switch esc {
		case 'n':
			b.WriteByte('\n')
		case 'r':
			b.WriteByte('\r')
		case 't':
			b.WriteByte('\t')
		case 'a':
			b.WriteByte('\a')
		case 'b':
			b.WriteByte('\b')
		case 'f':
			b.WriteByte('\f')
		case 'v':
			b.WriteByte('\v')
		case '\\', '\'', '"', '?':
			b.WriteByte(esc)
		case 'x':
			start := i
			for i < n && i-start < 2 && isHexDigit(src[i]) {
				i++
			}
			if i > start {
				val, _ := strconv.ParseUint(src[start:i], 16, 8)
				b.WriteByte(byte(val))
			} else {
				b.WriteByte('x')
			}
		default:
			if esc >= '0' && esc <= '7' {
				start := i - 1
				for i < n && i-start < 3 && src[i] >= '0' && src[i] <= '7' {
					i++
				}
				val, _ := strconv.ParseUint(src[start:i], 8, 8)
				b.WriteByte(byte(val))
			} else {
				b.WriteByte(esc)
			}
		}
	}
	return "", i, errors.New("unterminated ANSI-C string")
}

func isHexDigit(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'f') || (b >= 'A' && b <= 'F')
}

func parseDoubleQuoted(src string, i int) (string, []string, int, error) {
	var b strings.Builder
	var substs []string
	n := len(src)
	for i < n {
		ch := src[i]
		if ch == '"' {
			return b.String(), substs, i + 1, nil
		}
		if ch == '\\' {
			if i+1 >= n {
				return "", nil, i, errors.New("unterminated double quote")
			}
			next := src[i+1]
			if next == '\n' {
				i += 2
				continue
			}
			if next == '$' || next == '`' || next == '"' || next == '\\' {
				b.WriteByte(next)
				i += 2
				continue
			}
			b.WriteByte('\\')
			b.WriteByte(next)
			i += 2
			continue
		}
		if ch == '$' && i+1 < n && src[i+1] == '(' {
			inner, nextIdx, err := extractCommandSubst(src, i+2)
			if err != nil {
				return "", nil, i, err
			}
			substs = append(substs, inner)
			b.WriteString("$(" + inner + ")")
			i = nextIdx
			continue
		}
		if ch == '`' {
			inner, nextIdx, err := extractBacktickSubst(src, i+1)
			if err != nil {
				return "", nil, i, err
			}
			substs = append(substs, inner)
			b.WriteString("`" + inner + "`")
			i = nextIdx
			continue
		}
		b.WriteByte(ch)
		i++
	}
	return "", nil, i, errors.New("unterminated double quote")
}

func extractCommandSubst(src string, start int) (string, int, error) {
	depth := 1
	i := start
	n := len(src)
	for i < n {
		ch := src[i]
		switch ch {
		case '\\':
			i += 2
			continue
		case '\'':
			end := strings.IndexByte(src[i+1:], '\'')
			if end < 0 {
				return "", i, errors.New("unterminated quote inside $()")
			}
			i += end + 2
			continue
		case '"':
			_, _, nextIdx, err := parseDoubleQuoted(src, i+1)
			if err != nil {
				return "", i, err
			}
			i = nextIdx
			continue
		case '(':
			depth++
		case ')':
			depth--
			if depth == 0 {
				return src[start:i], i + 1, nil
			}
		}
		i++
	}
	return "", i, errors.New("unterminated $() command substitution")
}

func extractBacktickSubst(src string, start int) (string, int, error) {
	var b strings.Builder
	i := start
	n := len(src)
	for i < n {
		ch := src[i]
		if ch == '`' {
			return b.String(), i + 1, nil
		}
		if ch == '\\' && i+1 < n && (src[i+1] == '`' || src[i+1] == '$' || src[i+1] == '\\') {
			b.WriteByte(src[i+1])
			i += 2
			continue
		}
		b.WriteByte(ch)
		i++
	}
	return "", i, errors.New("unterminated backtick command substitution")
}

type redirSpec struct {
	op      string
	target  shellToken
	heredoc string
}

func analyzeTokens(tokens []shellToken, state *guardState, depth int) string {
	i := 0
	n := len(tokens)
	fromPipe := false

	for i < n {
		for i < n && tokens[i].kind == tokSep {
			op := tokens[i].op
			fromPipe = (op == "|" || op == "|&")
			i++
		}
		if i >= n {
			break
		}

		if tokens[i].kind == tokRParen {
			return "unexpected ')' in shell command"
		}

		if tokens[i].kind == tokLParen {
			end := findMatchingParen(tokens, i)
			if end < 0 {
				return "unmatched '(' in shell command"
			}
			subState := *state
			if reason := analyzeTokens(tokens[i+1:end], &subState, depth+1); reason != "" {
				return reason
			}
			i = end + 1
			// Any redirections directly attached to a subshell: (cmd) > target
			var subRedirs []redirSpec
			for i < n && tokens[i].kind == tokRedir {
				op := tokens[i].op
				hd := tokens[i].heredoc
				i++
				if i >= n || tokens[i].kind != tokWord {
					return "missing redirection target after " + op
				}
				subRedirs = append(subRedirs, redirSpec{op: op, target: tokens[i], heredoc: hd})
				i++
			}
			if reason := checkRedirections(subRedirs, state, depth); reason != "" {
				return reason
			}
			fromPipe = false
			continue
		}

		var words []shellToken
		var redirs []redirSpec
		for i < n && tokens[i].kind != tokSep {
			switch tokens[i].kind {
			case tokLParen, tokRParen:
				return "unexpected parentheses inside simple command"
			case tokRedir:
				op := tokens[i].op
				hd := tokens[i].heredoc
				i++
				if i >= n || tokens[i].kind != tokWord {
					return "missing redirection target after " + op
				}
				redirs = append(redirs, redirSpec{op: op, target: tokens[i], heredoc: hd})
				i++
			case tokWord:
				words = append(words, tokens[i])
				i++
			}
		}

		// Recursively inspect every command substitution attached to words or redirections.
		for _, w := range words {
			for _, sub := range w.substs {
				subState := *state
				if reason := analyzeShellScript(sub, &subState, depth+1); reason != "" {
					return reason
				}
			}
		}
		if reason := checkRedirections(redirs, state, depth); reason != "" {
			return reason
		}

		if len(words) > 0 {
			argv := make([]string, len(words))
			for idx, w := range words {
				argv[idx] = w.text
			}
			if reason := analyzeSimpleCommand(argv, redirs, fromPipe, state, depth); reason != "" {
				return reason
			}
		}
		fromPipe = false
	}
	return ""
}

func findMatchingParen(tokens []shellToken, start int) int {
	depth := 0
	for i := start; i < len(tokens); i++ {
		switch tokens[i].kind {
		case tokLParen:
			depth++
		case tokRParen:
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}

func checkRedirections(redirs []redirSpec, state *guardState, depth int) string {
	for _, r := range redirs {
		for _, sub := range r.target.substs {
			subState := *state
			if reason := analyzeShellScript(sub, &subState, depth+1); reason != "" {
				return reason
			}
		}
		baseOp := strings.TrimLeft(r.op, "0123456789")
		hasDigitPrefix := len(baseOp) != len(r.op)
		switch baseOp {
		case ">", ">>", ">|", "&>", "&>>", "<>":
			if reason := state.checkWritePath(r.target.text, false); reason != "" {
				return reason
			}
		case ">&":
			// 2>&1 / >&2 / 2>&- are file-descriptor operations; >& file (without fd prefix) in bash redirects to a file.
			if isFDTarget(r.target.text) {
				continue
			}
			if hasDigitPrefix {
				return "invalid file descriptor redirection target: " + r.target.text
			}
			if reason := state.checkWritePath(r.target.text, false); reason != "" {
				return reason
			}
		}
	}
	return ""
}

func isFDTarget(target string) bool {
	if target == "-" {
		return true
	}
	if target == "" {
		return false
	}
	for _, r := range target {
		if !unicode.IsDigit(r) {
			return false
		}
	}
	return true
}

func analyzeSimpleCommand(argv []string, redirs []redirSpec, fromPipe bool, state *guardState, depth int) string {
	// Strip leading VAR=VALUE assignments and transparent command wrappers.
	cmdState := state
	localCopy := *state

	for len(argv) > 0 {
		if isEnvAssignment(argv[0]) {
			argv = argv[1:]
			continue
		}
		base := strings.ToLower(filepath.Base(argv[0]))
		switch base {
		case "builtin", "exec", "nohup", "time":
			argv = argv[1:]
			continue
		case "command":
			// command -v / -V only looks up command paths and executes nothing.
			rest := argv[1:]
			onlyLookup := false
			for len(rest) > 0 && strings.HasPrefix(rest[0], "-") && rest[0] != "--" {
				if strings.ContainsAny(rest[0][1:], "vV") {
					onlyLookup = true
				}
				rest = rest[1:]
			}
			if len(rest) > 0 && rest[0] == "--" {
				rest = rest[1:]
			}
			if onlyLookup {
				return ""
			}
			argv = rest
			continue
		case "env":
			rest := argv[1:]
			for len(rest) > 0 {
				arg := rest[0]
				if arg == "--" {
					rest = rest[1:]
					break
				}
				if isEnvAssignment(arg) || arg == "-i" || arg == "-0" || arg == "-" {
					rest = rest[1:]
					continue
				}
				if (arg == "-u" || arg == "--unset") && len(rest) >= 2 {
					rest = rest[2:]
					continue
				}
				if (arg == "-C" || arg == "--chdir") && len(rest) >= 2 {
					if errReason := applyChdir(&localCopy, rest[1]); errReason != "" {
						return errReason
					}
					cmdState = &localCopy
					rest = rest[2:]
					continue
				}
				if after, ok := strings.CutPrefix(arg, "--chdir="); ok {
					if errReason := applyChdir(&localCopy, after); errReason != "" {
						return errReason
					}
					cmdState = &localCopy
					rest = rest[1:]
					continue
				}
				if strings.HasPrefix(arg, "-") {
					rest = rest[1:]
					continue
				}
				break
			}
			argv = rest
			continue
		case "nice":
			rest := argv[1:]
			if len(rest) >= 2 && rest[0] == "-n" {
				rest = rest[2:]
			} else if len(rest) >= 1 && strings.HasPrefix(rest[0], "-") {
				rest = rest[1:]
			}
			argv = rest
			continue
		case "xargs":
			rest := skipXargsFlags(argv[1:])
			if len(rest) == 0 {
				return ""
			}
			argv = rest
			continue
		}
		break
	}

	if len(argv) == 0 {
		return ""
	}

	cmd := strings.ToLower(filepath.Base(argv[0]))
	args := argv[1:]

	switch cmd {
	case "sudo", "su", "doas":
		return "privileged command " + cmd + " is blocked in assistant mode"

	case "sqlite3", "sqlite":
		return "direct sqlite3 execution is blocked; use Palinurus memory/task tools"

	case "eval":
		if len(args) == 0 {
			return ""
		}
		return analyzeShellScript(strings.Join(args, " "), cmdState, depth+1)

	case "sh", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish":
		return analyzeSubshellInvocation(cmd, args, redirs, fromPipe, cmdState, depth)

	case "cd", "pushd":
		target := cmdState.homeDir
		for _, a := range args {
			if a == "--" || strings.HasPrefix(a, "-") {
				continue
			}
			target = a
			break
		}
		return applyChdir(state, target)

	case "find":
		return analyzeFind(args, cmdState, depth)

	case "rm":
		return analyzeRM(args, cmdState)

	case "unlink", "rmdir", "shred", "truncate":
		return checkOperandWritePaths(args, nil, cmdState, true)

	case "git":
		return analyzeGit(args, cmdState)

	case "chmod", "chown", "chgrp":
		return analyzePermChange(cmd, args, cmdState)

	case "touch", "mkdir":
		return checkOperandWritePaths(args, map[string]bool{"-m": true, "-d": true, "-r": true, "-t": true}, cmdState, false)

	case "tee":
		return checkOperandWritePaths(args, nil, cmdState, false)

	case "cp", "install", "ln":
		return analyzeDestCommand(cmd, args, cmdState)

	case "mv":
		return analyzeMV(args, cmdState)

	case "dd":
		for _, a := range args {
			if out, ok := strings.CutPrefix(a, "of="); ok {
				if reason := cmdState.checkWritePath(out, false); reason != "" {
					return reason
				}
			}
		}
		return ""

	case "sed", "perl":
		return analyzeInPlaceEdit(cmd, args, cmdState)

	case "curl":
		return analyzeCurl(args, cmdState)

	case "wget":
		return analyzeWget(args, cmdState)

	case "tar":
		for i := 0; i < len(args); i++ {
			if (args[i] == "-C" || args[i] == "--directory") && i+1 < len(args) {
				if reason := cmdState.checkWritePath(args[i+1], false); reason != "" {
					return reason
				}
				i++
			}
		}
		return ""

	case "unzip":
		for i := 0; i < len(args); i++ {
			if args[i] == "-d" && i+1 < len(args) {
				if reason := cmdState.checkWritePath(args[i+1], false); reason != "" {
					return reason
				}
				i++
			}
		}
		return ""
	}

	return ""
}

func isEnvAssignment(word string) bool {
	eq := strings.IndexByte(word, '=')
	if eq <= 0 {
		return false
	}
	name := word[:eq]
	for i, r := range name {
		if i == 0 {
			if !unicode.IsLetter(r) && r != '_' {
				return false
			}
		} else if !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '_' {
			return false
		}
	}
	return true
}

func applyChdir(state *guardState, rawTarget string) string {
	if rawTarget == "" {
		return ""
	}
	expanded, ok := state.expandPathVars(rawTarget)
	if !ok {
		return "dynamic directory change is blocked: " + rawTarget
	}
	var next string
	if filepath.IsAbs(expanded) {
		next = filepath.Clean(expanded)
	} else {
		next = filepath.Join(state.cwd, expanded)
	}
	if resolved, err := resolvePathFollowSymlinks(next, 0); err == nil {
		state.cwd = resolved
	} else {
		state.cwd = filepath.Clean(next)
	}
	return ""
}

func skipXargsFlags(args []string) []string {
	withArg := map[string]bool{
		"-I": true, "-J": true, "-L": true, "-n": true, "-P": true,
		"-s": true, "-E": true, "-e": true, "-a": true, "-d": true,
	}
	i := 0
	for i < len(args) {
		a := args[i]
		if a == "--" {
			return args[i+1:]
		}
		if !strings.HasPrefix(a, "-") {
			return args[i:]
		}
		if withArg[a] && i+1 < len(args) {
			i += 2
			continue
		}
		i++
	}
	return nil
}

func analyzeSubshellInvocation(shellName string, args []string, redirs []redirSpec, fromPipe bool, state *guardState, depth int) string {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			args = args[i+1:]
			break
		}
		if strings.HasPrefix(a, "-") && !strings.HasPrefix(a, "--") {
			// Flags like -c, -lc, -ic, -ec take the next argument as the command string.
			if strings.ContainsRune(a[1:], 'c') {
				if i+1 >= len(args) {
					return shellName + " -c without command string is blocked"
				}
				subState := *state
				return analyzeShellScript(args[i+1], &subState, depth+1)
			}
			if (a == "-o" || a == "+o") && i+1 < len(args) {
				i++
			}
			continue
		}
		if strings.HasPrefix(a, "--") {
			continue
		}
		// Executing a shell script file: inspect the script if inside the workspace, else block.
		expanded, ok := state.expandPathVars(a)
		if !ok {
			return "executing dynamic shell script path is blocked"
		}
		scriptPath := expanded
		if !filepath.IsAbs(scriptPath) {
			scriptPath = filepath.Join(state.cwd, scriptPath)
		}
		resolved, err := resolvePathFollowSymlinks(scriptPath, 0)
		if err != nil {
			return "executing unresolvable shell script is blocked: " + a
		}
		if _, inside := relativeToRoot(state.workRoot, resolved); !inside {
			return "executing shell script outside the workspace folder is blocked: " + a
		}
		content, err := os.ReadFile(resolved)
		if err != nil {
			return "executing unreadable shell script is blocked: " + a
		}
		subState := *state
		return analyzeShellScript(string(content), &subState, depth+1)
	}

	if fromPipe {
		return "piping commands into " + shellName + " is blocked"
	}
	for _, r := range redirs {
		baseOp := strings.TrimLeft(r.op, "0123456789")
		switch baseOp {
		case "<<", "<<-":
			subState := *state
			if reason := analyzeShellScript(r.heredoc, &subState, depth+1); reason != "" {
				return reason
			}
		case "<<<":
			subState := *state
			if reason := analyzeShellScript(r.target.text, &subState, depth+1); reason != "" {
				return reason
			}
		case "<":
			return "redirecting file input into " + shellName + " is blocked"
		}
	}
	return ""
}

func analyzeFind(args []string, state *guardState, depth int) string {
	var searchRoots []string
	readingRoots := true
	hasDelete := false

	for i := 0; i < len(args); i++ {
		a := args[i]
		if readingRoots {
			if a == "!" || a == "(" || strings.HasPrefix(a, "-") {
				readingRoots = false
			} else {
				searchRoots = append(searchRoots, a)
				continue
			}
		}
		switch a {
		case "-delete":
			hasDelete = true
		case "-exec", "-execdir", "-ok", "-okdir":
			end := i + 1
			for end < len(args) && args[end] != ";" && args[end] != "+" {
				end++
			}
			inner := make([]string, 0, end-(i+1))
			for _, tok := range args[i+1 : end] {
				if tok == "{}" {
					if len(searchRoots) > 0 {
						inner = append(inner, searchRoots[0])
					} else {
						inner = append(inner, ".")
					}
				} else {
					inner = append(inner, tok)
				}
			}
			subState := *state
			if reason := analyzeSimpleCommand(inner, nil, false, &subState, depth+1); reason != "" {
				return reason
			}
			i = end
		}
	}

	if hasDelete {
		if len(searchRoots) == 0 {
			searchRoots = []string{"."}
		}
		for _, root := range searchRoots {
			if reason := state.checkWritePath(root, true); reason != "" {
				return reason
			}
			// Deleting across workspace memory/ can also wipe memory/active.md or history.db.
			expanded, ok := state.expandPathVars(root)
			if !ok {
				return "find -delete on dynamic path is blocked"
			}
			target := expanded
			if !filepath.IsAbs(target) {
				target = filepath.Join(state.cwd, target)
			}
			if resolved, err := resolvePathFollowSymlinks(target, 0); err == nil {
				if rel, inside := relativeToRoot(state.workRoot, resolved); inside && strings.ToLower(filepath.ToSlash(rel)) == "memory" {
					return "find -delete on memory/ is blocked because it contains protected files"
				}
			}
		}
	}
	return ""
}

func analyzeRM(args []string, state *guardState) string {
	recursive := false
	force := false
	var operands []string
	endOpts := false

	for _, a := range args {
		if !endOpts && a == "--" {
			endOpts = true
			continue
		}
		if !endOpts && strings.HasPrefix(a, "--") {
			switch a {
			case "--recursive":
				recursive = true
			case "--force":
				force = true
			case "--no-preserve-root":
				return "rm --no-preserve-root is blocked"
			}
			continue
		}
		if !endOpts && strings.HasPrefix(a, "-") && len(a) > 1 {
			for _, ch := range a[1:] {
				switch ch {
				case 'r', 'R':
					recursive = true
				case 'f':
					force = true
				}
			}
			continue
		}
		operands = append(operands, a)
	}

	if recursive && force {
		return "destructive rm -rf is blocked in assistant mode"
	}
	for _, op := range operands {
		if reason := state.checkWritePath(op, true); reason != "" {
			return reason
		}
	}
	return ""
}

func analyzeGit(args []string, state *guardState) string {
	gitState := *state
	i := 0
	for i < len(args) {
		a := args[i]
		if a == "--" {
			i++
			break
		}
		if a == "-C" && i+1 < len(args) {
			if reason := applyChdir(&gitState, args[i+1]); reason != "" {
				return reason
			}
			i += 2
			continue
		}
		if (a == "-c" || a == "--git-dir" || a == "--work-tree" || a == "--namespace") && i+1 < len(args) {
			i += 2
			continue
		}
		if strings.HasPrefix(a, "-") {
			i++
			continue
		}
		break
	}
	if i >= len(args) {
		return ""
	}

	subcmd := args[i]
	subArgs := args[i+1:]
	if subcmd == "push" {
		endOpts := false
		for _, a := range subArgs {
			if !endOpts && a == "--" {
				endOpts = true
				continue
			}
			if !endOpts && strings.HasPrefix(a, "--") {
				if a == "--force" ||
					a == "--force-with-lease" || strings.HasPrefix(a, "--force-with-lease=") ||
					a == "--force-if-includes" || a == "--mirror" {
					return "git push --force is blocked in assistant mode"
				}
				continue
			}
			if !endOpts && strings.HasPrefix(a, "-") && len(a) > 1 {
				if strings.ContainsRune(a[1:], 'f') {
					return "git push -f is blocked in assistant mode"
				}
				continue
			}
			// A leading '+' on a refspec forces non-fast-forward pushes.
			if strings.HasPrefix(a, "+") && len(a) > 1 {
				return "forced git push refspec (" + a + ") is blocked in assistant mode"
			}
		}
	}
	return ""
}

func analyzePermChange(cmd string, args []string, state *guardState) string {
	var operands []string
	endOpts := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		if !endOpts && a == "--" {
			endOpts = true
			continue
		}
		if !endOpts && strings.HasPrefix(a, "--") {
			if a == "--recursive" {
				return "recursive " + cmd + " is blocked in assistant mode"
			}
			if strings.HasPrefix(a, "--reference=") {
				continue
			}
			continue
		}
		// Note: chmod modes can begin with '-', e.g. chmod -w file; '-R' always means recursive.
		if !endOpts && strings.HasPrefix(a, "-") && len(a) > 1 {
			if strings.ContainsRune(a[1:], 'R') {
				return "recursive " + cmd + " -R is blocked in assistant mode"
			}
			continue
		}
		operands = append(operands, a)
	}
	// First operand is the mode (for chmod) or owner[:group] (for chown/chgrp); remaining operands are file paths.
	if len(operands) <= 1 {
		return ""
	}
	for _, target := range operands[1:] {
		if reason := state.checkWritePath(target, true); reason != "" {
			return reason
		}
	}
	return ""
}

func checkOperandWritePaths(args []string, flagsWithValue map[string]bool, state *guardState, disallowRoot bool) string {
	endOpts := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		if !endOpts && a == "--" {
			endOpts = true
			continue
		}
		if !endOpts && strings.HasPrefix(a, "-") && a != "-" {
			if flagsWithValue[a] && i+1 < len(args) {
				i++
			}
			continue
		}
		if reason := state.checkWritePath(a, disallowRoot); reason != "" {
			return reason
		}
	}
	return ""
}

func analyzeDestCommand(cmd string, args []string, state *guardState) string {
	var operands []string
	var targetDir string
	endOpts := false

	for i := 0; i < len(args); i++ {
		a := args[i]
		if !endOpts && a == "--" {
			endOpts = true
			continue
		}
		if !endOpts && (a == "-t" || a == "--target-directory") && i+1 < len(args) {
			targetDir = args[i+1]
			i++
			continue
		}
		if !endOpts && strings.HasPrefix(a, "--target-directory=") {
			targetDir = strings.TrimPrefix(a, "--target-directory=")
			continue
		}
		if !endOpts && cmd == "install" && (a == "-m" || a == "-o" || a == "-g") && i+1 < len(args) {
			i++
			continue
		}
		if !endOpts && strings.HasPrefix(a, "-") && a != "-" {
			continue
		}
		operands = append(operands, a)
	}

	if targetDir != "" {
		return state.checkWritePath(targetDir, false)
	}
	if len(operands) == 0 {
		return ""
	}
	dest := operands[len(operands)-1]
	return state.checkWritePath(dest, false)
}

func analyzeMV(args []string, state *guardState) string {
	var operands []string
	var targetDir string
	endOpts := false

	for i := 0; i < len(args); i++ {
		a := args[i]
		if !endOpts && a == "--" {
			endOpts = true
			continue
		}
		if !endOpts && (a == "-t" || a == "--target-directory") && i+1 < len(args) {
			targetDir = args[i+1]
			i++
			continue
		}
		if !endOpts && strings.HasPrefix(a, "--target-directory=") {
			targetDir = strings.TrimPrefix(a, "--target-directory=")
			continue
		}
		if !endOpts && strings.HasPrefix(a, "-") && a != "-" {
			continue
		}
		operands = append(operands, a)
	}

	if targetDir != "" {
		if reason := state.checkWritePath(targetDir, false); reason != "" {
			return reason
		}
	}
	// Every source and destination of mv is modified/removed or overwritten.
	for _, op := range operands {
		if reason := state.checkWritePath(op, true); reason != "" {
			return reason
		}
	}
	return ""
}

func analyzeInPlaceEdit(cmd string, args []string, state *guardState) string {
	inPlace := false
	bsdSedBackupConsumed := false
	var operands []string
	var scripts int
	hasExplicitExpr := false
	endOpts := false

	for i := 0; i < len(args); i++ {
		a := args[i]
		if !endOpts && a == "--" {
			endOpts = true
			continue
		}
		if !endOpts && (a == "-e" || a == "-f") && i+1 < len(args) {
			hasExplicitExpr = true
			i++
			continue
		}
		if !endOpts && (a == "--in-place" || strings.HasPrefix(a, "--in-place=")) {
			inPlace = true
			continue
		}
		if !endOpts && strings.HasPrefix(a, "-") && len(a) > 1 {
			if cmd == "sed" && a == "-i" {
				inPlace = true
				// On macOS (BSD sed), -i takes a separate backup-extension token (often '').
				if i+1 < len(args) && (args[i+1] == "" || strings.HasPrefix(args[i+1], ".")) {
					bsdSedBackupConsumed = true
					i++
				}
				continue
			}
			if strings.ContainsRune(a[1:], 'i') {
				inPlace = true
			}
			if strings.ContainsRune(a[1:], 'e') && i+1 < len(args) {
				hasExplicitExpr = true
				i++
			}
			continue
		}
		_ = bsdSedBackupConsumed
		operands = append(operands, a)
	}

	if !inPlace {
		return ""
	}
	// Without -e/-f, the first positional argument to sed/perl is the script expression and the rest are files.
	if !hasExplicitExpr && len(operands) > 0 {
		scripts = 1
	}
	for _, target := range operands[scripts:] {
		if reason := state.checkWritePath(target, true); reason != "" {
			return reason
		}
	}
	return ""
}

func analyzeCurl(args []string, state *guardState) string {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if (a == "-o" || a == "--output") && i+1 < len(args) {
			if reason := state.checkWritePath(args[i+1], false); reason != "" {
				return reason
			}
			i++
			continue
		}
		if after, ok := strings.CutPrefix(a, "--output="); ok {
			if reason := state.checkWritePath(after, false); reason != "" {
				return reason
			}
			continue
		}
		if a == "-O" || a == "--remote-name" {
			if _, inside := relativeToRoot(state.workRoot, state.cwd); !inside {
				return "downloading files outside the workspace folder is blocked"
			}
		}
	}
	return ""
}

func analyzeWget(args []string, state *guardState) string {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if (a == "-O" || a == "--output-document" || a == "-P" || a == "--directory-prefix") && i+1 < len(args) {
			if reason := state.checkWritePath(args[i+1], false); reason != "" {
				return reason
			}
			i++
			continue
		}
		if after, ok := strings.CutPrefix(a, "--output-document="); ok {
			if reason := state.checkWritePath(after, false); reason != "" {
				return reason
			}
		}
	}
	return ""
}
