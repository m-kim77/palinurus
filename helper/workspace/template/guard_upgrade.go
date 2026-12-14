package template

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

const (
	guardScriptPrefix = "#!/bin/sh\nset -eu\nfor bin in "
	guardScriptJoint  = " \"$HOME/Library/Application Support/Palinurus/bin/palinurus-helper\"; do\n"
)

// generatedGuardHelper reports the helper path a script was generated for,
// when the content is byte-identical to a script guardScript produces.
func generatedGuardHelper(content []byte) (string, bool) {
	text := string(content)
	if !strings.HasPrefix(text, guardScriptPrefix) {
		return "", false
	}
	rest := text[len(guardScriptPrefix):]
	end := strings.Index(rest, guardScriptJoint)
	if end < 2 {
		return "", false
	}
	quoted := rest[:end]
	if quoted[0] != '\'' || quoted[len(quoted)-1] != '\'' {
		return "", false
	}
	helper := strings.ReplaceAll(quoted[1:len(quoted)-1], "'\\''", "'")
	if guardScript(helper) != text {
		return "", false
	}
	return helper, true
}

// refreshGeneratedGuard rewrites an existing guard script only when it is a
// Palinurus-generated script for another helper path. Any other file is left
// alone for Verify to judge.
func refreshGeneratedGuard(root, helperPath string) error {
	target := filepath.Join(root, ".claude", "hooks", "guard")
	info, err := os.Lstat(target)
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	existing, err := os.ReadFile(target)
	if err != nil {
		return nil
	}
	current := []byte(guardScript(helperPath))
	if _, generated := generatedGuardHelper(existing); !generated || bytes.Equal(existing, current) {
		return nil
	}
	temp := target + ".tmp"
	if err := os.WriteFile(temp, current, 0o755); err != nil {
		return err
	}
	if err := os.Chmod(temp, 0o755); err != nil {
		_ = os.Remove(temp)
		return err
	}
	if err := os.Rename(temp, target); err != nil {
		_ = os.Remove(temp)
		return errors.New("could not refresh the guard script")
	}
	return nil
}
