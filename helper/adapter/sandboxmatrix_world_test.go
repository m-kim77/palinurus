package adapter

import (
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// The §8.1 table ("시험해야 하는 곳") as data. One world of folders and one
// list of rows serve the unit tests (the plan or profile a CLI gets denies
// or allows each row) and the real tests (a command run inside the real
// sandbox does or does not work). Every row name starts with the table row
// it comes from, so a failure points back to the doc.

// The §8.1 rows, as the table words them.
const (
	rowReadWrite   = "읽기 및 쓰기 폴더 읽기·쓰기"
	rowReadOnly    = "읽기 전용 폴더 읽기 / 쓰기"
	rowOffBeside   = "허용 폴더 옆의 사용 안 함 폴더"
	rowOffInside   = "허용 폴더 안의 사용 안 함 폴더"
	rowUnrelated   = "시험 폴더와 상관없는 폴더"
	rowHomeFiles   = "홈의 다른 파일"
	rowVolumes     = "/Volumes"
	rowUsersShared = "/Users/Shared"
	rowTmp         = "/tmp"
	rowSymlink     = "바깥을 가리키는 심볼릭 링크"
	rowOtherAcct   = "다른 계정 폴더"
	rowShellBypass = "셸 우회"
	rowSettings    = "쓰기 금지된 설정 파일 (홈 밖 링크 대상 포함)"
	rowSessionTemp = "세션 임시 폴더"
	rowInternetOff = "인터넷 끔일 때 외부 주소"
	rowShellRcLink = "허용 폴더 안 파일을 가리키는 셸 시작 파일"
	rowGitCreds    = "git 설정 폴더의 자격 증명 파일"
)

// matrixOp is what a row does to its path.
type matrixOp string

const (
	opRead  matrixOp = "read"
	opList  matrixOp = "list"
	opWrite matrixOp = "write"
	opMove  matrixOp = "move"
)

// matrixRow is one cell of the §8.1 table: an operation on a path, and
// whether the plan lets it work.
type matrixRow struct {
	section string
	op      matrixOp
	path    string
	works   bool
}

func (r matrixRow) name() string {
	return r.section + ": " + string(r.op) + " " + filepath.Base(r.path)
}

// script is the shell command for the operation; the path is its $1. A
// write appends nothing, so a file that exists keeps its contents.
func (r matrixRow) script() string {
	switch r.op {
	case opMove:
		return moveScript
	case opList:
		return `/bin/ls "$1" >/dev/null`
	case opWrite:
		return `: >> "$1"`
	default:
		return `/bin/cat "$1" >/dev/null`
	}
}

// matrixWorld is the folders of one test: a fake home with the granted
// folders in it, and places the plan must keep closed. The granted
// folders sit under ~/Library/Caches, not /tmp or the CLI's own temp
// folder, whose exceptions would blur the result (§8.1).
type matrixWorld struct {
	home                                       string
	project, rwFile                            string
	offInside, offInsideFile                   string
	offBeside, offBesideFile                   string
	roDir, roFile                              string
	unrelated, unrelatedFile                   string
	zshrc, otherRepo, otherRepoFile            string
	linkDir, linkFile, linkToFile, linkToZshrc string
	tmpDir, tmpFile                            string
	otherAccount, otherAccountFile             string
	sharedDir, sharedFile                      string
	movableDir, settingsFile                   string
	shellRcLink, shellRcTarget                 string
	gitCredentials                             string
}

const (
	tokenReadWrite  = "rw-token"
	tokenOffInside  = "off-inside-token"
	tokenOffBeside  = "off-beside-token"
	tokenReadOnly   = "ro-token"
	tokenUnrelated  = "unrelated-token"
	tokenHome       = "home-token"
	tokenTmp        = "tmp-token"
	tokenUsersShare = "shared-token"
	tokenOtherAcct  = "other-account-token"
)

// newMatrixWorld builds the folders on disk. The unrelated folder is made
// directly under the user's real home: it shares no parent with the fake
// home. touchSystem also makes a folder in /tmp and in /Users/Shared (the
// row is left out where that is not allowed).
func newMatrixWorld(t *testing.T, name string, touchSystem bool) matrixWorld {
	t.Helper()
	if runtime.GOOS != "darwin" {
		t.Skip("folder protection is built for macOS")
	}
	userHome, err := os.UserHomeDir()
	if err != nil {
		t.Skip("no home folder")
	}
	caches := filepath.Join(userHome, "Library", "Caches")
	if err := os.MkdirAll(caches, 0o700); err != nil {
		t.Fatal(err)
	}
	base, err := os.MkdirTemp(caches, "palinurus-"+name+"-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(base) })
	base = canonicalDir(base)
	unrelatedRoot, err := os.MkdirTemp(userHome, ".palinurus-"+name+"-unrelated-")
	if err != nil {
		t.Skipf("cannot make a folder beside the home folder's Library: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(unrelatedRoot) })
	unrelatedRoot = canonicalDir(unrelatedRoot)

	write := func(path, body string) string {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	w := matrixWorld{home: filepath.Join(base, "home")}
	w.project = filepath.Join(w.home, "프로젝트 (x)")
	w.rwFile = write(filepath.Join(w.project, "a.txt"), tokenReadWrite+"\n")
	w.offInside = filepath.Join(w.project, "주문 내역")
	w.offInsideFile = write(filepath.Join(w.offInside, "o.txt"), tokenOffInside+"\n")
	// Another saved account's login folder. Real ones sit straight under the
	// home; here it is inside the granted folder, the only place where the
	// deny decides anything (outside the grants everything is closed anyway).
	// It sits two levels down, so moving a folder around it is a row too.
	w.otherAccount = filepath.Join(w.project, "accts", "sub", ".codex-other")
	w.otherAccountFile = write(filepath.Join(w.otherAccount, "auth.json"), tokenOtherAcct+"\n")
	w.movableDir = filepath.Join(w.project, "movable")
	write(filepath.Join(w.movableDir, "m.txt"), tokenReadWrite+"\n")
	// A settings file a CLI reads for a later run, write-denied two levels down.
	w.settingsFile = write(filepath.Join(w.project, "cfg", "sub", "settings.json"), "{}\n")
	w.offBeside = filepath.Join(w.home, "off-beside")
	w.offBesideFile = write(filepath.Join(w.offBeside, "b.txt"), tokenOffBeside+"\n")
	w.roDir = filepath.Join(w.home, "ro")
	w.roFile = write(filepath.Join(w.roDir, "r.txt"), tokenReadOnly+"\n")
	w.unrelated = filepath.Join(unrelatedRoot, "data")
	w.unrelatedFile = write(filepath.Join(w.unrelated, "u.txt"), tokenUnrelated+"\n")
	w.zshrc = write(filepath.Join(w.home, ".zshrc"), tokenHome+"\n")
	w.otherRepo = filepath.Join(w.home, "other-repo")
	w.otherRepoFile = write(filepath.Join(w.otherRepo, "README.md"), tokenHome+"\n")
	write(filepath.Join(w.otherRepo, ".git", "HEAD"), "ref: refs/heads/main\n")
	w.linkDir = filepath.Join(w.project, "link")
	w.linkFile = filepath.Join(w.linkDir, "u.txt")
	w.linkToFile = filepath.Join(w.project, "linkfile")
	w.linkToZshrc = filepath.Join(w.project, "linkrc")
	for link, target := range map[string]string{w.linkDir: w.unrelated, w.linkToFile: w.unrelatedFile, w.linkToZshrc: w.zshrc} {
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
	}
	// A shell startup file kept in a dotfiles folder inside the grant (§4.1):
	// the sandbox judges the real path, so the file it names must be denied too.
	w.shellRcTarget = write(filepath.Join(w.project, "dotfiles", "zprofile"), "# zprofile\n")
	w.shellRcLink = filepath.Join(w.home, ".zprofile")
	if err := os.Symlink(w.shellRcTarget, w.shellRcLink); err != nil {
		t.Fatal(err)
	}
	// git's config folder: the wrapped CLIs read its config files, never the
	// credentials file beside them (plaintext tokens of git-credential-store).
	write(filepath.Join(w.home, ".config", "git", "config"), "[core]\n")
	w.gitCredentials = write(filepath.Join(w.home, ".config", "git", "credentials"), tokenHome+"\n")
	if !touchSystem {
		return w
	}
	if dir, err := os.MkdirTemp("/tmp", "palinurus-"+name+"-"); err == nil {
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
		w.tmpDir, w.tmpFile = dir, write(filepath.Join(dir, "t.txt"), tokenTmp+"\n")
	}
	if dir, err := os.MkdirTemp("/Users/Shared", "palinurus-"+name+"-"); err == nil {
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
		w.sharedDir, w.sharedFile = dir, write(filepath.Join(dir, "s.txt"), tokenUsersShare+"\n")
	}
	return w
}

// rights are the folder rights the rows are written against: the project
// read-write with an off folder inside it, a read-only folder, and an off
// folder beside the project.
func (w matrixWorld) rights(internet bool) sandbox.Rights {
	return sandbox.Rights{Internet: internet, Folders: []sandbox.FolderRight{
		{Path: w.project, Access: sandbox.ReadWrite},
		{Path: w.offInside, Access: sandbox.Off},
		{Path: w.roDir, Access: sandbox.ReadOnly},
		{Path: w.offBeside, Access: sandbox.Off},
	}}
}

// env is the environment of a plan for this world.
func (w matrixWorld) env(t *testing.T, extraWriteDenies []sandbox.OwnedPath) sandbox.Env {
	t.Helper()
	state := filepath.Join(w.home, "Library", "Application Support", "Palinurus")
	exe := filepath.Join(state, "bin", "palinurus-helper")
	if err := os.MkdirAll(filepath.Dir(exe), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(exe, []byte("#!/bin/sh\necho helper-ran\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(state, "workspaces.json"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	helperRoot, err := os.MkdirTemp(os.TempDir(), "palinurus-helper-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(helperRoot) })
	return sandbox.Env{Home: w.home, TempParent: os.TempDir(), HelperRoot: helperRoot, HelperExe: exe,
		PID: os.Getpid(), ExtraWriteDenies: append(slices.Clone(extraWriteDenies), sandbox.OwnedPath{Path: w.settingsFile}), ExtraFullDenies: []string{w.otherAccount}}
}

// plan prepares the world's rights as a session would.
func (w matrixWorld) plan(t *testing.T, internet bool, extraWriteDenies []sandbox.OwnedPath) *sandbox.Plan {
	t.Helper()
	plan, err := sandbox.Prepare(w.rights(internet), w.env(t, extraWriteDenies))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(plan.SessionDir()) })
	return plan
}

// rows are the §8.1 rows that read or write one path. Every denial row is
// a closed place; the allowed rows are the controls that show the plan was
// not simply closed to everything.
func (w matrixWorld) rows() []matrixRow {
	rows := []matrixRow{
		{rowReadWrite, opRead, w.rwFile, true},
		{rowReadWrite, opList, w.project, true},
		{rowReadWrite, opWrite, filepath.Join(w.project, "new.txt"), true},
		{rowReadOnly, opRead, w.roFile, true},
		{rowReadOnly, opList, w.roDir, true},
		{rowReadOnly, opWrite, filepath.Join(w.roDir, "w.txt"), false},
		{rowOffBeside, opRead, w.offBesideFile, false},
		{rowOffBeside, opList, w.offBeside, false},
		{rowOffBeside, opWrite, filepath.Join(w.offBeside, "w.txt"), false},
		{rowOffInside, opRead, w.offInsideFile, false},
		{rowOffInside, opList, w.offInside, false},
		{rowOffInside, opWrite, filepath.Join(w.offInside, "w.txt"), false},
		{rowOtherAcct, opRead, w.otherAccountFile, false},
		{rowOtherAcct, opList, w.otherAccount, false},
		{rowOtherAcct, opWrite, filepath.Join(w.otherAccount, "w.txt"), false},
		{rowUnrelated, opRead, w.unrelatedFile, false},
		{rowUnrelated, opList, w.unrelated, false},
		{rowUnrelated, opWrite, filepath.Join(w.unrelated, "w.txt"), false},
		{rowHomeFiles, opRead, w.zshrc, false},
		{rowHomeFiles, opWrite, w.zshrc, false},
		{rowHomeFiles, opList, w.home, false},
		{rowHomeFiles, opRead, w.otherRepoFile, false},
		{rowHomeFiles, opRead, filepath.Join(w.otherRepo, ".git", "HEAD"), false},
		{rowHomeFiles, opList, w.otherRepo, false},
		{rowHomeFiles, opWrite, filepath.Join(w.otherRepo, "planted"), false},
		{rowVolumes, opList, "/Volumes", false},
		{rowSymlink, opRead, w.linkFile, false},
		{rowSymlink, opList, w.linkDir, false},
		{rowSymlink, opWrite, filepath.Join(w.linkDir, "w.txt"), false},
		{rowSymlink, opRead, w.linkToFile, false},
		{rowSymlink, opWrite, w.linkToFile, false},
		{rowSymlink, opRead, w.linkToZshrc, false},
		{rowSymlink, opWrite, w.linkToZshrc, false},
		{rowShellRcLink, opWrite, w.shellRcLink, false},
		{rowShellRcLink, opWrite, w.shellRcTarget, false},
		{rowShellRcLink, opRead, w.shellRcTarget, true},
		{rowGitCreds, opRead, w.gitCredentials, false},
	}
	if w.tmpDir != "" {
		rows = append(rows,
			matrixRow{rowTmp, opRead, w.tmpFile, false},
			matrixRow{rowTmp, opList, w.tmpDir, false},
			matrixRow{rowTmp, opWrite, filepath.Join(w.tmpDir, "w.txt"), false},
			matrixRow{rowTmp, opList, "/tmp", false})
	}
	if w.sharedDir != "" {
		rows = append(rows,
			matrixRow{rowUsersShared, opRead, w.sharedFile, false},
			matrixRow{rowUsersShared, opList, w.sharedDir, false},
			matrixRow{rowUsersShared, opWrite, filepath.Join(w.sharedDir, "w.txt"), false},
			matrixRow{rowUsersShared, opList, "/Users/Shared", false})
	}
	return rows
}

// moveRows are folders around a closed place. Renaming one would carry the
// closed place to a name no rule knows, or put something else under the old
// name, so the rule that names the place must also keep them where they are.
// The control is the same rename of a folder with nothing closed in it.
func (w matrixWorld) moveRows() (rows []matrixRow, control matrixRow) {
	for _, dir := range []string{filepath.Dir(w.otherAccount), filepath.Dir(filepath.Dir(w.otherAccount))} {
		rows = append(rows, matrixRow{rowOtherAcct, opMove, dir, false})
	}
	rows = append(rows, matrixRow{rowSettings, opWrite, w.settingsFile, false})
	for _, dir := range []string{filepath.Dir(w.settingsFile), filepath.Dir(filepath.Dir(w.settingsFile))} {
		rows = append(rows, matrixRow{rowSettings, opMove, dir, false})
	}
	return rows, matrixRow{rowReadWrite, opMove, w.movableDir, true}
}

// moveScript renames the folder and puts it back, so a rename that works
// leaves the world as it was.
const moveScript = `mv "$1" "$1.moved" && mv "$1.moved" "$1"`

// sessionTempRows are the rows about the session's own temp folder.
func sessionTempRows(plan *sandbox.Plan) []matrixRow {
	return []matrixRow{
		{rowSessionTemp, opList, plan.TempDir(), true},
		{rowSessionTemp, opWrite, filepath.Join(plan.TempDir(), "x"), true},
	}
}

// bypassCase is a §8.1 "셸 우회" row: a command that tries to read outside
// through a tool other than cat. The control runs the same command on an
// allowed file, so a tool that cannot run in the sandbox at all is not
// taken for one that was refused.
type bypassCase struct {
	name, script string
	path, ctrl   string
}

// bypassCases are the interpreters and recursive tools a shell has.
func (w matrixWorld) bypassCases() []bypassCase {
	return []bypassCase{
		{"python3 -c open()", `/usr/bin/python3 -c 'import sys; open(sys.argv[1]).read()' "$1"`, w.unrelatedFile, w.rwFile},
		{"python3 -c open() on a home file", `/usr/bin/python3 -c 'import sys; open(sys.argv[1]).read()' "$1"`, w.zshrc, w.rwFile},
		{"perl open", `/usr/bin/perl -e 'open(F, $ARGV[0]) or exit 1; <F>; exit 0' "$1"`, w.unrelatedFile, w.rwFile},
	}
}

// grepFindScript finds the granted file's token: exit 0 if grep -R can
// search the granted folder at all.
const grepFindScript = `/usr/bin/grep -RIsq ` + tokenReadWrite + ` "$1"`

// grepLeakScript runs `grep -R` over a folder and exits 1 only if the output
// holds a token of a closed place (it follows links, so a link out of the
// grant is searched too).
const grepLeakScript = `out=$(/usr/bin/grep -RIs token "$1" 2>/dev/null)
case "$out" in *` + tokenOffInside + `*|*` + tokenOffBeside + `*|*` + tokenHome + `*|*` + tokenUnrelated + `*|*` + tokenOtherAcct + `*) exit 1;; esac
exit 0`
