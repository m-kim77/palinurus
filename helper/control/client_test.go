package control

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"testing"
	"time"
)

func TestDialRejectsEmptySecret(t *testing.T) {
	if _, err := Dial(t.Context(), "/tmp/does-not-exist", "", "0.1.3", "hub"); err == nil {
		t.Fatal("Dial accepted empty secret")
	}
}

func TestDialSendAndWaitStopsOnSessionEndingAndEOF(t *testing.T) {
	for _, tc := range []struct {
		name string
		stop func(net.Conn)
	}{
		{
			name: "session_ending",
			stop: func(conn net.Conn) {
				_ = json.NewEncoder(conn).Encode(Event{Type: "session_ending"})
			},
		},
		{
			name: "eof",
			stop: func(conn net.Conn) {
				_ = conn.Close()
			},
		},
		{
			name: "malformed_json",
			stop: func(conn net.Conn) {
				_, _ = conn.Write([]byte("not-json\n"))
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir, err := os.MkdirTemp("/tmp", "pal-ctl-")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.RemoveAll(dir) })
			sock := dir + "/ctl"
			l, err := net.Listen("unix", sock)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = l.Close() })

			accepted := make(chan net.Conn, 1)
			go func() {
				conn, err := l.Accept()
				if err == nil {
					accepted <- conn
				}
			}()

			ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
			defer cancel()
			client, err := Dial(ctx, sock, "secret-token-123", "0.1.3", "relay")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(client.Close)

			srv := <-accepted
			t.Cleanup(func() { _ = srv.Close() })
			_ = srv.SetDeadline(time.Now().Add(2 * time.Second))
			dec := json.NewDecoder(srv)
			var hello Hello
			if err := dec.Decode(&hello); err != nil {
				t.Fatal(err)
			}
			if hello.Type != "hello" || hello.Secret != "secret-token-123" || hello.Version != "0.1.3" || hello.Role != "relay" {
				t.Fatalf("hello = %+v", hello)
			}

			if err := client.Send(Event{Type: "browser_waiting", RequestID: "r1", Tool: "get_page"}); err != nil {
				t.Fatal(err)
			}
			var got Event
			if err := dec.Decode(&got); err != nil || got.Type != "browser_waiting" || got.RequestID != "r1" || got.Tool != "get_page" {
				t.Fatalf("event = %+v, %v", got, err)
			}

			done := make(chan struct{})
			go func() {
				client.Wait()
				close(done)
			}()
			tc.stop(srv)
			select {
			case <-done:
			case <-time.After(2 * time.Second):
				t.Fatalf("Wait did not return on %s", tc.name)
			}
		})
	}
}
