package bridge

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"slices"
	"time"
)

// Session proof (workspaces §3.4): each MCP process makes one ECDSA P-256 key
// at start and keeps the private half in memory only. It registers the public
// half, and signs the panel's one-time challenges for its current session, so a
// process that comes back after its connection dropped can prove it is the same
// one. The proof never goes into tool arguments, results or logs.
const (
	sessionProofCap = "session-proof"
	flushWait       = 300 * time.Millisecond
)

var (
	sessionKeyPattern = regexp.MustCompile(`^04[0-9a-f]{128}$`)
	signaturePattern  = regexp.MustCompile(`^[0-9a-f]{128}$`)
	sessionIDPattern  = regexp.MustCompile(`^[0-9a-f]{8,64}$`)
)

func validSessionKey(v any) bool { s, ok := v.(string); return ok && sessionKeyPattern.MatchString(s) }
func validSignature(v any) bool  { s, ok := v.(string); return ok && signaturePattern.MatchString(s) }
func validSessionID(v any) bool  { s, ok := v.(string); return ok && sessionIDPattern.MatchString(s) }

// The same bytes as mcp-bridge/src/protocol.ts sessionProofData.
func sessionProofData(nonce, session string) []byte {
	return []byte("palinurus-session/1\n" + nonce + "\n" + session)
}

type sessionKey struct {
	priv *ecdsa.PrivateKey
	pub  string
}

func newSessionKey() (*sessionKey, error) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	pub, err := priv.PublicKey.ECDH()
	if err != nil {
		return nil, err
	}
	return &sessionKey{priv: priv, pub: hex.EncodeToString(pub.Bytes())}, nil
}

// sign returns an IEEE P1363 signature (r || s), hex, as WebCrypto verifies it.
func (k *sessionKey) sign(nonce, session string) (string, error) {
	digest := sha256.Sum256(sessionProofData(nonce, session))
	r, s, err := ecdsa.Sign(rand.Reader, k.priv, digest[:])
	if err != nil {
		return "", err
	}
	out := make([]byte, 64)
	r.FillBytes(out[:32])
	s.FillBytes(out[32:])
	return hex.EncodeToString(out), nil
}

// provesSessions reports whether a panel's auth announced the session-proof capability.
func provesSessions(auth Message) bool {
	caps, _ := auth["caps"].([]any)
	return slices.Contains(caps, any(sessionProofCap))
}

// The panel's challenge: answered here for this process's own session (hub),
// or passed to the relay that registered the session.
func (b *Bridge) challengeLocked(m Message) {
	session, _ := m["session"].(string)
	nonce, _ := m["nonce"].(string)
	if !validSessionID(session) || !validNonce(nonce) || b.upstream == nil {
		return
	}
	if session == b.session && b.key != nil {
		signature, err := b.key.sign(nonce, session)
		if err == nil {
			answer := Message{"type": "answer", "session": session, "nonce": nonce, "signature": signature}
			b.terminal.addTo(answer, nonce, session)
			b.upstream.send(answer)
		}
		return
	}
	for r := range b.relays {
		if r.session == session && r.key != "" {
			r.send(Message{"type": "challenge", "session": session, "nonce": nonce})
		}
	}
}

// register, answer and bye from a relay; reports whether m was one of them.
func (b *Bridge) relaySessionLocked(r *peer, m Message) bool {
	switch m["type"] {
	case "register":
		// One key per connection: a second register cannot swap it.
		if key, _ := m["key"].(string); r.key == "" && validSessionKey(key) {
			r.key = key
			b.announceLocked(r)
		}
	case "answer":
		if r.key != "" && validNonce(stringOf(m["nonce"])) && validSignature(m["signature"]) && b.upstream != nil && b.panelProves {
			answer := Message{"type": "answer", "session": r.session, "nonce": m["nonce"], "signature": m["signature"]}
			// A relay may carry a terminal proof; the panel is the one that checks it.
			if id, mac := stringOf(m["terminal"]), stringOf(m["terminal_proof"]); validTerminalID(id) && validTerminalMAC(mac) {
				answer["terminal"], answer["terminal_proof"] = id, mac
			}
			b.upstream.send(answer)
		}
	case "bye":
		r.leaving = true
		r.ws.Close()
	default:
		return false
	}
	return true
}

// announceLocked tells a panel that proves sessions which key the relay's session registered.
func (b *Bridge) announceLocked(r *peer) {
	if r.key != "" && b.upstream != nil && b.panelProves {
		b.upstream.send(Message{"type": "register", "session": r.session, "key": r.key})
	}
}

// registerAllLocked: a panel that proves sessions hears every session it may get calls from.
func (b *Bridge) registerAllLocked() {
	if b.key != nil {
		b.upstream.send(Message{"type": "register", "session": b.session, "key": b.key.pub})
	}
	for r := range b.relays {
		b.announceLocked(r)
	}
}

// A relay signs the hub's challenge for the session the hub names.
func (b *Bridge) answerLocked(m Message) {
	session, _ := m["session"].(string)
	nonce, _ := m["nonce"].(string)
	if b.key == nil || b.upstream == nil || !validSessionID(session) || !validNonce(nonce) {
		return
	}
	if signature, err := b.key.sign(nonce, session); err == nil {
		answer := Message{"type": "answer", "nonce": nonce, "signature": signature}
		b.terminal.addTo(answer, nonce, session)
		b.upstream.send(answer)
	}
}

// farewell ends this process's session cleanly before Close: a relay says bye,
// a hub tells the panel its own session ended. Either way the panel cleans up at once.
func (b *Bridge) farewell() {
	b.mu.Lock()
	p, role := b.upstream, b.role
	b.mu.Unlock()
	switch {
	case p == nil:
	case role == "relay":
		p.flush(Message{"type": "bye"}, flushWait)
	case role == "hub":
		p.flush(Message{"type": "session-end", "session": b.session}, flushWait)
	}
}

func stringOf(v any) string { s, _ := v.(string); return s }
