// Package control is the private, newline-delimited JSON link from MCP to
// the native host. Only the first frame carries the per-session secret.
package control

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net"
	"sync"
	"time"
)

type Hello struct {
	Type    string `json:"type"`
	Secret  string `json:"secret"`
	Version string `json:"version"`
	Role    string `json:"role"`
}

type Event struct {
	Type      string          `json:"type"`
	SessionID string          `json:"session_id,omitempty"`
	RequestID string          `json:"request_id,omitempty"`
	Tool      string          `json:"tool,omitempty"`
	TaskID    string          `json:"task_id,omitempty"`
	Title     string          `json:"title,omitempty"`
	Status    string          `json:"status,omitempty"`
	Action    string          `json:"action,omitempty"`
	Details   json.RawMessage `json:"details,omitempty"`
}

type Client struct {
	conn net.Conn
	mu   sync.Mutex
}

func Dial(ctx context.Context, path, secret, version, role string) (*Client, error) {
	if secret == "" {
		return nil, errors.New("missing control secret")
	}
	d := net.Dialer{Timeout: 2 * time.Second}
	conn, err := d.DialContext(ctx, "unix", path)
	if err != nil {
		return nil, err
	}
	c := &Client{conn: conn}
	if err := c.write(Hello{"hello", secret, version, role}); err != nil {
		c.Close()
		return nil, err
	}
	return c, nil
}

func (c *Client) write(m any) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.conn.SetWriteDeadline(time.Now().Add(time.Second))
	return json.NewEncoder(c.conn).Encode(m)
}

func (c *Client) Send(e Event) error { return c.write(e) }
func (c *Client) Close()             { c.conn.Close() }

// Wait also ends on EOF, including host death and rejected authentication.
func (c *Client) Wait() {
	scanner := bufio.NewScanner(c.conn)
	for scanner.Scan() {
		var msg Event
		if json.Unmarshal(scanner.Bytes(), &msg) != nil || msg.Type == "session_ending" {
			return
		}
	}
}
