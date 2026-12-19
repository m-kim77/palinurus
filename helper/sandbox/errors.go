package sandbox

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unicode"
	"unicode/utf8"
)

// ErrorKind names why a folder right was refused.
type ErrorKind string

const (
	ErrTooManyFolders ErrorKind = "too_many_folders"
	ErrUnknownAccess  ErrorKind = "unknown_access"
	ErrBadPath        ErrorKind = "bad_path"
	ErrRelativePath   ErrorKind = "relative_path"
	ErrNotFound       ErrorKind = "not_found"
	ErrNotDirectory   ErrorKind = "not_directory"
	ErrMoved          ErrorKind = "moved_folder"
	ErrUnreadable     ErrorKind = "unreadable"
	ErrRootFolder     ErrorKind = "root_folder"
	ErrTempFolder     ErrorKind = "temp_folder"
	ErrNameTooLong    ErrorKind = "name_too_long"
	ErrSymlinkLoop    ErrorKind = "symlink_loop"
	ErrIO             ErrorKind = "io_error"
	ErrOpenFailed     ErrorKind = "open_failed"
	ErrProtected      ErrorKind = "protected_folder"
	ErrWriteProtected ErrorKind = "write_protected_folder"
	ErrSetup          ErrorKind = "setup"
)

// RightsError is a refused right. Error() is for logs and never holds the
// path; UserMessage() is Korean for the panel and names only the folder.
type RightsError struct {
	Kind ErrorKind
	Path string
	Err  error
}

func (e *RightsError) Error() string {
	cause := e.Err
	var pathErr *fs.PathError
	if errors.As(cause, &pathErr) {
		cause = pathErr.Err
	}
	if cause != nil {
		return "folder rights: " + string(e.Kind) + ": " + cause.Error()
	}
	return "folder rights: " + string(e.Kind)
}

func (e *RightsError) Unwrap() error { return e.Err }

// UserMessage is the reason shown in the panel's protection status.
func (e *RightsError) UserMessage() string {
	name := e.folderName()
	switch e.Kind {
	case ErrTooManyFolders:
		return "고른 폴더가 너무 많습니다. 폴더는 64개까지 고를 수 있습니다."
	case ErrUnknownAccess:
		return name + " 폴더의 권한 값을 알 수 없습니다."
	case ErrBadPath, ErrRelativePath:
		return name + " 폴더의 경로가 올바르지 않습니다."
	case ErrNotFound:
		return name + " 폴더가 옮겨졌거나 지워졌습니다. 다시 골라 주세요."
	case ErrNotDirectory:
		return name + "은(는) 폴더가 아닙니다."
	case ErrMoved:
		return name + " 폴더가 다른 곳을 가리키도록 바뀌었습니다. 다시 골라 주세요."
	case ErrUnreadable:
		return name + " 폴더를 읽을 수 없습니다. 폴더 권한을 확인해 주세요."
	case ErrRootFolder:
		return "파일 시스템 맨 위 폴더(/)는 고를 수 없습니다."
	case ErrTempFolder:
		return "세션 임시 폴더를 만들지 못했습니다."
	case ErrNameTooLong:
		return name + " 폴더의 경로나 이름이 너무 깁니다."
	case ErrSymlinkLoop:
		return name + " 폴더의 바로가기(심볼릭 링크)가 서로를 가리키고 있어 열 수 없습니다."
	case ErrIO:
		return name + " 폴더를 읽는 중 디스크 오류가 났습니다. 디스크나 네트워크 연결을 확인해 주세요."
	case ErrOpenFailed:
		return name + " 폴더를 열 수 없습니다."
	case ErrProtected:
		return name + " 폴더는 Palinurus가 쓰는 곳이라 CLI에 열어 줄 수 없습니다."
	case ErrWriteProtected:
		return name + " 폴더에는 셸 설정, CLI 설정이나 CLI 실행 파일이 있어 CLI에 쓰기를 열어 줄 수 없습니다. 읽기 전용으로 골라 주세요."
	case ErrSetup:
		return "폴더 보호를 준비하지 못했습니다."
	}
	return "폴더 권한을 확인하지 못했습니다."
}

// folderName shows only the last part of the path, never the full path.
func (e *RightsError) folderName() string {
	base := filepath.Base(e.Path)
	if e.Path == "" || base == "." || base == string(filepath.Separator) || len(base) > 255 ||
		!utf8.ValidString(base) || strings.IndexFunc(base, unicode.IsControl) >= 0 {
		return "‘이름 없음’"
	}
	return "‘" + base + "’"
}

// pathError maps an error from opening a folder to a precise kind.
func pathError(path string, err error) error {
	kind := ErrOpenFailed
	switch {
	case errors.Is(err, errNotDirectory):
		kind = ErrNotDirectory
	case errors.Is(err, syscall.ENOTDIR):
		kind = notDirOrMissing(path)
	case errors.Is(err, syscall.ENOENT):
		kind = ErrNotFound
	case errors.Is(err, syscall.ENAMETOOLONG):
		kind = ErrNameTooLong
	case errors.Is(err, syscall.ELOOP):
		kind = ErrSymlinkLoop
	case errors.Is(err, syscall.EIO):
		kind = ErrIO
	case errors.Is(err, fs.ErrPermission):
		kind = ErrUnreadable
	}
	return &RightsError{Kind: kind, Path: path, Err: err}
}

// notDirOrMissing tells "the path is a file" (O_DIRECTORY on a file) from
// "a parent in the path is a file", which means the folder is gone.
func notDirOrMissing(path string) ErrorKind {
	if info, err := os.Stat(path); err == nil && !info.IsDir() {
		return ErrNotDirectory
	}
	return ErrNotFound
}

// UserMessage returns the Korean reason for any error from this package.
func UserMessage(err error) string {
	var rights *RightsError
	if errors.As(err, &rights) {
		return rights.UserMessage()
	}
	return "폴더 권한을 확인하지 못했습니다."
}
