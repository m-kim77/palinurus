package adapter

import (
	"bytes"
	"encoding/json"
	"github.com/m-kim77/palinurus/helper/session"
	"io"
	"io/fs"
	"os"
	"strings"
	"sync"
)

// Bind the reader at launch. Never take a filename from the panel or guess
// which of several threads is foreground by comparing modification times.
func codexTranscript(home string) session.Transcript {
	return transcriptReader(home, "", func(root *os.Root) (string, bool) {
		paths, err := fs.Glob(root.FS(), "sessions/????/??/??/rollout-*.jsonl")
		if err != nil || len(paths) > 1 {
			return "", false
		}
		if len(paths) == 0 {
			return "", true
		}
		return paths[0], true
	})
}

func claudeTranscript(home, cwd, id string) session.Transcript {
	if claudeSessionID(id) == "" {
		return nil
	}
	return transcriptReader(home, id, func(root *os.Root) (string, bool) {
		for _, wide := range []bool{false, true} {
			path := "projects/" + claudeSlug(cwd, wide) + "/" + id + ".jsonl"
			if _, err := root.Lstat(path); err == nil {
				return path, true
			} else if !os.IsNotExist(err) {
				return "", false
			}
		}
		return "", true
	})
}

func transcriptReader(home, id string, find func(*os.Root) (string, bool)) session.Transcript {
	var mu sync.Mutex
	var last fs.FileInfo
	var cached []session.ChatMessage
	var busy bool
	return func() ([]session.ChatMessage, bool, bool) {
		mu.Lock()
		defer mu.Unlock()
		root, err := os.OpenRoot(home)
		if err != nil {
			return nil, false, false
		}
		defer root.Close()
		path, ok := find(root)
		if !ok || path == "" {
			return nil, false, ok
		}
		for p := path; p != ""; {
			info, err := root.Lstat(p)
			if err != nil || info.Mode()&os.ModeSymlink != 0 || (p == path && !info.Mode().IsRegular()) {
				return nil, false, false
			}
			i := strings.LastIndexByte(p, '/')
			if i < 0 {
				break
			}
			p = p[:i]
		}
		f, err := root.Open(path)
		if err != nil {
			return nil, false, false
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || !info.Mode().IsRegular() {
			return nil, false, false
		}
		if last != nil && os.SameFile(last, info) && last.Size() == info.Size() && last.ModTime() == info.ModTime() {
			return cached, busy, true
		}
		const window = 2 << 20
		start := max(int64(0), info.Size()-window)
		data, err := io.ReadAll(io.NewSectionReader(f, start, info.Size()-start))
		if err != nil {
			return nil, false, false
		}
		if start > 0 {
			_, data, _ = bytes.Cut(data, []byte{'\n'})
		}
		cached, busy = conversationLines(data, id)
		last = info
		return cached, busy, true
	}
}

// Only complete records. No terminal escapes, reasoning, tool results, system
// messages, image data or command arguments are converted into chat bubbles.
func conversationLines(data []byte, id string) ([]session.ChatMessage, bool) {
	var out []session.ChatMessage
	busy := false
	for {
		line, rest, ok := bytes.Cut(data, []byte{'\n'})
		if !ok {
			break
		}
		data = rest
		var e struct {
			Type, SessionID     string
			IsMeta, IsSidechain bool
			Payload             struct {
				Type, Message string
				Item          struct {
					Type    string
					Content []struct{ Type, Text string }
				}
			}
			Message struct {
				Role    string
				Content json.RawMessage
				Stop    string `json:"stop_reason"`
			}
		}
		if json.Unmarshal(line, &e) != nil {
			continue
		}
		var role, text string
		if id == "" {
			if e.Type != "event_msg" {
				continue
			}
			switch e.Payload.Type {
			case "task_started":
				busy = true
			case "task_complete", "turn_aborted":
				busy = false
			case "user_message":
				role = "user"
				text = e.Payload.Message
				busy = true
			case "agent_message":
				role = "assistant"
				text = e.Payload.Message
			case "item_completed":
				// Codex 0.178 also writes response_item records, including
				// injected context with role=user. Only render chat events.
				item := e.Payload.Item
				switch item.Type {
				case "UserMessage":
					role = "user"
				case "AgentMessage":
					role = "assistant"
				default:
					continue
				}
				var body strings.Builder
				for _, part := range item.Content {
					if part.Type == "text" || part.Type == "Text" {
						body.WriteString(part.Text)
					}
				}
				text = body.String()
				if role == "user" && strings.TrimSpace(text) != "" {
					busy = true
				}
			}
		} else {
			if e.SessionID != id || e.IsMeta || e.IsSidechain || e.Type != e.Message.Role || (e.Type != "assistant" && e.Type != "user") {
				continue
			}
			role = e.Type
			if json.Unmarshal(e.Message.Content, &text) != nil {
				var parts []struct{ Type, Text string }
				if json.Unmarshal(e.Message.Content, &parts) != nil {
					continue
				}
				for _, part := range parts {
					if part.Type == "text" {
						text += part.Text
					}
				}
			}
			if role == "user" && text != "" {
				busy = true
			}
			if role == "assistant" {
				busy = e.Message.Stop == "tool_use" || (text == "" && e.Message.Stop == "")
			}
		}
		if strings.TrimSpace(text) != "" {
			out = append(out, session.ChatMessage{Role: role, Text: text})
		}
	}
	// Bound both Native Messaging size (including JSON escaping) and DOM nodes.
	n, left := len(out), 96000
	for n > 0 && len(out)-n < 80 && left > 0 {
		n--
		if len(out[n].Text) > left {
			out[n].Text = strings.ToValidUTF8(out[n].Text[:left], "") + "…"
		}
		left -= len(out[n].Text)
	}
	return append([]session.ChatMessage(nil), out[n:]...), busy
}
