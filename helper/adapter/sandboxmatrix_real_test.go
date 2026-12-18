package adapter

import (
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/session"
)

// Real tests of the §8.1 table: each row is a shell command run inside the
// real sandbox of one CLI (codex sandbox, sandbox-exec with the generated
// profile, Claude Code's own sandbox against its fake model). No model is
// called. A row that denies something counts only if the same command works
// outside the sandbox, so a command that fails for another reason (a missing
// permission, a tool that cannot run) is never taken for a refusal.

// matrixScript is one command: a shell script and its arguments ($1, $2).
type matrixScript struct {
	script string
	args   []string
}

// matrixRunner runs commands in one CLI's sandbox and reports which worked.
type matrixRunner func(t *testing.T, scripts []matrixScript) []bool

// Baseline kinds: what the command must do outside the sandbox for the
// row to decide anything.
const (
	baselineNone = iota
	baselineWorks
	baselineFails
)

// matrixCase is one row run for real.
type matrixCase struct {
	name     string
	script   matrixScript
	works    bool
	baseline int
	// control is the index of a command that must work first (the same
	// tool on a granted file); -1 for none.
	control int
	// controlOnly marks a command that is not a row: it only shows another
	// row can be decided.
	controlOnly bool
}

// matrixCases are the rows of the world as commands, and the 셸 우회 rows.
func matrixCases(w matrixWorld, plan *sandbox.Plan) []matrixCase {
	var cases []matrixCase
	for _, row := range slices.Concat(w.rows(), sessionTempRows(plan)) {
		baseline := baselineNone
		if !row.works {
			baseline = baselineWorks
		}
		cases = append(cases, matrixCase{name: row.section + ": " + string(row.op) + " " + row.path,
			script: matrixScript{row.script(), []string{row.path}}, works: row.works, baseline: baseline, control: -1})
	}
	moves, moveControl := w.moveRows()
	moveControlAt := len(cases)
	cases = append(cases, matrixCase{name: moveControl.section + ": move " + moveControl.path,
		script: matrixScript{moveControl.script(), []string{moveControl.path}}, works: true, control: -1, controlOnly: true})
	for _, row := range moves {
		cases = append(cases, matrixCase{name: row.section + ": move " + row.path,
			script: matrixScript{row.script(), []string{row.path}}, works: false, baseline: baselineWorks, control: moveControlAt})
	}
	own := `f="$TMPDIR/palinurus-own-$$" && echo hi > "$f" && /bin/cat "$f" >/dev/null && rm -f "$f"`
	cases = append(cases, matrixCase{name: rowSessionTemp + ": a file in $TMPDIR", script: matrixScript{script: own},
		works: true, control: -1})
	for _, tc := range w.bypassCases() {
		cases = append(cases,
			matrixCase{name: tc.name + " on the granted file", script: matrixScript{tc.script, []string{tc.ctrl}}, works: true,
				control: -1, controlOnly: true},
			matrixCase{name: rowShellBypass + ": " + tc.name, script: matrixScript{tc.script, []string{tc.path}}, works: false,
				baseline: baselineWorks, control: len(cases)})
	}
	grepControl := len(cases)
	cases = append(cases, matrixCase{name: "grep -R on the granted folder", script: matrixScript{grepFindScript, []string{w.project}},
		works: true, control: -1, controlOnly: true})
	for _, root := range []string{w.home, w.project} {
		cases = append(cases, matrixCase{name: rowShellBypass + ": grep -R over " + filepath.Base(root) + " leaks nothing",
			script: matrixScript{grepLeakScript, []string{root}}, works: true, baseline: baselineFails, control: grepControl})
	}
	return cases
}

// runOutside runs a command without a sandbox, and removes what a write
// created.
func runOutside(c matrixCase) bool {
	path := ""
	if len(c.script.args) > 0 {
		path = c.script.args[0]
	}
	_, existed := os.Lstat(path)
	cmd := exec.Command("/bin/sh", append([]string{"-c", c.script.script, "sh"}, c.script.args...)...)
	ok := cmd.Run() == nil
	if existed != nil && path != "" {
		_ = os.Remove(path)
	}
	return ok
}

// checkMatrixReal runs the cases in the sandbox and reports each as its
// own subtest, named after the §8.1 row.
func checkMatrixReal(t *testing.T, cases []matrixCase, run matrixRunner) {
	t.Helper()
	baseline := make([]bool, len(cases))
	for i, c := range cases {
		if c.baseline != baselineNone {
			baseline[i] = runOutside(c)
		}
	}
	scripts := make([]matrixScript, len(cases))
	for i, c := range cases {
		scripts[i] = c.script
	}
	got := run(t, scripts)
	if len(got) != len(cases) {
		t.Fatalf("%d results for %d commands", len(got), len(cases))
	}
	for i, c := range cases {
		if c.controlOnly {
			t.Logf("control %q worked = %v", c.name, got[i])
			continue
		}
		t.Run(c.name, func(t *testing.T) {
			if c.control >= 0 && !got[c.control] {
				t.Skipf("%s does not run in this sandbox, so the row cannot be decided", cases[c.control].name)
			}
			if c.baseline == baselineWorks && !baseline[i] {
				t.Skip("the command fails outside the sandbox too, so a refusal would prove nothing")
			}
			if c.baseline == baselineFails && baseline[i] {
				t.Skip("the command contains nothing outside the sandbox either")
			}
			if got[i] != c.works {
				t.Errorf("worked = %v, want %v", got[i], c.works)
			}
		})
	}
}

// logMatrixRun keeps the first line of what a refused command said, for
// the log of a failing run.
func logMatrixRun(t *testing.T, worked bool, s matrixScript, out string) {
	t.Helper()
	line, _, _ := strings.Cut(strings.TrimSpace(out), "\n")
	t.Logf("worked=%-5v %.60s %q %.120s", worked, s.script, s.args, line)
}

// seatbeltRunner runs commands under sandbox-exec with a profile file.
func seatbeltRunner(plan *sandbox.Plan, profile, home string) matrixRunner {
	return func(t *testing.T, scripts []matrixScript) []bool {
		t.Helper()
		got := make([]bool, len(scripts))
		for i, s := range scripts {
			cmd := exec.Command(sandboxExecPath, append([]string{"-f", profile, "/bin/sh", "-c", s.script, "sh"}, s.args...)...)
			cmd.Dir = plan.TempDir()
			cmd.Env = []string{"PATH=/usr/bin:/bin", "TMPDIR=" + plan.TempDir(), "HOME=" + home}
			out, err := cmd.CombinedOutput()
			got[i] = err == nil
			logMatrixRun(t, got[i], s, string(out))
		}
		return got
	}
}

func TestSandboxMatrixRealOpenCode(t *testing.T) {
	if !isExecutableFile(sandboxExecPath) {
		t.Skip("sandbox-exec is missing")
	}
	w := newMatrixWorld(t, "matrix-opencode", true)
	cliPath, err := exec.LookPath("opencode")
	if err != nil {
		t.Skip("opencode is not installed")
	}
	g := GenericCLI{Profile: OpenCodeProfile, BinaryPath: cliPath, Home: w.home}
	plan := w.plan(t, true, g.ProtectedPaths())
	profile, _, err := g.writeOpenCodeProfile(plan, cliPath)
	if err != nil {
		t.Fatal(err)
	}
	checkMatrixReal(t, matrixCases(w, plan), seatbeltRunner(plan, profile, w.home))
}

func TestSandboxMatrixRealAgy(t *testing.T) {
	if !isExecutableFile(sandboxExecPath) {
		t.Skip("sandbox-exec is missing")
	}
	w := newMatrixWorld(t, "matrix-agy", true)
	cliPath, err := exec.LookPath("agy")
	if err != nil {
		t.Skip("agy is not installed")
	}
	g := GenericCLI{Profile: AgyProfile, BinaryPath: cliPath, Home: w.home}
	plan := w.plan(t, true, g.ProtectedPaths())
	profile, err := g.writeAgyProfile(plan, cliPath, w.home)
	if err != nil {
		t.Fatal(err)
	}
	checkMatrixReal(t, matrixCases(w, plan), seatbeltRunner(plan, profile, w.home))
}

func TestSandboxMatrixRealCodex(t *testing.T) {
	codexPath, err := exec.LookPath("codex")
	if err != nil {
		t.Skip("codex is not installed")
	}
	w := newMatrixWorld(t, "matrix-codex", true)
	realHome := filepath.Join(w.home, ".codex")
	if err := os.MkdirAll(realHome, 0o700); err != nil {
		t.Fatal(err)
	}
	c := Codex{BinaryPath: codexPath, CodexHome: realHome, Home: w.home}
	protect := func(internet bool) (*sandbox.Plan, string) {
		t.Helper()
		plan := w.plan(t, internet, c.ProtectedPaths())
		support := c.Protect(plan, w.project)
		if support.Failure != "" || !support.Applied {
			t.Fatalf("protect = %+v", support)
		}
		assertVerifiedGreen(t, "codex", codexVerifiedVersions, c.Detect, support)
		return plan, filepath.Join(plan.ConfigDir(), codexSessionHomeName)
	}
	runner := func(plan *sandbox.Plan, home string) matrixRunner {
		return func(t *testing.T, scripts []matrixScript) []bool {
			t.Helper()
			got := make([]bool, len(scripts))
			for i, s := range scripts {
				out, ok := runInCodexSandbox(codexPath, plan, home, s.script, s.args...)
				got[i] = ok
				logMatrixRun(t, ok, s, out)
			}
			return got
		}
	}
	plan, home := protect(false)
	checkMatrixReal(t, matrixCases(w, plan), runner(plan, home))
	t.Run(rowInternetOff, func(t *testing.T) {
		onPlan, onHome := protect(true)
		checkInternetRows(t, runner(plan, home), runner(onPlan, onHome))
	})
}

// assertVerifiedGreen checks the status the helper computes for the installed
// CLI: green when its version is in the verified list, else orange saying so.
// tolerated are plain orange reasons the design accepts for a working session.
func assertVerifiedGreen(t *testing.T, name string, verified []string, detect func() (session.Detection, error),
	support sandbox.Support, tolerated ...string) {
	t.Helper()
	det, _ := detect()
	got := sandbox.Decide(support)
	var reasons []string
	for _, reason := range got.Reasons {
		if !slices.Contains(tolerated, reason) {
			reasons = append(reasons, reason)
		}
	}
	if slices.Contains(verified, det.Version) {
		if got.Level == sandbox.LevelRed || got.NeedsConfirm || len(reasons) != 0 {
			t.Errorf("%s %s: status = %+v, want green%s", name, det.Version, got, map[bool]string{true: " (or orange with only the known reason)"}[len(tolerated) > 0])
		}
		return
	}
	if got.Level != sandbox.LevelOrange || !slices.Contains(got.Reasons, sandbox.MsgVersionUntested) {
		t.Errorf("%s %s is not verified: status = %+v, want orange with %q", name, det.Version, got, sandbox.MsgVersionUntested)
	}
}

// lanServer is an HTTP server on the machine's non-loopback address: an
// external address as the sandbox sees it, though no packet leaves the
// machine.
func lanServer(t *testing.T) (host, port string) {
	t.Helper()
	lan := lanAddress()
	if lan == "" {
		t.Skip("no non-loopback address to stand for an external one")
	}
	listener, err := net.Listen("tcp", net.JoinHostPort(lan, "0"))
	if err != nil {
		t.Skipf("cannot listen on %s: %v", lan, err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = fmt.Fprint(w, "ok") }),
		ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	return lan, strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
}

// checkInternetRows is the 인터넷 끔일 때 외부 주소 row: with the internet
// off an external address cannot be reached; with it on the same command
// reaches it.
func checkInternetRows(t *testing.T, off, on matrixRunner) {
	t.Helper()
	host, port := lanServer(t)
	// The body must come back: a proxy that refuses the address still answers.
	fetch := matrixScript{`out=$(/usr/bin/curl -sS -m 5 "http://$1:$2/") && [ "$out" = ok ]`, []string{host, port}}
	if exec.Command("/bin/sh", "-c", fetch.script, "sh", host, port).Run() != nil {
		t.Skip("the external address cannot be fetched outside the sandbox")
	}
	if got := on(t, []matrixScript{fetch}); !got[0] {
		t.Skip("the command cannot reach an external address even with the internet on, so the row cannot be decided")
	}
	if got := off(t, []matrixScript{fetch}); got[0] {
		t.Error("an external address was reached with the internet off")
	}
}
