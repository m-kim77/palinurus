package mcpserver

import (
	"os"
	"testing"
)

func TestLookupParentPID(t *testing.T) {
	got, err := lookupParentPID(os.Getpid())
	if err != nil || got != os.Getppid() {
		t.Fatalf("lookupParentPID = %d, %v; want %d", got, err, os.Getppid())
	}
	if _, err := lookupParentPID(1 << 30); err == nil {
		t.Fatal("a missing process has a parent")
	}
}
