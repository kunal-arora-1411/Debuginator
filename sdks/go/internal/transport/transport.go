// Package transport delivers encoded batches: to the BugBuster Agent on the same machine, or
// straight to the backend over HTTPS (ingest-pipeline.md §6.3).
package transport

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Directives is what the backend asks of the SDK in its response headers
// (packages/types/src/headers.ts). Only the HTTPS transport receives any: the Agent's protocol
// is one-way today, as it is for the Node and Python SDKs.
type Directives struct {
	// ErrorSampleRate is the share of errors to keep, 0 to 1.
	ErrorSampleRate float64
	// Suppressed lists fingerprints to send counts for, but no examples, for 10 minutes.
	Suppressed []string
	// RetryAfter asks the SDK to pause sending.
	RetryAfter time.Duration
}

// SuppressionWindow is SUPPRESSION_WINDOW_MS in headers.ts.
const SuppressionWindow = 10 * time.Minute

// Header names, exact wire constants from headers.ts.
const (
	HeaderSampleDirective     = "X-BB-Sample-Directive"
	HeaderSuppressFingerprint = "X-BB-Suppress-Fingerprints"
	HeaderRetryAfter          = "X-BB-Retry-After"
)

// Transport delivers one batch of NDJSON.
type Transport interface {
	// Send delivers payload, giving up when ctx is done. Directives is nil when the transport
	// receives none. A failed send returns an error and is not retried by the caller.
	Send(ctx context.Context, payload []byte) (*Directives, error)
}

// ErrRejected marks a failure that would happen again on a retry, such as a wrong API key.
var ErrRejected = errors.New("rejected")

// ParseDirectives reads the backend's response headers. Anything malformed is ignored, as in
// parseDirectivesFromHeaders in packages/sdk-node/src/transport/http-transport.ts.
func ParseDirectives(h http.Header) *Directives {
	d := &Directives{ErrorSampleRate: 1}

	if raw := h.Get(HeaderSampleDirective); raw != "" {
		var sample map[string]any
		if json.Unmarshal([]byte(raw), &sample) == nil {
			if rate, ok := sample["error"].(float64); ok && rate >= 0 && rate <= 1 {
				d.ErrorSampleRate = rate
			}
		}
	}

	if raw := h.Get(HeaderSuppressFingerprint); raw != "" {
		var list []any
		if json.Unmarshal([]byte(raw), &list) == nil {
			for _, v := range list {
				if fp, ok := v.(string); ok && fp != "" {
					d.Suppressed = append(d.Suppressed, fp)
				}
			}
		}
	}

	if raw := strings.TrimSpace(h.Get(HeaderRetryAfter)); raw != "" {
		if seconds, err := strconv.ParseFloat(raw, 64); err == nil && seconds > 0 && seconds < 1e6 {
			d.RetryAfter = time.Duration(seconds * float64(time.Second))
		}
	}
	return d
}
