package bridge

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"regexp"
)

// Terminal session proof. The panel started this CLI through the helper, so the panel and the
// MCP server of that CLI share a secret that the helper made: the panel got it in `started`, the
// server read it from the session's private folder. The server answers the panel's one-time
// challenge a second time with an HMAC under that secret over the challenge, the hub's session id
// (the connection the panel keeps its lane for) and the terminal session id it claims. A lane
// that cannot produce it cannot speak for the terminal session, whatever id its calls name.
// The secret never goes into tool arguments, results, logs or the environment.

var (
	terminalIDPattern     = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	terminalSecretPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
	terminalMACPattern    = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

func validTerminalID(id string) bool         { return terminalIDPattern.MatchString(id) }
func validTerminalSecret(secret string) bool { return terminalSecretPattern.MatchString(secret) }
func validTerminalMAC(mac string) bool       { return terminalMACPattern.MatchString(mac) }

type terminalProof struct{ id, secret string }

// terminalProofData is the same bytes as mcp-bridge/src/protocol.ts terminalProofData.
func terminalProofData(nonce, session, terminalID string) []byte {
	return []byte("palinurus-terminal/1\n" + nonce + "\n" + session + "\n" + terminalID)
}

// terminalMAC is HMAC-SHA256 keyed by the secret's hex text, hex.
func terminalMAC(secret, nonce, session, terminalID string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(terminalProofData(nonce, session, terminalID))
	return hex.EncodeToString(mac.Sum(nil))
}

// addTo adds the terminal claim and its proof to an answer. A process with no terminal session
// (nil) adds nothing: the panel then counts it as no claim.
func (t *terminalProof) addTo(answer Message, nonce, session string) {
	if t == nil {
		return
	}
	answer["terminal"] = t.id
	answer["terminal_proof"] = terminalMAC(t.secret, nonce, session, t.id)
}
