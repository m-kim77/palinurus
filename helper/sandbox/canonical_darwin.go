package sandbox

import (
	"bytes"
	"errors"
	"io"
	"os"
	"unsafe"

	"golang.org/x/sys/unix"
)

var errNotDirectory = errors.New("not a directory")

// openCanonical opens path as a directory and asks the kernel for the path of
// the open handle (F_GETPATH). That path carries the stored case and Unicode
// form, resolves symlinks and firmlinks (/System/Volumes/Data/Users -> /Users)
// and /var -> /private/var. With needRead the folder is also listed through
// the same handle, so the check and the path cannot refer to different folders.
func openCanonical(path string, needRead bool) (string, error) {
	fd, err := openDir(path)
	if err != nil {
		return "", err
	}
	dir := os.NewFile(uintptr(fd), path)
	defer dir.Close()
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return "", err
	}
	if st.Mode&unix.S_IFMT != unix.S_IFDIR {
		return "", errNotDirectory
	}
	canonical, err := handlePath(fd)
	if err != nil {
		return "", err
	}
	if needRead {
		if _, err := dir.Readdirnames(1); err != nil && !errors.Is(err, io.EOF) {
			return "", err
		}
	}
	return canonical, nil
}

// openDir retries an open interrupted by a signal.
func openDir(path string) (int, error) {
	for {
		fd, err := unix.Open(path, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
		if !errors.Is(err, unix.EINTR) {
			return fd, err
		}
	}
}

func handlePath(fd int) (string, error) {
	buf := make([]byte, unix.PathMax)
	_, _, errno := unix.Syscall(unix.SYS_FCNTL, uintptr(fd), unix.F_GETPATH, uintptr(unsafe.Pointer(&buf[0])))
	if errno != 0 {
		return "", errno
	}
	end := bytes.IndexByte(buf, 0)
	if end <= 0 {
		return "", errors.New("F_GETPATH returned no path")
	}
	return string(buf[:end]), nil
}
