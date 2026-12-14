package memory

import (
	"errors"
	"regexp"
)

// Neither errors nor audit messages may contain the rejected text.
var ErrSensitive = errors.New("sensitive information detected: redact it before saving")

var (
	credentials = regexp.MustCompile(`(?i)(?:\bbearer\s+\S+|\b(?:password|passwd|pwd|(?:access[_-]?)?token|api[_-]?key|secret)["']?\s*[:=]\s*\S+|비밀번호\s*[:=]\s*\S+)`)
	resident    = regexp.MustCompile(`(?:^|[^0-9])[0-9]{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])[- ]?[0-9]{7}(?:$|[^0-9])`)
	cards       = regexp.MustCompile(`[0-9](?:[ -]?[0-9]){12,18}`)
)

func luhn(value string) bool {
	sum := 0
	double := false
	for i := len(value) - 1; i >= 0; i-- {
		if value[i] == ' ' || value[i] == '-' {
			continue
		}
		digit := int(value[i] - '0')
		if double {
			digit *= 2
			if digit > 9 {
				digit -= 9
			}
		}
		sum += digit
		double = !double
	}
	return sum%10 == 0
}

func sensitive(fields ...string) bool {
	for _, v := range fields {
		if credentials.MatchString(v) || resident.MatchString(v) {
			return true
		}
		for _, card := range cards.FindAllString(v, -1) {
			if luhn(card) {
				return true
			}
		}
	}
	return false
}

// Scan only user-authored fields, never generated UUIDs or timestamps.
// Markdown files edited with external file tools are outside this boundary.
func (t Task) containsSensitive() bool {
	if sensitive(t.Title, t.UserRequest, t.CurrentAgent, t.NextStep) || sensitive(t.Artifacts...) {
		return true
	}
	for _, step := range t.CompletedSteps {
		if sensitive(step.Summary) {
			return true
		}
	}
	for _, tab := range t.RelatedTabs {
		if sensitive(tab.Title, tab.URL) {
			return true
		}
	}
	for agent, id := range t.AgentSessions {
		if sensitive(agent, id) || sensitive(agent+"="+id) {
			return true
		}
	}
	return false
}
