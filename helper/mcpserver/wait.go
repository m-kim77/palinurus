package mcpserver

import (
	"context"
	"crypto/rand"
	"fmt"
	"sync"
	"time"

	"github.com/m-kim77/palinurus/helper/bridge"
	"github.com/m-kim77/palinurus/helper/control"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Closed by default. Never infer safety from a tool name prefix, ref or HTTP method.
func replayable(name string) bool {
	switch name {
	case "get_page", "get_page_text", "list_tabs", "find", "search_text", "get_html", "list_images", "view_images", "screenshot", "list_files", "read_file":
		return true
	}
	return false
}

type browserWait struct {
	task *taskWait
	name string
	read bridge.Message
	busy bool
}

type terminalState struct {
	history *history
	ready   chan struct{}
	ctl     *control.Client
	mu      sync.Mutex
	waits   map[string]*browserWait
}

// Wait for a proved role before sending hello. A missing token or bad hub
// must not block initialization or produce a spurious browser_waiting.
func (s *server) controlLoop(version string, cancel context.CancelFunc) {
	for {
		state := s.bridge.State()
		if state.Role != "" {
			c, err := control.Dial(s.ctx, s.path, s.secret, version, state.Role)
			if err != nil {
				log("cannot connect to session control socket")
				cancel()
				return
			}
			defer c.Close()
			s.terminal.ctl = c
			h, err := s.openHistory(c)
			if err != nil {
				log("workspace history unavailable")
			} else {
				s.terminal.history = h
				defer h.store.Close()
			}
			close(s.terminal.ready)
			stop := context.AfterFunc(s.ctx, c.Close)
			defer stop()
			c.Wait()
			cancel()
			return
		}
		select {
		case <-s.ctx.Done():
			return
		case <-state.Changed:
		}
	}
}

func (s *server) notify(ctx context.Context, kind, id, name string) bool {
	select {
	case <-ctx.Done():
		return false
	case <-s.terminal.ready:
	}
	return s.terminal.ctl.Send(control.Event{Type: kind, RequestID: id, Tool: name}) == nil
}

func (s *server) park(ctx context.Context, call bridge.Message, h *history, taskID string) bridge.Message {
	name := call["name"].(string)
	wait := &browserWait{name: name}
	if replayable(name) {
		wait.read = call
	}
	id := rand.Text()
	t := s.terminal
	t.mu.Lock()
	if len(t.waits) >= 128 {
		t.mu.Unlock()
		return bridge.Failure("Too many pending browser calls. Reopen the panel and resume existing requests.")
	}
	task, err := h.begin(ctx, taskID, "waiting_browser", id)
	wait.task = task
	t.waits[id] = wait
	t.mu.Unlock()
	if err != nil || !s.notify(ctx, "browser_waiting", id, name) {
		task.finish(s.ctx)
		t.mu.Lock()
		delete(t.waits, id)
		t.mu.Unlock()
		return bridge.Failure("Could not notify the terminal session.")
	}
	return waiting(id)
}

func waiting(id string) bridge.Message {
	return bridge.Message{"request_id": id, "text": fmt.Sprintf(`panel closed, call wait_user({"request_id":"%s"})`, id)}
}

func (s *server) resume(ctx context.Context, id string) bridge.Message {
	t := s.terminal
	t.mu.Lock()
	wait := t.waits[id]
	if wait == nil || wait.busy {
		t.mu.Unlock()
		return bridge.Failure("Unknown or already active request_id.")
	}
	wait.busy = true
	t.mu.Unlock()
	if !s.waitPanel(ctx, s.timeout) {
		t.mu.Lock()
		wait.busy = false
		t.mu.Unlock()
		if ctx.Err() == context.Canceled {
			return bridge.Failure("Cancelled.")
		}
		return waiting(id)
	}
	t.mu.Lock()
	delete(t.waits, id)
	t.mu.Unlock()
	wait.task.finish(s.ctx)
	if !s.notify(ctx, "browser_resumed", id, wait.name) {
		return bridge.Failure("Could not notify the terminal session.")
	}
	if wait.read != nil {
		for _, tool := range s.bridge.State().Tools {
			if tool["name"] == wait.name {
				wait.read["request_id"] = id
				return s.bridge.Call(ctx, wait.read)
			}
		}
	}
	return bridge.Message{"text": "reconnected; check state with get_page and retry"}
}

func (s *server) invoke(parent context.Context, req *mcp.CallToolRequest, call bridge.Message) bridge.Message {
	ctx, cancel := context.WithTimeout(parent, s.timeout+s.answerGrace)
	defer cancel()
	stop := context.AfterFunc(s.ctx, cancel)
	defer stop()
	if token := req.Params.GetProgressToken(); token != nil {
		done := make(chan struct{})
		go func() {
			defer close(done)
			ticker := time.NewTicker(s.progress)
			defer ticker.Stop()
			for i := 1; ; i++ {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					if req.Session.NotifyProgress(ctx, &mcp.ProgressNotificationParams{ProgressToken: token, Progress: float64(i), Message: "Waiting for the Palinurus side panel."}) != nil {
						return
					}
				}
			}
		}()
		defer func() { cancel(); <-done }()
	}
	if s.terminal != nil && req.Params.Name == "wait_user" {
		id, _ := call["args"].(bridge.Message)["request_id"].(string)
		return s.resume(ctx, id)
	}
	connected := s.waitPanel(ctx, s.grace)
	var h *history
	if s.terminal != nil && s.bridge.State().Role != "" {
		h = s.history(ctx)
	}
	taskID := h.current()
	if connected {
		w, err := h.begin(ctx, taskID, humanWait(req.Params.Name), "")
		if err != nil {
			return bridge.Failure("Could not record the pending task. No action was sent.")
		}
		defer w.finish(s.ctx)
	}
	result := s.bridge.Call(ctx, call)
	if ctx.Err() == context.DeadlineExceeded && result["text"] == "Cancelled." {
		return bridge.Failure("Timed out: the side panel never answered. Nothing was confirmed as done; check state with get_page before retrying.")
	}
	// A disconnect mid-call is ambiguous. Only a definite no-panel response
	// creates a resumable request. Never replay HUB_LEFT or PANEL_LEFT.
	if s.terminal != nil && result["error"] == true && result["text"] == bridge.NotConnected {
		return s.park(ctx, call, h, taskID)
	}
	return result
}
