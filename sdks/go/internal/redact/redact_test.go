package redact

import (
	"strings"
	"testing"

	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/contract"
)

// The cases every SDK shares. An SDK may hide more, but never less.
func TestContractRedaction(t *testing.T) {
	var cases []struct {
		Input    string `json:"input"`
		Redacted string `json:"redacted"`
	}
	contract.Load(t, "redaction.json", &cases)
	if len(cases) == 0 {
		t.Fatal("no cases in redaction.json")
	}
	for _, c := range cases {
		if got := String(c.Input); got != c.Redacted {
			t.Errorf("String(%q)\n got  %q\n want %q", c.Input, got, c.Redacted)
		}
	}
}

// The Python SDK's additions, which Go shares.
func TestSecretsInErrorMessages(t *testing.T) {
	for in, want := range map[string]string{
		"dial postgres://app:hunter2@db:5432/orders": "dial postgres://[redacted]@db:5432/orders",
		"invalid key sk-abcdefgh12345678 given":      "invalid key [redacted-key] given",
		"key bb_0123456789abcdef0123 is revoked":     "key [redacted-key] is revoked",
		"aws AKIAABCDEFGHIJKLMNOP denied":            "aws [redacted-key] denied",
		`config: db_password="hunter2" is too short`: `config: db_password="[redacted]" is too short`,
		"API_KEY=abc123 rejected":                    "API_KEY=[redacted] rejected",
		"order 17 not found":                         "order 17 not found",
	} {
		if got := String(in); got != want {
			t.Errorf("String(%q)\n got  %q\n want %q", in, got, want)
		}
	}
}

func TestLongInputIsFast(t *testing.T) {
	// Go's regexp is linear, but check a long unbroken string anyway: this runs on every error.
	in := strings.Repeat("A", 1<<20)
	if got := String(in); got != in {
		t.Fatal("a long string of letters should be left alone")
	}
}
