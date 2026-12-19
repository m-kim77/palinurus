package bridge

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strconv"
	"strings"
	"testing"
	"time"
)

const (
	testTerminalID     = "T3STSESSIONID234567ABCDEFG"
	testSession        = "a1b2c3d4e5f6"
	testTerminalSecret = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
)

func startWith(t *testing.T, port int, role string, opts ...Option) *Bridge {
	t.Helper()
	b := Start(port, testToken, nil, opts...)
	t.Cleanup(b.Close)
	waitFor(t, b, func(s State) bool { return s.Role == role })
	return b
}

func TestCallMACIsHMACOverTerminalStampToolAndArguments(t *testing.T) {
	const stamp = "1766000000000.0123456789abcdef0123456789abcdef"
	mac := hmac.New(sha256.New, []byte(testTerminalSecret))
	mac.Write([]byte("palinurus-call/2\n" + testSession + "\n" + testTerminalID + "\n" + stamp + "\nclick\n{\"ref\":4}"))
	want := hex.EncodeToString(mac.Sum(nil))
	if got := callMAC(testTerminalSecret, testSession, testTerminalID, stamp, "click", `{"ref":4}`); got != want {
		t.Fatalf("mac = %s, want %s", got, want)
	}
	// Each part is bound: a proof for another id, stamp, tool, arguments or secret differs.
	for name, other := range map[string]string{
		"id":        callMAC(testTerminalSecret, testSession, "OTHER", stamp, "click", `{"ref":4}`),
		"stamp":     callMAC(testTerminalSecret, testSession, testTerminalID, strings.Replace(stamp, ".0", ".1", 1), "click", `{"ref":4}`),
		"tool":      callMAC(testTerminalSecret, testSession, testTerminalID, stamp, "type", `{"ref":4}`),
		"arguments": callMAC(testTerminalSecret, testSession, testTerminalID, stamp, "click", `{"ref":5}`),
		"session":   callMAC(testTerminalSecret, "0123456789ab", testTerminalID, stamp, "click", `{"ref":4}`),
		"secret":    callMAC(strings.Repeat("ab", 32), testSession, testTerminalID, stamp, "click", `{"ref":4}`),
	} {
		if other == want {
			t.Fatalf("the proof does not depend on the %s", name)
		}
	}
}

func TestOnlyAWellFormedTerminalSessionIsKept(t *testing.T) {
	for _, tc := range []struct{ id, secret string }{
		{"", ""}, {testTerminalID, ""}, {"", testTerminalSecret}, {testTerminalID, "short"},
		{"has space", testTerminalSecret}, {testTerminalID, strings.ToUpper(testTerminalSecret)},
	} {
		b := &Bridge{}
		WithTerminalSession(tc.id, tc.secret)(b)
		if b.terminal != nil {
			t.Fatalf("kept %+v", tc)
		}
	}
	b := &Bridge{}
	WithTerminalSession(testTerminalID, testTerminalSecret)(b)
	if b.terminal == nil {
		t.Fatal("dropped a good terminal session")
	}
}

// callOf makes b send one call and returns what the panel got, answering it.
func callOf(t *testing.T, b *Bridge, panel *rawPeer, call Message) Message {
	t.Helper()
	before := len(panel.of("call"))
	done := make(chan Message, 1)
	go func() { done <- b.Call(t.Context(), call) }()
	got := panel.await("call", before+1)[before]
	panel.send(Message{"type": "result", "id": got["id"], "text": "ok"})
	<-done
	return got
}

// checkProof asserts the panel can verify a call's proof and read its arguments from targs.
func checkProof(t *testing.T, got Message, secret, session, terminalID, name string, args Message) {
	t.Helper()
	stamp, _ := got["tcall"].(string)
	text, _ := got["targs"].(string)
	mac, _ := got["tproof"].(string)
	if mac != callMAC(secret, session, terminalID, stamp, name, text) {
		t.Fatalf("proof does not check: %v", got)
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
	for _, v := range got {
		if v == secret {
			t.Fatal("the secret is in the call")
		}
	}
}

func TestHubAndRelayProveEachCallForTheirOwnTerminalSession(t *testing.T) {
	port := freePort(t)
	h := startWith(t, port, "hub", WithTerminalSession(testTerminalID, testTerminalSecret))
	relaySecret := strings.Repeat("cd", 32)
	r := startWith(t, port, "relay", WithTerminalSession("RELAYSESSION", relaySecret))
	panel := panelPeer(t, h, true)
	panel.await("register", 2)
	args := Message{"ref": json.Number("4"), "text": "héllo <&>"}
	got := callOf(t, h, panel, Message{"name": "click", "args": args, "session_id": testTerminalID})
	checkProof(t, got, testTerminalSecret, h.session, testTerminalID, "click", args)
	got = callOf(t, r, panel, Message{"name": "click", "args": args, "session_id": "RELAYSESSION"})
	checkProof(t, got, relaySecret, r.relaySession, "RELAYSESSION", "click", args)
	if got["session"] == h.session {
		t.Fatal("the relay's call came in as the hub's session")
	}
	// Two calls never share a stamp.
	again := callOf(t, r, panel, Message{"name": "click", "args": args, "session_id": "RELAYSESSION"})
	if again["tcall"] == got["tcall"] {
		t.Fatal("a stamp was used twice")
	}
}

func TestCallWithoutOwnTerminalSessionHasNoProof(t *testing.T) {
	port := freePort(t)
	h := startWith(t, port, "hub")
	r := startWith(t, port, "relay", WithTerminalSession(testTerminalID, testTerminalSecret))
	panel := panelPeer(t, h, true)
	panel.await("register", 2)
	for name, tc := range map[string]struct {
		b    *Bridge
		call Message
	}{
		"a process with no terminal session": {h, Message{"name": "click", "args": Message{}, "session_id": testTerminalID}},
		"a call that names another session":  {r, Message{"name": "click", "args": Message{}, "session_id": "OTHER"}},
		"a call that names none":             {r, Message{"name": "click", "args": Message{}}},
		"a name the proof cannot cover":      {r, Message{"name": "click\nx", "args": Message{}, "session_id": testTerminalID}},
	} {
		got := callOf(t, tc.b, panel, tc.call)
		// The terminal MAC only for a call of this process's own terminal session (the lane signature is another proof).
		if _, has := got["tproof"]; has {
			t.Errorf("%s: tproof is set: %v", name, got)
		}
	}
}

// The hub no longer vouches for a terminal session in an answer, and passes a relay's call proof on unchanged.
func TestAnswersCarryNoTerminalClaim(t *testing.T) {
	port := freePort(t)
	h := startWith(t, port, "hub", WithTerminalSession(testTerminalID, testTerminalSecret))
	startWith(t, port, "relay", WithTerminalSession("RELAYSESSION", strings.Repeat("cd", 32)))
	panel := panelPeer(t, h, true)
	for _, reg := range panel.await("register", 2) {
		_, answer := challengeOf(panel, reg["session"].(string))
		for _, field := range []string{"terminal", "terminal_proof"} {
			if _, has := answer[field]; has {
				t.Fatalf("answer has %s: %v", field, answer)
			}
		}
	}
}

func TestHubDropsATerminalClaimInARelayAnswer(t *testing.T) {
	h := start(t, freePort(t), testToken, "hub")
	panel := panelPeer(t, h, true)
	panel.await("register", 1)
	relay := dialPeer(t, h, "relay", false)
	key, _ := newSessionKey()
	relay.send(Message{"type": "register", "key": key.pub})
	session := panel.await("register", 2)[1]["session"].(string)
	nonce := randomHex(16)
	panel.send(Message{"type": "challenge", "session": session, "nonce": nonce})
	relay.await("challenge", 1)
	sig, _ := key.sign(nonce, session)
	relay.send(Message{"type": "answer", "nonce": nonce, "signature": sig, "terminal": testTerminalID, "terminal_proof": strings.Repeat("ab", 32)})
	got := panel.await("answer", 1)[0]
	if got["session"] != session || got["signature"] != sig {
		t.Fatal(got)
	}
	if _, has := got["terminal"]; has {
		t.Fatal("passed on a terminal claim", got)
	}
}

func TestHubPassesARelayCallProofOnUnchanged(t *testing.T) {
	h := start(t, freePort(t), testToken, "hub")
	panel := panelPeer(t, h, true)
	panel.await("register", 1)
	relay := dialPeer(t, h, "relay", false)
	args := `{"ref":4}`
	stamp := callStamp(time.Now())
	mac := callMAC(testTerminalSecret, testSession, testTerminalID, stamp, "click", args)
	relay.send(Message{"type": "call", "id": "a", "name": "click", "args": Message{"ref": 4}, "session_id": testTerminalID,
		"tcall": stamp, "targs": args, "tproof": mac})
	got := panel.await("call", 1)[0]
	if got["tcall"] != stamp || got["targs"] != args || got["tproof"] != mac || got["session_id"] != testTerminalID {
		t.Fatal(got)
	}
}

// The same fixed value as mcp-bridge/test/session-proof.test.ts: the Go and Node proofs must agree.
func TestCallMACMatchesTheNodeFixedVector(t *testing.T) {
	const want = "3b125f9dab84ab85dbce235b0a41ac4e3b244f56df6b66859e15365a3bb9887f"
	got := callMAC(testTerminalSecret, testSession, testTerminalID, "1766000000000.0123456789abcdef0123456789abcdef", "click", `{"ref":4,"text":"héllo <&>"}`)
	if got != want {
		t.Fatalf("mac = %s, want %s", got, want)
	}
}
