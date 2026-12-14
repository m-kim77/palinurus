package preset

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/m-kim77/palinurus/helper/session"
)

func TestFakeEchoOptIn(t *testing.T) {
	t.Setenv("PALINURUS_TEST_PRESET", "")
	if got := FakeEchoEnabled(); got != testPresetBuild {
		t.Fatalf("enabled with empty environment = %v", got)
	}
	t.Setenv("PALINURUS_TEST_PRESET", "1")
	if !FakeEchoEnabled() {
		t.Fatal("test environment did not enable fake-echo")
	}
	fake := FakeEcho{}
	spec, err := fake.Start(&session.Session{})
	exe, exeErr := os.Executable()
	if err != nil || exeErr != nil || spec.Path != exe || !filepath.IsAbs(spec.Path) ||
		len(spec.Args) != 1 || spec.Args[0] != FakeEchoCommand || !spec.RawTerminal {
		t.Fatalf("fake echo spec = %+v, %v", spec, err)
	}
}

func TestFakeEchoPreservesBytes(t *testing.T) {
	data := []byte{0, 3, 4, '\n', '\r', 0x1b, 0xff}
	var echoed bytes.Buffer
	if err := RunEcho(bytes.NewReader(data), &echoed); err != nil || !bytes.Equal(echoed.Bytes(), data) {
		t.Fatalf("echo = %x, %v; want %x", echoed.Bytes(), err, data)
	}
}
