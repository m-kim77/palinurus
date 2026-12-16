package preset

import (
	"errors"
	"io"
	"os"

	"github.com/m-kim77/palinurus/helper/session"
)

const (
	FakeEchoID      = "fake-echo"
	FakeEchoCommand = "_fake-echo"
)

type FakeEcho struct{ session.PTYAdapter }

func FakeEchoEnabled() bool {
	return testPresetBuild || os.Getenv("PALINURUS_TEST_PRESET") == "1"
}

func (FakeEcho) Detect() (session.Detection, error) {
	if !FakeEchoEnabled() {
		return session.Detection{}, nil
	}
	path, err := os.Executable()
	return session.Detection{Installed: err == nil, Path: path, Version: "test"}, err
}

func (FakeEcho) Capabilities() session.Capabilities {
	return session.Capabilities{Tier: "experimental", Modes: []string{"developer", "assistant"}}
}

func (a FakeEcho) ConfigureMcp(s *session.Session) (session.LaunchSpec, error) {
	return a.Start(s)
}

func (a FakeEcho) Start(*session.Session) (session.LaunchSpec, error) {
	detection, err := a.Detect()
	if err != nil {
		return session.LaunchSpec{}, err
	}
	if !detection.Installed {
		return session.LaunchSpec{}, errors.New("fake-echo is disabled")
	}
	return session.LaunchSpec{
		Path: detection.Path, Args: []string{FakeEchoCommand}, RawTerminal: true,
	}, nil
}

func (a FakeEcho) Resume(s *session.Session, _ string) (session.LaunchSpec, error) {
	return a.Start(s)
}

func RunEcho(input io.Reader, output io.Writer) error {
	_, err := io.Copy(output, input)
	return err
}
