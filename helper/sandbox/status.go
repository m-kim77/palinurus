package sandbox

import (
	"slices"
	"strings"
	"unicode/utf8"
)

// Level is the protection status shown for a session (§3).
type Level string

const (
	// LevelNone: the panel asked for no folder protection (an older panel).
	LevelNone   Level = "none"
	LevelGreen  Level = "green"
	LevelOrange Level = "orange"
	LevelRed    Level = "red"
)

const (
	// MsgNotApplied is the orange reason until a CLI's settings are built.
	MsgNotApplied = "이 CLI의 폴더 보호는 아직 적용되지 않았습니다"
	// MsgVersionUntested is the orange reason for a CLI version not in the verified list (§7.5).
	MsgVersionUntested = "이 버전은 아직 시험하지 않음"
	// MsgStartedUnprotected marks a red session the user started anyway.
	MsgStartedUnprotected = "사용자가 ‘보호 없이 이번만 시작’을 눌러 폴더 보호 없이 시작했습니다"
	// MsgPrepareTimeout is the red reason when checking folders takes too long.
	MsgPrepareTimeout = "폴더를 확인하는 데 너무 오래 걸립니다. 네트워크 드라이브나 외장 디스크 연결을 확인해 주세요"
)

const (
	// MaxReasons and MaxReasonBytes bound what the panel receives.
	MaxReasons     = 16
	MaxReasonBytes = 500
)

// Status is sent to the panel with the start result.
type Status struct {
	Level   Level    `json:"status"`
	Reasons []string `json:"reasons"`
	// NeedsConfirm: the CLI starts only after the user agrees (red, and the
	// orange cases of §10).
	NeedsConfirm bool `json:"needs_confirm"`
}

// None is the status of a session started without rights.
func None() Status { return Status{Level: LevelNone, Reasons: []string{}} }

// Red is a failed protection; the CLI does not start without confirmation.
func Red(reasons ...string) Status {
	return Status{Level: LevelRed, Reasons: nonNil(reasons), NeedsConfirm: true}
}

// StartedUnprotected is the status of a red session the user started with
// "보호 없이 이번만 시작": still red, but nothing is left to confirm.
func (s Status) StartedUnprotected() Status {
	reasons := append(slices.Clone(s.Reasons), MsgStartedUnprotected)
	return Status{Level: s.Level, Reasons: reasons, NeedsConfirm: false}
}

// Confirmed is the status of a session the user agreed to start after an
// orange confirmation: still orange, with nothing left to confirm.
func (s Status) Confirmed() Status {
	return Status{Level: s.Level, Reasons: slices.Clone(s.Reasons), NeedsConfirm: false}
}

// Wire is the status as sent to the panel: a zero value becomes none, and
// reasons are capped in number and length (cut at a rune boundary).
func (s Status) Wire() Status {
	if s.Level == "" {
		return None()
	}
	reasons := make([]string, 0, min(len(s.Reasons), MaxReasons))
	for _, reason := range s.Reasons[:min(len(s.Reasons), MaxReasons)] {
		reasons = append(reasons, cutRunes(reason, MaxReasonBytes))
	}
	return Status{Level: s.Level, Reasons: reasons, NeedsConfirm: s.NeedsConfirm}
}

func cutRunes(text string, limit int) string {
	text = strings.ToValidUTF8(text, "\uFFFD")
	if len(text) <= limit {
		return text
	}
	end := limit
	for end > 0 && !utf8.RuneStart(text[end]) {
		end--
	}
	return text[:end]
}

// Blocks reports whether the CLI must not start unless the user confirmed.
func (s Status) Blocks() bool { return s.NeedsConfirm }

// Support is what a CLI adapter reports about applying a Plan. In this step
// no adapter builds settings yet, so the zero value is used everywhere.
type Support struct {
	// Applied: the CLI's protection settings were built and accepted.
	Applied bool
	// Failure: settings could not be built, the check failed, or the CLI
	// refused them (§7.5). Non-empty means red.
	Failure string
	// VersionVerified: the CLI version is in the verified list.
	VersionVerified bool
	// Partial lists orange reasons that start without asking (§3).
	Partial []string
	// Confirm lists orange reasons that ask before start (§10).
	Confirm []string
}

// Decide turns a CLI's support into the session's status.
func Decide(support Support) Status {
	if support.Failure != "" {
		return Red(support.Failure)
	}
	if !support.Applied {
		return Status{Level: LevelOrange, Reasons: []string{MsgNotApplied}}
	}
	reasons := append([]string{}, support.Partial...)
	if !support.VersionVerified {
		reasons = append(reasons, MsgVersionUntested)
	}
	reasons = append(reasons, support.Confirm...)
	if len(reasons) == 0 {
		return Status{Level: LevelGreen, Reasons: []string{}}
	}
	return Status{Level: LevelOrange, Reasons: reasons, NeedsConfirm: len(support.Confirm) > 0}
}

func nonNil(reasons []string) []string {
	if reasons == nil {
		return []string{}
	}
	return reasons
}
