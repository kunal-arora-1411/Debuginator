package fingerprint

import (
	"testing"

	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/contract"
)

// The cases every SDK shares, so one bug groups the same way in each.
func TestContractFingerprints(t *testing.T) {
	var cases []struct {
		Name      string `json:"name"`
		Service   string `json:"service"`
		ErrorType string `json:"errorType"`
		Frames    []struct {
			Function string `json:"function"`
			File     string `json:"file"`
			Line     int    `json:"line"`
			InApp    bool   `json:"inApp"`
		} `json:"frames"`
		Fingerprint string `json:"fingerprint"`
	}
	contract.Load(t, "fingerprints.json", &cases)
	if len(cases) == 0 {
		t.Fatal("no cases in fingerprints.json")
	}

	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			frames := make([]Frame, len(c.Frames))
			for i, f := range c.Frames {
				frames[i] = Frame{Function: f.Function, File: f.File, Line: f.Line, InApp: f.InApp}
			}
			if got := Compute(c.ErrorType, frames, c.Service); got != c.Fingerprint {
				t.Errorf("Compute() = %s, want %s", got, c.Fingerprint)
			}
		})
	}
}

func TestCoarseningKeepsFewerFrames(t *testing.T) {
	frames := []Frame{
		{Function: "a", File: "x.go", Line: 1, InApp: true},
		{Function: "b", File: "x.go", Line: 2, InApp: true},
	}
	other := []Frame{
		{Function: "a", File: "x.go", Line: 1, InApp: true},
		{Function: "c", File: "x.go", Line: 9, InApp: true},
	}
	if Compute("E", frames, "s") == Compute("E", other, "s") {
		t.Fatal("different callers should differ at full depth")
	}
	if ComputeAtDepth("E", frames, "s", 1) != ComputeAtDepth("E", other, "s", 1) {
		t.Fatal("at depth 1 only the frame closest to the error should count")
	}
}

func TestBasename(t *testing.T) {
	for in, want := range map[string]string{
		"/app/billing.go":        "billing.go",
		`C:\app\billing.go`:      "billing.go",
		"billing.go":             "billing.go",
		"mod@v1.2.3/pkg/file.go": "file.go",
	} {
		if got := basename(in); got != want {
			t.Errorf("basename(%q) = %q, want %q", in, got, want)
		}
	}
}
