package sandbox

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestStatusShapes(t *testing.T) {
	for _, tc := range []struct {
		name    string
		status  Status
		level   Level
		reasons []string
		confirm bool
	}{
		{"none", None(), LevelNone, []string{}, false},
		{"not applied yet", Decide(Support{}), LevelOrange, []string{MsgNotApplied}, false},
		{"red", Red("폴더 없음"), LevelRed, []string{"폴더 없음"}, true},
		{"failure", Decide(Support{Applied: true, Failure: "설정 거부"}), LevelRed, []string{"설정 거부"}, true},
		{"green", Decide(Support{Applied: true, VersionVerified: true}), LevelGreen, []string{}, false},
		{"untested version", Decide(Support{Applied: true}), LevelOrange, []string{MsgVersionUntested}, false},
		{"confirm", Decide(Support{Applied: true, VersionVerified: true, Partial: []string{"a"}, Confirm: []string{"b"}}),
			LevelOrange, []string{"a", "b"}, true},
	} {
		s := tc.status
		if s.Level != tc.level || !slices.Equal(s.Reasons, tc.reasons) || s.NeedsConfirm != tc.confirm || s.Blocks() != tc.confirm {
			t.Errorf("%s: %+v", tc.name, s)
		}
	}
}

func TestStatusJSON(t *testing.T) {
	raw, err := json.Marshal(None())
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != `{"status":"none","reasons":[],"needs_confirm":false}` {
		t.Fatalf("json = %s", raw)
	}
}

func TestWireDefaultsAndCapsReasons(t *testing.T) {
	if got := (Status{}).Wire(); got.Level != LevelNone || got.Reasons == nil || got.NeedsConfirm {
		t.Fatalf("zero status = %+v", got)
	}
	long := strings.Repeat("가", 200) // 600 bytes
	reasons := slices.Repeat([]string{long}, MaxReasons+4)
	got := Red(reasons...).Wire()
	if len(got.Reasons) != MaxReasons || !got.NeedsConfirm {
		t.Fatalf("reasons = %d", len(got.Reasons))
	}
	for _, reason := range got.Reasons {
		if len(reason) > MaxReasonBytes || !utf8.ValidString(reason) || reason != strings.Repeat("가", MaxReasonBytes/3) {
			t.Fatalf("reason cut badly: %d bytes", len(reason))
		}
	}
	if bad := Red("a\xffb").Wire(); !utf8.ValidString(bad.Reasons[0]) {
		t.Fatalf("invalid UTF-8 kept: %q", bad.Reasons[0])
	}
}

func TestStartedUnprotectedNeedsNoConfirm(t *testing.T) {
	red := Red("폴더 없음")
	got := red.StartedUnprotected()
	if got.Level != LevelRed || got.NeedsConfirm || !slices.Equal(got.Reasons, []string{"폴더 없음", MsgStartedUnprotected}) {
		t.Fatalf("status = %+v", got)
	}
	if len(red.Reasons) != 1 {
		t.Fatal("the original status changed")
	}
}

func TestConfirmedOrangeNeedsNoConfirm(t *testing.T) {
	asked := Decide(Support{Applied: true, VersionVerified: true, Confirm: []string{"인터넷을 끌 수 없습니다"}})
	got := asked.Confirmed()
	if !asked.NeedsConfirm || got.Level != LevelOrange || got.NeedsConfirm || !slices.Equal(got.Reasons, asked.Reasons) {
		t.Fatalf("asked %+v, confirmed %+v", asked, got)
	}
}
