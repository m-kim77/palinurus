// Package memory owns one workspace's task state and history.
package memory

import (
	"context"
	"crypto/rand"
	"database/sql"
	_ "embed"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"time"

	"github.com/google/uuid"
	"github.com/m-kim77/palinurus/helper/workspace"
	"golang.org/x/sys/unix"
	_ "modernc.org/sqlite"
)

//go:embed schema.sql
var schema string

type MemoryStore interface {
	Refresh(context.Context) error
	Create(context.Context, Task) (Task, error)
	Task(context.Context, string) (Task, error)
	Tasks(context.Context, string) ([]Task, error)
	EditTask(context.Context, string, func(*Task) error) (Task, error)
	PauseWaiting(context.Context) ([]Task, error)
	Close() error
	Log(context.Context, Entry) (Entry, error)
	Get(context.Context, string) (Entry, error)
	Query(context.Context, Query) ([]Entry, error)
	UpdateEntry(context.Context, string, EntryPatch) (Entry, error)
	Delete(context.Context, string) error
}

type SQLite struct {
	db     *sql.DB
	record workspace.Record
	device string
}

// Store a random installation ID outside the workspace. The ID is shared
// by the user's workspaces without collecting a hardware identifier.
func deviceID(root string) (string, error) {
	if err := os.MkdirAll(root, 0700); err != nil {
		return "", err
	}
	f, err := os.OpenFile(filepath.Join(root, "device.id"), os.O_RDWR|os.O_CREATE|unix.O_NOFOLLOW, 0600)
	if err != nil {
		return "", err
	}
	defer f.Close()
	if err := unix.Flock(int(f.Fd()), unix.LOCK_EX); err != nil {
		return "", err
	}
	b, err := io.ReadAll(io.LimitReader(f, 129))
	if err != nil {
		return "", err
	}
	if len(b) > 128 {
		return "", errors.New("invalid device ID")
	}
	if len(b) > 0 {
		return string(b), nil
	}
	id := rand.Text()
	_, err = f.WriteString(id)
	return id, err
}

func validRecord(r workspace.Record) bool {
	return filepath.IsLocal(r.ID) && filepath.Base(r.ID) == r.ID && r.ID != "." && workspace.ValidMode(r.Mode)
}

// developerDir is where a developer workspace keeps its records, outside the user's folder.
func developerDir(root, id string) string { return filepath.Join(root, "workspaces", id) }

// RemoveDeveloperData deletes the records Palinurus keeps outside the user's
// folder for a developer workspace. Assistant workspaces keep theirs inside
// the folder, which is never touched here.
func RemoveDeveloperData(home string, r workspace.Record) error {
	if !validRecord(r) {
		return workspace.ErrUnknownID
	}
	if r.Mode != "developer" {
		return nil
	}
	return os.RemoveAll(developerDir(filepath.Dir(workspace.DefaultPath(home)), r.ID))
}

func directory(root string, r workspace.Record) (string, error) {
	if !validRecord(r) {
		return "", workspace.ErrUnknownID
	}
	dir := filepath.Join(r.Path, "memory")
	if r.Mode == "developer" {
		dir = developerDir(root, r.ID)
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return "", errors.New("invalid memory directory")
	}
	return dir, nil
}

func Open(home string, r workspace.Record) (*SQLite, error) {
	root := filepath.Dir(workspace.DefaultPath(home))
	dir, err := directory(root, r)
	if err != nil {
		return nil, err
	}
	device, err := deviceID(root)
	if err != nil {
		return nil, err
	}
	// Concurrent first opens can collide in PRAGMA journal_mode before
	// SQLite's busy handler applies. Serialize only bootstrap, without a
	// lock file in the workspace or a second descriptor for the database.
	lock, err := os.OpenFile(dir, os.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	defer lock.Close()
	if err := unix.Flock(int(lock.Fd()), unix.LOCK_EX); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, "history.db")
	// Never open a workspace-supplied database link. Pre-create the main
	// file privately so SQLite inherits its permissions for WAL and SHM.
	for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		info, err := os.Lstat(path + suffix)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil || !info.Mode().IsRegular() {
			return nil, errors.New("invalid database file")
		}
	}
	if f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600); err == nil {
		f.Close()
	} else if !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	dsn := url.URL{Scheme: "file", Path: path, RawQuery: "_txlock=immediate&_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)&_pragma=trusted_schema(OFF)"}
	db, err := sql.Open("sqlite", dsn.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := migrate(db); err != nil {
		db.Close()
		return nil, err
	}
	return &SQLite{db: db, record: r, device: device}, nil
}

func migrate(db *sql.DB) error {
	var mode string
	if err := db.QueryRow("PRAGMA journal_mode=WAL").Scan(&mode); err != nil {
		return err
	}
	if mode != "wal" {
		return errors.New("workspace database requires WAL")
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)"); err != nil {
		return err
	}
	var version int
	if err := tx.QueryRow("SELECT COALESCE(MAX(version),0) FROM schema_version").Scan(&version); err != nil {
		return err
	}
	switch version {
	case 0:
		if _, err := tx.Exec(schema); err != nil {
			return err
		}
	case 1:
	default:
		return fmt.Errorf("unsupported history schema version %d", version)
	}
	return tx.Commit()
}

func (s *SQLite) Close() error { return s.db.Close() }

// Use fixed-width UTC so lexical comparisons and indexed date ranges agree.
func stamp(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000000000Z") }

type Record struct {
	ID        string `json:"id"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
	DeviceID  string `json:"device_id"`
}

func (s *SQLite) newRecord() (Record, error) {
	id, err := uuid.NewV7()
	now := stamp(time.Now())
	return Record{ID: id.String(), CreatedAt: now, UpdatedAt: now, DeviceID: s.device}, err
}

type scanner interface{ Scan(...any) error }
