package memory

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"github.com/google/uuid"
	"github.com/m-kim77/palinurus/helper/workspace"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func fixture(t *testing.T, mode string) (string, workspace.Record) {
	t.Helper()
	home, dir := t.TempDir(), t.TempDir()
	reg := workspace.NewStore(workspace.DefaultPath(home), home)
	item, err := reg.Add(dir, mode, "notes")
	if err != nil {
		t.Fatal(err)
	}
	record, err := reg.Lookup(item.ID)
	if err != nil {
		t.Fatal(err)
	}
	return home, record
}

func openStore(t *testing.T, home string, r workspace.Record) *SQLite {
	t.Helper()
	s, err := Open(home, r)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func TestHistory(t *testing.T) {
	home, r := fixture(t, "assistant")
	s := openStore(t, home, r)
	ctx := t.Context()
	first, err := s.Log(ctx, Entry{Category: "note", Status: "open", Summary: "first", Details: "Mixed 100%_ match"})
	if err != nil {
		t.Fatal(err)
	}
	id, err := uuid.Parse(first.ID)
	if err != nil || id.Version() != 7 || first.DeviceID == "" {
		t.Fatal(first)
	}
	for _, e := range []Entry{{Category: "action", Status: "open", Summary: "100%_"}, {Category: "note", Status: "closed", Summary: "100%_"}, {Category: "note", Status: "open", Summary: "100xx"}} {
		if _, err := s.Log(ctx, e); err != nil {
			t.Fatal(err)
		}
	}
	q := Query{Category: "note", Status: "open", Month: first.CreatedAt[:7], From: first.CreatedAt[:10], To: first.CreatedAt, Text: "100%_", Limit: 2}
	rows, err := s.Query(ctx, q)
	if err != nil || len(rows) != 1 || rows[0].ID != first.ID || rows[0].Details != "" {
		t.Fatal(rows, err)
	}
	q.To = "1999-01-01"
	if rows, err = s.Query(ctx, q); err != nil || len(rows) != 0 {
		t.Fatal(rows, err)
	}
	q.Month = "not-a-month"
	if _, err = s.Query(ctx, q); err == nil {
		t.Fatal("invalid month accepted")
	}
	updated, err := s.UpdateEntry(ctx, first.ID, EntryPatch{Summary: new("updated")})
	if err != nil || updated.Summary != "updated" || updated.Details != first.Details || updated.CreatedAt != first.CreatedAt {
		t.Fatal(updated, err)
	}
	if err := s.Delete(ctx, first.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Get(ctx, first.ID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal(err)
	}
	if _, err = s.UpdateEntry(ctx, first.ID, EntryPatch{Status: new("done")}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal(err)
	}
	var deleted string
	if err := s.db.QueryRow("SELECT deleted_at FROM memory_entries WHERE id=?", first.ID).Scan(&deleted); err != nil || deleted == "" {
		t.Fatal(err)
	}
	if rows, err = s.Query(ctx, Query{}); err != nil || len(rows) != 3 {
		t.Fatal(rows, err)
	}
}

func TestWAL(t *testing.T) {
	home, r := fixture(t, "developer")
	a, b := openStore(t, home, r), openStore(t, home, r)
	if a.device != b.device {
		t.Fatal("unstable device ID")
	}
	var mode string
	if err := a.db.QueryRow("PRAGMA journal_mode").Scan(&mode); err != nil || mode != "wal" {
		t.Fatal(mode, err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	tx, err := a.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	count := func() int {
		var n int
		if err := tx.QueryRowContext(ctx, "SELECT COUNT(*) FROM memory_entries").Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if count() != 0 {
		t.Fatal("initial count")
	}
	if _, err := b.Log(ctx, Entry{Category: "note", Status: "ok", Summary: "committed"}); err != nil {
		t.Fatal(err)
	}
	if count() != 0 {
		t.Fatal("reader lost snapshot")
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i, s := range []*SQLite{a, b} {
		wg.Go(func() {
			for n := range 12 {
				if _, err := s.Log(ctx, Entry{Category: "action", Status: "done", Summary: fmt.Sprint(i, n)}); err != nil {
					t.Error(err)
					return
				}
			}
		})
	}
	wg.Wait()
	if rows, err := a.Query(ctx, Query{Limit: 50}); err != nil || len(rows) != 25 {
		t.Fatal(len(rows), err)
	}
	if files, err := os.ReadDir(r.Path); err != nil || len(files) != 0 {
		t.Fatal(files, err)
	}
	path := filepath.Join(filepath.Dir(workspace.DefaultPath(home)), "workspaces", r.ID, "history.db")
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0600 {
		t.Fatal(err)
	}
}

func TestRefuseFutureSchemaAndLinks(t *testing.T) {
	home, r := fixture(t, "assistant")
	s := openStore(t, home, r)
	if _, err := s.db.Exec("UPDATE schema_version SET version=999"); err != nil {
		t.Fatal(err)
	}
	s.Close()
	if db, err := Open(home, r); err == nil {
		db.Close()
		t.Fatal("downgraded newer schema")
	}
	_, other := fixture(t, "assistant")
	if err := os.Symlink(t.TempDir(), filepath.Join(other.Path, "memory")); err != nil {
		t.Fatal(err)
	}
	if db, err := Open(home, other); err == nil {
		db.Close()
		t.Fatal("followed memory symlink")
	}
}

// Hold a WAL read snapshot while another process opens and commits, then
// verify the new version becomes visible on the next transaction.
func TestCrossProcessWAL(t *testing.T) {
	if id := os.Getenv("PALINURUS_WAL_FIXTURE"); id != "" {
		home := os.Getenv("HOME")
		reg := workspace.NewStore(workspace.DefaultPath(home), home)
		record, err := reg.Lookup(id)
		if err != nil {
			t.Fatal(err)
		}
		writer := openStore(t, home, record)
		if _, err := writer.Log(t.Context(), Entry{Category: "note", Status: "ok", Summary: "child"}); err != nil {
			t.Fatal(err)
		}
		return
	}
	home, r := fixture(t, "assistant")
	reader := openStore(t, home, r)
	tx, err := reader.db.BeginTx(t.Context(), &sql.TxOptions{ReadOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	check := func() {
		var count int
		if err := tx.QueryRow("SELECT COUNT(*) FROM memory_entries").Scan(&count); err != nil || count != 0 {
			t.Fatal(count, err)
		}
	}
	check()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestCrossProcessWAL$")
	cmd.Env = append(cmd.Environ(), "HOME="+home, "PALINURUS_WAL_FIXTURE="+r.ID, "GORACE=atexit_sleep_ms=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("writer failed %v %s", err, out)
	}
	check()
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if got, err := reader.Query(t.Context(), Query{}); err != nil || len(got) != 1 || got[0].Summary != "child" {
		t.Fatal(got, err)
	}
}

func TestConcurrentFirstOpen(t *testing.T) {
	home, r := fixture(t, "assistant")
	var wg sync.WaitGroup
	start := make(chan struct{})
	for range 4 {
		wg.Go(func() {
			<-start
			db, err := Open(home, r)
			if err != nil {
				t.Error(err)
				return
			}
			defer db.Close()
			if _, err := db.Log(t.Context(), Entry{Category: "action", Summary: "start", Status: "ok"}); err != nil {
				t.Error(err)
			}
		})
	}
	close(start)
	wg.Wait()
	s := openStore(t, home, r)
	rows, err := s.Query(t.Context(), Query{})
	if err != nil || len(rows) != 4 {
		t.Fatal(len(rows), err)
	}
}
