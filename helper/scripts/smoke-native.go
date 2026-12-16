// Run from helper with: go run ./scripts/smoke-native.go /path/to/palinurus-helper
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"time"

	"github.com/m-kim77/palinurus/helper/preset"
	"github.com/m-kim77/palinurus/helper/transport"
	"github.com/m-kim77/palinurus/helper/workspace"
)

func main() {
	tagged := flag.Bool("tagged", false, "require a testpreset build without enabling the environment override")
	flag.Parse()
	if flag.NArg() != 1 {
		fmt.Fprintln(os.Stderr, "usage: smoke-native [-tagged] /path/to/palinurus-helper")
		os.Exit(2)
	}
	if err := smoke(flag.Arg(0), *tagged); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func smoke(binary string, tagged bool) error {
	home, err := os.MkdirTemp("", "palinurus-smoke-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(home)
	folder := filepath.Join(home, "demo")
	if err := os.Mkdir(folder, 0700); err != nil {
		return err
	}
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	project, err := store.Add(folder, "developer", "Smoke")
	if err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, "chrome-extension://abcdefghijklmnopabcdefghijklmnop/")
	cmd.Stderr = os.Stderr
	enable := "1"
	if tagged {
		enable = ""
	}
	cmd.Env = append(cmd.Environ(), "HOME="+home, "PALINURUS_TEST_PRESET="+enable)
	input, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	defer func() {
		if cmd.ProcessState == nil {
			_ = input.Close()
			_ = cmd.Wait()
		}
	}()

	type reply struct {
		Type      string
		SessionID string `json:"session_id"`
		Data      []byte
		Agents    []struct{ ID string }
	}
	send := func(message map[string]any) error {
		raw, _ := json.Marshal(message)
		fmt.Printf("> %s\n", raw)
		return transport.Write(input, message)
	}
	receive := func(kind string) (reply, error) {
		var received reply
		raw, err := transport.Read(output)
		if err == nil {
			fmt.Printf("< %s\n", raw)
			err = json.Unmarshal(raw, &received)
		}
		if err == nil && received.Type != kind {
			err = fmt.Errorf("expected %s, got %s", kind, received.Type)
		}
		return received, err
	}

	if err := send(map[string]any{"type": "hello", "version": "0.1.3"}); err != nil {
		return err
	}
	hello, err := receive("hello")
	if err != nil {
		return err
	}
	if !slices.Contains(hello.Agents, struct{ ID string }{ID: preset.FakeEchoID}) {
		return errors.New("hello did not advertise fake-echo")
	}
	if err := send(map[string]any{
		"type": "start", "workspace_id": project.ID, "agent": preset.FakeEchoID, "cols": 80, "rows": 24,
		"mcp": map[string]any{"port": 18741, "token": "smoke-placeholder"},
	}); err != nil {
		return err
	}
	started, err := receive("started")
	if err != nil {
		return err
	}
	if _, err := receive("activity"); err != nil {
		return err
	}
	const inputText = "Palinurus PTY smoke \r\n\x1b 한글\x00"
	if err := send(map[string]any{"type": "input", "session_id": started.SessionID, "data": inputText}); err != nil {
		return err
	}
	var received bytes.Buffer
	for received.Len() < len(inputText) {
		event, err := receive("event")
		if err != nil {
			return err
		}
		received.Write(event.Data)
	}
	if received.String() != inputText {
		return fmt.Errorf("echo bytes differ: %q", received.String())
	}
	fmt.Printf("Decoded event matched input: %q\n", received.String())
	if err := input.Close(); err != nil {
		return err
	}
	if _, err := io.Copy(io.Discard, output); err != nil {
		return err
	}
	if err := cmd.Wait(); err != nil {
		return err
	}
	fmt.Println("Helper exited after stdin closed")
	return nil
}
