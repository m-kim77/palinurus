package bridge

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"time"
)

// Terminal call proof. The panel started this CLI through the helper, so the panel and the MCP
// server of that CLI share a secret that the helper made: the panel got it in `started`, the
// server read it from the session's private folder. Every call the server makes for that
// terminal session carries an HMAC under that secret over the terminal session id, a one-time
// stamp (millisecond time and random hex), the tool name and the exact text of the arguments
// (`targs`). The panel runs the call as that terminal session only when the proof checks, takes
// the arguments from `targs`, and refuses a stamp it has seen or that is not recent.
//
// The proof is on the call, not on the connection. The hub sits between the panel and every
// process and picks the session ids; a proof tied to a hub-named session could be had by a hostile
// hub from any sibling and spent on a session it controls. A call proof cannot be moved to other
// arguments, another tool or a later time, and only the holder of the secret can make one.
// The secret never goes into tool arguments, results, logs or the environment.

var (
	terminalIDPattern     = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	terminalSecretPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
	callNamePattern       = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,64}$`)
)

func validTerminalID(id string) bool         { return terminalIDPattern.MatchString(id) }
func validTerminalSecret(secret string) bool { return terminalSecretPattern.MatchString(secret) }
func validCallName(name string) bool         { return callNamePattern.MatchString(name) }

type terminalProof struct{ id, secret string }

// callProofData is the same bytes as mcp-bridge/src/protocol.ts callProofData. It names the hub
// session the call is sent for (the one its lane proof signs), so a hub cannot replay a terminal
// proof it intercepted on a session of its own.
func callProofData(session, terminalID, stamp, name, argsText string) []byte {
	return []byte("palinurus-call/2\n" + session + "\n" + terminalID + "\n" + stamp + "\n" + name + "\n" + argsText)
}

// callMAC is HMAC-SHA256 keyed by the secret's hex text, hex.
func callMAC(secret, session, terminalID, stamp, name, argsText string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(callProofData(session, terminalID, stamp, name, argsText))
	return hex.EncodeToString(mac.Sum(nil))
}

// callStamp is a one-time value: Unix milliseconds, a dot, 32 random hex characters.
func callStamp(now time.Time) string {
	return fmt.Sprintf("%013d.%s", now.UnixMilli(), randomHex(16))
}

// proveCall adds the call proof fields to a call this process sends for `session` (its hub
// session: its own when it is the hub, the one the hub gave it when it is a relay). `tcall` and
// `targs` are the one-time stamp and the exact argument text. `lproof` is the process's signature
// under its session key over the session, stamp, tool and text, so the panel can tell the call is
// this session's own and no hub can say so for it; it is added when the process has a key and a
// session. `tproof` is the terminal session's MAC, added when the call names this process's own
// terminal session. A call neither can cover (a tool name the proof cannot hold, arguments that are
// not an object or too long) carries nothing: the panel counts it as no claim, an unproven lane's call.
func (b *Bridge) proveCall(call Message, session string, now time.Time) {
	name, _ := call["name"].(string)
	args, ok := call["args"].(Message)
	if !ok || !validCallName(name) {
		return
	}
	id, _ := call["session_id"].(string)
	terminal := b.terminal != nil && id == b.terminal.id && validSessionID(session)
	lane := b.key != nil && validSessionID(session)
	if !terminal && !lane {
		return
	}
	text, err := json.Marshal(args)
	if err != nil || len(text) > maxProvenArgs {
		return
	}
	stamp := callStamp(now)
	proofs := Message{}
	if terminal {
		proofs["tproof"] = callMAC(b.terminal.secret, session, b.terminal.id, stamp, name, string(text))
	}
	if lane {
		if signature, err := b.key.signCall(session, stamp, name, string(text)); err == nil {
			proofs["lproof"] = signature
		}
	}
	if len(proofs) == 0 {
		return
	}
	call["tcall"], call["targs"] = stamp, string(text)
	for k, v := range proofs {
		call[k] = v
	}
}

// maxProvenArgs is the longest `targs` a proof covers (the panel's MAX_PROVEN_ARGS).
const maxProvenArgs = 16 << 20
