package bridge

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"
)

const (
	testTerminalID     = "T3STSESSIONID234567ABCDEFG"
	testTerminalSecret = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
)

func startWith(t *testing.T, port int, role string, opts ...Option) *Bridge {
	t.Helper()
	b := Start(port, testToken, nil, opts...)
	t.Cleanup(b.Close)
	waitFor(t, b, func(s State) bool { return s.Role == role })
	return b
}

func TestTerminalMACIsHMACOverNonceSessionAndTerminalID(t *testing.T) {
	mac := hmac.New(sha256.New, []byte(testTerminalSecret))
	mac.Write([]byte("palinurus-terminal/1\nNONCE\nSESSION\n" + testTerminalID))
	want := hex.EncodeToString(mac.Sum(nil))
	if got := terminalMAC(testTerminalSecret, "NONCE", "SESSION", testTerminalID); got != want {
		t.Fatalf("mac = %s, want %s", got, want)
	}
	// Each part is bound: a proof for another challenge, connection, id or secret differs.
	for name, other := range map[string]string{
		"nonce":   terminalMAC(testTerminalSecret, "NONCE2", "SESSION", testTerminalID),
		"session": terminalMAC(testTerminalSecret, "NONCE", "SESSION2", testTerminalID),
		"id":      terminalMAC(testTerminalSecret, "NONCE", "SESSION", "OTHER"),
		"secret":  terminalMAC(strings.Repeat("ab", 32), "NONCE", "SESSION", testTerminalID),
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

func TestHubAndRelayAnswerWithTerminalProofBoundToTheirOwnConnection(t *testing.T) {
	port := freePort(t)
	h := startWith(t, port, "hub", WithTerminalSession(testTerminalID, testTerminalSecret))
	startWith(t, port, "relay", WithTerminalSession("RELAYSESSION", strings.Repeat("cd", 32)))
	panel := panelPeer(t, h, true)
	regs := panel.await("register", 2)
	for _, reg := range regs {
		session := reg["session"].(string)
		nonce, answer := challengeOf(panel, session)
		id, _ := answer["terminal"].(string)
		secret := testTerminalSecret
		if session != h.session {
			secret = strings.Repeat("cd", 32)
		}
		if id == "" || answer["terminal_proof"] != terminalMAC(secret, nonce, session, id) {
			t.Fatalf("session %s: answer %v", session, answer)
		}
		for _, v := range answer {
			if v == secret {
				t.Fatal("the secret is in the answer")
			}
		}
	}
}

func TestProcessWithoutATerminalSessionAnswersWithoutAClaim(t *testing.T) {
	h, _ := hubAndRelay(t)
	panel := panelPeer(t, h, true)
	for _, reg := range panel.await("register", 2) {
		_, answer := challengeOf(panel, reg["session"].(string))
		if _, has := answer["terminal"]; has {
			t.Fatal("claimed a terminal session without one", answer)
		}
		if _, has := answer["terminal_proof"]; has {
			t.Fatal("proof without a claim", answer)
		}
	}
}

func TestHubPassesOnAWellFormedRelayTerminalProofOnly(t *testing.T) {
	h := start(t, freePort(t), testToken, "hub")
	panel := panelPeer(t, h, true)
	panel.await("register", 1)
	relay := dialPeer(t, h, "relay", false)
	key, _ := newSessionKey()
	relay.send(Message{"type": "register", "key": key.pub})
	reg := panel.await("register", 2)[1]
	session := reg["session"].(string)
	nonce := randomHex(16)
	panel.send(Message{"type": "challenge", "session": session, "nonce": nonce})
	relay.await("challenge", 1)
	sig, _ := key.sign(nonce, session)
	mac := terminalMAC(testTerminalSecret, nonce, session, testTerminalID)
	relay.send(Message{"type": "answer", "nonce": nonce, "signature": sig, "terminal": testTerminalID, "terminal_proof": mac})
	got := panel.await("answer", 1)[0]
	if got["terminal"] != testTerminalID || got["terminal_proof"] != mac || got["session"] != session {
		t.Fatal(got)
	}
	// A malformed claim is dropped, the lane proof still goes through.
	panel.send(Message{"type": "challenge", "session": session, "nonce": nonce + "0"})
	relay.await("challenge", 2)
	relay.send(Message{"type": "answer", "nonce": nonce + "0", "signature": sig, "terminal": "bad id!", "terminal_proof": "zz"})
	got = panel.await("answer", 2)[1]
	if _, has := got["terminal"]; has {
		t.Fatal("passed on a malformed claim", got)
	}
}

// The same fixed value as mcp-bridge/test/session-proof.test.ts: the Go and Node proofs must agree.
func TestTerminalMACMatchesTheNodeFixedVector(t *testing.T) {
	const want = "f06b535e00cd1a32aad086159e1a7ec4a23e3eafdec98eab07caa25cab6ecaa8"
	if got := terminalMAC(testTerminalSecret, "0123456789abcdef0123456789abcdef", "ab12cd34ef56", testTerminalID); got != want {
		t.Fatalf("mac = %s, want %s", got, want)
	}
}
