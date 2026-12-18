package mcpserver

import "golang.org/x/sys/unix"

// lookupParentPID asks the kernel directly. /bin/ps is setuid, and a
// process under sandbox-exec (a wrapped CLI's MCP server) cannot run it.
func lookupParentPID(pid int) (int, error) {
	info, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil {
		return 0, err
	}
	return int(info.Eproc.Ppid), nil
}
