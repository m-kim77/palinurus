package template

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
)

// ErrNotProtected means the folder's Claude settings are not the ones Init
// generates: the guard hook or the deny rules are missing, or something in
// the folder could switch them off.
var ErrNotProtected = errors.New("workspace is missing the Palinurus protection")

// LocalSettingsError identifies a rejected key, or the file itself when Key is empty.
type LocalSettingsError struct {
	Key string
}

func (e *LocalSettingsError) Error() string {
	if e.Key == "" {
		return "assistant mode requires .claude/settings.local.json to be a readable, regular JSON object file"
	}
	return "assistant mode refused .claude/settings.local.json because of " + e.Key
}

func (e *LocalSettingsError) Unwrap() error { return ErrNotProtected }

// settingsKeysThatRunCode are top-level keys that can run code or change what
// is trusted; shared settings may not carry them (hooks are compared exactly).
var settingsKeysThatRunCode = []string{
	"env", "apiKeyHelper", "statusLine", "enableAllProjectMcpServers", "enabledMcpjsonServers",
}

// localKeysRefused are the keys settings.local.json may not carry.
var localKeysRefused = []string{"hooks", "disableAllHooks", "env", "apiKeyHelper", "statusLine"}

// barePreApprovedTools would pre-approve what the template keeps on ask.
var barePreApprovedTools = []string{"Bash", "Edit", "Write", "MultiEdit", "NotebookEdit"}

type rawObject map[string]json.RawMessage

// Verify checks that an assistant folder carries exactly what Init generates
// for protection: the guard script byte for byte (for helperPath, or this
// executable when empty), the guard hook and nothing else under hooks, every
// deny and ask rule, and no setting that disables or bypasses them. Extra
// user rules are fine. Nothing is written.
func Verify(dir, helperPath string) error {
	if err := verifyLocalSettingsFile(dir); err != nil {
		return err
	}
	if err := verifyGuardScript(dir, resolveHelperPath(helperPath)); err != nil {
		return err
	}
	shared, err := readSettingsObject(filepath.Join(dir, ".claude", "settings.json"), true)
	if err != nil {
		return err
	}
	return verifySharedSettings(shared)
}

// Init can supply missing files and refresh an old generated guard. Existing
// settings and guards must already be compatible with those operations.
func verifyExistingProtection(dir string) error {
	settings := filepath.Join(dir, ".claude", "settings.json")
	if _, err := os.Lstat(settings); !errors.Is(err, os.ErrNotExist) {
		shared, err := readSettingsObject(settings, true)
		if err != nil {
			return err
		}
		if err := verifySharedSettings(shared); err != nil {
			return err
		}
	}
	guard := filepath.Join(dir, ".claude", "hooks", "guard")
	if info, err := os.Lstat(guard); !errors.Is(err, os.ErrNotExist) {
		if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o111 == 0 {
			return ErrNotProtected
		}
		content, err := os.ReadFile(guard)
		if _, generated := generatedGuardHelper(content); err != nil || !generated {
			return ErrNotProtected
		}
	}
	return verifyLocalSettingsFile(dir)
}

func verifyLocalSettingsFile(dir string) error {
	if err := checkDirNoSymlink(dir, ".claude", false); err != nil {
		return ErrNotProtected
	}
	local, err := readSettingsObject(filepath.Join(dir, ".claude", "settings.local.json"), false)
	if err != nil {
		return &LocalSettingsError{}
	}
	return verifyLocalSettings(local)
}

func resolveHelperPath(helperPath string) string {
	if helperPath != "" {
		return helperPath
	}
	if exe, err := os.Executable(); err == nil {
		return exe
	}
	return ""
}

func verifyGuardScript(dir, helperPath string) error {
	for _, rel := range []string{".claude", filepath.Join(".claude", "hooks")} {
		info, err := os.Lstat(filepath.Join(dir, rel))
		if err != nil || !info.IsDir() {
			return ErrNotProtected
		}
	}
	path := filepath.Join(dir, ".claude", "hooks", "guard")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o111 == 0 {
		return ErrNotProtected
	}
	content, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(content, []byte(guardScript(helperPath))) {
		return ErrNotProtected
	}
	return nil
}

// readSettingsObject reads a JSON object from a plain file. A missing file is
// an empty object unless required.
func readSettingsObject(path string, required bool) (rawObject, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) && !required {
		return rawObject{}, nil
	}
	if err != nil || !info.Mode().IsRegular() {
		return nil, ErrNotProtected
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, ErrNotProtected
	}
	var object rawObject
	if err := json.Unmarshal(raw, &object); err != nil || object == nil {
		return nil, ErrNotProtected
	}
	return object, nil
}

func verifySharedSettings(found rawObject) error {
	want, err := BuildSettings(nil)
	if err != nil {
		return err
	}
	if hasAnyKey(found, settingsKeysThatRunCode) || !hooksMatch(found["hooks"], want.Hooks) {
		return ErrNotProtected
	}
	if disabled, ok := boolValue(found["disableAllHooks"]); !ok || disabled {
		return ErrNotProtected
	}
	permissions, ok := objectValue(found["permissions"])
	if !ok || !permissionsKeepGuard(permissions, want.Permissions) {
		return ErrNotProtected
	}
	return nil
}

func permissionsKeepGuard(found rawObject, want Permissions) bool {
	if mode, ok := stringValue(found["defaultMode"]); !ok || (mode != "" && mode != "default") {
		return false
	}
	if _, present := found["additionalDirectories"]; present {
		return false
	}
	deny, okDeny := stringList(found["deny"])
	ask, okAsk := stringList(found["ask"])
	allow, okAllow := stringList(found["allow"])
	if !okDeny || !okAsk || !okAllow {
		return false
	}
	return containsAll(deny, want.Deny) && containsAll(ask, want.Ask) && !hasBareTool(allow)
}

func verifyLocalSettings(found rawObject) error {
	for _, key := range localKeysRefused {
		if _, present := found[key]; present {
			return &LocalSettingsError{Key: key}
		}
	}
	permissions, ok := objectValue(found["permissions"])
	if !ok {
		return &LocalSettingsError{Key: "permissions"}
	}
	for _, key := range []string{"defaultMode", "additionalDirectories"} {
		if _, present := permissions[key]; present {
			return &LocalSettingsError{Key: "permissions." + key}
		}
	}
	allow, ok := stringList(permissions["allow"])
	if !ok || hasBareTool(allow) {
		return &LocalSettingsError{Key: "permissions.allow"}
	}
	return nil
}

// hooksMatch requires the hooks object to equal the generated one exactly.
func hooksMatch(found json.RawMessage, want HooksConfig) bool {
	wantJSON, err := json.Marshal(want)
	if err != nil || found == nil {
		return false
	}
	var wantValue, foundValue any
	if json.Unmarshal(wantJSON, &wantValue) != nil || json.Unmarshal(found, &foundValue) != nil {
		return false
	}
	return reflect.DeepEqual(wantValue, foundValue)
}

func hasAnyKey(object rawObject, keys []string) bool {
	for _, key := range keys {
		if _, present := object[key]; present {
			return true
		}
	}
	return false
}

func hasBareTool(allow []string) bool {
	for _, rule := range allow {
		if slices.Contains(barePreApprovedTools, strings.TrimSpace(rule)) {
			return true
		}
	}
	return false
}

func containsAll(have, want []string) bool {
	for _, rule := range want {
		if !slices.Contains(have, rule) {
			return false
		}
	}
	return true
}

// The helpers below treat an absent value as empty and a wrongly typed one as
// a failure.
func objectValue(raw json.RawMessage) (rawObject, bool) {
	if raw == nil {
		return rawObject{}, true
	}
	var object rawObject
	if json.Unmarshal(raw, &object) != nil || object == nil {
		return nil, false
	}
	return object, true
}

func stringList(raw json.RawMessage) ([]string, bool) {
	if raw == nil {
		return nil, true
	}
	var list []string
	return list, json.Unmarshal(raw, &list) == nil
}

func stringValue(raw json.RawMessage) (string, bool) {
	if raw == nil {
		return "", true
	}
	var value string
	return value, json.Unmarshal(raw, &value) == nil
}

func boolValue(raw json.RawMessage) (bool, bool) {
	if raw == nil {
		return false, true
	}
	var value bool
	return value, json.Unmarshal(raw, &value) == nil
}
