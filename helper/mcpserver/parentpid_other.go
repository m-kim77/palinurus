//go:build !darwin

package mcpserver

import (
	"os/exec"
	"strconv"
	"strings"
)

func lookupParentPID(pid int) (int, error) {
	out, err := exec.Command("/bin/ps", "-o", "ppid=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return 0, err
	}
	return strconv.Atoi(strings.TrimSpace(string(out)))
}
