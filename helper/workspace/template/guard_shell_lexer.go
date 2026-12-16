package template

import (
	"errors"
	"strings"
)

// shellLexer holds the in-progress state of tokenizeShell. Each method
// handles one class of input character and advances lx.i.
type shellLexer struct {
	src       string
	i         int
	tokens    []shellToken
	cur       strings.Builder
	curSubsts []string
	hasWord   bool
	heredocs  []pendingHeredoc
}

func tokenizeShell(src string) ([]shellToken, error) {
	lx := &shellLexer{src: src}
	for lx.i < len(src) {
		if err := lx.step(); err != nil {
			return nil, err
		}
	}
	lx.flushWord()
	return lx.tokens, nil
}

func (lx *shellLexer) flushWord() {
	if !lx.hasWord {
		return
	}
	lx.tokens = append(lx.tokens, shellToken{
		kind:   tokWord,
		text:   lx.cur.String(),
		substs: lx.curSubsts,
	})
	lx.cur.Reset()
	lx.curSubsts = nil
	lx.hasWord = false
}

func (lx *shellLexer) emit(token shellToken, width int) {
	lx.tokens = append(lx.tokens, token)
	lx.i += width
}

// step consumes one lexical unit, checking character classes in a fixed order.
func (lx *shellLexer) step() error {
	src, i := lx.src, lx.i
	ch := src[i]
	switch {
	case ch == ' ' || ch == '\t' || ch == '\r':
		lx.flushWord()
		lx.i++
	case ch == '\n':
		lx.newline()
	case ch == '#' && !lx.hasWord:
		lx.skipComment()
	case !lx.hasWord && ch >= '0' && ch <= '9' && i+1 < len(src) && (src[i+1] == '>' || src[i+1] == '<'):
		// File-descriptor prefixed redirection such as 2>.
		return lx.redirection(i+1, string(ch))
	case ch == '>' || ch == '<':
		lx.flushWord()
		return lx.redirection(i, "")
	case ch == '&':
		lx.flushWord()
		lx.ampersand()
	case ch == '|':
		lx.flushWord()
		lx.pipe()
	case ch == ';':
		lx.flushWord()
		lx.emit(shellToken{kind: tokSep, op: ";"}, 1)
	case ch == '(':
		lx.flushWord()
		lx.emit(shellToken{kind: tokLParen, op: "("}, 1)
	case ch == ')':
		lx.flushWord()
		lx.emit(shellToken{kind: tokRParen, op: ")"}, 1)
	case ch == '\\':
		return lx.backslash()
	default:
		return lx.wordPart()
	}
	return nil
}

// newline ends the current word, reads any pending heredoc bodies, and emits a separator.
func (lx *shellLexer) newline() {
	lx.flushWord()
	lx.i++
	for _, hd := range lx.heredocs {
		body, nextIdx := readHeredocBody(lx.src, lx.i, hd.delim, hd.stripTabs)
		lx.i = nextIdx
		if hd.tokenIndex >= 0 && hd.tokenIndex < len(lx.tokens) {
			lx.tokens[hd.tokenIndex].heredoc = body
		}
	}
	lx.heredocs = nil
	lx.tokens = append(lx.tokens, shellToken{kind: tokSep, op: "\n"})
}

func (lx *shellLexer) skipComment() {
	for lx.i < len(lx.src) && lx.src[lx.i] != '\n' {
		lx.i++
	}
}

// redirection scans a redirection operator starting at opStart; prefix is the
// file descriptor digit, if any. Heredoc operators also read their delimiter.
func (lx *shellLexer) redirection(opStart int, prefix string) error {
	op, nextIdx := scanRedirOp(lx.src, opStart)
	lx.tokens = append(lx.tokens, shellToken{kind: tokRedir, op: prefix + op})
	redirIdx := len(lx.tokens) - 1
	lx.i = nextIdx
	if op != "<<" && op != "<<-" {
		return nil
	}
	delim, afterDelim, err := scanHeredocDelim(lx.src, lx.i)
	if err != nil {
		return err
	}
	lx.i = afterDelim
	lx.tokens = append(lx.tokens, shellToken{kind: tokWord, text: delim})
	lx.heredocs = append(lx.heredocs, pendingHeredoc{
		delim:      delim,
		stripTabs:  op == "<<-",
		tokenIndex: redirIdx,
	})
	return nil
}

func (lx *shellLexer) ampersand() {
	src, i, n := lx.src, lx.i, len(lx.src)
	switch {
	case i+2 < n && src[i+1] == '>' && src[i+2] == '>':
		lx.emit(shellToken{kind: tokRedir, op: "&>>"}, 3)
	case i+1 < n && src[i+1] == '>':
		lx.emit(shellToken{kind: tokRedir, op: "&>"}, 2)
	case i+1 < n && src[i+1] == '&':
		lx.emit(shellToken{kind: tokSep, op: "&&"}, 2)
	default:
		lx.emit(shellToken{kind: tokSep, op: "&"}, 1)
	}
}

func (lx *shellLexer) pipe() {
	src, i, n := lx.src, lx.i, len(lx.src)
	switch {
	case i+1 < n && src[i+1] == '|':
		lx.emit(shellToken{kind: tokSep, op: "||"}, 2)
	case i+1 < n && src[i+1] == '&':
		lx.emit(shellToken{kind: tokSep, op: "|&"}, 2)
	default:
		lx.emit(shellToken{kind: tokSep, op: "|"}, 1)
	}
}

func (lx *shellLexer) backslash() error {
	if lx.i+1 >= len(lx.src) {
		return errors.New("trailing backslash")
	}
	if lx.src[lx.i+1] == '\n' {
		lx.i += 2
		return nil
	}
	lx.hasWord = true
	lx.cur.WriteByte(lx.src[lx.i+1])
	lx.i += 2
	return nil
}

// wordPart consumes a quoted section, an expansion, or a plain character.
func (lx *shellLexer) wordPart() error {
	src, i := lx.src, lx.i
	ch := src[i]
	hasNext := i+1 < len(src)
	switch {
	case ch == '\'':
		return lx.singleQuoted()
	case ch == '$' && hasNext && src[i+1] == '\'':
		return lx.ansiQuoted()
	case ch == '"':
		return lx.doubleQuoted()
	case ch == '$' && hasNext && src[i+1] == '(':
		return lx.commandSubst()
	case ch == '`':
		return lx.backtickSubst()
	}
	lx.hasWord = true
	lx.cur.WriteByte(ch)
	lx.i++
	return nil
}

func (lx *shellLexer) singleQuoted() error {
	lx.hasWord = true
	end := strings.IndexByte(lx.src[lx.i+1:], '\'')
	if end < 0 {
		return errors.New("unterminated single quote")
	}
	lx.cur.WriteString(lx.src[lx.i+1 : lx.i+1+end])
	lx.i += end + 2
	return nil
}

func (lx *shellLexer) ansiQuoted() error {
	lx.hasWord = true
	decoded, nextIdx, err := parseANSICString(lx.src, lx.i+2)
	if err != nil {
		return err
	}
	lx.cur.WriteString(decoded)
	lx.i = nextIdx
	return nil
}

func (lx *shellLexer) doubleQuoted() error {
	lx.hasWord = true
	text, substs, nextIdx, err := parseDoubleQuoted(lx.src, lx.i+1)
	if err != nil {
		return err
	}
	lx.cur.WriteString(text)
	lx.curSubsts = append(lx.curSubsts, substs...)
	lx.i = nextIdx
	return nil
}

func (lx *shellLexer) commandSubst() error {
	lx.hasWord = true
	inner, nextIdx, err := extractCommandSubst(lx.src, lx.i+2)
	if err != nil {
		return err
	}
	lx.curSubsts = append(lx.curSubsts, inner)
	lx.cur.WriteString("$(" + inner + ")")
	lx.i = nextIdx
	return nil
}

func (lx *shellLexer) backtickSubst() error {
	lx.hasWord = true
	inner, nextIdx, err := extractBacktickSubst(lx.src, lx.i+1)
	if err != nil {
		return err
	}
	lx.curSubsts = append(lx.curSubsts, inner)
	lx.cur.WriteString("`" + inner + "`")
	lx.i = nextIdx
	return nil
}
