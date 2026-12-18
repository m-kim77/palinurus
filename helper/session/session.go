package session

import (
	"bytes"
	"errors"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/creack/pty"
	"github.com/m-kim77/palinurus/helper/control"
	"github.com/m-kim77/palinurus/helper/sandbox"
	"golang.org/x/sys/unix"
	"golang.org/x/term"
)

const (
	idleAfter     = 30 * time.Second
	hangupGrace   = 250 * time.Millisecond
	terminalGrace = 250 * time.Millisecond
)

type Session struct {
	Transcript Transcript
	ID         string
	// secret is the MCP proof secret (see proof.go): in the private MCP folder and sent to the panel only.
	secret string
	StartRequest
	seq         uint64
	tempFiles   []string
	ctl         *controlSocket
	adapter     Adapter
	terminal    *os.File
	stop        chan struct{}
	stopOnce    sync.Once
	userStopped atomic.Bool
	done        chan struct{}

	inputMu    sync.Mutex
	terminalMu sync.Mutex
	closing    bool
	mu         sync.RWMutex
	status     Status
	outputMu   sync.Mutex
	output     outputRing
}

func (s *Session) launch(spec LaunchSpec) (*exec.Cmd, error) {
	if !filepath.IsAbs(spec.Path) {
		return nil, errors.New("adapter launch path must be absolute")
	}
	cmd := exec.Command(spec.Path, spec.Args...)
	cmd.Dir = s.Dir
	cmd.Env = append(cmd.Environ(), "TERM=xterm-256color")
	// The account's variables come first so that the adapter's own (a
	// sandbox's HOME, a private CODEX_HOME) and TMPDIR below win over them.
	for _, name := range slices.Sorted(maps.Keys(s.ProfileEnv)) {
		cmd.Env = append(cmd.Env, name+"="+s.ProfileEnv[name])
	}
	cmd.Env = append(cmd.Env, spec.Env...)
	if dir := s.Plan.TempDir(); dir != "" {
		// Last, so it wins over the inherited and adapter values.
		cmd.Env = append(cmd.Env, "TMPDIR="+dir)
	}
	cmd.Env = slices.DeleteFunc(cmd.Env, func(kv string) bool {
		// The test-only echo subprocess repeats the host's opt-in check.
		if s.Agent == "fake-echo" && kv == "PALINURUS_TEST_PRESET=1" {
			return false
		}
		return strings.HasPrefix(kv, "PALINURUS_")
	})
	if s.EnvRoot != "" {
		// After the filter: it names a folder, not a secret, and the MCP
		// server the CLI starts inherits it to find this session's file.
		cmd.Env = append(cmd.Env, sandbox.SessionDirEnv+"="+s.EnvRoot)
	}

	master, slave, err := pty.Open()
	if err != nil {
		return nil, err
	}
	defer slave.Close()
	if spec.RawTerminal {
		if _, err := term.MakeRaw(int(slave.Fd())); err != nil {
			_ = master.Close()
			return nil, err
		}
	}

	// Wrap the nonblocking descriptor so Go can interrupt reads and writes.
	// The original master opened by creack/pty is blocking on macOS.
	fd, err := unix.FcntlInt(master.Fd(), unix.F_DUPFD_CLOEXEC, 0)
	_ = master.Close()
	if err != nil {
		return nil, err
	}
	if err := unix.SetNonblock(fd, true); err != nil {
		_ = unix.Close(fd)
		return nil, err
	}
	s.terminal = os.NewFile(uintptr(fd), "/dev/ptmx")
	if s.Cols == 0 {
		s.Cols = 80
	}
	if s.Rows == 0 {
		s.Rows = 24
	}
	if err := pty.Setsize(s.terminal, &pty.Winsize{Cols: s.Cols, Rows: s.Rows}); err != nil {
		_ = s.terminal.Close()
		return nil, err
	}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = slave, slave, slave
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true}
	if err := cmd.Start(); err != nil {
		_ = s.terminal.Close()
		return nil, err
	}
	return cmd, nil
}

// run streams the process; cleanup removes its temp files once it exits.
func (s *Session) run(cmd *exec.Cmd, cleanup func([]string), emit func(Event)) {
	output := make(chan []byte)
	exited := make(chan int, 1)
	go func() {
		defer close(output)
		var buf [16 << 10]byte
		for {
			n, err := s.terminal.Read(buf[:])
			if n > 0 {
				output <- bytes.Clone(buf[:n])
			}
			if err != nil {
				return
			}
		}
	}()
	go func() {
		code := waitProcess(cmd, s.stop, s.ctl.end)
		_ = s.terminal.SetReadDeadline(time.Now().Add(terminalGrace))
		cleanup(s.tempFiles)
		exited <- code
	}()
	go s.stream(output, exited, emit)
}

func (s *Session) stream(output <-chan []byte, exited <-chan int, emit func(Event)) {
	defer close(s.done)
	timer := time.NewTimer(idleAfter)
	defer timer.Stop()

	activity := func(status Status) {
		s.mu.Lock()
		s.status = status
		s.mu.Unlock()
		emit(Event{Kind: Activity, SessionID: s.ID, Status: status})
	}
	activity(Running)
	var events <-chan control.Event
	if s.ctl != nil {
		events = s.ctl.events
	}
	var code int
	for output != nil || exited != nil {
		select {
		case e := <-events:
			e.SessionID = s.ID
			emit(Event{Kind: Control, SessionID: s.ID, WorkspaceID: s.WorkspaceID, Control: e})
		case <-timer.C:
			activity(Idle)
		case data, ok := <-output:
			if !ok {
				output = nil
				continue
			}
			timer.Reset(idleAfter)
			if s.Status() == Idle {
				activity(Running)
			}
			s.outputMu.Lock()
			s.output.write(data)
			emit(Event{Kind: PTYOutput, SessionID: s.ID, Data: data})
			s.outputMu.Unlock()
		case code = <-exited:
			exited = nil
		}
	}
	s.terminalMu.Lock()
	s.closing = true
	if s.terminal != nil {
		_ = s.terminal.Close()
	}
	s.terminalMu.Unlock()
	s.mu.Lock()
	s.status = Done
	s.mu.Unlock()
	emit(Event{Kind: Exited, SessionID: s.ID, WorkspaceID: s.WorkspaceID, Agent: s.Agent, Code: code, UserStopped: s.userStopped.Load()})
}

func waitProcess(cmd *exec.Cmd, stop <-chan struct{}, end func()) int {
	waited := make(chan int, 1)
	go func() {
		_ = cmd.Wait()
		code := cmd.ProcessState.ExitCode()
		if status, ok := cmd.ProcessState.Sys().(syscall.WaitStatus); ok && status.Signaled() {
			code = 128 + int(status.Signal())
		}
		waited <- code
	}()
	select {
	case <-stop:
		end()
		terminateGroup(cmd.Process.Pid)
		return <-waited
	case code := <-waited:
		end()
		terminateGroup(cmd.Process.Pid)
		return code
	}
}

func terminateGroup(pid int) {
	group := -pid
	if errors.Is(unix.Kill(group, unix.SIGHUP), unix.ESRCH) {
		return
	}
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	grace := time.NewTimer(hangupGrace)
	defer grace.Stop()
	for {
		select {
		case <-ticker.C:
			if errors.Is(unix.Kill(group, 0), unix.ESRCH) {
				return
			}
		case <-grace.C:
			_ = unix.Kill(group, unix.SIGKILL)
			return
		}
	}
}

func removeTempFiles(paths []string) {
	for _, path := range paths {
		_ = os.RemoveAll(path)
	}
}

func (s *Session) Input(data []byte) error { return s.adapter.SendInput(s, data) }

func (s *Session) WriteInput(data []byte) error {
	s.inputMu.Lock()
	defer s.inputMu.Unlock()
	if err := s.terminal.SetWriteDeadline(time.Now().Add(terminalGrace)); err != nil {
		return err
	}
	defer s.terminal.SetWriteDeadline(time.Time{})
	_, err := s.terminal.Write(data)
	return err
}

func (s *Session) Resize(cols, rows uint16) error {
	if cols == 0 || rows == 0 {
		return errors.New("terminal size must be positive")
	}
	s.terminalMu.Lock()
	defer s.terminalMu.Unlock()
	if s.closing {
		return os.ErrClosed
	}
	return pty.Setsize(s.terminal, &pty.Winsize{Cols: cols, Rows: rows})
}

func (s *Session) Replay() []byte {
	s.outputMu.Lock()
	defer s.outputMu.Unlock()
	return s.output.snapshot()
}

// QueueReplay inserts a snapshot between live output events for this session.
func (s *Session) QueueReplay(send func([]byte)) {
	s.outputMu.Lock()
	defer s.outputMu.Unlock()
	send(s.output.snapshot())
}

func (s *Session) Status() Status {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.status
}

func (s *Session) Stop() {
	s.stopOnce.Do(func() { close(s.stop) })
	<-s.done
}

func (s *Session) RequestStop() error {
	s.userStopped.Store(true)
	if err := s.adapter.Stop(s); err != nil {
		s.userStopped.Store(false)
		return err
	}
	return nil
}
