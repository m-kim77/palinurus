package memory

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
)

type Entry struct {
	Record
	TaskID   string `json:"task_id,omitempty"`
	Category string `json:"category"`
	Status   string `json:"status"`
	Summary  string `json:"summary"`
	Details  string `json:"details,omitempty"`
}

type EntryPatch struct {
	TaskID   *string `json:"task_id"`
	Category *string `json:"category"`
	Status   *string `json:"status"`
	Summary  *string `json:"summary"`
	Details  *string `json:"details"`
}

type Query struct {
	TaskID   string `json:"task_id"`
	Category string `json:"category"`
	Status   string `json:"status"`
	From     string `json:"from"`
	To       string `json:"to"`
	Month    string `json:"month"`
	Text     string `json:"text"`
	Limit    int    `json:"limit"`
}

var ErrInvalid = errors.New("invalid task or memory arguments")

func (e Entry) validate() error {
	if sensitive(e.Summary, e.Status, e.Details) {
		return ErrSensitive
	}
	if strings.TrimSpace(e.Summary) == "" || strings.TrimSpace(e.Status) == "" {
		return ErrInvalid
	}
	switch e.Category {
	case "action", "decision", "note", "error":
		return nil
	}
	return ErrInvalid
}

func (s *SQLite) Log(ctx context.Context, e Entry) (Entry, error) {
	if err := e.validate(); err != nil {
		return Entry{}, err
	}
	record, err := s.newRecord()
	if err != nil {
		return Entry{}, err
	}
	e.Record = record
	_, err = s.db.ExecContext(ctx, `INSERT INTO memory_entries
 (id,created_at,updated_at,device_id,task_id,category,status,summary,details)
 VALUES(?,?,?,?,NULLIF(?,''),?,?,?,?)`, e.ID, e.CreatedAt, e.UpdatedAt, e.DeviceID, e.TaskID, e.Category, e.Status, e.Summary, e.Details)
	return e, err
}

const columns = "id,created_at,updated_at,device_id,COALESCE(task_id,''),category,COALESCE(status,''),summary"
const getEntry = "SELECT " + columns + ",COALESCE(details,'') FROM memory_entries WHERE id=? AND deleted_at IS NULL"

func scanEntry(row scanner) (Entry, error) {
	var e Entry
	err := row.Scan(&e.ID, &e.CreatedAt, &e.UpdatedAt, &e.DeviceID, &e.TaskID, &e.Category, &e.Status, &e.Summary, &e.Details)
	return e, err
}

func (s *SQLite) Get(ctx context.Context, id string) (Entry, error) {
	return scanEntry(s.db.QueryRowContext(ctx, getEntry, id))
}

func (s *SQLite) UpdateEntry(ctx context.Context, id string, p EntryPatch) (Entry, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Entry{}, err
	}
	defer tx.Rollback()
	e, err := scanEntry(tx.QueryRowContext(ctx, getEntry, id))
	if err != nil {
		return Entry{}, err
	}
	for dest, v := range map[*string]*string{&e.TaskID: p.TaskID, &e.Category: p.Category, &e.Summary: p.Summary, &e.Status: p.Status, &e.Details: p.Details} {
		if v != nil {
			*dest = *v
		}
	}
	if err := e.validate(); err != nil {
		return Entry{}, err
	}
	e.UpdatedAt = stamp(time.Now())
	_, err = tx.ExecContext(ctx, `UPDATE memory_entries SET updated_at=?,task_id=NULLIF(?,''),category=?,status=?,summary=?,details=? WHERE id=?`, e.UpdatedAt, e.TaskID, e.Category, e.Status, e.Summary, e.Details, id)
	if err != nil {
		return Entry{}, err
	}
	return e, tx.Commit()
}

func (s *SQLite) Delete(ctx context.Context, id string) error {
	now := stamp(time.Now())
	result, err := s.db.ExecContext(ctx, "UPDATE memory_entries SET deleted_at=?,updated_at=? WHERE id=? AND deleted_at IS NULL", now, now, id)
	if err != nil {
		return err
	}
	if n, err := result.RowsAffected(); err != nil {
		return err
	} else if n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

func (s *SQLite) Query(ctx context.Context, q Query) ([]Entry, error) {
	query := "SELECT " + columns + ",'' FROM memory_entries WHERE deleted_at IS NULL"
	var args []any
	add := func(predicate string, values ...any) { query += " AND " + predicate; args = append(args, values...) }
	if q.TaskID != "" {
		add("task_id=?", q.TaskID)
	}
	if q.Category != "" {
		add("category=?", q.Category)
	}
	if q.Status != "" {
		add("status=?", q.Status)
	}
	if q.Month != "" {
		month, err := time.Parse("2006-01", q.Month)
		if err != nil {
			return nil, ErrInvalid
		}
		add("created_at>=? AND created_at<?", stamp(month), stamp(month.AddDate(0, 1, 0)))
	}
	for i, v := range []string{q.From, q.To} {
		if v == "" {
			continue
		}
		date, err := time.Parse(time.RFC3339Nano, v)
		if err != nil {
			date, err = time.Parse(time.DateOnly, v)
			if err != nil {
				return nil, ErrInvalid
			}
			if i == 1 {
				add("created_at<?", stamp(date.AddDate(0, 0, 1)))
				continue
			}
		}
		if i == 0 {
			add("created_at>=?", stamp(date))
		} else {
			add("created_at<=?", stamp(date))
		}
	}
	if q.Text != "" {
		pattern := "%" + strings.NewReplacer("!", "!!", "%", "!%", "_", "!_").Replace(q.Text) + "%"
		add("(summary LIKE ? ESCAPE '!' OR details LIKE ? ESCAPE '!')", pattern, pattern)
	}
	if q.Limit == 0 {
		q.Limit = 50
	}
	if q.Limit < 1 || q.Limit > 500 {
		return nil, ErrInvalid
	}
	args = append(args, q.Limit)
	rows, err := s.db.QueryContext(ctx, query+" ORDER BY created_at DESC,id DESC LIMIT ?", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Entry{}
	for rows.Next() {
		e, err := scanEntry(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}
