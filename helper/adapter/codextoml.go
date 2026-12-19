package adapter

import (
	"errors"
	"regexp"
	"strconv"
	"strings"

	"github.com/m-kim77/palinurus/helper/session"
)

const (
	codexServersKey = "mcp_servers"
	codexServerName = "palinurus"
)

var errCodexConfigConflict = session.NewUserError("codex_config_conflict",
	"Your Codex config.toml has a Palinurus MCP entry in a form Palinurus cannot replace safely. "+
		"Remove or simplify the palinurus entry under mcp_servers, then start again.")

// A root-level `mcp_servers = { ... }` closes the table: TOML refuses the
// [mcp_servers.palinurus] table Palinurus appends, and Codex could not read the file.
var errCodexInlineServers = session.NewUserError("codex_config_inline_servers",
	"Your Codex config.toml writes mcp_servers as one inline table, which Palinurus cannot add its server to. "+
		"Rewrite it as [mcp_servers.<name>] tables, then start again.")

var errUnparsableTOML = errors.New("unparsable TOML")

// tomlStatement is one header, one key/value (with its whole multi-line
// value), or a run of blank/comment lines, with its original line endings.
type tomlStatement struct {
	text     string
	kind     tomlKind
	path     []string // header path, or the key path of a key/value
	rawValue string
}

type tomlKind int

const (
	tomlFiller tomlKind = iota
	tomlHeader
	tomlArrayHeader
	tomlKeyValue
)

// dropPalinurusServer removes the user's own mcp_servers.palinurus entry:
// its table, its sub-tables, and a palinurus key under [mcp_servers] (inline
// or dotted). Everything else, including line endings, is kept as is. A shape
// it cannot handle safely is refused.
func dropPalinurusServer(config string) (string, error) {
	statements, err := parseTOMLStatements(config)
	if err != nil {
		return "", errCodexConfigConflict
	}
	var kept strings.Builder
	var table []string
	skipping := false
	for _, st := range statements {
		drop, err := classify(st, &table, &skipping)
		if err != nil {
			return "", err
		}
		if !drop {
			kept.WriteString(st.text)
		}
	}
	return kept.String(), nil
}

// classify updates the current table and reports whether st must be dropped.
func classify(st tomlStatement, table *[]string, skipping *bool) (bool, error) {
	switch st.kind {
	case tomlArrayHeader:
		if isPalinurusPath(st.path) {
			return false, errCodexConfigConflict
		}
		*table, *skipping = st.path, false
		return false, nil
	case tomlHeader:
		*table, *skipping = st.path, isPalinurusPath(st.path)
		return *skipping, nil
	case tomlKeyValue:
		full := append(append([]string{}, *table...), st.path...)
		if len(full) == 1 && full[0] == codexServersKey {
			if mentionsPalinurus(st.rawValue) {
				return false, errCodexConfigConflict
			}
			return false, errCodexInlineServers
		}
		return *skipping || isPalinurusPath(full), nil
	default:
		return *skipping, nil
	}
}

// tomlUnicodeEscape matches the escapes that could spell a key out of sight.
var tomlUnicodeEscape = regexp.MustCompile(`\\(?:u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8})`)

// mentionsPalinurus reports whether an inline table value names palinurus in
// any key form: bare, quoted, or spelled with \u escapes. It errs toward yes.
func mentionsPalinurus(raw string) bool {
	decoded := tomlUnicodeEscape.ReplaceAllStringFunc(raw, func(escape string) string {
		code, err := strconv.ParseUint(escape[2:], 16, 32)
		if err != nil {
			return escape
		}
		return string(rune(code))
	})
	return strings.Contains(strings.ToLower(raw), codexServerName) ||
		strings.Contains(strings.ToLower(decoded), codexServerName)
}

func isPalinurusPath(path []string) bool {
	return len(path) >= 2 && path[0] == codexServersKey && path[1] == codexServerName
}

func parseTOMLStatements(src string) ([]tomlStatement, error) {
	var out []tomlStatement
	for i := 0; i < len(src); {
		st, next, err := parseTOMLStatement(src, i)
		if err != nil {
			return nil, err
		}
		out = append(out, st)
		i = next
	}
	return out, nil
}

func parseTOMLStatement(src string, start int) (tomlStatement, int, error) {
	i := skipBlanks(src, start)
	if i >= len(src) || src[i] == '\n' || src[i] == '\r' || src[i] == '#' {
		end := lineEnd(src, i)
		return tomlStatement{text: src[start:end]}, end, nil
	}
	if src[i] == '[' {
		return parseTOMLHeader(src, start, i)
	}
	path, i, err := parseTOMLKey(src, i)
	if err != nil {
		return tomlStatement{}, 0, err
	}
	i = skipBlanks(src, i)
	if i >= len(src) || src[i] != '=' {
		return tomlStatement{}, 0, errUnparsableTOML
	}
	end, err := scanTOMLValue(src, i+1)
	if err != nil {
		return tomlStatement{}, 0, err
	}
	return tomlStatement{text: src[start:end], kind: tomlKeyValue, path: path, rawValue: src[i+1 : end]}, end, nil
}

func parseTOMLHeader(src string, start, at int) (tomlStatement, int, error) {
	kind, i := tomlHeader, at+1
	if strings.HasPrefix(src[at:], "[[") {
		kind, i = tomlArrayHeader, at+2
	}
	path, i, err := parseTOMLKey(src, i)
	if err != nil {
		return tomlStatement{}, 0, err
	}
	closing := "]"
	if kind == tomlArrayHeader {
		closing = "]]"
	}
	if !strings.HasPrefix(src[i:], closing) {
		return tomlStatement{}, 0, errUnparsableTOML
	}
	i = skipBlanks(src, i+len(closing))
	if i < len(src) && src[i] != '\n' && src[i] != '\r' && src[i] != '#' {
		return tomlStatement{}, 0, errUnparsableTOML
	}
	end := lineEnd(src, i)
	return tomlStatement{text: src[start:end], kind: kind, path: path}, end, nil
}

// parseTOMLKey reads a bare, quoted or dotted key and returns its segments.
func parseTOMLKey(src string, i int) ([]string, int, error) {
	var path []string
	for {
		i = skipBlanks(src, i)
		var segment string
		var err error
		switch {
		case i < len(src) && (src[i] == '"' || src[i] == '\''):
			segment, i, err = parseQuotedKey(src, i)
		default:
			segment, i = parseBareKey(src, i)
		}
		if err != nil || segment == "" {
			return nil, 0, errUnparsableTOML
		}
		path = append(path, segment)
		i = skipBlanks(src, i)
		if i >= len(src) || src[i] != '.' {
			return path, i, nil
		}
		i++
	}
}

func parseBareKey(src string, i int) (string, int) {
	start := i
	for i < len(src) && (src[i] == '_' || src[i] == '-' || src[i] >= '0' && src[i] <= '9' ||
		src[i] >= 'a' && src[i] <= 'z' || src[i] >= 'A' && src[i] <= 'Z') {
		i++
	}
	return src[start:i], i
}

func parseQuotedKey(src string, i int) (string, int, error) {
	quote := src[i]
	for j := i + 1; j < len(src) && src[j] != '\n'; j++ {
		if quote == '"' && src[j] == '\\' {
			j++
			continue
		}
		if src[j] != quote {
			continue
		}
		if quote == '\'' {
			return src[i+1 : j], j + 1, nil
		}
		unquoted, err := strconv.Unquote(src[i : j+1])
		return unquoted, j + 1, err
	}
	return "", 0, errUnparsableTOML
}

// scanTOMLValue returns the index just past the line that ends the value that
// starts at i, following strings, comments and brackets across lines.
func scanTOMLValue(src string, i int) (int, error) {
	depth := 0
	for i < len(src) {
		switch c := src[i]; c {
		case '"', '\'':
			end, err := skipTOMLString(src, i)
			if err != nil {
				return 0, err
			}
			i = end
			continue
		case '#':
			i = lineEndBefore(src, i)
			continue
		case '[', '{':
			depth++
		case ']', '}':
			depth--
			if depth < 0 {
				return 0, errUnparsableTOML
			}
		case '\n':
			if depth == 0 {
				return i + 1, nil
			}
		}
		i++
	}
	if depth != 0 {
		return 0, errUnparsableTOML
	}
	return len(src), nil
}

// skipTOMLString returns the index just past the string that starts at i.
func skipTOMLString(src string, i int) (int, error) {
	quote := src[i]
	if triple := strings.Repeat(string(quote), 3); strings.HasPrefix(src[i:], triple) {
		for j := i + 3; j < len(src); j++ {
			if quote == '"' && src[j] == '\\' {
				j++
				continue
			}
			if strings.HasPrefix(src[j:], triple) {
				j += 3
				for extra := 0; extra < 2 && j < len(src) && src[j] == quote; extra++ {
					j++
				}
				return j, nil
			}
		}
		return 0, errUnparsableTOML
	}
	for j := i + 1; j < len(src) && src[j] != '\n'; j++ {
		if quote == '"' && src[j] == '\\' {
			j++
			continue
		}
		if src[j] == quote {
			return j + 1, nil
		}
	}
	return 0, errUnparsableTOML
}

func skipBlanks(src string, i int) int {
	for i < len(src) && (src[i] == ' ' || src[i] == '\t') {
		i++
	}
	return i
}

// lineEnd returns the index just past the newline that ends the line at i.
func lineEnd(src string, i int) int {
	if end := lineEndBefore(src, i); end < len(src) {
		return end + 1
	}
	return len(src)
}

// lineEndBefore returns the index of the newline that ends the line at i.
func lineEndBefore(src string, i int) int {
	if n := strings.IndexByte(src[i:], '\n'); n >= 0 {
		return i + n
	}
	return len(src)
}

// codexInstructionsKey is the root key that adds a developer message to
// every turn of the session; unlike model_instructions_file it keeps Codex's
// own base instructions.
const codexInstructionsKey = "developer_instructions"

// withDeveloperInstructions puts the Palinurus instructions at the top of a
// session config.toml as a root key, and drops a root key of the same name
// the user's config already has (a second one makes the file invalid). The
// result is only for the session's CODEX_HOME; nothing is written into the
// workspace.
func withDeveloperInstructions(config, instructions string) (string, error) {
	statements, err := parseTOMLStatements(config)
	if err != nil {
		return "", errCodexConfigConflict
	}
	var kept strings.Builder
	inTable := false
	for _, st := range statements {
		switch st.kind {
		case tomlHeader, tomlArrayHeader:
			inTable = true
		case tomlKeyValue:
			if !inTable && len(st.path) > 0 && st.path[0] == codexInstructionsKey {
				continue
			}
		}
		kept.WriteString(st.text)
	}
	return codexInstructionsKey + " = " + tomlString(instructions) + "\n" + kept.String(), nil
}
