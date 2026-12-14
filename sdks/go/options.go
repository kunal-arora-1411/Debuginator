package bugbuster

import (
	"errors"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/transport"
)

// Defaults, from packages/types/src/config.ts where the Node SDK has the same setting.
const (
	DefaultAgentSocketPath     = "/var/run/bugbuster/agent.sock"
	DefaultEnvironment         = "production"
	DefaultBufferSize          = 4096
	DefaultMaxLiveFingerprints = 10_000
	DefaultFlushInterval       = 5 * time.Second
	DefaultFlushTimeout        = 2 * time.Second
	defaultMaxBatchBytes       = 512 * 1024
)

// Options configures Init. Only Project is required: the rest fall back to environment
// variables, then to defaults.
type Options struct {
	// Project is this service's name in the dashboard. Required.
	Project string

	// APIKey is your organization's API key. Default: $BUGBUSTER_API_KEY. Without one, nothing
	// is reported, so leave it unset on your own machine and in tests.
	APIKey string
	// BackendURL is your BugBuster address, such as https://bugbuster.example.com, with or
	// without /ingest. Default: $BUGBUSTER_BACKEND_URL. Not needed when an Agent is running.
	BackendURL string
	// Environment, such as "staging". Default: $BUGBUSTER_ENVIRONMENT, then "production".
	Environment string
	// Release is your version or commit. Default: $BUGBUSTER_RELEASE.
	Release string

	// AgentSocketPath is where the BugBuster Agent listens. When an Agent is there, everything
	// goes through it; otherwise it is sent straight to BackendURL. On Windows it is always sent
	// straight to BackendURL. Default: /var/run/bugbuster/agent.sock.
	AgentSocketPath string

	// InAppInclude lists import paths of packages that are your app's own code even though they
	// are not in your main module, such as "github.com/acme/shared". The app's own code decides
	// how errors are grouped and where the dashboard says they happened.
	InAppInclude []string

	// ExcludeMessages leaves every error message out, for apps whose messages may contain
	// private data. Types and stacks are still sent.
	ExcludeMessages bool

	// Debug prints the SDK's own problems, such as a wrong API key, to stderr.
	Debug bool

	// BufferSize is how many captured errors can wait for the background goroutine. Past it,
	// errors are dropped and counted, never waited for. Each waiting error takes about 600
	// bytes plus its message. Default: 4096, about 2.4 MB.
	BufferSize int
	// MaxLiveFingerprints is how many different errors are counted separately between two
	// sends. Past it, new ones share one "__coarsened__" group. Default: 10,000.
	MaxLiveFingerprints int
	// FlushInterval is how often errors are sent. Default: 5 seconds.
	FlushInterval time.Duration

	// transport and clock replace the real ones, in tests.
	transport transport.Transport
	clock     func() time.Time
}

// resolve fills in defaults and environment variables. enabled is false when there is no API
// key: then nothing is reported, and that is not an error.
func (o Options) resolve() (resolved Options, enabled bool, err error) {
	o.Project = strings.TrimSpace(o.Project)
	if o.Project == "" {
		return o, false, errors.New("bugbuster: Options.Project is required")
	}
	o.APIKey = setting(o.APIKey, "BUGBUSTER_API_KEY")
	o.BackendURL = setting(o.BackendURL, "BUGBUSTER_BACKEND_URL")
	o.Environment = setting(o.Environment, "BUGBUSTER_ENVIRONMENT")
	if o.Environment == "" {
		o.Environment = DefaultEnvironment
	}
	o.Release = setting(o.Release, "BUGBUSTER_RELEASE")
	if o.AgentSocketPath == "" {
		o.AgentSocketPath = DefaultAgentSocketPath
	}
	if o.BufferSize <= 0 {
		o.BufferSize = DefaultBufferSize
	}
	if o.MaxLiveFingerprints <= 0 {
		o.MaxLiveFingerprints = DefaultMaxLiveFingerprints
	}
	if o.FlushInterval <= 0 {
		o.FlushInterval = DefaultFlushInterval
	}
	if o.transport != nil {
		return o, true, nil
	}
	if o.APIKey == "" {
		return o, false, nil
	}
	if !transport.AgentAvailable(o.AgentSocketPath) {
		if o.BackendURL, err = ingestURL(o.BackendURL); err != nil {
			return o, false, err
		}
	}
	return o, true, nil
}

func (o Options) newTransport() transport.Transport {
	if o.transport != nil {
		return o.transport
	}
	if transport.AgentAvailable(o.AgentSocketPath) {
		return &transport.Agent{SocketPath: o.AgentSocketPath}
	}
	return transport.NewHTTP(o.BackendURL, o.APIKey, "bugbuster-go/"+Version)
}

// setting is the value given, or else the environment variable. Blank counts as not set.
func setting(value, variable string) string {
	if value = strings.TrimSpace(value); value != "" {
		return value
	}
	return strings.TrimSpace(os.Getenv(variable))
}

// ingestURL accepts the backend's address with or without /ingest, as the dashboard shows it
// without.
func ingestURL(backendURL string) (string, error) {
	if backendURL == "" {
		return "", errors.New("bugbuster: no backend URL: set BUGBUSTER_BACKEND_URL or Options.BackendURL")
	}
	u, err := url.Parse(backendURL)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return "", errors.New("bugbuster: the backend URL must start with https:// or http://")
	}
	if u.Path == "" || u.Path == "/" {
		return strings.TrimRight(backendURL, "/") + "/ingest", nil
	}
	return backendURL, nil
}
