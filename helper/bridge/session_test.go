package bridge

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/hex"
	"math/big"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// rawPeer is a panel or relay speaking the handshake by hand and recording what it gets.
type rawPeer struct {
	t    *testing.T
	ws   *websocket.Conn
	mu   sync.Mutex
	got  []Message
	gone chan struct{}
	// The session the hub gave this peer in `ready` (a relay only).
	session string
}

func dialPeer(t *testing.T, b *Bridge, role string, caps bool) *rawPeer {
	t.Helper()
	ws, _, err := websocket.DefaultDialer.Dial("ws://"+b.addr+"/", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.Close() })
	ws.SetReadDeadline(time.Now().Add(4 * time.Second))
	var hello, ready Message
	if err := ws.ReadJSON(&hello); err != nil {
		t.Fatal(err)
	}
	auth := Message{"type": "auth", "role": role, "nonce": testToken, "proof": proof(testToken, role, hello["nonce"].(string), testToken)}
	if caps {
		auth["caps"] = []string{sessionProofCap}
	}
	ws.WriteJSON(auth)
	if err := ws.ReadJSON(&ready); err != nil || ready["type"] != "ready" {
		t.Fatal(ready, err)
	}
	ws.SetReadDeadline(time.Time{})
	p := &rawPeer{t: t, ws: ws, gone: make(chan struct{}), session: stringOf(ready["session"])}
	go func() {
		defer close(p.gone)
		for {
			var m Message
			if ws.ReadJSON(&m) != nil {
				return
			}
			p.mu.Lock()
			p.got = append(p.got, m)
			p.mu.Unlock()
		}
	}()
	return p
}

func panelPeer(t *testing.T, b *Bridge, caps bool) *rawPeer {
	p := dialPeer(t, b, "panel", caps)
	p.send(Message{"type": "tools", "tools": []Message{{"name": "get_page", "description": "Get", "parameters": Message{}}}})
	return p
}

func (p *rawPeer) send(m Message) { p.ws.WriteJSON(m) }

func (p *rawPeer) of(kind string) []Message {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []Message
	for _, m := range p.got {
		if m["type"] == kind {
			out = append(out, m)
		}
	}
	return out
}

// await waits until n messages of the kind arrived and returns them.
func (p *rawPeer) await(kind string, n int) []Message {
	p.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if got := p.of(kind); len(got) >= n {
			return got
		}
		time.Sleep(10 * time.Millisecond)
	}
	p.mu.Lock()
	got := append([]Message(nil), p.got...)
	p.mu.Unlock()
	p.t.Fatalf("waited for %d %q, got %v", n, kind, got)
	return nil
}

// quiet checks that no message of the kind arrives for a while.
func (p *rawPeer) quiet(kind string) {
	p.t.Helper()
	time.Sleep(150 * time.Millisecond)
	if got := p.of(kind); len(got) > 0 {
		p.t.Fatalf("unexpected %q: %v", kind, got)
	}
}

// verify checks an answer as the panel does (WebCrypto P1363 over the same bytes).
func verify(t *testing.T, key, nonce, session, signature string) bool {
	t.Helper()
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
	digest := sha256.Sum256(sessionProofData(nonce, session))
	return ecdsa.Verify(pub, digest[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:]))
}

func challengeOf(p *rawPeer, session string) (string, Message) {
	p.t.Helper()
	nonce := randomHex(16)
	before := len(p.of("answer"))
	p.send(Message{"type": "challenge", "session": session, "nonce": nonce})
	answer := p.await("answer", before+1)[before]
	if answer["nonce"] != nonce || answer["session"] != session {
		p.t.Fatal(answer)
	}
	return nonce, answer
}

func hubAndRelay(t *testing.T) (*Bridge, *Bridge) {
	t.Helper()
	port := freePort(t)
	h := start(t, port, testToken, "hub")
	r := start(t, port, testToken, "relay")
	return h, r
}

func TestRegisterOwnAndRelaySessions(t *testing.T) {
	h, _ := hubAndRelay(t)
	panel := panelPeer(t, h, true)
	regs := panel.await("register", 2)
	if regs[0]["session"] != h.session || regs[0]["key"] != h.key.pub {
		t.Fatal("the hub's own session registers first", regs[0])
	}
	if regs[1]["session"] == regs[0]["session"] || regs[1]["key"] == regs[0]["key"] || !validSessionKey(regs[1]["key"]) {
		t.Fatal(regs)
	}
}

func TestRelayRegistersOnceAndAnOldPanelHearsNothingNew(t *testing.T) {
	h := start(t, freePort(t), testToken, "hub")
	old := panelPeer(t, h, false)
	relay := dialPeer(t, h, "relay", false)
	k1, _ := newSessionKey()
	relay.send(Message{"type": "register", "key": k1.pub})
	relay.send(Message{"type": "call", "id": "c", "name": "get_page"})
	old.await("call", 1)
	relay.ws.Close()
	old.await("session-end", 1)
	old.quiet("register")
	if len(old.of("session-drop")) > 0 {
		t.Fatal("an older panel gets session-end only")
	}

	h2 := start(t, freePort(t), testToken, "hub")
	panel := panelPeer(t, h2, true)
	panel.await("register", 1)
	r2 := dialPeer(t, h2, "relay", false)
	k2, _ := newSessionKey()
	r2.send(Message{"type": "register", "key": k1.pub})
	r2.send(Message{"type": "register", "key": k2.pub})
	r2.send(Message{"type": "register", "key": "nope"})
	regs := panel.await("register", 2)
	time.Sleep(100 * time.Millisecond)
	if got := panel.of("register"); len(got) != 2 || regs[1]["key"] != k1.pub {
		t.Fatal("only the first key counts", got)
	}
}

func TestChallengeRoutingAndValidProof(t *testing.T) {
	h, _ := hubAndRelay(t)
	panel := panelPeer(t, h, true)
	regs := panel.await("register", 2)
	for i, reg := range regs {
		session, key := reg["session"].(string), reg["key"].(string)
		nonce, answer := challengeOf(panel, session)
		signature := answer["signature"].(string)
		if !verify(t, key, nonce, session, signature) {
			t.Fatal("valid proof refused", reg, answer)
		}
		other := regs[1-i]
		if verify(t, other["key"].(string), nonce, session, signature) {
			t.Fatal("another key verified")
		}
		if verify(t, key, nonce, other["session"].(string), signature) {
			t.Fatal("the proof for one session verified for another")
		}
		if verify(t, key, randomHex(16), session, signature) {
			t.Fatal("the proof for one challenge verified for another")
		}
	}
}

func TestWrongKeyCannotProve(t *testing.T) {
	h := start(t, freePort(t), testToken, "hub")
	panel := panelPeer(t, h, true)
	panel.await("register", 1)
	relay := dialPeer(t, h, "relay", false)
	registered, _ := newSessionKey()
	signing, _ := newSessionKey()
	relay.send(Message{"type": "register", "key": registered.pub})
	session := panel.await("register", 2)[1]["session"].(string)
	panel.send(Message{"type": "challenge", "session": session, "nonce": randomHex(16)})
	c := relay.await("challenge", 1)[0]
	if c["session"] != session {
		t.Fatal(c)
	}
	signature, _ := signing.sign(c["nonce"].(string), session)
	relay.send(Message{"type": "answer", "nonce": c["nonce"], "signature": signature, "session": "forged"})
	a := panel.await("answer", 1)[0]
	if a["session"] != session {
		t.Fatal("the relay named another session", a)
	}
	if verify(t, registered.pub, c["nonce"].(string), session, a["signature"].(string)) {
		t.Fatal("a signature by another key verified")
	}
}

func TestReplayedAnswerFailsForANewSession(t *testing.T) {
	port := freePort(t)
	first := start(t, port, testToken, "hub")
	second := start(t, port, testToken, "relay")
	before := panelPeer(t, first, true)
	kept := before.await("register", 2)[1]
	oldNonce, oldAnswer := challengeOf(before, kept["session"].(string))

	first.Close()
	waitFor(t, second, func(s State) bool { return s.Role == "hub" })
	after := panelPeer(t, second, true)
	back := after.await("register", 1)[0]
	if back["key"] != kept["key"] || back["session"] == kept["session"] {
		t.Fatal("same process key, new session", kept, back)
	}
	if verify(t, kept["key"].(string), oldNonce, back["session"].(string), oldAnswer["signature"].(string)) {
		t.Fatal("a replayed answer verified for the new session")
	}
	nonce, answer := challengeOf(after, back["session"].(string))
	if !verify(t, kept["key"].(string), nonce, back["session"].(string), answer["signature"].(string)) {
		t.Fatal("the returning process could not prove its key")
	}
}

func TestDropVersusEnd(t *testing.T) {
	h := start(t, freePort(t), testToken, "hub")
	panel := panelPeer(t, h, true)
	leaving := dialPeer(t, h, "relay", false)
	dropping := dialPeer(t, h, "relay", false)
	leaving.send(Message{"type": "call", "id": "a", "name": "get_page"})
	dropping.send(Message{"type": "call", "id": "b", "name": "get_page"})
	calls := panel.await("call", 2)
	sessionOf := map[string]string{}
	for _, c := range calls {
		sessionOf[c["id"].(string)] = c["session"].(string)
	}
	leaving.send(Message{"type": "bye"})
	end := panel.await("session-end", 1)[0]
	dropping.ws.Close()
	drop := panel.await("session-drop", 1)[0]
	if end["session"] == drop["session"] || len(panel.of("session-end")) != 1 {
		t.Fatal(end, drop)
	}
	if end["session"] != calls[0]["session"] && end["session"] != calls[1]["session"] {
		t.Fatal(end, calls)
	}
}

func TestCleanCloseEndsTheSession(t *testing.T) {
	h, r := hubAndRelay(t)
	panel := panelPeer(t, h, true)
	regs := panel.await("register", 2)
	r.Close()
	if end := panel.await("session-end", 1)[0]; end["session"] != regs[1]["session"] {
		t.Fatal("a relay that closes says bye", end)
	}
	h.Close()
	if end := panel.await("session-end", 2)[1]; end["session"] != h.session {
		t.Fatal("a hub that closes ends its own session", end)
	}
	<-panel.gone
	if len(panel.of("session-drop")) > 0 {
		t.Fatal(panel.of("session-drop"))
	}
}

func TestOldRelayWithoutRegister(t *testing.T) {
	h := start(t, freePort(t), testToken, "hub")
	panel := panelPeer(t, h, true)
	panel.await("register", 1)
	old := dialPeer(t, h, "relay", false)
	old.send(Message{"type": "call", "id": "c", "name": "get_page"})
	call := panel.await("call", 1)[0]
	panel.send(Message{"type": "result", "id": call["id"], "text": "ok"})
	if res := old.await("result", 1)[0]; res["text"] != "ok" {
		t.Fatal(res)
	}
	panel.send(Message{"type": "challenge", "session": call["session"], "nonce": randomHex(16)})
	old.quiet("challenge")
	if len(panel.of("register")) != 1 || len(panel.of("answer")) != 0 {
		t.Fatal(panel.of("register"), panel.of("answer"))
	}
}
