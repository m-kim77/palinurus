package audit

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func readLines(t *testing.T, path string) []map[string]any {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var out []map[string]any
	s := bufio.NewScanner(f)
	for s.Scan() {
		var m map[string]any
		if err := json.Unmarshal(s.Bytes(), &m); err != nil {
			t.Fatalf("bad line %q: %v", s.Text(), err)
		}
		out = append(out, m)
	}
	return out
}

func newLog(t *testing.T) (*Log, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "sub", "audit.jsonl")
	l := New(path)
	l.now = func() time.Time { return time.Date(2026, 12, 14, 1, 2, 3, 0, time.UTC) }
	return l, path
}

func TestRecordsBothSources(t *testing.T) {
	l, path := newLog(t)
	if err := l.Record(Entry{Source: SourceMCP, Action: "task_changed", SessionID: "s1", WorkspaceID: "w1",
		Details: map[string]any{"task_id": "t1", "status": "running"}}); err != nil {
		t.Fatal(err)
	}
	if err := l.Record(Entry{Source: SourceExtension, Action: "click_approved", Details: map[string]any{"site": "example.com"}}); err != nil {
		t.Fatal(err)
	}
	lines := readLines(t, path)
	if len(lines) != 2 {
		t.Fatalf("got %d lines", len(lines))
	}
	if lines[0]["source"] != "M" || lines[1]["source"] != "E" || lines[0]["session_id"] != "s1" || lines[0]["workspace_id"] != "w1" || lines[0]["at"] != "2026-12-14T01:02:03Z" {
		t.Fatalf("unexpected: %v", lines)
	}
	if lines[0]["details"].(map[string]any)["task_id"] != "t1" {
		t.Fatalf("details lost: %v", lines[0])
	}
}

func TestDropsValueLikeFields(t *testing.T) {
	l, path := newLog(t)
	_ = l.Record(Entry{Source: SourceExtension, Action: "fill_personal", Details: map[string]any{
		"item_id": "email", "site": "a.com", "value": "hunter2", "token": "tok", "password": "p",
		"nested": map[string]any{"x": 1}, "status": strings.Repeat("a", 500), "tool": []any{"x"},
	}})
	raw, _ := os.ReadFile(path)
	for _, bad := range []string{"hunter2", "tok", "password", "nested", "\"tool\""} {
		if strings.Contains(string(raw), bad) {
			t.Fatalf("leaked %q in %s", bad, raw)
		}
	}
	d := readLines(t, path)[0]["details"].(map[string]any)
	if d["item_id"] != "email" || d["site"] != "a.com" {
		t.Fatalf("allowed fields lost: %v", d)
	}
	if len(d["status"].(string)) > maxFieldLen {
		t.Fatal("long value not truncated")
	}
}

func TestFilePermissionIs0600(t *testing.T) {
	l, path := newLog(t)
	_ = l.Record(Entry{Source: SourceHost, Action: "session_started"})
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", info.Mode().Perm())
	}
}

func TestRotatesOnceAtLimit(t *testing.T) {
	l, path := newLog(t)
	l.maxBytes = 300
	for i := 0; i < 20; i++ {
		if err := l.Record(Entry{Source: SourceHost, Action: "session_started"}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(path + ".1"); err != nil {
		t.Fatalf("no rotated file: %v", err)
	}
	if _, err := os.Stat(path + ".2"); err == nil {
		t.Fatal("should keep a single rotated file")
	}
	info, _ := os.Stat(path)
	if info.Size() > 300+200 {
		t.Fatalf("active file too large: %d", info.Size())
	}
	if m, _ := os.Stat(path + ".1"); m.Mode().Perm() != 0o600 {
		t.Fatalf("rotated mode %v", m.Mode().Perm())
	}
}

func TestRejectsEmptyActionAndSource(t *testing.T) {
	l, _ := newLog(t)
	if l.Record(Entry{Source: SourceHost}) == nil || l.Record(Entry{Action: "x"}) == nil {
		t.Fatal("expected errors")
	}
}

func TestNilLogIsNoop(t *testing.T) {
	var l *Log
	if err := l.Record(Entry{Source: SourceHost, Action: "x"}); err != nil {
		t.Fatal(err)
	}
}

func TestKeepsExtensionRiskyAndPersonalKeys(t *testing.T) {
	l, path := newLog(t)
	_ = l.Record(Entry{Source: SourceExtension, Action: "risky_action", Details: map[string]any{
		"decision": "auto_allowed", "kind": "click", "site": "https://a.com", "client": "Claude Code", "rule": "balanced:pay",
		"text": "Pay $900", "url": "https://a.com/cart?x=1",
	}})
	_ = l.Record(Entry{Source: SourceExtension, Action: "ask_user_info", Details: map[string]any{
		"labels": []any{"Phone", "City"}, "field_id": "phone", "tool": []any{"x"},
	}})
	_ = l.Record(Entry{Source: SourceExtension, Action: "ask_user_info", Details: map[string]any{"labels": []any{"ok", map[string]any{"v": "secret"}}}})
	lines := readLines(t, path)
	risky := lines[0]["details"].(map[string]any)
	for _, key := range []string{"decision", "kind", "site", "client", "rule"} {
		if _, ok := risky[key]; !ok {
			t.Fatalf("%s lost: %v", key, risky)
		}
	}
	if _, ok := risky["text"]; ok {
		t.Fatalf("button text kept: %v", risky)
	}
	if _, ok := risky["url"]; ok {
		t.Fatalf("url kept: %v", risky)
	}
	personal := lines[1]["details"].(map[string]any)
	if labels, ok := personal["labels"].([]any); !ok || len(labels) != 2 || personal["field_id"] != "phone" {
		t.Fatalf("personal details wrong: %v", personal)
	}
	if _, ok := personal["tool"]; ok {
		t.Fatalf("a list under another key was kept: %v", personal)
	}
	if _, ok := lines[2]["details"]; ok {
		t.Fatalf("a list holding a non-string was kept: %v", lines[2])
	}
}
