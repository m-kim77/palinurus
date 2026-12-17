package limits

import (
	"encoding/json"
	"errors"
	"math"
	"strings"
	"testing"
)

func TestAgyRealOutputs(t *testing.T) {
	for _, name := range []string{"agy_usage.txt", "agy_usage.json", "agy_usage.stream.jsonl"} {
		got, err := ParseAgyUsage(readTestdata(t, name))
		if err != nil || len(got) != 1 {
			t.Fatalf("%s: %v, %v", name, got, err)
		}
		wantLimit(t, got[0], "weekly", got[0].UsedPercent, "2026-12-20T06:14:53Z")
		if name == "agy_usage.txt" {
			if !near(got[0].UsedPercent, 30) {
				t.Fatalf("text: used %v", got[0].UsedPercent)
			}
		} else if !near(got[0].UsedPercent, 100*(1-0.7044423818588257)) {
			t.Fatalf("%s: used %v", name, got[0].UsedPercent)
		}
	}
}

func TestAgyOutputHasNoExtraData(t *testing.T) {
	got, err := ParseAgyUsage(readTestdata(t, "agy_usage.json"))
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(got)
	for _, bad := range []string{"Gemini", "Hydrogen", "Remaining", "gemini-weekly"} {
		if strings.Contains(string(b), bad) {
			t.Fatalf("output %s leaks %q", b, bad)
		}
	}
}

func agyJSON(buckets string) []byte {
	return []byte(`{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"G","buckets":[` + buckets + `]}]}}}`)
}

func TestAgyJSONBoundaries(t *testing.T) {
	cases := []struct {
		frac   string
		used   float64
		window string
	}{
		{"1", 0, "weekly"},
		{"1.0", 0, "weekly"},
		{"0", 100, "weekly"},
		{"0.5", 50, "weekly"},
		{"0.999999", 0.0001, "weekly"},
	}
	for _, c := range cases {
		got, err := ParseAgyUsage(agyJSON(`{"window":"weekly","remaining_fraction":` + c.frac + `,"reset_time":"2026-12-20T06:14:53Z"}`))
		if err != nil || len(got) != 1 || !(near(got[0].UsedPercent, c.used) || (c.frac == "0.999999" && got[0].UsedPercent < 0.001)) {
			t.Errorf("%s: %v, %v", c.frac, got, err)
		}
	}
}

func TestAgyJSONTwoWindowsAndNoReset(t *testing.T) {
	got, err := ParseAgyUsage(agyJSON(
		`{"window":"daily","remaining_fraction":0.25},{"window":"Weekly","remaining_fraction":0.9,"reset_time":"2026-12-20T08:14:53+02:00"}`))
	if err != nil || len(got) != 2 {
		t.Fatalf("%v, %v", got, err)
	}
	wantLimit(t, got[0], "daily", 75, "")
	wantLimit(t, got[1], "weekly", 10, "2026-12-20T06:14:53Z")
}

func TestAgyJSONBroken(t *testing.T) {
	cases := map[string]struct {
		in   string
		want error
	}{
		"truncated":         {`{"status":"SUCCESS","command":{"name":"usage","data":{"gro`, ErrMalformed},
		"error status":      {`{"status":"ERROR","response":"please sign in"}`, ErrMalformed},
		"other command":     {`{"command":{"name":"models","data":{"groups":[]}}}`, ErrMalformed},
		"no groups":         {`{"command":{"name":"usage","data":{"groups":[]}}}`, ErrNoLimits},
		"group no buckets":  {`{"command":{"name":"usage","data":{"groups":[{"name":"G","buckets":[]}]}}}`, ErrNoLimits},
		"fraction >1":       {string(agyJSON(`{"window":"weekly","remaining_fraction":1.0001}`)), ErrMalformed},
		"fraction <0":       {string(agyJSON(`{"window":"weekly","remaining_fraction":-0.1}`)), ErrMalformed},
		"fraction string":   {string(agyJSON(`{"window":"weekly","remaining_fraction":"0.5"}`)), ErrMalformed},
		"fraction missing":  {string(agyJSON(`{"window":"weekly"}`)), ErrMalformed},
		"fraction null":     {string(agyJSON(`{"window":"weekly","remaining_fraction":null}`)), ErrMalformed},
		"window missing":    {string(agyJSON(`{"remaining_fraction":0.5}`)), ErrMalformed},
		"window odd":        {string(agyJSON(`{"window":"/Users/x/weekly","remaining_fraction":0.5}`)), ErrNoLimits},
		"window empty":      {string(agyJSON(`{"window":"","remaining_fraction":0.5}`)), ErrNoLimits},
		"reset invalid":     {string(agyJSON(`{"window":"weekly","remaining_fraction":0.5,"reset_time":"tomorrow"}`)), ErrMalformed},
		"reset year 1":      {string(agyJSON(`{"window":"weekly","remaining_fraction":0.5,"reset_time":"0001-01-01T00:00:00Z"}`)), ErrMalformed},
		"good then bad":     {string(agyJSON(`{"window":"daily","remaining_fraction":0.5},{"window":"weekly","remaining_fraction":7}`)), ErrMalformed},
		"same window twice": {string(agyJSON(`{"window":"weekly","remaining_fraction":0.5},{"window":"weekly","remaining_fraction":0.4}`)), ErrAmbiguous},
		"two groups": {`{"command":{"name":"usage","data":{"groups":[` +
			`{"name":"A","buckets":[{"window":"weekly","remaining_fraction":0.5}]},` +
			`{"name":"B","buckets":[{"window":"daily","remaining_fraction":0.4}]}]}}}`, ErrAmbiguous},
	}
	for name, c := range cases {
		got, err := ParseAgyUsage([]byte(c.in))
		if got != nil || !errors.Is(err, c.want) {
			t.Errorf("%s: got %v, %v; want %v", name, got, err, c.want)
		}
	}
}

func TestAgyTextBoundaries(t *testing.T) {
	cases := []struct {
		in    string
		used  float64
		reset string
	}{
		{"G\tWeekly Limit Remaining\t100%\t2026-12-20T06:14:53Z\n", 0, "2026-12-20T06:14:53Z"},
		{"G\tWeekly Limit Remaining\t0%\t2026-12-20T06:14:53Z\n", 100, "2026-12-20T06:14:53Z"},
		{"G\tWeekly Limit Remaining\t70.5%\t2026-12-20T06:14:53Z", 29.5, "2026-12-20T06:14:53Z"},
		{"G\tWeekly Limit Used\t30%\t2026-12-20T06:14:53Z\n", 30, "2026-12-20T06:14:53Z"},
		{"G\tweekly limit remaining\t 70% \t2026-12-20T06:14:53Z\r\n", 30, "2026-12-20T06:14:53Z"},
		{"\n\nG\tWeekly Limit Remaining\t70%\t2026-12-20T06:14:53Z\n\n", 30, "2026-12-20T06:14:53Z"},
		{"G\tWeekly Limit Remaining\t70%\t\n", 30, ""},
	}
	for _, c := range cases {
		got, err := ParseAgyUsage([]byte(c.in))
		if err != nil || len(got) != 1 {
			t.Errorf("%q: %v, %v", c.in, got, err)
			continue
		}
		wantLimit(t, got[0], "weekly", c.used, c.reset)
	}
}

func TestAgyTextMultipleBuckets(t *testing.T) {
	got, err := ParseAgyUsage([]byte("G\tDaily Limit Remaining\t40%\t2026-12-19T06:14:53Z\nG\tWeekly Limit Remaining\t70%\t2026-12-20T06:14:53Z\n"))
	if err != nil || len(got) != 2 {
		t.Fatalf("%v, %v", got, err)
	}
	wantLimit(t, got[0], "daily", 60, "2026-12-19T06:14:53Z")
	wantLimit(t, got[1], "weekly", 30, "2026-12-20T06:14:53Z")
}

func TestAgyTextBroken(t *testing.T) {
	cases := map[string]struct {
		in   string
		want error
	}{
		"empty":            {"", ErrNoLimits},
		"blank":            {" \n\t\n", ErrNoLimits},
		"prose":            {"Please run agy login first.\n", ErrMalformed},
		"3 columns":        {"G\tWeekly Limit Remaining\t70%\n", ErrMalformed},
		"5 columns":        {"G\tWeekly Limit Remaining\t70%\t2026-12-20T06:14:53Z\textra\n", ErrMalformed},
		"spaces not tabs":  {"G  Weekly Limit Remaining  70%  2026-12-20T06:14:53Z\n", ErrMalformed},
		"no percent sign":  {"G\tWeekly Limit Remaining\t70\t2026-12-20T06:14:53Z\n", ErrMalformed},
		"percent >100":     {"G\tWeekly Limit Remaining\t101%\t2026-12-20T06:14:53Z\n", ErrMalformed},
		"percent negative": {"G\tWeekly Limit Remaining\t-1%\t2026-12-20T06:14:53Z\n", ErrMalformed},
		"percent NaN":      {"G\tWeekly Limit Remaining\tNaN%\t2026-12-20T06:14:53Z\n", ErrMalformed},
		"percent empty":    {"G\tWeekly Limit Remaining\t%\t2026-12-20T06:14:53Z\n", ErrMalformed},
		"unknown name":     {"G\tQuota Balance\t70%\t2026-12-20T06:14:53Z\n", ErrMalformed},
		"percent plus":     {"G\tWeekly Limit Remaining\t+5%\t2026-12-20T06:14:53Z\n", ErrMalformed},
		"percent exp":      {"G\tWeekly Limit Remaining\t1e1%\t2026-12-20T06:14:53Z\n", ErrMalformed},
		"percent no lead":  {"G\tWeekly Limit Remaining\t.5%\t2026-12-20T06:14:53Z\n", ErrMalformed},
		"percent no tail":  {"G\tWeekly Limit Remaining\t5.%\t2026-12-20T06:14:53Z\n", ErrMalformed},
		"percent 4 digits": {"G\tWeekly Limit Remaining\t1000%\t2026-12-20T06:14:53Z\n", ErrMalformed},
		"percent inf":      {"G\tWeekly Limit Remaining\tInf%\t2026-12-20T06:14:53Z\n", ErrMalformed},
		"percent hex":      {"G\tWeekly Limit Remaining\t0x10%\t2026-12-20T06:14:53Z\n", ErrMalformed},
		"percent arabic":   {"G\tWeekly Limit Remaining\t٧٠%\t2026-12-20T06:14:53Z\n", ErrMalformed},
		"nine lines":       {strings.Repeat("G\tDaily Limit Remaining\t40%\t2026-12-19T06:14:53Z\n", 9), ErrMalformed},
		"unknown suffix":   {"G\tWeekly Limit Left\t70%\t2026-12-20T06:14:53Z\n", ErrMalformed},
		"multiword window": {"G\t5 Hour Limit Remaining\t70%\t2026-12-20T06:14:53Z\n", ErrMalformed},
		"unknown window":   {"G\tFortnightly Limit Remaining\t70%\t2026-12-20T06:14:53Z\n", ErrNoLimits},
		"bad time":         {"G\tWeekly Limit Remaining\t70%\tsoon\n", ErrMalformed},
		"good then bad":    {"G\tDaily Limit Remaining\t40%\t2026-12-19T06:14:53Z\nWeekly\n", ErrMalformed},
		"same window":      {"G\tWeekly Limit Remaining\t70%\t2026-12-20T06:14:53Z\nG\tWeekly Limit Remaining\t60%\t2026-12-20T06:14:53Z\n", ErrAmbiguous},
		"two groups":       {"A\tWeekly Limit Remaining\t70%\t2026-12-20T06:14:53Z\nB\tDaily Limit Remaining\t60%\t2026-12-20T06:14:53Z\n", ErrAmbiguous},
		"binary":           {"\x00\x01\x02", ErrMalformed},
	}
	for name, c := range cases {
		got, err := ParseAgyUsage([]byte(c.in))
		if got != nil || !errors.Is(err, c.want) {
			t.Errorf("%s: got %v, %v; want %v", name, got, err, c.want)
		}
	}
}

func TestAgyTooLarge(t *testing.T) {
	got, err := ParseAgyUsage([]byte(strings.Repeat("a", maxAgyOutput+1)))
	if got != nil || !errors.Is(err, ErrMalformed) {
		t.Fatalf("%v, %v", got, err)
	}
}

func TestAgyErrorsDoNotQuoteInput(t *testing.T) {
	for _, in := range []string{
		"SECRET /Users/someone/acct-123\n",
		"G\tWeekly Limit Remaining\tSECRET%\t2026-12-20T06:14:53Z\n",
		"G\tSECRET Limit Remaining\t5%\tSECRET\n",
		`{"command":{"name":"usage","data":{"groups":[{"name":"SECRET","buckets":[{"window":"SECRET /x","remaining_fraction":1}]}]}}}`,
		`{"SECRET": `,
	} {
		_, err := ParseAgyUsage([]byte(in))
		if err == nil || strings.Contains(err.Error(), "SECRET") || strings.Contains(err.Error(), "Users") {
			t.Errorf("%q: error %v", in, err)
		}
	}
}

func TestAgyUnknownWindowsAreDropped(t *testing.T) {
	got, err := ParseAgyUsage(agyJSON(`{"window":"x/y","remaining_fraction":99},{"window":"weekly","remaining_fraction":0.9}`))
	if err != nil || len(got) != 1 {
		t.Fatalf("%v, %v", got, err)
	}
	wantLimit(t, got[0], "weekly", 10, "")
	got, err = ParseAgyUsage([]byte("G\tFortnightly Limit Remaining\t70%\t\nG\tWeekly Limit Remaining\t70%\t\n"))
	if err != nil || len(got) != 1 {
		t.Fatalf("%v, %v", got, err)
	}
	wantLimit(t, got[0], "weekly", 30, "")
	// duplicates among dropped buckets are not a conflict
	got, err = ParseAgyUsage(agyJSON(`{"window":"zzz","remaining_fraction":0.5},{"window":"zzz","remaining_fraction":0.4},{"window":"5h","remaining_fraction":0.5},{"window":"monthly","remaining_fraction":1}`))
	if err != nil || len(got) != 2 {
		t.Fatalf("%v, %v", got, err)
	}
}

func TestAgyEightBucketsAllowed(t *testing.T) {
	got, err := ParseAgyUsage(agyJSON(strings.Repeat(`{"window":"zzz","remaining_fraction":0.5},`, 4) +
		`{"window":"5h","remaining_fraction":0.5},{"window":"daily","remaining_fraction":0.5},{"window":"weekly","remaining_fraction":0.5},{"window":"monthly","remaining_fraction":0.5}`))
	if err != nil || len(got) != 4 {
		t.Fatalf("%v, %v", got, err)
	}
}

func TestAgyPercentFormsAndNegativeZero(t *testing.T) {
	for _, c := range []struct {
		in   string
		used float64
	}{
		{"100%", 0}, {"0%", 100}, {"0.0%", 100}, {"70.25%", 29.75}, {"007%", 93},
	} {
		got, err := ParseAgyUsage([]byte("G\tWeekly Limit Remaining\t" + c.in + "\t\n"))
		if err != nil || len(got) != 1 || !near(got[0].UsedPercent, c.used) || math.Signbit(got[0].UsedPercent) {
			t.Errorf("%s: %v, %v", c.in, got, err)
		}
	}
	for _, in := range []string{
		"G\tWeekly Limit Used\t0%\t\n",
		"G\tWeekly Limit Used\t0.0%\t\n",
		"G\tWeekly Limit Remaining\t100%\t\n",
	} {
		got, err := ParseAgyUsage([]byte(in))
		if err != nil || len(got) != 1 || math.Signbit(got[0].UsedPercent) || got[0].UsedPercent != 0 {
			t.Errorf("%q: %v, %v", in, got, err)
		}
	}
	for _, frac := range []string{"-0", "-0.0", "1", "1.0"} {
		got, err := ParseAgyUsage(agyJSON(`{"window":"weekly","remaining_fraction":` + frac + `}`))
		if err != nil || len(got) != 1 || math.Signbit(got[0].UsedPercent) {
			t.Errorf("%s: %v, %v", frac, got, err)
		}
	}
}
