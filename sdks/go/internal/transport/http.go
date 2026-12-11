package transport

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"time"
)

// Defaults from packages/types/src/config.ts.
const (
	ConnectTimeout = 2 * time.Second
	AttemptTimeout = 10 * time.Second
	MaxRetries     = 3
)

// Waits between retries; variables so tests can shorten them.
var (
	retryBase = 500 * time.Millisecond
	retryMax  = 8 * time.Second
)

// HTTP posts each batch straight to the backend's /ingest, for hosts with no Agent.
type HTTP struct {
	URL       string
	APIKey    string
	UserAgent string
	client    *http.Client
}

// NewHTTP returns a transport that posts to url with the given API key.
func NewHTTP(url, apiKey, userAgent string) *HTTP {
	return &HTTP{
		URL:       url,
		APIKey:    apiKey,
		UserAgent: userAgent,
		client: &http.Client{
			Transport: &http.Transport{
				Proxy:                 http.ProxyFromEnvironment,
				DialContext:           (&net.Dialer{Timeout: ConnectTimeout}).DialContext,
				TLSHandshakeTimeout:   ConnectTimeout,
				ResponseHeaderTimeout: AttemptTimeout,
				MaxIdleConns:          2,
				IdleConnTimeout:       90 * time.Second,
				ForceAttemptHTTP2:     true,
			},
			// A redirect would be followed as a GET with no body, carrying the API key along.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
}

// Send implements Transport. 5xx responses and network failures are retried up to MaxRetries
// times with a random wait, so many processes don't all retry at once. Anything else that is
// not 2xx would fail the same way again, so it is not retried (ingest-pipeline.md §7.2).
func (h *HTTP) Send(ctx context.Context, payload []byte) (*Directives, error) {
	var failure error
	for attempt := 0; ; attempt++ {
		directives, err := h.post(ctx, payload)
		if err == nil {
			return directives, nil
		}
		if errors.Is(err, ErrRejected) {
			return nil, err
		}
		failure = err
		if attempt >= MaxRetries || ctx.Err() != nil {
			break
		}
		wait := rand.N(min(retryMax, retryBase<<attempt))
		select {
		case <-ctx.Done():
		case <-time.After(wait):
		}
	}
	return nil, fmt.Errorf("BugBuster is unreachable: %w", failure)
}

func (h *HTTP) post(ctx context.Context, payload []byte) (*Directives, error) {
	ctx, cancel := context.WithTimeout(ctx, AttemptTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, h.URL, bytes.NewReader(payload))
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrRejected, err)
	}
	req.Header.Set("Authorization", "Bearer "+h.APIKey)
	req.Header.Set("Content-Type", "application/x-ndjson")
	req.Header.Set("User-Agent", h.UserAgent)

	resp, err := h.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10)) // lets the connection be reused

	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return ParseDirectives(resp.Header), nil
	case resp.StatusCode >= 500:
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	default:
		return nil, fmt.Errorf("%w: BugBuster refused the data: HTTP %d", ErrRejected, resp.StatusCode)
	}
}
