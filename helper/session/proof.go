package session

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// proofSecretBytes is the size of a session's MCP proof secret.
const proofSecretBytes = 32

// newProofSecret makes a session's secret: 32 random bytes, hex.
func newProofSecret() (string, error) {
	raw := make([]byte, proofSecretBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw), nil
}

// proofRoot is the session's private pal-s-<pid>-* folder: the plan's for a
// protected session, else the one made for it. Empty when it has none.
func (r StartRequest) proofRoot() string {
	if dir := r.Plan.SessionDir(); dir != "" {
		return dir
	}
	return r.EnvRoot
}

// proofDir is the MCP folder (0700) the secret file goes in.
func (r StartRequest) proofDir() string {
	if dir := r.Plan.MCPDir(); dir != "" {
		return dir
	}
	if r.EnvRoot != "" {
		return filepath.Join(r.EnvRoot, sandbox.SessionMCPName)
	}
	return ""
}

// writeProofSecret puts the secret in the session's private MCP folder (0600,
// new file). A session with no such folder (a temp folder inside the shared
// /tmp) gets none: its MCP server then cannot prove its session, and the panel
// counts its claims as none. The secret goes nowhere else on this side.
func writeProofSecret(r StartRequest, secret string) error {
	dir := r.proofDir()
	if dir == "" {
		return nil
	}
	path := filepath.Join(dir, sandbox.SessionSecretFile)
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, werr := file.WriteString(secret)
	return errors.Join(werr, file.Close())
}

// ProofSecret is the session's MCP proof secret, for the panel that started it
// (in `started`, and in `hello` to a panel that opens later). Never log it.
func (s *Session) ProofSecret() string { return s.secret }
