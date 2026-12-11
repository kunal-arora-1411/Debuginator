package bugbuster

import (
	"bytes"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/contract"
)

var update = flag.Bool("update", false, "rewrite sdks/contract/go.ndjson")

// The sample of what this SDK sends, committed as sdks/contract/go.ndjson, where the Node tests
// check it against the Zod schemas. After changing what the SDK sends, regenerate it:
//
//	go test -run TestContractSample -update
func TestContractSample(t *testing.T) {
	got := sample(t)
	path := filepath.Join(contract.Dir(), "go.ndjson")
	if *update {
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (run: go test -run TestContractSample -update)", err)
	}
	if !bytes.Equal(bytes.ReplaceAll(want, []byte("\r\n"), []byte("\n")), got) {
		t.Errorf("sdks/contract/go.ndjson is out of date: run go test -run TestContractSample -update\ngot:\n%s", got)
	}
}

// sample runs the SDK with a fixed clock and ids, and returns everything it sent.
func sample(t *testing.T) []byte {
	clock := time.Date(2025, 12, 11, 10, 0, 0, 500_000_000, time.UTC)
	ids, hex := 0, 0
	fake := start(t, Options{Release: "abc123", clock: func() time.Time { return clock }})
	c := current.Load()
	c.newID = func() string { ids++; return fmt.Sprintf("00000000-0000-0000-0000-%012d", ids) }
	c.randomHex = func(n int) string { hex++; return fmt.Sprintf("%0*d", n*2, hex) }

	inGoroutine(func() {
		for range 3 {
			CaptureError(fmt.Errorf("charge order 17: %w", errDeclined))
		}
	})
	inGoroutine(func() { CaptureMessage("stock is low") })
	inGoroutine(func() {
		defer func() { _ = recover() }()
		defer Recover()
		panic("order 17 is broken")
	})
	flushOrFail(t)
	inGoroutine(func() { CaptureError(errDeclined) }) // a different line: a different issue
	flushOrFail(t)

	fake.mu.Lock()
	defer fake.mu.Unlock()
	out := bytes.Join(fake.payloads, nil)
	// Paths on the machine that ran this would differ from one machine to the next.
	_, file, _, _ := runtime.Caller(0)
	out = bytes.ReplaceAll(out, []byte(strings.TrimSuffix(filepath.ToSlash(filepath.Dir(file)), "/")), []byte("/app"))
	// How full the buffer got depends on how fast the background goroutine ran.
	return highWater.ReplaceAll(out, []byte(`"bufferHighWaterBytes":2048`))
}

var highWater = regexp.MustCompile(`"bufferHighWaterBytes":[1-9][0-9]*`)

var errDeclined = &declinedError{"card declined"}

type declinedError struct{ reason string }

func (e *declinedError) Error() string { return e.reason }

// inGoroutine runs f on a new goroutine, whose stack starts at f, so the sample does not depend
// on how the test was started.
func inGoroutine(f func()) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		f()
	}()
	<-done
}
