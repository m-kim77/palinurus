package session

import "errors"

// UserError is a start failure whose Message is safe to show in the
// extension: it never contains tokens, environment values or absolute paths.
type UserError struct {
	Code    string
	Message string
}

func (e *UserError) Error() string { return e.Message }

// NewUserError returns an error that carries a safe, user-readable message.
func NewUserError(code, message string) error { return &UserError{Code: code, Message: message} }

// AsUserError reports whether err is (or wraps) a UserError.
func AsUserError(err error) (*UserError, bool) {
	var userErr *UserError
	if errors.As(err, &userErr) {
		return userErr, true
	}
	return nil, false
}

// ErrManagerClosed is returned by Start after the manager was closed.
var ErrManagerClosed = errors.New("session manager is closed")
