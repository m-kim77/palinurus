package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/m-kim77/palinurus/helper/audit"
)

func TestRiskyActionAuditWithoutSessionIsWrittenWithItsKeys(t *testing.T) {
	path := filepath.Join(t.TempDir(), "audit.jsonl")
	c := newTestClient(t, hostConfig{audit: audit.New(path)})
	c.send(map[string]any{"type": "audit", "action": "risky_action", "at": "2026-12-15T00:00:00Z",
		"details": map[string]any{"decision": "approved", "kind": "click", "client": "claude-code",
			"site": "https://shop.example", "rule": "pay", "text": "Pay now"}})
	lines := auditLines(t, path)
	if len(lines) != 1 {
		t.Fatalf("lines %v", lines)
	}
	l := lines[0]
	if l["source"] != "E" || l["action"] != "risky_action" {
		t.Fatalf("unexpected %v", l)
	}
	if _, has := l["session_id"]; has {
		t.Fatalf("session_id should be absent: %v", l)
	}
	d := l["details"].(map[string]any)
	want := map[string]any{"decision": "approved", "kind": "click", "client": "claude-code", "site": "https://shop.example", "rule": "pay"}
	if len(d) != len(want) {
		t.Fatalf("details %v", d)
	}
	for k, v := range want {
		if d[k] != v {
			t.Fatalf("details[%s]=%v", k, d[k])
		}
	}
	raw, _ := os.ReadFile(path)
	t.Logf("audit.jsonl line: %s", raw)
}
