package adapter

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCodexTranscript(t *testing.T) {
	home := t.TempDir()
	read := codexTranscript(home)
	dir := filepath.Join(home, "sessions/2026/12/18")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "rollout-a.jsonl")
	records := `{"type":"event_msg","payload":{"type":"user_message","message":"question"}}
{"type":"event_msg","payload":{"type":"agent_reasoning","message":"hidden"}}
{"type":"response_item","payload":{"type":"message","message":"duplicate"}}
{"type":"event_msg","payload":{"type":"agent_message","message":"answer"}}
{"type":"event_msg","payload":{"type":"task_complete"}}`
	if err := os.WriteFile(file, []byte(records), 0600); err != nil {
		t.Fatal(err)
	}
	if got, busy, ok := read(); !ok || !busy || len(got) != 2 || got[0].Text != "question" || got[1].Text != "answer" {
		t.Fatalf("messages %v, busy=%v ok=%v", got, busy, ok)
	}
	if err := os.WriteFile(file, []byte(records+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if got, busy, ok := read(); !ok || busy || len(got) != 2 {
		t.Fatal("failed to finish partial line")
	}
	if err := os.WriteFile(filepath.Join(dir, "rollout-b.jsonl"), []byte(records), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, ok := read(); ok {
		t.Fatal("selected an ambiguous transcript")
	}
}

func TestCodexTranscriptItemCompleted(t *testing.T) {
	const request = `{"type":"event_msg","payload":{"type":"task_started"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"context"}]}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"ping"}]}}
{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":"pi"},{"type":"image","text":"ignore"},{"type":"text","text":"ng"}]}}}
`
	const reply = `{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"Reasoning","content":[{"type":"Text","text":"hidden"}]}}}
{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","phase":"final_answer","content":[{"type":"Text","text":"pong"}]}}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"pong"}]}}
`
	const done = `{"type":"event_msg","payload":{"type":"task_complete","last_agent_message":"pong"}}
`
	const aborted = `{"type":"event_msg","payload":{"type":"turn_aborted"}}
`
	got, busy := conversationLines([]byte(request), "")
	if !busy || len(got) != 1 || got[0].Role != "user" || got[0].Text != "ping" {
		t.Fatalf("request: messages %v, busy=%v", got, busy)
	}
	for _, end := range []string{"", done, aborted} {
		got, busy := conversationLines([]byte(request+reply+end), "")
		if busy != (end == "") || len(got) != 2 || got[1].Role != "assistant" || got[1].Text != "pong" {
			t.Fatalf("end %q: messages %v, busy=%v", end, got, busy)
		}
	}
}

func TestClaudeTranscript(t *testing.T) {
	const id = "b51960cf-2405-4697-b1a9-b96d8eaa4121"
	data := `{"sessionId":"other","type":"user","message":{"role":"user","content":"other account"}}
{"sessionId":"` + id + `","type":"user","message":{"role":"user","content":[{"type":"tool_result","text":"secret"}]}}
{"sessionId":"` + id + `","type":"assistant","message":{"role":"assistant","content":[{"type":"thinking","text":"hidden"},{"type":"text","text":"ok"}]}}
`
	got, busy := conversationLines([]byte(data), id)
	if busy || len(got) != 1 || got[0].Text != "ok" {
		t.Fatalf("unexpected output %v", got)
	}
	home := t.TempDir()
	dir := filepath.Join(home, "projects", claudeSlug("/tmp/work", false))
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/dev/null", filepath.Join(dir, id+".jsonl")); err != nil {
		t.Fatal(err)
	}
	if _, _, ok := claudeTranscript(home, "/tmp/work", id)(); ok {
		t.Fatal("followed symlink")
	}
}
