package adapter

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

const (
	// agyHomeName is the folder in the session's TMPDIR that is agy's HOME
	// for the session. It is inside the session folder, so it is removed
	// with it when the session ends (§4.3).
	agyHomeName = "agy-home"

	agyStateRel = ".gemini/antigravity-cli"
	// agyTokenName is the login file agy keeps in its state folder when
	// AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set.
	agyTokenName = "antigravity-oauth-token"

	// agyKeychainService and agyKeychainAccount name the Keychain item agy
	// keeps the login in otherwise (the same JSON as the file, with the
	// go-keyring prefix and base64).
	agyKeychainService = "gemini"
	agyKeychainAccount = "antigravity"
	agyKeyringPrefix   = "go-keyring-base64:"

	// agyMaxStateFile bounds the settings and login files that are read.
	agyMaxStateFile = 64 << 10
)

// agySecurityPath is macOS's keychain tool; a var so tests can fake it.
var agySecurityPath = "/usr/bin/security"

// agyKeychainTimeout bounds reading the login from the Keychain.
var agyKeychainTimeout = 10 * time.Second

// agyStateFiles are small state files copied into the fresh home so a
// protected session does not start with first-run screens.
var agyStateFiles = []string{"cache/onboarding.json", "cache/nux_state.json"}

// agySessionHome is agy's HOME for a protected session.
func agySessionHome(plan *sandbox.Plan) string {
	return filepath.Join(plan.TempDir(), agyHomeName)
}

// prepareAgySession makes the session's fresh agy home with its login, the
// first-run state and the Palinurus MCP entry's folder, and writes the
// session's --settings file. login says whether the user's login was
// copied; errAgyNoLogin means none was found.
func (g GenericCLI) prepareAgySession(plan *sandbox.Plan, realHome, workDir string) (login bool, err error) {
	home := agySessionHome(plan)
	state := filepath.Join(home, agyStateRel)
	for _, dir := range []string{filepath.Join(state, "cache"), filepath.Join(home, ".gemini", "config")} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return false, err
		}
	}
	// The login and first-run state come from the account's folder when
	// there is one; realHome stays the user's own for git and what is hidden.
	loginHome := realHome
	if g.AccountHome != "" {
		loginHome = g.AccountHome
	}
	realState := filepath.Join(loginHome, agyStateRel)
	for _, rel := range agyStateFiles {
		raw, err := readSmallFile(filepath.Join(realState, rel))
		if err != nil || !json.Valid(raw) {
			continue
		}
		if err := writePrivateFile(filepath.Join(state, rel), raw); err != nil {
			return false, err
		}
	}
	if err := g.writeAgySettings(plan, realHome, filepath.Join(plan.MCPDir(), agySettingsName)); err != nil {
		return false, err
	}
	token, err := g.readAgyLogin(realState, g.Home == "" && g.AccountHome == "")
	if err != nil {
		return false, err
	}
	if err := writePrivateFile(filepath.Join(state, agyTokenName), token); err != nil {
		return false, err
	}
	return true, nil
}

// readSmallFile reads a regular file of at most agyMaxStateFile bytes.
func readSmallFile(path string) ([]byte, error) { return readSmallFileMax(path, agyMaxStateFile) }

func readSmallFileMax(path string, limit int64) ([]byte, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > limit {
		return nil, errors.New("not a small regular file")
	}
	return os.ReadFile(path)
}

// agyLogin is a login in agy's JSON form: {"token": {..., "expiry": ...}, ...}.
type agyLogin struct {
	Token struct {
		Expiry time.Time `json:"expiry"`
	} `json:"token"`
}

// parseAgyLogin accepts a login only when it is a JSON object with a token
// object; it returns its expiry (zero when absent).
func parseAgyLogin(raw []byte) (time.Time, bool) {
	var probe struct {
		Token json.RawMessage `json:"token"`
	}
	if json.Unmarshal(raw, &probe) != nil || len(probe.Token) == 0 || probe.Token[0] != '{' {
		return time.Time{}, false
	}
	var login agyLogin
	_ = json.Unmarshal(raw, &login)
	return login.Token.Expiry, true
}

// readAgyLogin returns the user's agy login: the file in the real state
// folder when it holds a valid login, else the Keychain item. The Keychain is read only when useKeychain is set (the user's real home,
// never a test home and never an account's own HOME: the Keychain item is
// the user's default login, not that account's). Nothing read is logged, and errors say only where it
// failed.
func (g GenericCLI) readAgyLogin(realState string, useKeychain bool) ([]byte, error) {
	// A valid login file is the one used: the Keychain is not read then.
	if raw, err := readSmallFile(filepath.Join(realState, agyTokenName)); err == nil {
		if _, ok := parseAgyLogin(raw); ok {
			return raw, nil
		}
	}
	if useKeychain {
		raw, err := readAgyKeychainLogin()
		if err != nil {
			log.Printf("agy protection: Keychain login not read: %v", err)
			return nil, errAgyNoLogin
		}
		if _, ok := parseAgyLogin(raw); ok {
			return raw, nil
		}
	}
	return nil, errAgyNoLogin
}

// readAgyKeychainLogin reads agy's login item with the user's own security
// tool, which the item allows; the helper runs it outside the profile.
func readAgyKeychainLogin() ([]byte, error) {
	if !isExecutableFile(agySecurityPath) {
		return nil, errors.New("no security tool")
	}
	ctx, cancel := context.WithTimeout(context.Background(), agyKeychainTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, agySecurityPath, "find-generic-password", "-s", agyKeychainService, "-a", agyKeychainAccount, "-w")
	cmd.WaitDelay = time.Second
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("security: %s", exitText(err))
	}
	text := strings.TrimSpace(string(out))
	if encoded, ok := strings.CutPrefix(text, agyKeyringPrefix); ok {
		raw, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil {
			return nil, errors.New("item is not base64")
		}
		return raw, nil
	}
	return []byte(text), nil
}

// agySettings is the session's --settings JSON (a subset of agy's
// settings.json keys; agy refuses unknown keys). These permissions replace
// the user's rules entirely (§10), so the user's deny rules are not in
// effect and every deny the session needs is listed here.
type agySettings struct {
	ToolPermission        string         `json:"toolPermission"`
	AgentMode             string         `json:"agentMode"`
	EnableTerminalSandbox bool           `json:"enableTerminalSandbox"`
	Model                 string         `json:"model,omitempty"`
	TrustedWorkspaces     []string       `json:"trustedWorkspaces,omitempty"`
	Permissions           agyPermissions `json:"permissions"`
}

type agyPermissions struct {
	Allow []string `json:"allow"`
	Deny  []string `json:"deny"`
}

// agyUserPrefs are the user's own choices that carry into a session: the
// model, and the granted folders the user already trusts.
type agyUserPrefs struct {
	model   string
	trusted []string
}

// readAgyUserPrefs reads the real settings.json (read only, never logged).
func readAgyUserPrefs(realHome string, plan *sandbox.Plan) agyUserPrefs {
	raw, err := readSmallFile(filepath.Join(realHome, agyStateRel, "settings.json"))
	if err != nil {
		return agyUserPrefs{}
	}
	var user struct {
		Model             string   `json:"model"`
		TrustedWorkspaces []string `json:"trustedWorkspaces"`
	}
	if json.Unmarshal(raw, &user) != nil {
		return agyUserPrefs{}
	}
	prefs := agyUserPrefs{}
	if safeSettingText(user.Model) {
		prefs.model = user.Model
	}
	var trusted []string
	for _, entry := range user.TrustedWorkspaces {
		if filepath.IsAbs(entry) {
			if canonical, err := sandbox.CanonicalPath(filepath.Clean(entry)); err == nil {
				trusted = append(trusted, canonical)
			}
		}
	}
	for _, dir := range slices.Concat(plan.ReadWrite(), plan.ReadOnly()) {
		if slices.ContainsFunc(trusted, func(parent string) bool {
			return dir == parent || strings.HasPrefix(dir, strings.TrimSuffix(parent, "/")+"/")
		}) {
			prefs.trusted = append(prefs.trusted, dir)
		}
	}
	return prefs
}

// safeSettingText accepts a short printable one-line setting value.
func safeSettingText(text string) bool {
	return text != "" && len(text) <= 200 && utf8.ValidString(text) && strings.IndexFunc(text, unicode.IsControl) < 0
}

// writeAgySettings writes the session's --settings file (0600) to path.
// realHome is where the user's .gemini is; an account's own folder is read
// for the preferences, and both are hidden.
func (g GenericCLI) writeAgySettings(plan *sandbox.Plan, realHome, path string) error {
	prefsHome := realHome
	if g.AccountHome != "" {
		prefsHome = g.AccountHome
	}
	prefs := readAgyUserPrefs(prefsHome, plan)
	raw, err := marshalAgySettings(agySessionSettings(plan, g.hiddenGemini(realHome), prefs))
	if err != nil {
		return err
	}
	return writePrivateFile(path, raw)
}

func marshalAgySettings(settings agySettings) ([]byte, error) {
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(settings); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// agySessionSettings builds the settings of §5.3 for a wrapped agy: the
// operating system profile is the boundary, so agy's own terminal sandbox is
// off, commands run without asking and the mode is never auto. The rules
// repeat the plan for agy's own file tools, a second layer; a path that
// agy's rule syntax cannot hold is left out and the profile still covers it.
func agySessionSettings(plan *sandbox.Plan, hiddenGemini []string, prefs agyUserPrefs) agySettings {
	rules := &agyRuleSet{}
	rwAndTemp := slices.Concat(plan.ReadWrite(), []string{plan.TempDir()})
	for _, dir := range rwAndTemp {
		rules.allow("write_file", dir)
	}
	for _, dir := range plan.ReadOnly() {
		rules.allow("read_file", dir)
		rules.deny("write_file", dir)
	}
	for _, dir := range slices.Concat(plan.Off(), plan.OffInsideAllowed(), plan.MandatoryDenies()) {
		rules.deny("read_file", dir)
		rules.deny("write_file", dir)
	}
	for _, path := range plan.WriteDenies() {
		rules.deny("write_file", path)
	}
	// The user's real agy files and everything the CLI settings point to.
	for _, gemini := range hiddenGemini {
		rules.deny("read_file", gemini)
		rules.deny("write_file", gemini)
	}
	return agySettings{
		ToolPermission:        agyToolPermission,
		AgentMode:             agyExecutionMode,
		EnableTerminalSandbox: false,
		Model:                 prefs.model,
		TrustedWorkspaces:     prefs.trusted,
		Permissions:           agyPermissions{Allow: rules.allowed, Deny: rules.denied},
	}
}

// agyRuleSet collects rules without repeats, as non-nil lists.
type agyRuleSet struct{ allowed, denied []string }

func (r *agyRuleSet) allow(tool, path string) { r.allowed = addRule(r.allowed, tool, path) }
func (r *agyRuleSet) deny(tool, path string)  { r.denied = addRule(r.denied, tool, path) }

func addRule(rules []string, tool, path string) []string {
	if rules == nil {
		rules = []string{}
	}
	if !agyRulePath(path) {
		return rules
	}
	rule := tool + "(" + path + ")"
	if slices.Contains(rules, rule) {
		return rules
	}
	return append(rules, rule)
}

// agyRulePath reports whether agy's tool(path) rule syntax can hold path:
// absolute, clean, one printable line, and none of the characters that end
// or widen a rule: ( ) * ? [ ] " \.
func agyRulePath(path string) bool {
	return filepath.IsAbs(path) && filepath.Clean(path) == path && safeSettingText(path) && !strings.ContainsAny(path, `()*?[]"\`)
}
