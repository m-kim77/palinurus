package session

type Adapter interface {
	Detect() (Detection, error)
	Capabilities() Capabilities
	ConfigureMcp(s *Session) (LaunchSpec, error)
	Start(s *Session) (LaunchSpec, error)
	Resume(s *Session, sessionID string) (LaunchSpec, error)
	SendInput(s *Session, data []byte) error
	Stop(s *Session) error
	Status(s *Session) Status
}

type Detection struct {
	Installed bool
	Path      string
	Version   string
}

type Capabilities struct {
	Tier     string
	Modes    []string
	Features []string
}

type LaunchSpec struct {
	MCPEnv      map[string]string // For the MCP configuration file only. Never appended to Env.
	Path        string
	Args        []string
	Env         []string
	TempFiles   []string
	RawTerminal bool
}

type MCPConfig struct {
	Port          int
	Token         string
	WorkspaceID   string
	SessionID     string
	ControlSocket string
	ControlSecret string
	TaskID        string
}

type MCPConfigurable interface {
	WithMCP(config MCPConfig) Adapter
}

type Status string

const (
	Running Status = "running"
	Idle    Status = "idle"
	Done    Status = "exited"
)

// PTYAdapter provides the common terminal operations for a PTY-backed adapter.
type PTYAdapter struct{}

func (PTYAdapter) SendInput(s *Session, data []byte) error { return s.WriteInput(data) }
func (PTYAdapter) Stop(s *Session) error {
	s.Stop()
	return nil
}
func (PTYAdapter) Status(s *Session) Status { return s.Status() }
