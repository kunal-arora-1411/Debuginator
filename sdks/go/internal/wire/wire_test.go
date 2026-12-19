package wire

import (
	"bytes"
	"encoding/json"
	"math"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/contract"
)

var moment = time.Date(2026, 1, 2, 3, 4, 5, 123456789, time.FixedZone("IST", 5*3600+1800))

func service() Service {
	return Service{Name: "orders-api", Version: "1.4.2", Environment: "production"}
}

// Every kind of item the SDK builds, including ones with nothing optional set.
func sampleItems() []Item {
	return []Item{
		{Type: TypeFold, Priority: PriorityNewError, Payload: FoldDelta{
			Fingerprint:       "fp_0123456789abcdef",
			WindowStart:       Time(moment),
			WindowEnd:         Time(moment.Add(5 * time.Second)),
			Count:             3,
			UserIDs:           []string{"user-1"},
			EndpointCounts:    map[string]int{"POST /orders": 3},
			DurationSamplesMs: []float64{12.5, 40, math.NaN(), math.Inf(1)},
			Release:           "1.4.2",
			Service:           "orders-api",
			Exemplars:         []string{"event-1"},
			CausedBy:          map[string]int{"fp_fedcba9876543210": 2},
		}},
		// nil collections must still be sent as [] and {}
		{Type: TypeFold, Priority: PriorityCount, Payload: FoldDelta{
			Fingerprint: "fp_fedcba9876543210",
			WindowStart: Time(moment),
			WindowEnd:   Time(moment),
			Count:       1,
		}},
		{Type: TypeExemplar, Priority: PriorityNewError, Payload: Event{
			EventID:      "event-1",
			Fingerprint:  "fp_0123456789abcdef",
			ExemplarRole: RoleNovelStack,
			Timestamp:    Time(moment),
			Type:         EventException,
			Trace:        Trace{TraceID: strings.Repeat("a", 32), SpanID: strings.Repeat("b", 16), ParentSpanID: strings.Repeat("c", 16)},
			Service:      service(),
			Source:       Source{Function: "billing.(*Service).Charge", File: "/app/billing/charge.go", Line: 42},
			Error:        &ErrorDetails{Type: "*billing.DeclinedError", Code: "502", Message: "card declined\nby <bank>", Stacktrace: "goroutine 1 [running]:\n..."},
			CausedBy:     "fp_fedcba9876543210",
		}},
		{Type: TypeExemplar, Priority: PriorityExemplar, Payload: Event{
			EventID:      "event-2",
			Fingerprint:  "fp_fedcba9876543210",
			ExemplarRole: RoleFirst,
			Timestamp:    Time(moment),
			Type:         EventMessage,
			Trace:        Trace{TraceID: strings.Repeat("a", 32), SpanID: strings.Repeat("b", 16)},
			Service:      service(),
			Source:       Source{Function: "main.restock", File: "/app/stock.go", Line: 7},
		}},
		{Type: TypeLog, Priority: PriorityForLog(LevelInfo), Payload: LogEntry{
			LogID:     "log-1",
			Timestamp: Time(moment),
			Level:     LevelInfo,
			Message:   "order placed",
			Fields:    map[string]any{"orderId": 17, "ok": true},
			Trace:     &LogTrace{TraceID: strings.Repeat("a", 32)},
			Service:   service(),
		}},
		{Type: TypeLog, Priority: PriorityForLog(LevelDebug), Payload: LogEntry{
			LogID: "log-2", Timestamp: Time(moment), Level: LevelDebug, Message: "", Service: service(),
		}},
		{Type: TypeMeta, Priority: PriorityCount, Payload: DropCounters{DroppedBufferFull: 4, SelfCPUPct: 0.5}},
	}
}

func TestEncodedItemsMatchTheSchema(t *testing.T) {
	schema := contract.LoadSchema(t)
	data, skipped := Encode(sampleItems())
	if skipped != 0 {
		t.Fatalf("%d items could not be encoded", skipped)
	}
	lines := bytes.Split(bytes.TrimSuffix(data, []byte("\n")), []byte("\n"))
	if len(lines) != len(sampleItems()) {
		t.Fatalf("got %d lines, want %d", len(lines), len(sampleItems()))
	}
	for _, line := range lines {
		if err := schema.Validate(line); err != nil {
			t.Errorf("%s\n%v", line, err)
		}
	}
}

// Decoding the shared examples into Go's types and encoding them again must give back the same
// JSON. A field missing from a Go struct, or named differently, would be lost on the way.
func TestSharedExamplesRoundTrip(t *testing.T) {
	for _, line := range contract.Lines(t, "examples.ndjson") {
		var head struct {
			Type     string          `json:"type"`
			Priority Priority        `json:"priority"`
			Payload  json.RawMessage `json:"payload"`
		}
		if err := json.Unmarshal(line, &head); err != nil {
			t.Fatal(err)
		}
		var payload any
		switch head.Type {
		case TypeFold:
			payload = decode[foldDeltaJSON](t, head.Payload).delta()
		case TypeExemplar:
			payload = decode[Event](t, head.Payload)
		case TypeLog:
			payload = decode[LogEntry](t, head.Payload)
		case TypeMeta:
			payload = decode[DropCounters](t, head.Payload)
		default:
			t.Fatalf("unknown item type %q", head.Type)
		}
		data, _ := Encode([]Item{{Type: head.Type, Priority: head.Priority, Payload: payload}})
		if !sameJSON(t, line, data) {
			t.Errorf("round trip changed the item\n in  %s\n out %s", line, data)
		}
	}
}

func TestTimesEndInZWithMilliseconds(t *testing.T) {
	got, _ := json.Marshal(Time(moment))
	if want := `"2026-01-01T21:34:05.123Z"`; string(got) != want {
		t.Fatalf("got %s, want %s", got, want)
	}
}

func TestEncodeEscapesLineBreaks(t *testing.T) {
	data, _ := Encode([]Item{{Type: TypeLog, Priority: 1, Payload: LogEntry{
		LogID: "l", Timestamp: Time(moment), Level: LevelInfo, Message: "a\nb\r\nc d", Service: service(),
	}}})
	if n := bytes.Count(data, []byte("\n")); n != 1 {
		t.Fatalf("one item should be one line, got %d line breaks in %q", n, data)
	}
}

func TestEncodeSkipsWhatCannotBeEncoded(t *testing.T) {
	data, skipped := Encode([]Item{
		{Type: TypeLog, Priority: 1, Payload: LogEntry{LogID: "l", Timestamp: Time(moment), Level: LevelInfo, Fields: map[string]any{"bad": make(chan int)}, Service: service()}},
		{Type: TypeMeta, Priority: 3, Payload: DropCounters{}},
	})
	if skipped != 1 || bytes.Count(data, []byte("\n")) != 1 {
		t.Fatalf("want the bad item skipped and the other kept, got skipped=%d data=%q", skipped, data)
	}
}

func TestSplitIntoBatches(t *testing.T) {
	line := func(n int) []byte { return bytes.Repeat([]byte("x"), n) }
	batches := SplitIntoBatches([][]byte{line(100), line(100), line(1000), line(10)}, 400)
	var sizes []int
	for _, b := range batches {
		sizes = append(sizes, len(b))
	}
	// 164+164 fits in 400; the 1064-byte line goes alone; the last one starts a new batch.
	if want := []int{2, 1, 1}; !reflect.DeepEqual(sizes, want) {
		t.Fatalf("batch sizes = %v, want %v", sizes, want)
	}
	if SplitIntoBatches(nil, 400) != nil {
		t.Fatal("no lines should give no batches")
	}
}

// foldDeltaJSON decodes a fold delta; FoldDelta itself only encodes.
type foldDeltaJSON struct {
	Fingerprint       string         `json:"fingerprint"`
	WindowStart       Time           `json:"windowStart"`
	WindowEnd         Time           `json:"windowEnd"`
	Count             int            `json:"count"`
	UserIDs           []string       `json:"userIds"`
	EndpointCounts    map[string]int `json:"endpointCounts"`
	DurationSamplesMs []float64      `json:"durationSamplesMs"`
	Release           string         `json:"release"`
	Service           string         `json:"service"`
	Exemplars         []string       `json:"exemplars"`
	CausedBy          map[string]int `json:"causedBy"`
}

func (d foldDeltaJSON) delta() FoldDelta { return FoldDelta(d) }

func decode[T any](t *testing.T, data []byte) T {
	t.Helper()
	var v T
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields() // a field Go doesn't know would be dropped on the way out
	if err := dec.Decode(&v); err != nil {
		t.Fatalf("decoding %s: %v", data, err)
	}
	return v
}

func sameJSON(t *testing.T, a, b []byte) bool {
	t.Helper()
	var x, y any
	if err := json.Unmarshal(a, &x); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &y); err != nil {
		t.Fatal(err)
	}
	return reflect.DeepEqual(x, y)
}
