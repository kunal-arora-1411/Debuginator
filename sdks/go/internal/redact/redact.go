// Package redact hides secrets and personal data in text before it leaves the process.
//
// The last three patterns are the Node SDK's (packages/sdk-node/src/worker/redact.ts), checked
// by sdks/contract/redaction.json. The others are the Python SDK's additions
// (sdks/python/src/bugbuster/redact.py): API keys and passwords that error messages leak.
//
// Go's regexp package runs in linear time, so unlike Python these need no bounded repeats to be
// safe on long input. Its repeat counts are capped at 1000, so open-ended ones use + instead.
package redact

import "regexp"

type rule struct {
	pattern     *regexp.Regexp
	replacement string
}

var rules = []rule{
	// Before emails: "user:password@host" looks like one.
	{regexp.MustCompile(`(://)[^\s/@]{1,256}@`), "${1}[redacted]@"},
	{regexp.MustCompile(`\b(?:sk|pk|rk)-[A-Za-z0-9_*-]{8,256}`), "[redacted-key]"},
	{regexp.MustCompile(`\bbb_[A-Za-z0-9_-]{16,256}`), "[redacted-key]"},
	{regexp.MustCompile(`\b(?:AKIA|ASIA)[A-Z0-9]{16}\b`), "[redacted-key]"},
	{
		regexp.MustCompile(`(?i)\b(\w{0,64}(?:password|passwd|secret|api_?key|access_?token))` +
			`(["']?\s{0,4}[=:]\s{0,4}["']?)[^\s"',;&)]{1,256}`),
		"${1}${2}[redacted]",
	},
	// Shared with the Node SDK.
	{regexp.MustCompile(`[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}`), "[redacted-email]"},
	{regexp.MustCompile(`(?i)\b(?:Bearer|token)\s+[A-Za-z0-9\-._~+/]+=*`), "[redacted-token]"},
	{regexp.MustCompile(`\b(?:\d[ -]*?){13,16}\b`), "[redacted-number]"},
}

// String returns text with every match replaced by a [redacted-...] marker.
func String(text string) string {
	for _, r := range rules {
		text = r.pattern.ReplaceAllString(text, r.replacement)
	}
	return text
}
