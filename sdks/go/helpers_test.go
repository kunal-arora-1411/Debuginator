package bugbuster

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/contract"
	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/transport"
	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/wire"
)

// fakeTransport records what is sent, and answers as told.
type fakeTransport struct {
	mu         sync.Mutex
	payloads   [][]byte
	directives []*transport.Directives // returned in turn; nil once used up
	fail       error
	block      chan struct{} // if set, Send waits for it to close, or for ctx
}

func (f *fakeTransport) Send(ctx context.Context, payload []byte) (*transport.Directives, error) {
	if f.block != nil {
		select {
		case <-f.block:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.fail != nil {
		return nil, f.fail
	}
	f.payloads = append(f.payloads, append([]byte(nil), payload...))
	if len(f.directives) > 0 {
		d := f.directives[0]
		f.directives = f.directives[1:]
		return d, nil
	}
	return nil, nil
}

func (f *fakeTransport) setDirectives(d ...*transport.Directives) {
	f.mu.Lock()
	f.directives = d
	f.mu.Unlock()
}

func (f *fakeTransport) setFail(err error) {
	f.mu.Lock()
	f.fail = err
	f.mu.Unlock()
}

// sentItem is one decoded line.
type sentItem struct {
	Type     string          `json:"type"`
	Priority wire.Priority   `json:"priority"`
	Payload  json.RawMessage `json:"payload"`
}

type sentFold struct {
	Fingerprint string         `json:"fingerprint"`
	Count       int            `json:"count"`
	Exemplars   []string       `json:"exemplars"`
	Service     string         `json:"service"`
	Release     string         `json:"release"`
	CausedBy    map[string]int `json:"causedBy"`
}

// items decodes everything sent so far, checking each line against the shared JSON Schema.
func (f *fakeTransport) items(t *testing.T) []sentItem {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	schema := contract.LoadSchema(t)
	var out []sentItem
	for _, payload := range f.payloads {
		if !bytes.HasSuffix(payload, []byte("\n")) {
			t.Errorf("a batch should end with a line break: %q", payload)
		}
		for _, line := range bytes.Split(bytes.TrimSuffix(payload, []byte("\n")), []byte("\n")) {
			if err := schema.Validate(line); err != nil {
				t.Errorf("sent a line the backend would not accept:\n%s\n%v", line, err)
			}
			var item sentItem
			if err := json.Unmarshal(line, &item); err != nil {
				t.Fatal(err)
			}
			out = append(out, item)
		}
	}
	return out
}

func (f *fakeTransport) reset() {
	f.mu.Lock()
	f.payloads = nil
	f.mu.Unlock()
}

func ofType(items []sentItem, typ string) []sentItem {
	var out []sentItem
	for _, it := range items {
		if it.Type == typ {
			out = append(out, it)
		}
	}
	return out
}

func decodeAs[T any](t *testing.T, raw json.RawMessage) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// start initializes the SDK with a fake transport, and closes it when the test ends.
func start(t *testing.T, opts Options) *fakeTransport {
	t.Helper()
	fake, ok := opts.transport.(*fakeTransport)
	if !ok {
		fake = &fakeTransport{}
		opts.transport = fake
	}
	if opts.Project == "" {
		opts.Project = "orders-api"
	}
	if opts.FlushInterval == 0 {
		opts.FlushInterval = time.Hour // tests flush when they choose
	}
	if err := Init(opts); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { Close(context.Background()) })
	return fake
}

func flushOrFail(t *testing.T) {
	t.Helper()
	if !Flush(context.Background()) {
		t.Fatal("Flush reported that not everything was sent")
	}
}

var errBoom = errors.New("boom")
