package transport

import (
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"runtime"
	"time"
)

// AgentTimeout bounds one hand-off to the Agent. The Agent is on the same machine, so anything
// slower means it is stuck, and the SDK must not wait on it.
const AgentTimeout = 2 * time.Second

// Agent writes each batch to the BugBuster Agent's Unix socket and forgets it: the Agent
// compresses, retries and spools (ingest-pipeline.md §6). It speaks protocol 1 of
// packages/types/src/agent-protocol.ts, which every Agent still accepts: one connection per
// batch. It writes the batch, closes the writing side, and waits for the Agent to close the
// connection once it has read everything.
//
// Protocol 2 (one kept connection, and the backend's directives passed down by the Agent) is a
// later change, as #47 is for the Python SDK. Until then, an app behind an Agent does not get
// the backend's sampling and suppression directives.
type Agent struct {
	SocketPath string
}

// AgentAvailable reports whether an Agent is listening at socketPath.
//
// Always false on Windows: the Agent listens on a named pipe there, which Go's standard
// library cannot open, so Windows apps send directly over HTTPS.
func AgentAvailable(socketPath string) bool {
	if runtime.GOOS == "windows" || socketPath == "" {
		return false
	}
	info, err := os.Stat(socketPath)
	return err == nil && info.Mode()&os.ModeSocket != 0
}

// Send implements Transport.
func (a *Agent) Send(ctx context.Context, payload []byte) (*Directives, error) {
	deadline := time.Now().Add(AgentTimeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	dialer := net.Dialer{Deadline: deadline}
	conn, err := dialer.DialContext(ctx, "unix", a.SocketPath)
	if err != nil {
		return nil, fmt.Errorf("the BugBuster Agent is unreachable: %w", err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(deadline)

	if _, err := conn.Write(payload); err != nil {
		return nil, fmt.Errorf("writing to the BugBuster Agent: %w", err)
	}
	// The Agent reads until the end of the stream, so it needs to see that end.
	if unix, ok := conn.(*net.UnixConn); ok {
		if err := unix.CloseWrite(); err != nil {
			return nil, fmt.Errorf("writing to the BugBuster Agent: %w", err)
		}
	}
	// The Agent closes its side once it has everything; in protocol 1 it sends nothing back.
	if _, err := io.Copy(io.Discard, conn); err != nil {
		return nil, fmt.Errorf("the BugBuster Agent did not confirm the batch: %w", err)
	}
	return nil, nil
}
