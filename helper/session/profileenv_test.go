package session

import "testing"

const printProfileScript = "stty -echo; printf 'env:%s|%s|%s|%s\\n' \"$CODEX_HOME\" \"$HOME\" \"$PALINURUS_X\" \"$TMPDIR\"; while IFS= read -r line; do :; done"

// profileShell has its own CODEX_HOME and HOME, as a sandboxed adapter does.
type profileShell struct{ shellAdapter }

func (profileShell) Start(*Session) (LaunchSpec, error) {
	return LaunchSpec{Path: "/bin/sh", Args: []string{"-c", printProfileScript}, Env: []string{"HOME=/adapter/home"}}, nil
}

func TestProfileEnvReachesTheCLIButNeverBeatsTheAdaptersOwn(t *testing.T) {
	manager := &AgentManager{}
	log := newEventLog(t, manager)
	active, err := manager.Start(StartRequest{
		Dir: t.TempDir(),
		ProfileEnv: map[string]string{
			"CODEX_HOME": "/account/codex", "HOME": "/account/home", "PALINURUS_X": "leaked",
		},
	}, profileShell{})
	if err != nil {
		t.Fatal(err)
	}
	// CODEX_HOME comes from the account; HOME is the adapter's; PALINURUS_* is dropped.
	log.waitOutput(active.ID, "env:/account/codex|/adapter/home||")
	active.Stop()
}
