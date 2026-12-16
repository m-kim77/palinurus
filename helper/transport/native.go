package transport

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
)

const (
	maxIncoming = 64 << 20
	MaxOutgoing = 1 << 20
)

var ErrFrameSize = errors.New("invalid Native Messaging frame size")

func Read(r io.Reader) (json.RawMessage, error) {
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}
	size := binary.LittleEndian.Uint32(header[:])
	if size == 0 || size > maxIncoming {
		return nil, fmt.Errorf("%w: %d bytes", ErrFrameSize, size)
	}
	payload := make(json.RawMessage, size)
	if _, err := io.ReadFull(r, payload); err != nil {
		if errors.Is(err, io.EOF) {
			err = io.ErrUnexpectedEOF
		}
		return nil, err
	}
	if !json.Valid(payload) {
		return nil, errors.New("invalid Native Messaging JSON")
	}
	return payload, nil
}

func Write(w io.Writer, message any) error {
	payload, err := json.Marshal(message)
	if err != nil {
		return err
	}
	if len(payload) >= MaxOutgoing {
		return fmt.Errorf("%w: %d bytes", ErrFrameSize, len(payload))
	}
	var header [4]byte
	binary.LittleEndian.PutUint32(header[:], uint32(len(payload)))
	for _, part := range [][]byte{header[:], payload} {
		n, err := w.Write(part)
		if err != nil {
			return err
		}
		if n != len(part) {
			return io.ErrShortWrite
		}
	}
	return nil
}

// ReadMessages returns on EOF or a malformed frame. A full queue holds the
// reader back (the browser's pipe applies backpressure) rather than ending the
// connection: the consumer keeps slow work off its loop, so a burst of frames
// is only ever a short wait. Cancelling ctx releases a blocked reader.
func ReadMessages(ctx context.Context, r io.Reader, out chan<- json.RawMessage) error {
	for ctx.Err() == nil {
		frame, err := Read(r)
		if err != nil {
			return err
		}
		select {
		case out <- frame:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return ctx.Err()
}
