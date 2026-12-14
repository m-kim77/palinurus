package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"runtime"
	"slices"

	"github.com/m-kim77/palinurus/helper/session"
	"github.com/m-kim77/palinurus/helper/transport"
	"github.com/m-kim77/palinurus/helper/workspace"
	"github.com/m-kim77/palinurus/helper/workspace/template"
)

const version = "0.1.3"

type agentPreset struct {
	id      string
	name    string
	adapter session.Adapter
}

type hostConfig struct {
	workspaces workspace.Store
	folders    workspace.FolderAccess
	presets    []agentPreset
}

type host struct {
	hostConfig
	sessions session.AgentManager
	ctx      context.Context
	out      chan transport.Outbound
}

func serve(parent context.Context, input io.ReadCloser, output io.WriteCloser, config hostConfig) error {
	ctx, cancel := context.WithCancelCause(parent)
	defer cancel(nil)
	defer input.Close()
	defer output.Close()

	h := host{hostConfig: config, ctx: ctx, out: make(chan transport.Outbound, 64)}
	unsubscribe := h.sessions.Subscribe(h.onEvent)
	defer unsubscribe()
	defer h.sessions.Close()

	in := make(chan json.RawMessage, 16)
	go func() { cancel(transport.ReadMessages(ctx, input, in)) }()
	go func() { cancel(transport.WriteMessages(ctx, output, h.out)) }()

	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
		case frame := <-in:
			if ctx.Err() == nil {
				h.handle(frame)
			}
		}
	}
	err := context.Cause(ctx)
	if errors.Is(err, io.EOF) || errors.Is(err, context.Canceled) {
		return nil
	}
	return err
}

type request struct {
	Type        string `json:"type"`
	Version     string `json:"version"`
	WorkspaceID string `json:"workspace_id"`
	SessionID   string `json:"session_id"`
	Agent       string `json:"agent"`
	Mode        string `json:"mode"`
	Name        string `json:"name"`
	TaskID      string `json:"task_id"`
	Resume      bool   `json:"resume"`
	Cols        uint16 `json:"cols"`
	Rows        uint16 `json:"rows"`
	Data        string `json:"data"`

	Tools []template.ToolSpec `json:"tools"`
}

type detectedAgent struct {
	ID      string   `json:"id"`
	Name    string   `json:"name,omitempty"`
	Version string   `json:"version,omitempty"`
	Tier    string   `json:"tier"`
	Modes   []string `json:"modes,omitempty"`
}

type runningSession struct {
	SessionID   string `json:"session_id"`
	WorkspaceID string `json:"workspace_id"`
	Agent       string `json:"agent"`
	Activity    string `json:"activity"`
	TaskID      string `json:"task_id,omitempty"`
}

type helloMessage struct {
	Type    string          `json:"type"`
	Version string          `json:"version"`
	OS      string          `json:"os"`
	Agents  []detectedAgent `json:"agents"`
	Session *runningSession `json:"session"`
}

type errorMessage struct {
	Type      string `json:"type"`
	Code      string `json:"code"`
	Message   string `json:"message"`
	SessionID string `json:"session_id,omitempty"`
}

func (h *host) send(message any) { h.enqueue(transport.Outbound{Message: message}) }

func (h *host) enqueue(message transport.Outbound) {
	select {
	case h.out <- message:
	case <-h.ctx.Done():
	}
}

func (h *host) protocolError(code, message, sessionID string) {
	h.send(errorMessage{Type: "error", Code: code, Message: message, SessionID: sessionID})
}

func (h *host) handle(frame json.RawMessage) {
	var req request
	if err := json.Unmarshal(frame, &req); err != nil || req.Type == "" {
		h.protocolError("invalid_message", "Invalid Native Messaging request.", "")
		return
	}
	switch req.Type {
	case "hello":
		h.hello(req.Version)
	case "list_workspaces":
		h.sendWorkspaces("")
	case "add_workspace":
		h.addWorkspace(req)
	case "open_folder":
		record, err := h.workspaces.Lookup(req.WorkspaceID)
		if err != nil {
			h.workspaceError(err)
			return
		}
		if err := h.folders.Open(h.ctx, record.Path); err != nil {
			h.protocolError("open_folder_failed", "Could not open the workspace folder.", "")
		}
	case "init_workspace":
		h.initWorkspace(req)
	case "start":
		h.start(req)
	case "input", "resize", "replay", "stop":
		h.control(req)
	case "audit":
		// Reserved for the audit log.
	default:
		h.protocolError("unknown_message", "Unknown Native Messaging request type.", "")
	}
}

func (h *host) hello(extensionVersion string) {
	hello := helloMessage{Type: "hello", Version: version, OS: runtime.GOOS, Agents: []detectedAgent{}}
	for _, agent := range h.presets {
		if detection, err := agent.adapter.Detect(); err == nil && detection.Installed {
			caps := agent.adapter.Capabilities()
			hello.Agents = append(hello.Agents, detectedAgent{
				ID: agent.id, Name: agent.name, Version: detection.Version, Tier: caps.Tier, Modes: caps.Modes,
			})
		}
	}
	if active := h.sessions.Current(); active != nil {
		hello.Session = &runningSession{
			SessionID: active.ID, WorkspaceID: active.WorkspaceID, Agent: active.Agent,
			TaskID: active.TaskID, Activity: activityState(active.Status()),
		}
	}
	h.send(hello)
	if extensionVersion != "" && extensionVersion != version {
		h.protocolError("version_mismatch", "Update the Palinurus extension and helper to matching versions.", "")
	}
}

func (h *host) start(req request) {
	record, err := h.workspaces.Lookup(req.WorkspaceID)
	if err != nil {
		h.workspaceError(err)
		return
	}
	var adapter session.Adapter
	for _, agent := range h.presets {
		if agent.id == req.Agent {
			adapter = agent.adapter
			break
		}
	}
	if adapter == nil {
		h.protocolError("unknown_agent", "Unknown agent preset.", "")
		return
	}
	if detection, err := adapter.Detect(); err != nil || !detection.Installed {
		h.protocolError("unknown_agent", "Agent preset is unavailable.", "")
		return
	}
	if !slices.Contains(adapter.Capabilities().Modes, record.Mode) {
		h.protocolError("unsupported_workspace_mode", "This agent does not support the workspace mode.", "")
		return
	}

	active, err := h.sessions.Start(session.StartRequest{
		WorkspaceID: record.ID, Mode: record.Mode, Dir: record.Path, Agent: req.Agent,
		TaskID: req.TaskID, Resume: req.Resume, Cols: req.Cols, Rows: req.Rows,
	}, adapter)
	if err != nil {
		h.protocolError("start_failed", "Could not start the selected agent.", "")
		return
	}
	if err := h.workspaces.MarkUsed(record.ID); err != nil {
		h.protocolError("workspace_save_failed", "Could not update the workspace registry.", active.ID)
	}
}

func (h *host) control(req request) {
	active := h.sessions.Find(req.SessionID)
	if active == nil {
		h.protocolError("unknown_session", "Unknown session_id.", "")
		return
	}
	var err error
	switch req.Type {
	case "input":
		err = active.Input([]byte(req.Data))
	case "resize":
		err = active.Resize(req.Cols, req.Rows)
	case "replay":
		active.QueueReplay(func(data []byte) {
			h.enqueue(transport.Outbound{SessionID: active.ID, Output: data, Replay: true})
		})
	case "stop":
		err = active.RequestStop()
	}
	if err != nil {
		h.protocolError(req.Type+"_failed", "Could not "+req.Type+" the terminal session.", active.ID)
	}
}

func activityState(status session.Status) string {
	if status == session.Idle {
		return "idle"
	}
	return "busy"
}

func (h *host) onEvent(event session.Event) {
	switch event.Kind {
	case session.Started:
		h.send(map[string]string{
			"type": "started", "session_id": event.SessionID, "workspace_id": event.WorkspaceID, "agent": event.Agent,
		})
	case session.PTYOutput:
		h.enqueue(transport.Outbound{SessionID: event.SessionID, Output: event.Data})
	case session.Activity:
		h.send(map[string]string{
			"type": "activity", "session_id": event.SessionID, "state": activityState(event.Status),
		})
	case session.Exited:
		h.send(struct {
			Type      string `json:"type"`
			SessionID string `json:"session_id"`
			Code      int    `json:"code"`
		}{"exit", event.SessionID, event.Code})
	}
}

// initWorkspace writes the assistant workspace template for a registered
// workspace. Developer workspaces never get files in the project folder.
func (h *host) initWorkspace(req request) {
	record, err := h.workspaces.Lookup(req.WorkspaceID)
	if err != nil {
		h.workspaceError(err)
		return
	}
	err = template.Init(template.Options{Dir: record.Path, Mode: record.Mode, Tools: req.Tools})
	switch {
	case err == nil:
	case errors.Is(err, template.ErrInvalidTools):
		h.protocolError("invalid_tools", "The tool list is invalid.", "")
	case errors.Is(err, workspace.ErrFolder):
		h.workspaceError(err)
	default:
		h.protocolError("init_workspace_failed", "Could not initialize the workspace folder.", "")
	}
}
