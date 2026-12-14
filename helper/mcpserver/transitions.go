package mcpserver

import (
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/m-kim77/palinurus/helper/memory"
)

// Protocol v1 delivers only a final result. We can identify calls that may
// need approval when sending them, but cannot observe a card opening.
func humanWait(name string) string {
	switch name {
	// The extension asks the user for details and returns the answers.
	case "ask_user_info":
		return "waiting_user_input"
	// Always an approval card: arbitrary code in the page, a local file sent
	// to a site, an identity or personal fill, a vault login.
	case "evaluate_js", "upload_file", "fill_saved", "fill_identity", "fill_personal":
		return "waiting_approval"
	// Asks when the target reads as paying, deleting or sending, or (resend
	// and run_steps) when the request or step is not harmless.
	case "click", "press_key", "run_steps", "fill_form", "resend_request":
		return "waiting_approval"
	}
	return ""
}

type taskWait struct {
	owner                     *history
	taskID, status, requestID string
}

func (h *history) current() string {
	if h == nil {
		return ""
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.active
}

// Remember the original task even if a new task starts before the reply.
// Multiple concurrent waits expose the most recent outstanding one.
func (h *history) begin(ctx context.Context, id, status, request string) (*taskWait, error) {
	if h == nil || id == "" || status == "" {
		return nil, nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	w := &taskWait{h, id, status, request}
	if err := h.transition(ctx, id, status, request); err != nil {
		if errors.Is(err, errInactive) {
			return nil, nil
		}
		return nil, err
	}
	if h.waits == nil {
		h.waits = make(map[string][]*taskWait)
	}
	h.waits[id] = append(h.waits[id], w)
	return w, nil
}

func (w *taskWait) finish(ctx context.Context) {
	if w == nil || ctx.Err() != nil {
		return
	}
	h := w.owner
	h.mu.Lock()
	defer h.mu.Unlock()
	pending := h.waits[w.taskID]
	index := slices.Index(pending, w)
	if index < 0 {
		return
	}
	top := index == len(pending)-1
	pending = slices.Delete(pending, index, index+1)
	h.waits[w.taskID] = pending
	if !top {
		return
	}
	status, request := "running", ""
	if len(pending) == 0 {
		delete(h.waits, w.taskID)
	} else {
		next := pending[len(pending)-1]
		status, request = next.status, next.requestID
	}
	if err := h.transition(ctx, w.taskID, status, request); err != nil && !errors.Is(err, errInactive) {
		log("could not restore task state")
	}
}

var errInactive = errors.New("task no longer active")

func (h *history) transition(ctx context.Context, id, status, request string) error {
	task, err := h.store.EditTask(ctx, id, func(t *memory.Task) error {
		if t.Status != "running" && !strings.HasPrefix(t.Status, "waiting_") {
			return errInactive
		}
		t.Status = status
		t.PendingRequestID = request
		return nil
	})
	if err != nil {
		return err
	}
	h.changed(task)
	if err := h.store.Refresh(ctx); err != nil {
		log("could not refresh active tasks")
	}
	return nil
}
