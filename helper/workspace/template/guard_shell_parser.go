package template

import (
	"errors"
	"strconv"
	"strings"
)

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
