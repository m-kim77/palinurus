package attach

import "syscall"

func setUmask(mask int) int { return syscall.Umask(mask) }
