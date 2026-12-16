// Package audit appends metadata-only events to audit.jsonl. The helper is the
// only writer (design 3.1). Details are filtered through an allow list so a
// value, token or secret can never reach the file.
package audit

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	SourceHost      = "H"
	SourceMCP       = "M"
	SourceExtension = "E"

	// MaxBytes is the size at which audit.jsonl moves to audit.jsonl.1 (one
	// generation kept). The design sets no limit; this is a simple bound.
	MaxBytes = 10 << 20

	maxFieldLen = 200
	fileMode    = 0o600
)

// allowedDetails are the only detail keys that are ever written, and only
// when the value is a short scalar. Anything else is dropped.
var allowedDetails = map[string]bool{
	"task_id": true, "status": true, "tool": true, "id": true, "site": true,
	"item_id": true, "item_name": true, "request_id": true, "agent": true,
	"mode": true, "decision": true, "exit_code": true, "reason": true,
	// Sent by the extension: risky-action outcomes and personal-information requests.
	"kind": true, "client": true, "rule": true, "field_id": true, "labels": true, // labels: a list
}

// maxListItems bounds a list of short strings such as the labels of a personal-information request.
const maxListItems = 30

type Entry struct {
	Source      string
	Action      string
	At          time.Time
	SessionID   string
	WorkspaceID string
	Details     map[string]any
}

type line struct {
	At          string         `json:"at"`
	Source      string         `json:"source"`
	Action      string         `json:"action"`
	SessionID   string         `json:"session_id,omitempty"`
	WorkspaceID string         `json:"workspace_id,omitempty"`
	Details     map[string]any `json:"details,omitempty"`
}

type Log struct {
	path     string
	maxBytes int64
	now      func() time.Time
	mu       sync.Mutex
}

func New(path string) *Log {
	return &Log{path: path, maxBytes: MaxBytes, now: time.Now}
}

// DefaultPath is ~/Library/Application Support/Palinurus/audit.jsonl.
func DefaultPath(home string) string {
	return filepath.Join(home, "Library", "Application Support", "Palinurus", "audit.jsonl")
}

// Record is a no-op on a nil Log so callers need no checks.
func (l *Log) Record(e Entry) error {
	if l == nil {
		return nil
	}
	if e.Source == "" || e.Action == "" {
		return errors.New("audit entry needs a source and an action")
	}
	at := e.At
	if at.IsZero() {
		at = l.now()
	}
	data, err := json.Marshal(line{
		At: at.UTC().Format(time.RFC3339), Source: e.Source, Action: truncate(e.Action),
		SessionID: truncate(e.SessionID), WorkspaceID: truncate(e.WorkspaceID), Details: filterDetails(e.Details),
	})
	if err != nil {
		return err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if err := os.MkdirAll(filepath.Dir(l.path), 0o700); err != nil {
		return err
	}
	l.rotateIfFull(int64(len(data)) + 1)
	f, err := os.OpenFile(l.path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, fileMode)
	if err != nil {
		return err
	}
	defer f.Close()
	_ = f.Chmod(fileMode)
	_, err = f.Write(append(data, '\n'))
	return err
}

func (l *Log) rotateIfFull(incoming int64) {
	info, err := os.Stat(l.path)
	if err != nil || info.Size()+incoming <= l.maxBytes {
		return
	}
	if os.Rename(l.path, l.path+".1") == nil {
		_ = os.Chmod(l.path+".1", fileMode)
	}
}

func filterDetails(in map[string]any) map[string]any {
	var out map[string]any
	for key, value := range in {
		if !allowedDetails[key] {
			continue
		}
		clean, ok := scalar(value)
		if !ok && key == "labels" {
			clean, ok = stringList(value)
		}
		if !ok {
			continue
		}
		if out == nil {
			out = map[string]any{}
		}
		out[key] = clean
	}
	return out
}

func scalar(v any) (any, bool) {
	switch x := v.(type) {
	case string:
		return truncate(x), true
	case bool, float64, float32, int, int64:
		return x, true
	}
	return nil, false
}

func truncate(s string) string {
	if len(s) <= maxFieldLen {
		return s
	}
	cut := maxFieldLen
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

// stringList keeps a short list of strings (item labels); any other element type drops the whole list.
func stringList(v any) (any, bool) {
	items, ok := v.([]any)
	if !ok || len(items) > maxListItems {
		return nil, false
	}
	out := make([]string, 0, len(items))
	for _, item := range items {
		text, isString := item.(string)
		if !isString {
			return nil, false
		}
		out = append(out, truncate(text))
	}
	return out, true
}
