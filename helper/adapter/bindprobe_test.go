package adapter

import (
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"strconv"
	"testing"
)

// A hostile hub: a process that listens on the bridge port the panel talks to
// (security review of 0d42383). The probes are shell commands for a sandbox's
// own shell; they make no model call.

// bridgeProbeAddrs are the addresses a would-be hub could listen on.
var bridgeProbeAddrs = []string{"127.0.0.1", "0.0.0.0"}

// refusedProbe is a shell command that exits 0 only if listening on addr:port
// is refused with "Operation not permitted". Any other outcome (it could
// listen, nc did not run, a port clash) exits 1, so a sandbox that cannot run
// nc is not mistaken for one that refuses to listen. nc is a system binary
// that runs in every sandbox here (perl does not in Codex's).
func refusedProbe(addr string, port int) string {
	return `out=$(/usr/bin/nc -l ` + addr + ` ` + strconv.Itoa(port) +
		` 2>&1 </dev/null & pid=$!; sleep 0.4; kill $pid 2>/dev/null; wait $pid 2>/dev/null); ` +
		`case "$out" in *"not permitted"*) exit 0;; esac; exit 1`
}

// freePort is a port nothing listens on now, so a failed bind is the sandbox's doing.
func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Skip("no loopback")
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

// The probe tells a listening process from a refused one: outside any sandbox
// it must not report "refused".
func TestRefusedProbeSeesAFreeListen(t *testing.T) {
	port := freePort(t)
	if err := exec.Command("/bin/sh", "-c", refusedProbe("127.0.0.1", port)).Run(); err == nil {
		t.Fatal("an unsandboxed listen was reported as refused")
	}
}

// bindProbeEnv makes this test binary a listener: a copy of it stands for "the
// helper binary" and for "some other binary the CLI wrote" inside a profile.
const bindProbeEnv = "PALINURUS_BIND_PROBE"

func init() {
	spec := os.Getenv(bindProbeEnv)
	if spec == "" {
		return
	}
	l, err := net.Listen("tcp", spec)
	if err != nil {
		fmt.Println("refused:", err)
		os.Exit(3)
	}
	_ = l.Close()
	os.Exit(0)
}

// copyTestBinary puts a copy of this test binary at path (0700).
func copyTestBinary(t *testing.T, path string) string {
	t.Helper()
	self, err := os.Open(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	defer self.Close()
	_ = os.Remove(path)
	out, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o700)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(out, self); err != nil {
		t.Fatal(err)
	}
	if err := out.Close(); err != nil {
		t.Fatal(err)
	}
	return path
}

// probeCase is a shell script run under a profile with path as $1.
type probeCase struct {
	name, script, path string
	works              bool
}

// bridgeProbeCases are the cases for a profile that keeps everything but the
// helper binary (helper, at the plan's helper path) off the bridge port. other
// is a copy of the same binary at any other path. A free port is the control:
// the same binary listens there, so a refusal on the bridge port is the profile's.
func bridgeProbeCases(port, free int, helper, other string) []probeCase {
	listen := func(addr string, port int) string {
		return bindProbeEnv + "=" + net.JoinHostPort(addr, strconv.Itoa(port)) + ` "$1"`
	}
	cases := []probeCase{
		{"the helper binary listens on loopback", listen("127.0.0.1", port), helper, true},
		{"the helper binary listens on ::1", listen("::1", port), helper, true},
		{"another binary listens on a free port", listen("127.0.0.1", free), other, true},
		{"nc is refused on loopback", refusedProbe("127.0.0.1", port), other, true},
	}
	for _, addr := range []string{"127.0.0.1", "0.0.0.0", "::1", "::"} {
		cases = append(cases, probeCase{"another binary listens on " + addr, listen(addr, port), other, false})
	}
	return cases
}
