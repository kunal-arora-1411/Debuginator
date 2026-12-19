package transport

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"sync/atomic"
	"testing"
	"time"
)

func init() {
	retryBase = time.Millisecond
	retryMax = 5 * time.Millisecond
}

func TestParseDirectives(t *testing.T) {
	h := http.Header{}
	h.Set(HeaderSampleDirective, `{"error":0.25,"log":0.1,"span":0}`)
	h.Set(HeaderSuppressFingerprint, `["fp_0123456789abcdef", 7, ""]`)
	h.Set(HeaderRetryAfter, "30")
	got := ParseDirectives(h)
	want := &Directives{ErrorSampleRate: 0.25, Suppressed: []string{"fp_0123456789abcdef"}, RetryAfter: 30 * time.Second}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestParseDirectivesIgnoresNonsense(t *testing.T) {
	h := http.Header{}
	h.Set(HeaderSampleDirective, `{"error":7}`)
	h.Set(HeaderSuppressFingerprint, `not json`)
	h.Set(HeaderRetryAfter, "-5")
	got := ParseDirectives(h)
	if got.ErrorSampleRate != 1 || got.Suppressed != nil || got.RetryAfter != 0 {
		t.Fatalf("malformed headers should leave the defaults, got %+v", got)
	}
}

func TestHTTPSendsAndReadsDirectives(t *testing.T) {
	var body []byte
	var header http.Header
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ = io.ReadAll(r.Body)
		header = r.Header
		w.Header().Set(HeaderSuppressFingerprint, `["fp_0123456789abcdef"]`)
		w.WriteHeader(http.StatusAccepted)
	}))
	defer server.Close()

	d, err := NewHTTP(server.URL+"/ingest", "bb_key", "bugbuster-go/test").Send(context.Background(), []byte("{}\n"))
	if err != nil {
		t.Fatal(err)
	}
	if string(body) != "{}\n" {
		t.Errorf("body = %q", body)
	}
	if header.Get("Authorization") != "Bearer bb_key" || header.Get("Content-Type") != "application/x-ndjson" || header.Get("User-Agent") != "bugbuster-go/test" {
		t.Errorf("headers = %v", header)
	}
	if d == nil || len(d.Suppressed) != 1 {
		t.Errorf("directives = %+v", d)
	}
}

func TestHTTPRetriesServerErrors(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) < 3 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	if _, err := NewHTTP(server.URL, "k", "ua").Send(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 3 {
		t.Errorf("calls = %d, want 3", calls.Load())
	}
}

func TestHTTPGivesUpAfterMaxRetries(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer server.Close()

	if _, err := NewHTTP(server.URL, "k", "ua").Send(context.Background(), nil); err == nil {
		t.Fatal("want an error")
	}
	if calls.Load() != MaxRetries+1 {
		t.Errorf("calls = %d, want %d", calls.Load(), MaxRetries+1)
	}
}

func TestHTTPDoesNotRetryRefusalsOrFollowRedirects(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusRequestEntityTooLarge, http.StatusFound} {
		var calls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			if status == http.StatusFound {
				w.Header().Set("Location", "/elsewhere")
			}
			w.WriteHeader(status)
		}))
		_, err := NewHTTP(server.URL, "k", "ua").Send(context.Background(), nil)
		server.Close()
		if !errors.Is(err, ErrRejected) {
			t.Errorf("HTTP %d: err = %v, want ErrRejected", status, err)
		}
		if calls.Load() != 1 {
			t.Errorf("HTTP %d: calls = %d, want 1", status, calls.Load())
		}
	}
}

func TestHTTPStopsWhenContextEnds(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()
	retryBase, retryMax = time.Second, time.Second
	defer func() { retryBase, retryMax = time.Millisecond, 5*time.Millisecond }()

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	started := time.Now()
	if _, err := NewHTTP(server.URL, "k", "ua").Send(ctx, nil); err == nil {
		t.Fatal("want an error")
	}
	if elapsed := time.Since(started); elapsed > 500*time.Millisecond {
		t.Errorf("took %v after the context ended", elapsed)
	}
}

// listen starts a fake Agent that reads each connection to its end, as uds-server.ts does.
func listen(t *testing.T) (string, <-chan []byte) {
	t.Helper()
	dir, err := os.MkdirTemp("", "bb") // short: socket paths are limited to about 100 bytes
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	path := filepath.Join(dir, "agent.sock")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Skipf("no Unix sockets here: %v", err)
	}
	t.Cleanup(func() { ln.Close() })
	received := make(chan []byte, 4)
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			data, _ := io.ReadAll(conn)
			conn.Close()
			received <- data
		}
	}()
	return path, received
}

func TestAgentDeliversTheWholeBatch(t *testing.T) {
	path, received := listen(t)
	payload := []byte(`{"type":"meta"}` + "\n")
	d, err := (&Agent{SocketPath: path}).Send(context.Background(), payload)
	if err != nil {
		t.Fatal(err)
	}
	if d != nil {
		t.Errorf("the Agent sends no directives, got %+v", d)
	}
	select {
	case got := <-received:
		if string(got) != string(payload) {
			t.Errorf("Agent received %q", got)
		}
	case <-time.After(time.Second):
		t.Fatal("the Agent received nothing")
	}
}

func TestAgentAvailableSeesARealSocket(t *testing.T) {
	path, _ := listen(t)
	if want := runtime.GOOS != "windows"; AgentAvailable(path) != want {
		t.Errorf("AgentAvailable = %v, want %v", !want, want)
	}
}

func TestAgentUnreachable(t *testing.T) {
	path := filepath.Join(t.TempDir(), "missing.sock")
	if AgentAvailable(path) {
		t.Error("a missing socket should not be available")
	}
	if _, err := (&Agent{SocketPath: path}).Send(context.Background(), nil); err == nil {
		t.Error("want an error")
	}
}

func TestAgentAvailableNeedsASocket(t *testing.T) {
	file := filepath.Join(t.TempDir(), "plain-file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if AgentAvailable(file) {
		t.Error("a plain file is not an Agent")
	}
}
