// Package fingerprint calculates which issue an error belongs to.
//
// It must give exactly the result of packages/sdk-node/src/worker/fingerprint.ts, so the same
// bug groups the same way in every SDK. sdks/contract/fingerprints.json checks this.
package fingerprint

import (
	"crypto/sha256"
	"encoding/hex"
	"strconv"
	"strings"
)

// Frame is one stack frame, closest to the error first.
type Frame struct {
	Function string
	File     string
	Line     int
	// InApp is false for the Go runtime, the standard library, dependencies and this SDK.
	InApp bool
}

// Depth is how many frames from the error count. Frames further up are the caller's context,
// which differs between occurrences of the same bug.
const Depth = 10

// Compute returns the fingerprint `fp_` + the first 16 hex digits of
// SHA-256(service :: errorType :: normalized stack :: first function).
//
// Only the app's own frames count, unless there are none. Each frame is
// `function@basename:line`, so the same file deployed to two directories still matches.
// An empty service leaves it out of the hash, as the Node SDK does.
func Compute(errorType string, frames []Frame, service string) string {
	return ComputeAtDepth(errorType, frames, service, Depth)
}

// ComputeAtDepth is Compute keeping only `depth` frames, for coarsening under pressure.
func ComputeAtDepth(errorType string, frames []Frame, service string, depth int) string {
	candidates := make([]Frame, 0, len(frames))
	for _, f := range frames {
		if f.InApp {
			candidates = append(candidates, f)
		}
	}
	if len(candidates) == 0 {
		candidates = frames
	}
	if depth < 1 {
		depth = 1
	}
	if len(candidates) > depth {
		candidates = candidates[:depth]
	}

	var stack strings.Builder
	for i, f := range candidates {
		if i > 0 {
			stack.WriteByte('|')
		}
		stack.WriteString(f.Function)
		stack.WriteByte('@')
		stack.WriteString(basename(f.File))
		stack.WriteByte(':')
		stack.WriteString(strconv.Itoa(f.Line))
	}

	primary := "<unknown>"
	if len(candidates) > 0 {
		primary = candidates[0].Function
	}

	material := errorType + "::" + stack.String() + "::" + primary
	if service != "" {
		material = service + "::" + material
	}
	sum := sha256.Sum256([]byte(material))
	return "fp_" + hex.EncodeToString(sum[:])[:16]
}

// basename strips everything up to the last / or \, whichever system built the binary.
func basename(path string) string {
	if i := strings.LastIndexAny(path, `/\`); i >= 0 {
		return path[i+1:]
	}
	return path
}
