package bridge

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math/big"
	"strconv"
	"strings"
	"testing"
	"time"
)

// verifyLaneCall checks a call's signature the way the panel does: ECDSA P-256 over laneCallProofData.
func verifyLaneCall(key, session, stamp, name, text, signature string) bool {
	raw, err := hex.DecodeString(key)
	if err != nil {
		return false
	}
	pub, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), raw)
	if err != nil {
		return false
	}
	sig, err := hex.DecodeString(signature)
	if err != nil || len(sig) != 64 {
		return false
	}
	digest := sha256.Sum256(laneCallProofData(session, stamp, name, text))
	return ecdsa.Verify(pub, digest[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:]))
}

// checkLaneProof asserts the call carries a signature the panel can verify under key for session.
func checkLaneProof(t *testing.T, got Message, key, session, name string, args Message) {
	t.Helper()
	stamp, _ := got["tcall"].(string)
	text, _ := got["targs"].(string)
	sig, _ := got["lproof"].(string)
	if got["session"] != session || !verifyLaneCall(key, session, stamp, name, text, sig) {
		t.Fatalf("lane proof does not check for session %s: %v", session, got)
	}
	var parsed Message
	if err := json.Unmarshal([]byte(text), &parsed); err != nil {
		t.Fatal(err)
	}
	want, _ := json.Marshal(args)
	have, _ := json.Marshal(parsed)
	if string(want) != string(have) {
		t.Fatalf("targs = %s, want %s", text, want)
	}
	ms, err := strconv.ParseInt(stamp[:13], 10, 64)
	if err != nil || len(stamp) != 13+1+32 || stamp[13] != '.' {
		t.Fatalf("stamp %q", stamp)
	}
	if d := time.Since(time.UnixMilli(ms)); d > 10*time.Second || d < -10*time.Second {
		t.Fatalf("stamp time %q", stamp)
	}
}

func TestHubAndRelaySignEachCallForTheirOwnSession(t *testing.T) {
	port := freePort(t)
	h := startWith(t, port, "hub")
	r := startWith(t, port, "relay")
	panel := panelPeer(t, h, true)
	regs := panel.await("register", 2)
	keyOf := map[string]string{}
	for _, reg := range regs {
		keyOf[reg["session"].(string)] = reg["key"].(string)
	}
	args := Message{"ref": json.Number("4"), "text": "héllo <&>"}
	fromHub := callOf(t, h, panel, Message{"name": "click", "args": args})
	checkLaneProof(t, fromHub, h.key.pub, h.session, "click", args)
	fromRelay := callOf(t, r, panel, Message{"name": "click", "args": args})
	relaySession := fromRelay["session"].(string)
	if relaySession == h.session || keyOf[relaySession] != r.key.pub {
		t.Fatalf("the relay's call came in as %s", relaySession)
	}
	checkLaneProof(t, fromRelay, r.key.pub, relaySession, "click", args)
	if r.relaySession != relaySession {
		t.Fatalf("the relay signed for %q, the hub named it %q", r.relaySession, relaySession)
	}
	// Two calls never share a stamp, and no terminal proof appears for a process with no terminal session.
	again := callOf(t, r, panel, Message{"name": "click", "args": args})
	if again["tcall"] == fromRelay["tcall"] {
		t.Fatal("a stamp was used twice")
	}
	if _, has := fromRelay["tproof"]; has {
		t.Fatal("a terminal proof on a call of no terminal session")
	}
}

// What a hostile hub can try with a signed call: every change makes the signature fail.
func TestALaneSignatureCannotBeMovedOrChanged(t *testing.T) {
	port := freePort(t)
	h := startWith(t, port, "hub")
	r1 := startWith(t, port, "relay")
	r2 := startWith(t, port, "relay")
	panel := panelPeer(t, h, true)
	panel.await("register", 3)
	args := Message{"ref": json.Number("4")}
	c1 := callOf(t, r1, panel, Message{"name": "click", "args": args})
	c2 := callOf(t, r2, panel, Message{"name": "click", "args": args})
	s1, s2 := c1["session"].(string), c2["session"].(string)
	if s1 == s2 {
		t.Fatal("two relays share a session")
	}
	stamp, text, sig := c1["tcall"].(string), c1["targs"].(string), c1["lproof"].(string)
	other := stamp[:len(stamp)-1] + "0"
	if strings.HasSuffix(stamp, "0") {
		other = stamp[:len(stamp)-1] + "1"
	}
	for name, ok := range map[string]bool{
		"as sent":                       verifyLaneCall(r1.key.pub, s1, stamp, "click", text, sig),
		"relabelled to another session": verifyLaneCall(r1.key.pub, s2, stamp, "click", text, sig),
		"under another process's key":   verifyLaneCall(r2.key.pub, s1, stamp, "click", text, sig),
		"for another tool":              verifyLaneCall(r1.key.pub, s1, stamp, "type", text, sig),
		"with changed arguments":        verifyLaneCall(r1.key.pub, s1, stamp, "click", `{"ref":5}`, sig),
		"with another stamp":            verifyLaneCall(r1.key.pub, s1, other, "click", text, sig),
		"as another relay's signature":  verifyLaneCall(r1.key.pub, s1, stamp, "click", text, c2["lproof"].(string)),
	} {
		if want := name == "as sent"; ok != want {
			t.Errorf("%s: verifies = %v", name, ok)
		}
	}
}

func TestACallWithNoSessionOrKeyCarriesNoLaneSignature(t *testing.T) {
	args := Message{"ref": json.Number("4")}
	key, _ := newSessionKey()
	for name, b := range map[string]*Bridge{
		"no key":      {relaySession: "0123456789ab"},
		"no session":  {key: key},
		"bad session": {key: key, relaySession: "NOT-HEX"},
	} {
		call := Message{"name": "click", "args": args}
		b.proveCall(call, b.relaySession, time.Now())
		for _, field := range []string{"tcall", "targs", "lproof", "tproof"} {
			if _, has := call[field]; has {
				t.Errorf("%s: %s is set: %v", name, field, call)
			}
		}
	}
	// A call the signature cannot cover is sent bare: the panel counts it as an unproven lane's.
	call := Message{"name": "click\nx", "args": args}
	(&Bridge{key: key}).proveCall(call, "0123456789ab", time.Now())
	if _, has := call["lproof"]; has {
		t.Fatal("signed a name with a newline")
	}
	call = Message{"name": "click", "args": "not an object"}
	(&Bridge{key: key}).proveCall(call, "0123456789ab", time.Now())
	if _, has := call["lproof"]; has {
		t.Fatal("signed arguments that are not an object")
	}
}

// A relay learns its session from `ready`; one whose hub gave none (an older hub) sends calls unsigned.
func TestARelayOfAnOlderHubSendsUnsignedCalls(t *testing.T) {
	key, _ := newSessionKey()
	b := &Bridge{role: "relay", key: key}
	call := Message{"name": "click", "args": Message{}}
	b.proveCall(call, b.relaySession, time.Now())
	if _, has := call["lproof"]; has {
		t.Fatal("signed for a session nobody gave it")
	}
}

func TestTheHubGivesEachRelayItsSessionInReady(t *testing.T) {
	h := start(t, freePort(t), testToken, "hub")
	panel := panelPeer(t, h, true)
	panel.await("register", 1)
	relay := dialPeer(t, h, "relay", false)
	if !validSessionID(relay.session) {
		t.Fatalf("ready carried session %q", relay.session)
	}
	key, _ := newSessionKey()
	relay.send(Message{"type": "register", "key": key.pub})
	if got := panel.await("register", 2)[1]; got["session"] != relay.session || got["key"] != key.pub {
		t.Fatalf("the panel heard %v, the relay was told %s", got, relay.session)
	}
}

func TestTheHubPassesARelayLaneSignatureOnAndNamesTheSessionItself(t *testing.T) {
	h := start(t, freePort(t), testToken, "hub")
	panel := panelPeer(t, h, true)
	panel.await("register", 1)
	relay := dialPeer(t, h, "relay", false)
	key, _ := newSessionKey()
	relay.send(Message{"type": "register", "key": key.pub})
	panel.await("register", 2)
	text := `{"ref":4}`
	stamp := callStamp(time.Now())
	sig, _ := key.signCall(relay.session, stamp, "click", text)
	// The relay names another session in the call; the hub overwrites it with the relay's own.
	relay.send(Message{"type": "call", "id": "a", "name": "click", "args": Message{"ref": 4}, "session": h.session, "tcall": stamp, "targs": text, "lproof": sig})
	got := panel.await("call", 1)[0]
	if got["session"] != relay.session || got["lproof"] != sig || got["tcall"] != stamp || got["targs"] != text {
		t.Fatal(got)
	}
	if !verifyLaneCall(key.pub, relay.session, stamp, "click", text, sig) {
		t.Fatal("the test's own signature does not verify")
	}
}

// The same fixed signature as mcp-bridge/test/session-proof.test.ts: the Go and Node data must agree.
func TestLaneCallProofDataMatchesTheNodeBytes(t *testing.T) {
	got := string(laneCallProofData("0123456789ab", "1766000000000.0123456789abcdef0123456789abcdef", "click", `{"ref":4,"text":"héllo <&>"}`))
	want := "palinurus-lane-call/1\n0123456789ab\n1766000000000.0123456789abcdef0123456789abcdef\nclick\n{\"ref\":4,\"text\":\"héllo <&>\"}"
	if got != want {
		t.Fatalf("data = %q", got)
	}
}
