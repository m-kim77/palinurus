package transport

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func TestNativeFrames(t *testing.T) {
	var stream bytes.Buffer
	for _, name := range []string{"hello", "한글"} {
		msg := map[string]string{"type": name}
		if err := Write(&stream, msg); err != nil {
			t.Fatal(err)
		}
		want, _ := json.Marshal(msg)
		if got := binary.LittleEndian.Uint32(stream.Bytes()[:4]); got != uint32(len(want)) {
			t.Fatalf("header = %d, want %d bytes", got, len(want))
		}
		got, err := Read(iotestReader{&stream})
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("Read = %s, %v; want %s", got, err, want)
		}
	}
	if _, err := Read(&stream); !errors.Is(err, io.EOF) {
		t.Fatalf("Read after close = %v", err)
	}
}

func TestInvalidFrame(t *testing.T) {
	for _, frame := range [][]byte{
		{1, 0}, {3, 0, 0, 0, '{'}, {1, 0, 0, 0, '!'}, {0, 0, 0, 0}, {255, 255, 255, 255},
	} {
		if _, err := Read(bytes.NewReader(frame)); err == nil || errors.Is(err, io.EOF) {
			t.Fatalf("Read(%v) = %v, want framing error", frame, err)
		}
	}
}

type iotestReader struct{ io.Reader }

func (r iotestReader) Read(p []byte) (int, error) {
	return r.Reader.Read(p[:min(1, len(p))])
}

func TestOutputLimitAndReassembly(t *testing.T) {
	raw := bytes.Repeat([]byte{0x1b, 0, 0xff, 'x'}, (1<<20)/4)
	for _, kind := range []string{"event", "replay"} {
		var stream, received bytes.Buffer
		if err := writeTerminal(&stream, kind, "session-1", raw); err != nil {
			t.Fatal(err)
		}
		var frames int
		for stream.Len() > 0 {
			frame, err := Read(&stream)
			if err != nil {
				t.Fatal(err)
			}
			if len(frame) >= 1<<20 {
				t.Fatalf("frame size = %d", len(frame))
			}
			var message terminalMessage
			if err := json.Unmarshal(frame, &message); err != nil {
				t.Fatal(err)
			}
			if message.Type != kind || message.SessionID != "session-1" ||
				(kind == "event" && message.Event != "pty_output") ||
				(kind == "replay" && (message.Done == nil || *message.Done != (stream.Len() == 0) ||
					message.Seq == nil || *message.Seq != frames)) {
				t.Fatalf("invalid message metadata for %s", kind)
			}
			received.Write(message.Data)
			frames++
		}
		if frames < 2 || !bytes.Equal(received.Bytes(), raw) {
			t.Fatalf("%s did not round-trip: %d frames, %d bytes", kind, frames, received.Len())
		}
	}
	if err := Write(io.Discard, strings.Repeat("x", 1<<20)); !errors.Is(err, ErrFrameSize) {
		t.Fatalf("oversize write = %v", err)
	}
}

func TestBatchFlushesWithoutControlTraffic(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		out := make(chan Outbound, 1)
		done := make(chan error, 1)
		writes := recordedWrites(make(chan []byte, 2))
		out <- Outbound{SessionID: "one", Output: []byte("a")}
		go func() { done <- WriteMessages(context.Background(), writes, out) }()
		synctest.Wait()
		time.Sleep(15 * time.Millisecond)
		synctest.Wait()
		if len(writes) != 0 {
			t.Fatal("output flushed before the batching interval elapsed")
		}
		time.Sleep(time.Millisecond)
		synctest.Wait()
		if len(writes) != 2 {
			t.Fatalf("delayed frame uses %d writes, want header and body", len(writes))
		}
		<-writes
		if frame := <-writes; !bytes.Contains(frame, []byte(`"data":"YQ=="`)) {
			t.Fatalf("delayed frame = %s", frame)
		}
		close(out)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	})
}

type recordedWrites chan []byte

func (w recordedWrites) Write(data []byte) (int, error) {
	w <- bytes.Clone(data)
	return len(data), nil
}

func TestBatchingPreservesOrder(t *testing.T) {
	out := make(chan Outbound, 6)
	out <- Outbound{Message: map[string]string{"type": "started"}}
	out <- Outbound{SessionID: "one", Output: []byte("a")}
	out <- Outbound{SessionID: "one", Output: []byte("b")}
	out <- Outbound{SessionID: "one", Replay: true, Output: []byte("ab")}
	out <- Outbound{SessionID: "one", Output: []byte("c")}
	out <- Outbound{Message: map[string]string{"type": "exit"}}
	close(out)
	var stream bytes.Buffer
	if err := WriteMessages(context.Background(), &stream, out); err != nil {
		t.Fatal(err)
	}
	for _, want := range []struct{ kind, data string }{
		{"started", ""}, {"event", "ab"}, {"replay", "ab"}, {"event", "c"}, {"exit", ""},
	} {
		frame, err := Read(&stream)
		if err != nil {
			t.Fatal(err)
		}
		var got terminalMessage
		if err := json.Unmarshal(frame, &got); err != nil || got.Type != want.kind || string(got.Data) != want.data {
			t.Fatalf("Read = %s, %v; want %v", frame, err, want)
		}
	}
	if stream.Len() != 0 {
		t.Fatal("unexpected extra frames")
	}
}
