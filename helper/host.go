package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"runtime"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/m-kim77/palinurus/helper/adapter"
	"github.com/m-kim77/palinurus/helper/audit"
	"github.com/m-kim77/palinurus/helper/sandbox"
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
	audit      *audit.Log
	// home locates Palinurus's application-support folder for workspace records.
	home string
	// tempRoot is the helper's private temp folder (MCP tokens).
	tempRoot string
	// tempParent holds tempRoot and the session folders of protected sessions.
	tempParent string
	// prepare and prepareTimeout default to sandbox.Prepare and
	// prepareTimeout; tests replace them.
	prepare        prepareFunc
	prepareTimeout time.Duration
	// support reports how a CLI applies a plan; nil means not applied yet.
	support supportFunc
	// helperExe is the running helper binary; empty means os.Executable().
	helperExe string
	// dialogTimeout bounds one folder dialog; zero means defaultDialogTimeout.
	dialogTimeout time.Duration
	// limitsCfg sets the limits timings; the zero value is the defaults.
	limitsCfg limitsConfig
}

type host struct {
	hostConfig
	sessions session.AgentManager
	ctx      context.Context
	out      chan transport.Outbound

	// folderDialogOpen allows one native folder dialog at a time.
	folderDialogOpen atomic.Bool
	// dialogs counts pick_folder dialogs still open, so exit can wait for
	// the osascript process to be killed.
	dialogs         sync.WaitGroup
	workspaceListMu sync.Mutex
	// startInFlight allows one start to be prepared at a time.
	startInFlight atomic.Bool
	// startingWorkspace is the workspace of the start in flight, and
	// sharedEnvHolder the session writing the helper root's one
	// session-env.json. Both are guarded by sessionMu.
	startingWorkspace string
	sharedEnvHolder   string
	// preparing stays set while a folder check runs, even past its timeout.
	preparing atomic.Bool
	// sessionMu is the sessions' StartedGuard: held while a new session
	// enters the manager and its `started` is queued, and while hello
	// snapshots the sessions and queues its reply, so hello and started are
	// ordered consistently. A start's slow work runs outside it.
	sessionMu sync.Mutex
	// photos holds the photos attached to sessions; limits follows their CLI limits.
	photos *photoBook
	limits *limitsMonitor
	// accountPaths are the account folders (a moved CLAUDE_CONFIG_DIR, an
	// account's CODEX_HOME or agy .gemini) every start has named so far; each
	// later protected plan write-denies them. Guarded by accountMu.
	accountMu    sync.Mutex
	accountPaths []sandbox.OwnedPath
	// planDenies is the write denies of every protected plan built so far
	// (guarded by accountMu), kept after the session ends.
	planDenies []*[]string
}

// inlineWait is how long the message loop waits for slow work before moving
// on; quick work finishes inside it and so keeps its reply in order.
const inlineWait = 100 * time.Millisecond

// offLoop runs slow work (a folder dialog, CLI detection) on its own goroutine
// so the message loop keeps draining the input queue. Its reply is sent when
// the work is done. Everything it touches is safe for concurrent use.
func (h *host) offLoop(work func()) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		work()
	}()
	wait := time.NewTimer(inlineWait)
	defer wait.Stop()
	select {
	case <-done:
	case <-wait.C:
	case <-h.ctx.Done():
	}
}

func serve(parent context.Context, input io.ReadCloser, output io.WriteCloser, config hostConfig) error {
	ctx, cancel := context.WithCancelCause(parent)
	defer cancel(nil)
	defer input.Close()
	defer output.Close()

	h := host{hostConfig: config, ctx: ctx, out: make(chan transport.Outbound, 64), photos: newPhotoBook()}
	h.limits = newLimitsMonitor(&h)
	h.sessions.StartedGuard = &h.sessionMu
	unsubscribe := h.sessions.Subscribe(h.onEvent)
	defer unsubscribe()
	// Runs after sessions.Close, so every photo is gone when the helper exits.
	defer func() { _ = h.photos.store.CleanupAll() }()
	defer h.limits.close()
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
	h.closeDialogs()
	if errors.Is(err, io.EOF) || errors.Is(err, context.Canceled) {
		return nil
	}
	return err
}

type request struct {
	MCP         session.MCPEndpoint `json:"mcp"`
	Type        string              `json:"type"`
	Version     string              `json:"version"`
	WorkspaceID string              `json:"workspace_id"`
	SessionID   string              `json:"session_id"`
	Agent       string              `json:"agent"`
	Mode        string              `json:"mode"`
	Name        string              `json:"name"`
	TaskID      string              `json:"task_id"`
	RequestID   string              `json:"request_id"`
	Kind        string              `json:"kind"`
	// Paths belongs to check_folders.
	Paths      []string       `json:"paths"`
	Resume     bool           `json:"resume"`
	DeleteData bool           `json:"delete_data"`
	Cols       uint16         `json:"cols"`
	Rows       uint16         `json:"rows"`
	Data       string         `json:"data"`
	Action     string         `json:"action"`
	At         string         `json:"at"`
	Details    map[string]any `json:"details"`
	// Mime, DataBase64 and Path belong to attach_image and remove_image.
	Mime       string `json:"mime"`
	DataBase64 string `json:"data_base64"`
	Path       string `json:"path"`

	Tools []template.ToolSpec `json:"tools"`

	// Rights is absent from older panels: no folder protection is requested.
	Rights *sandbox.Rights `json:"rights"`
	// ConfirmUnprotected is the user's "보호 없이 이번만 시작" for this start
	// only. It answers a red status and nothing else.
	ConfirmUnprotected bool `json:"confirm_unprotected"`
	// ConfirmPartial is the user's "일부 보호로 시작" for this start only. It
	// answers an orange status that asks first and never starts a red one.
	ConfirmPartial bool `json:"confirm_partial"`
	// ProfileEnv is the account's environment: only the variables the panel's
	// accounts allow, checked again by the helper (validateProfileEnv). Values
	// are untyped here so a wrong type is a refusal, not an unreadable message.
	ProfileEnv map[string]any `json:"profile_env"`
	// Effort is the thinking depth, checked per CLI (adapter.ValidateEffort).
	Effort string `json:"effort"`
	// AccountFolders are the folders of all the panel's saved accounts, sent
	// on every start; each valid one is write-denied to this session's plan.
	AccountFolders []string `json:"account_folders"`
}

type detectedAgent struct {
	ID      string   `json:"id"`
	Name    string   `json:"name,omitempty"`
	Version string   `json:"version,omitempty"`
	Tier    string   `json:"tier"`
	Modes   []string `json:"modes,omitempty"`
}

type runningSession struct {
	SessionID   string          `json:"session_id"`
	WorkspaceID string          `json:"workspace_id"`
	Agent       string          `json:"agent"`
	Activity    string          `json:"activity"`
	TaskID      string          `json:"task_id,omitempty"`
	Protection  *sandbox.Status `json:"protection,omitempty"`
	// SessionSecret is the MCP proof secret, for a panel that opens after the session started
	// (the extension keeps it in memory only, like the one in `started`).
	SessionSecret string `json:"session_secret,omitempty"`
}

func describeSession(s *session.Session) *runningSession {
	protection := s.Protection.Wire()
	return &runningSession{
		SessionID: s.ID, WorkspaceID: s.WorkspaceID, Agent: s.Agent,
		TaskID: s.TaskID, Activity: activityState(s.Status()), Protection: &protection,
		SessionSecret: s.ProofSecret(),
	}
}

type helloMessage struct {
	Conversation bool            `json:"conversation,omitempty"`
	Type         string          `json:"type"`
	Version      string          `json:"version"`
	OS           string          `json:"os"`
	Agents       []detectedAgent `json:"agents"`
	// Session is the current session (the latest started), kept for older
	// extensions; Sessions lists every running session, oldest first.
	Session  *runningSession  `json:"session"`
	Sessions []runningSession `json:"sessions"`
}

type errorMessage struct {
	Type       string `json:"type"`
	Code       string `json:"code"`
	Message    string `json:"message"`
	SessionID  string `json:"session_id,omitempty"`
	SettingKey string `json:"setting_key,omitempty"`
	// RequestID and Reason answer pick_folder: the id the panel sent and the
	// Korean reason a folder was refused.
	RequestID string `json:"request_id,omitempty"`
	Reason    string `json:"reason,omitempty"`
	// ReasonCode and Folders say why a start was refused in words the panel
	// can act on, not read: "folders_stale" with the stored paths (as the
	// panel sent them) of the folders that are gone or no longer folders.
	ReasonCode string   `json:"reason_code,omitempty"`
	Folders    []string `json:"folders,omitempty"`

	Protection *sandbox.Status `json:"protection,omitempty"`
}

type startedMessage struct {
	Type        string         `json:"type"`
	SessionID   string         `json:"session_id"`
	WorkspaceID string         `json:"workspace_id"`
	Agent       string         `json:"agent"`
	Protection  sandbox.Status `json:"protection"`
	// SessionSecret is the session's MCP proof secret, for the panel to hold in memory.
	// Sent here and written to the session's private folder; nowhere else.
	SessionSecret string `json:"session_secret,omitempty"`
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
		h.offLoop(func() { h.hello(req.Version) })
	case "refresh_agents":
		h.offLoop(func() {
			adapter.RefreshCLIProbes()
			h.hello(req.Version)
		})
	case "list_workspaces":
		h.sendWorkspaces("")
	case "add_workspace":
		h.addWorkspace(req)
	case "rename_workspace":
		h.renameWorkspace(req)
	case "remove_workspace":
		h.removeWorkspace(req)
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
	case "pick_folder":
		h.pickFolder(req)
	case "check_folders":
		h.checkFolders(req)
	case "start":
		h.offLoop(func() { h.start(req) })
	case "read_conversation":
		if !validRequestID(req.RequestID) || req.RequestID == "" {
			return
		}
		h.offLoop(func() {
			messages, busy, ok := []session.ChatMessage{}, false, false
			if s := h.sessions.Find(req.SessionID); s != nil && s.Transcript != nil {
				messages, busy, ok = s.Transcript()
				if h.sessions.Find(req.SessionID) != s {
					ok = false
				}
			}
			if !ok || messages == nil {
				messages = []session.ChatMessage{}
			}
			h.send(map[string]any{"type": "conversation", "request_id": req.RequestID, "session_id": req.SessionID, "messages": messages, "busy": busy, "available": ok})
		})
	case "attach_image":
		h.offLoop(func() { h.attachImage(req) })
	case "remove_image":
		h.removeImage(req)
	case "input", "resize", "replay", "stop":
		h.control(req)
	case "audit":
		h.recordAudit(audit.SourceExtension, req.Action, req.SessionID, req.WorkspaceID, req.At, req.Details)
	default:
		h.protocolError("unknown_message", "Unknown Native Messaging request type.", "")
	}
}

func (h *host) hello(extensionVersion string) {
	hello := helloMessage{Type: "hello", Conversation: true, Version: version, OS: runtime.GOOS, Agents: []detectedAgent{}}
	for _, agent := range h.presets {
		if detection, _ := agent.adapter.Detect(); detection.Installed {
			caps := agent.adapter.Capabilities()
			hello.Agents = append(hello.Agents, detectedAgent{
				ID: agent.id, Name: agent.name, Version: detection.Version, Tier: caps.Tier, Modes: caps.Modes,
			})
		}
	}
	h.sessionMu.Lock()
	list, current := h.sessions.Snapshot()
	if current != nil {
		hello.Session = describeSession(current)
	}
	hello.Sessions = []runningSession{}
	for _, running := range list {
		hello.Sessions = append(hello.Sessions, *describeSession(running))
	}
	h.send(hello)
	h.sessionMu.Unlock()
	h.limits.resend()
	if extensionVersion != "" && extensionVersion != version {
		h.protocolError("version_mismatch", "Update the Palinurus extension and helper to matching versions.", "")
	}
}

func (h *host) preset(id string) (agentPreset, bool) {
	for _, agent := range h.presets {
		if agent.id == id {
			return agent, true
		}
	}
	return agentPreset{}, false
}

func (h *host) start(req request) {
	if !h.startInFlight.CompareAndSwap(false, true) {
		h.protocolError("start_in_progress", "Another agent is still starting. Wait a moment, then try again.", "")
		return
	}
	defer h.startInFlight.Store(false)
	// Checked again by sessions.Start; asking here first spares the user a
	// protection prompt for a start that cannot happen.
	if h.sessions.Full() {
		h.startFailed(session.ErrSessionLimit)
		return
	}
	record, ok := h.lookupStartingWorkspace(req.WorkspaceID)
	if !ok {
		return
	}
	defer h.endStartingWorkspace()
	agent, ok := h.preset(req.Agent)
	if !ok {
		h.protocolError("unknown_agent", "Unknown agent preset.", "")
		return
	}
	if !slices.Contains(agent.adapter.Capabilities().Modes, record.Mode) {
		h.protocolError("unsupported_workspace_mode", agentName(agent)+" cannot run in a "+record.Mode+" workspace. Choose another agent or workspace.", "")
		return
	}
	profileEnv, err := h.validateProfileEnv(req.Agent, req.ProfileEnv)
	if err == nil {
		err = adapter.ValidateEffort(req.Agent, req.Effort)
	}
	if err != nil {
		h.startFailed(err)
		return
	}
	cliAdapter, accountPaths, err := h.withProfileEnv(agent, profileEnv, req.Rights != nil)
	if err != nil {
		h.startFailed(err)
		return
	}
	accountFolders := h.validAccountFolders(req.AccountFolders)
	cliAdapter, accountPaths = h.withAccountFolders(cliAdapter, accountPaths, accountFolders)
	otherAccounts := foldersWithout(accountFolders, ownAccountFolders(req.Agent, profileEnv))
	if record.Mode == "assistant" && !h.verifyAssistantFolder(req, record.Path) {
		return
	}
	detection, err := agent.adapter.Detect()
	if _, ok := session.AsUserError(err); ok {
		h.startFailed(err)
		return
	}
	if err != nil || !detection.Installed {
		h.protocolError("cli_not_installed", agentName(agent)+" is not installed or could not be found. Install it, then try again.", "")
		return
	}

	// An assistant folder's instructions, memory and settings stay read-only
	// for every CLI's session; this list is for this start only.
	protectedPaths := accountPaths
	if record.Mode == "assistant" {
		protectedPaths = slices.Concat(accountPaths, sandbox.AssistantProtectedPaths(record.Path))
	}
	plan, protection, ok := h.protection(req, cliAdapter, record.Path, protectedPaths, otherAccounts)
	if !ok {
		return
	}

	forgetPlan := h.recordPlan(plan)
	cli, envRoot, sharedEnv, err := h.sessionEnvFolder(cliAdapter, plan)
	if err != nil {
		forgetPlan()
		h.startFailed(err)
		return
	}
	active, err := h.sessions.Start(session.StartRequest{
		MCP: req.MCP, WorkspaceID: record.ID, Mode: record.Mode, Dir: record.Path, Agent: req.Agent,
		TaskID: req.TaskID, Resume: req.Resume, Cols: req.Cols, Rows: req.Rows,
		Plan: plan, Protection: protection, EnvRoot: envRoot,
		ProfileEnv: profileEnv, Effort: req.Effort,
	}, cli)
	if err != nil {
		forgetPlan()
		h.startFailed(err)
		return
	}
	if sharedEnv {
		h.holdSharedEnv(active.ID)
	}
	h.rememberAccountPaths(accountPaths)
	if err := h.workspaces.MarkUsed(record.ID); err != nil {
		h.protocolError("workspace_save_failed", "Could not update the workspace registry.", active.ID)
	}
}

// msgWorkspaceNotProtected names files relative to the workspace only.
const msgWorkspaceNotProtected = "This folder's Claude settings were not created by Palinurus or are missing its protection " +
	"(.claude/settings.json, .claude/hooks/guard). Choose an empty folder for assistant mode."

// verifyAssistantFolder checks what the chosen CLI reads from an assistant
// folder. A refusal (Claude's missing protection, or settings that make the
// CLI run the folder's code) is reported and false is returned. Project
// settings that only change behaviour ask first (orange), once per start.
func (h *host) verifyAssistantFolder(req request, dir string) bool {
	warnings, err := template.VerifyCLI(dir, "", req.Agent)
	var runsHooks *template.RunsHooksError
	switch {
	case errors.As(err, &runsHooks):
		h.protocolError("workspace_runs_code", runsHooks.Error()+". Remove it or choose an empty folder for assistant mode.", "")
		return false
	case err != nil:
		h.workspaceProtectionError(err)
		return false
	case len(warnings) > 0 && !req.ConfirmPartial:
		h.refuseStart("protection_needs_confirm", msgProtectionConfirm,
			sandbox.Status{Level: sandbox.LevelOrange, Reasons: warnings, NeedsConfirm: true}, nil)
		return false
	}
	return true
}

func (h *host) workspaceProtectionError(err error) {
	var local *template.LocalSettingsError
	if errors.As(err, &local) {
		h.send(errorMessage{
			Type: "error", Code: "workspace_local_settings_conflict", Message: local.Error(), SettingKey: local.Key,
		})
		return
	}
	h.protocolError("workspace_not_initialized", msgWorkspaceNotProtected, "")
}

func agentName(agent agentPreset) string {
	if agent.name != "" {
		return agent.name
	}
	return "The selected agent"
}

// startFailed reports a start error. Only errors that carry a safe message
// are explained; anything else stays generic so nothing internal leaks.
func (h *host) startFailed(err error) {
	if errors.Is(err, session.ErrManagerClosed) {
		return
	}
	if userErr, ok := session.AsUserError(err); ok {
		h.protocolError(userErr.Code, userErr.Message, "")
		return
	}
	h.protocolError("start_failed", "Could not start the selected agent.", "")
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
	case session.Control:
		e := event.Control
		switch e.Type {
		case "task_changed":
			h.send(map[string]string{"type": e.Type, "session_id": event.SessionID, "task_id": e.TaskID, "title": e.Title, "status": e.Status})
		case "browser_waiting", "browser_resumed":
			reply := map[string]string{"type": e.Type, "session_id": event.SessionID, "request_id": e.RequestID}
			if e.Tool != "" {
				reply["tool"] = e.Tool
			}
			h.send(reply)
		case "audit":
			// Never forwarded to the extension; only written to the audit log.
			var details map[string]any
			_ = json.Unmarshal(e.Details, &details)
			h.recordAudit(audit.SourceMCP, e.Action, event.SessionID, event.WorkspaceID, "", details)
		}
	case session.Started:
		h.recordAudit(audit.SourceHost, "session_started", event.SessionID, event.WorkspaceID, "",
			map[string]any{"agent": event.Agent, "protection": string(event.Protection.Level)})
		h.send(startedMessage{
			Type: "started", SessionID: event.SessionID, WorkspaceID: event.WorkspaceID, Agent: event.Agent,
			Protection: event.Protection.Wire(), SessionSecret: event.ProofSecret,
		})
		h.sessionStarted(event.SessionID)
	case session.PTYOutput:
		h.enqueue(transport.Outbound{SessionID: event.SessionID, Output: event.Data})
	case session.Activity:
		h.send(map[string]string{
			"type": "activity", "session_id": event.SessionID, "state": activityState(event.Status),
		})
	case session.Exited:
		// Before the exit message, so no limits message follows it.
		h.sessionEnded(event.SessionID)
		h.recordAudit(audit.SourceHost, "session_exited", event.SessionID, event.WorkspaceID, "", map[string]any{"agent": event.Agent, "exit_code": event.Code})
		h.send(struct {
			Type        string `json:"type"`
			SessionID   string `json:"session_id"`
			Code        int    `json:"code"`
			UserStopped bool   `json:"user_stopped,omitempty"`
		}{"exit", event.SessionID, event.Code, event.UserStopped})
	}
}

// recordAudit never fails the caller: a broken audit file must not stop the CLI.
func (h *host) recordAudit(source, action, sessionID, workspaceID, at string, details map[string]any) {
	entry := audit.Entry{Source: source, Action: action, SessionID: sessionID, WorkspaceID: workspaceID, Details: details}
	if t, err := time.Parse(time.RFC3339, at); err == nil {
		entry.At = t
	}
	if err := h.audit.Record(entry); err != nil {
		log.Printf("could not write audit log: %v", err)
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
	err = template.Init(template.Options{Dir: record.Path, Mode: record.Mode, Tools: req.Tools, CLI: req.Agent})
	switch {
	case err == nil:
	case errors.Is(err, template.ErrNotProtected):
		h.workspaceProtectionError(err)
	case errors.Is(err, template.ErrInvalidTools):
		h.protocolError("invalid_tools", "The tool list is invalid.", "")
	case errors.Is(err, workspace.ErrFolder):
		h.workspaceError(err)
	default:
		h.protocolError("init_workspace_failed", "Could not initialize the workspace folder.", "")
	}
}
