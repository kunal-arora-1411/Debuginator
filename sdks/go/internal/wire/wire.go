// Package wire is what the SDK sends to BugBuster, byte for byte.
//
// The types mirror the Zod schemas in packages/types (envelope.ts, event.ts, issue.ts and
// log.ts). The backend trusts errors without validating them, so a field that is misnamed,
// missing or null here is stored wrong or fails the whole request. sdks/contract checks this.
package wire

import (
	"bytes"
	"encoding/json"
	"math"
	"time"
)

// Priority is the shed-ladder byte on every item (packages/types/src/envelope.ts). Under
// pressure the ingest edge drops low priorities first, without reading the payload.
type Priority uint8

const (
	PriorityDebugLog Priority = 0
	PriorityInfoLog  Priority = 1
	PriorityExemplar Priority = 2 // an example of an error already known; sheddable
	PriorityCount    Priority = 3 // fold deltas, meta, and warn/error log lines
	Priority5xx      Priority = 8 // an example from a 5xx response; never shed
	PriorityNewError Priority = 9 // anything about a fingerprint seen for the first time; never shed
)

// Item types, the `type` field of each line.
const (
	TypeFold     = "fold"
	TypeExemplar = "exemplar"
	TypeMeta     = "meta"
	TypeLog      = "log"
)

// Exemplar roles (ExemplarRoleSchema): why an example was kept.
const (
	RoleFirst         = "first"
	RoleLast          = "last"
	RoleSlowest       = "slowest"
	RoleOnePerRelease = "one-per-release"
	RoleNovelStack    = "one-novel-stack"
)

// Event types (EventTypeSchema).
const (
	EventException = "exception"
	EventMessage   = "message"
)

// Item is one line of the NDJSON stream.
type Item struct {
	Type     string   `json:"type"`
	Priority Priority `json:"priority"`
	Payload  any      `json:"payload"`
}

// Trace is TraceContextSchema.
type Trace struct {
	TraceID      string `json:"traceId"`
	SpanID       string `json:"spanId"`
	ParentSpanID string `json:"parentSpanId,omitempty"`
}

// Service is ServiceContextSchema. Every field is required and non-empty.
type Service struct {
	Name        string `json:"name"`
	Version     string `json:"version"`
	Environment string `json:"environment"`
}

// Source is SourceLocationSchema: where the error happened, as shown in the dashboard.
type Source struct {
	Function string `json:"function"`
	File     string `json:"file"`
	Line     int    `json:"line"`
}

// ErrorDetails is ErrorDetailsSchema.
type ErrorDetails struct {
	Type       string `json:"type"`
	Code       string `json:"code,omitempty"`
	Message    string `json:"message"`
	Stacktrace string `json:"stacktrace"`
}

// Event is BugBusterEventSchema: one full example of an error (an "exemplar").
type Event struct {
	EventID      string        `json:"eventId"`
	Fingerprint  string        `json:"fingerprint"`
	ExemplarRole string        `json:"exemplarRole"`
	Timestamp    Time          `json:"timestamp"`
	Type         string        `json:"type"`
	Trace        Trace         `json:"trace"`
	Service      Service       `json:"service"`
	Source       Source        `json:"source"`
	Error        *ErrorDetails `json:"error,omitempty"`
	CausedBy     string        `json:"causedBy,omitempty"`
}

// FoldDelta is FoldDeltaSchema: how often one fingerprint happened in one window.
type FoldDelta struct {
	Fingerprint       string
	WindowStart       Time
	WindowEnd         Time
	Count             int
	UserIDs           []string
	EndpointCounts    map[string]int
	DurationSamplesMs []float64
	Release           string
	Service           string
	Exemplars         []string
	CausedBy          map[string]int
}

// MarshalJSON writes the required collections as [] and {} rather than null, which the
// schema rejects, and leaves out non-finite durations, which JSON cannot represent.
func (d FoldDelta) MarshalJSON() ([]byte, error) {
	durations := make([]float64, 0, len(d.DurationSamplesMs))
	for _, ms := range d.DurationSamplesMs {
		if !math.IsNaN(ms) && !math.IsInf(ms, 0) && ms >= 0 {
			durations = append(durations, ms)
		}
	}
	return json.Marshal(struct {
		Fingerprint       string         `json:"fingerprint"`
		WindowStart       Time           `json:"windowStart"`
		WindowEnd         Time           `json:"windowEnd"`
		Count             int            `json:"count"`
		UserIDs           []string       `json:"userIds"`
		EndpointCounts    map[string]int `json:"endpointCounts"`
		DurationSamplesMs []float64      `json:"durationSamplesMs"`
		Release           string         `json:"release,omitempty"`
		Service           string         `json:"service,omitempty"`
		Exemplars         []string       `json:"exemplars"`
		CausedBy          map[string]int `json:"causedBy,omitempty"`
	}{
		Fingerprint:       d.Fingerprint,
		WindowStart:       d.WindowStart,
		WindowEnd:         d.WindowEnd,
		Count:             d.Count,
		UserIDs:           orEmpty(d.UserIDs),
		EndpointCounts:    orEmptyMap(d.EndpointCounts),
		DurationSamplesMs: durations,
		Release:           d.Release,
		Service:           d.Service,
		Exemplars:         orEmpty(d.Exemplars),
		CausedBy:          d.CausedBy,
	})
}

// DropCounters is DropCountersSchema, sent once per flush as a meta item. The Agent and
// backend add up every meta item they receive, so sending one twice over-reports drops.
type DropCounters struct {
	DroppedBufferFull    int     `json:"droppedBufferFull"`
	DroppedQuota         int     `json:"droppedQuota"`
	SampledOut           int     `json:"sampledOut"`
	BufferHighWaterBytes int     `json:"bufferHighWaterBytes"`
	SelfCPUPct           float64 `json:"selfCpuPct"`
	ConfigVersion        int     `json:"configVersion"`
}

// Log levels (LogLevelSchema).
const (
	LevelDebug = "debug"
	LevelInfo  = "info"
	LevelWarn  = "warn"
	LevelError = "error"
)

// LogTrace is LogTraceSchema.
type LogTrace struct {
	TraceID string `json:"traceId"`
	SpanID  string `json:"spanId,omitempty"`
}

// LogEntry is LogEntrySchema: one log line. Logs are never fingerprinted or folded.
type LogEntry struct {
	LogID     string         `json:"logId"`
	Timestamp Time           `json:"timestamp"`
	Level     string         `json:"level"`
	Message   string         `json:"message"`
	Fields    map[string]any `json:"fields,omitempty"`
	Trace     *LogTrace      `json:"trace,omitempty"`
	Service   Service        `json:"service"`
}

// PriorityForLog follows the shed ladder: debug 0, info 1, warn and error 3.
func PriorityForLog(level string) Priority {
	switch level {
	case LevelDebug:
		return PriorityDebugLog
	case LevelInfo:
		return PriorityInfoLog
	default:
		return PriorityCount
	}
}

// Time is a moment written the way the backend accepts it: UTC, milliseconds, ending in Z.
// Go's own RFC 3339 output can end in +00:00 or carry nanoseconds, which Zod rejects.
type Time time.Time

const timeLayout = "2006-01-02T15:04:05.000Z"

// MarshalJSON implements json.Marshaler.
func (t Time) MarshalJSON() ([]byte, error) {
	return []byte(`"` + time.Time(t).UTC().Format(timeLayout) + `"`), nil
}

// UnmarshalJSON implements json.Unmarshaler, for tests and fixtures.
func (t *Time) UnmarshalJSON(data []byte) error {
	var text string
	if err := json.Unmarshal(data, &text); err != nil {
		return err
	}
	parsed, err := time.Parse(time.RFC3339Nano, text)
	if err != nil {
		return err
	}
	*t = Time(parsed)
	return nil
}

// Encode writes items as NDJSON: one JSON object per line, each ending in "\n"
// (packages/types/src/codec.ts). encoding/json escapes line breaks inside strings, so a line
// boundary is always an item boundary, and a stream cut short loses only its last item.
//
// An item that cannot be encoded is left out rather than failing the batch; the count of
// items left out is returned so the caller can report them as drops.
func Encode(items []Item) (data []byte, skipped int) {
	var buf bytes.Buffer
	for _, item := range items {
		line, err := json.Marshal(item)
		if err != nil {
			skipped++
			continue
		}
		buf.Write(line)
		buf.WriteByte('\n')
	}
	return buf.Bytes(), skipped
}

// framingOverheadBytes matches splitIntoBatches in packages/types/src/codec.ts.
const framingOverheadBytes = 64

// SplitIntoBatches groups encoded lines into batches of at most maxBytes, so no request is
// over the backend's size limit (it rejects an oversized one whole, with 413). A line larger
// than maxBytes on its own still gets a batch of its own: nothing is dropped here.
func SplitIntoBatches(lines [][]byte, maxBytes int) [][][]byte {
	var batches [][][]byte
	var current [][]byte
	size := 0
	for _, line := range lines {
		n := len(line) + framingOverheadBytes
		if len(current) > 0 && size+n > maxBytes {
			batches = append(batches, current)
			current, size = nil, 0
		}
		current = append(current, line)
		size += n
	}
	if len(current) > 0 {
		batches = append(batches, current)
	}
	return batches
}

func orEmpty[T any](s []T) []T {
	if s == nil {
		return []T{}
	}
	return s
}

func orEmptyMap(m map[string]int) map[string]int {
	if m == nil {
		return map[string]int{}
	}
	return m
}
