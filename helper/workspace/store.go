package workspace

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/m-kim77/palinurus/helper/internal/localfile"
	"golang.org/x/sys/unix"
)

var (
	ErrUnknownID     = errors.New("unknown workspace_id")
	ErrFolder        = errors.New("choose an existing folder other than the home folder or filesystem root")
	ErrFolderMissing = errors.New("the workspace folder no longer exists")
	ErrName          = errors.New("workspace name cannot be empty")
	ErrMode          = errors.New("workspace mode must be assistant or developer")
	ErrModeConflict  = errors.New("this folder is already registered in a different mode")
)

type Summary struct {
	ID       string    `json:"workspace_id"`
	Mode     string    `json:"mode"`
	Name     string    `json:"name"`
	LastUsed time.Time `json:"last_used"`
}

type Record struct {
	Summary
	Path string `json:"path"`
}

type Store struct {
	path string
	home string
}

func DefaultPath(home string) string {
	return filepath.Join(home, "Library", "Application Support", "Palinurus", "workspaces.json")
}

func NewStore(path, home string) Store { return Store{path: path, home: home} }

func (s Store) List() ([]Summary, error) {
	records, err := s.read()
	if err != nil {
		return nil, err
	}
	list := make([]Summary, 0, len(records))
	for _, record := range records {
		list = append(list, record.Summary)
	}
	sort.SliceStable(list, func(i, j int) bool { return list[i].LastUsed.After(list[j].LastUsed) })
	return list, nil
}

func (s Store) Lookup(id string) (Record, error) {
	records, err := s.read()
	if err != nil {
		return Record{}, err
	}
	for _, record := range records {
		if id != "" && record.ID == id {
			path, err := s.checkFolder(record.Path)
			if err != nil {
				return Record{}, err
			}
			if path != record.Path {
				return Record{}, ErrFolder
			}
			return record, nil
		}
	}
	return Record{}, ErrUnknownID
}

func ValidMode(mode string) bool { return mode == "assistant" || mode == "developer" }

func (s Store) Add(path, mode, name string) (Summary, error) {
	if !ValidMode(mode) {
		return Summary{}, ErrMode
	}
	path, err := s.checkFolder(path)
	if errors.Is(err, ErrFolderMissing) {
		err = ErrFolder
	}
	if err != nil {
		return Summary{}, err
	}
	name = strings.TrimSpace(name)
	if name == "" {
		name = filepath.Base(path)
	}

	var added Summary
	err = s.update(func(records []Record) ([]Record, error) {
		for _, record := range records {
			if record.Path == path {
				if record.Mode != mode {
					return nil, ErrModeConflict
				}
				added = record.Summary
				return records, nil
			}
		}
		added = Summary{ID: rand.Text(), Mode: mode, Name: name, LastUsed: time.Now().UTC()}
		return append(records, Record{Summary: added, Path: path}), nil
	})
	return added, err
}

func (s Store) Rename(id, name string) error {
	name = strings.TrimSpace(name)
	if name == "" {
		return ErrName
	}
	return s.updateRecord(id, func(record *Record) { record.Name = name })
}

// Remove drops the registry entry and returns the record that was removed.
func (s Store) Remove(id string) (Record, error) {
	var removed Record
	err := s.update(func(records []Record) ([]Record, error) {
		for i, record := range records {
			if record.ID == id {
				removed = record
				return slices.Delete(records, i, i+1), nil
			}
		}
		return nil, ErrUnknownID
	})
	return removed, err
}

func (s Store) MarkUsed(id string) error {
	return s.updateRecord(id, func(record *Record) { record.LastUsed = time.Now().UTC() })
}

func (s Store) updateRecord(id string, change func(*Record)) error {
	return s.update(func(records []Record) ([]Record, error) {
		for i := range records {
			if records[i].ID == id {
				change(&records[i])
				return records, nil
			}
		}
		return nil, ErrUnknownID
	})
}

func (s Store) checkFolder(path string) (string, error) {
	if !filepath.IsAbs(path) {
		return "", ErrFolder
	}
	path, err := filepath.EvalSymlinks(path)
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, unix.ENOTDIR) {
		return "", ErrFolderMissing
	}
	if err != nil || path == string(filepath.Separator) {
		return "", ErrFolder
	}
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", ErrFolderMissing
	}
	if err != nil {
		return "", ErrFolder
	}
	if !info.IsDir() {
		return "", ErrFolderMissing
	}
	home, err := os.Stat(s.home)
	if err != nil || os.SameFile(info, home) {
		return "", ErrFolder
	}
	return path, nil
}

func (s Store) read() ([]Record, error) {
	data, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var records []Record
	if err := json.Unmarshal(data, &records); err != nil {
		return nil, err
	}
	ids := make(map[string]bool, len(records))
	for _, record := range records {
		if record.ID == "" || ids[record.ID] || !ValidMode(record.Mode) {
			return nil, errors.New("invalid workspace registry")
		}
		ids[record.ID] = true
	}
	return records, nil
}

func (s Store) update(change func([]Record) ([]Record, error)) error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0700); err != nil {
		return err
	}
	lock, err := os.OpenFile(s.path+".lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	// Different Chrome profiles can have separate helpers writing this file.
	if err := unix.Flock(int(lock.Fd()), unix.LOCK_EX); err != nil {
		return err
	}
	records, err := s.read()
	if err != nil {
		return err
	}
	records, err = change(records)
	if err != nil {
		return err
	}
	return localfile.WriteJSON(s.path, records)
}
