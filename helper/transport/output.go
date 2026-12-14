package transport

import (
	"context"
	"io"
	"time"
)

const (
	outputInterval = 16 * time.Millisecond
	// Leave room for the JSON envelope after base64 expands the payload.
	outputChunkSize = (MaxOutgoing - 1024) / 4 * 3
)

// Outbound carries either an ordinary message or terminal bytes for a session.
type Outbound struct {
	Message   any
	SessionID string
	Output    []byte
	Replay    bool
}

type terminalMessage struct {
	Type      string `json:"type"`
	SessionID string `json:"session_id"`
	Event     string `json:"event,omitempty"`
	Data      []byte `json:"data"`
	Done      *bool  `json:"done,omitempty"`
	Seq       *int   `json:"seq,omitempty"`
}

// WriteMessages serializes writes and batches consecutive live output from
// one session. Control messages flush the preceding output before being sent.
func WriteMessages(ctx context.Context, w io.Writer, in <-chan Outbound) error {
	var data []byte
	var sessionID string
	var timer *time.Timer
	var deadline <-chan time.Time

	flush := func() error {
		if timer != nil {
			timer.Stop()
			timer, deadline = nil, nil
		}
		if len(data) == 0 {
			return nil
		}
		err := writeTerminal(w, "event", sessionID, data)
		data = data[:0]
		return err
	}
	defer func() {
		if timer != nil {
			timer.Stop()
		}
	}()

	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-deadline:
			if err := flush(); err != nil {
				return err
			}
		case next, ok := <-in:
			if !ok {
				return flush()
			}
			if next.Message != nil || next.Replay || next.SessionID != sessionID {
				if err := flush(); err != nil {
					return err
				}
			}
			switch {
			case next.Message != nil:
				if err := Write(w, next.Message); err != nil {
					return err
				}
			case next.Replay:
				if err := writeTerminal(w, "replay", next.SessionID, next.Output); err != nil {
					return err
				}
			case len(next.Output) > 0:
				if timer == nil {
					timer = time.NewTimer(outputInterval)
					deadline = timer.C
				}
				sessionID = next.SessionID
				data = append(data, next.Output...)
				if len(data) >= outputChunkSize {
					if err := flush(); err != nil {
						return err
					}
				}
			}
		}
	}
	return ctx.Err()
}

func writeTerminal(w io.Writer, kind, sessionID string, data []byte) error {
	if data == nil {
		data = []byte{}
	}
	for seq := 0; ; seq++ {
		n := min(len(data), outputChunkSize)
		done := n == len(data)
		message := terminalMessage{Type: kind, SessionID: sessionID, Data: data[:n]}
		if kind == "replay" {
			message.Done = &done
			message.Seq = &seq
		} else {
			message.Event = "pty_output"
		}
		if err := Write(w, message); err != nil || done {
			return err
		}
		data = data[n:]
	}
}
