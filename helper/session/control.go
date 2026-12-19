package session

import (
	"bufio"
	"crypto/hmac"
	"crypto/rand"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"github.com/m-kim77/palinurus/helper/control"
	"github.com/m-kim77/palinurus/helper/sandbox"
)

type MCPEndpoint struct {
	Port  int    `json:"port"`
	Token string `json:"token"`
}

// PrepareMCP fills spec.MCPEnv with the per-server configuration. It is the
// only way MCP values reach an adapter: adapters write the map into the
// palinurus server's env block and never into the CLI process environment.
func (s *Session) PrepareMCP(spec *LaunchSpec) {
	env := map[string]string{
		"PALINURUS_SESSION_ID": s.ID, "PALINURUS_WORKSPACE_ID": s.WorkspaceID,
		"PALINURUS_TOKEN": s.MCP.Token,
	}
	if s.ctl != nil {
		env["PALINURUS_CTL"], env["PALINURUS_CTL_SECRET"] = s.ctl.path, s.ctl.secret
	}
	if s.MCP.Port != 0 {
		env["PALINURUS_PORT"] = strconv.Itoa(s.MCP.Port)
	}
	if s.TaskID != "" {
		env["PALINURUS_TASK"] = s.TaskID
	}
	// A folder name, not a secret: where the MCP server finds this session's proof secret.
	if dir := s.proofRoot(); dir != "" {
		env[sandbox.SessionDirEnv] = dir
	}
	spec.MCPEnv = env
}

type controlSocket struct {
	net.Listener
	path, secret string
	events       chan control.Event
	done         chan struct{}
	once         sync.Once
	wg           sync.WaitGroup
	mu           sync.Mutex
	clients      map[net.Conn]bool
}

func listenControl() (*controlSocket, error) {
	// Keep the path within macOS's 104-byte sockaddr_un even for a long TMPDIR.
	dir, err := os.MkdirTemp("/tmp", "palinurus-")
	if err != nil {
		return nil, err
	}
	path := filepath.Join(dir, "ctl")
	l, err := net.Listen("unix", path)
	if err == nil {
		err = os.Chmod(path, 0600)
	}
	if err != nil {
		if l != nil {
			l.Close()
		}
		os.RemoveAll(dir)
		return nil, err
	}
	c := &controlSocket{Listener: l, path: path, secret: rand.Text(), events: make(chan control.Event), done: make(chan struct{}), clients: map[net.Conn]bool{}}
	c.wg.Go(c.accept)
	return c, nil
}

func (c *controlSocket) accept() {
	for {
		conn, err := c.Accept()
		if err != nil {
			return
		}
		c.mu.Lock()
		select {
		case <-c.done:
			c.mu.Unlock()
			conn.Close()
			return
		default:
		}
		c.clients[conn] = false
		c.mu.Unlock()
		c.wg.Go(func() { c.read(conn) })
	}
}

func (c *controlSocket) read(conn net.Conn) {
	defer func() {
		c.mu.Lock()
		delete(c.clients, conn)
		c.mu.Unlock()
		conn.Close()
	}()
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	scanner := bufio.NewScanner(conn)
	var h control.Hello
	if !scanner.Scan() || json.Unmarshal(scanner.Bytes(), &h) != nil || h.Type != "hello" || h.Version == "" || (h.Role != "hub" && h.Role != "relay") || !hmac.Equal([]byte(h.Secret), []byte(c.secret)) {
		return
	}
	conn.SetReadDeadline(time.Time{})
	c.mu.Lock()
	c.clients[conn] = true
	c.mu.Unlock()
	for scanner.Scan() {
		var e control.Event
		if json.Unmarshal(scanner.Bytes(), &e) != nil {
			return
		}
		switch e.Type {
		case "task_changed", "browser_waiting", "browser_resumed", "audit":
			select {
			case c.events <- e:
			case <-c.done:
				return
			}
		}
	}
}

func (c *controlSocket) end() {
	c.once.Do(func() {
		close(c.done)
		c.Listener.Close()
		deadline := time.Now().Add(100 * time.Millisecond)
		c.mu.Lock()
		for conn, authenticated := range c.clients {
			if authenticated {
				conn.SetWriteDeadline(deadline)
				json.NewEncoder(conn).Encode(control.Event{Type: "session_ending"})
			}
			conn.Close()
		}
		c.mu.Unlock()
		c.wg.Wait()
		os.RemoveAll(filepath.Dir(c.path))
	})
}
