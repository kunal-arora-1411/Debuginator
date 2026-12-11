package bugbuster

import (
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"

	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/fingerprint"
)

// maxFrames is how many frames are kept, closest to the error first.
const maxFrames = 64

// sdkPackage is this SDK's import path. Its frames are left out of every stack.
const sdkPackage = "github.com/kunal-arora-1411/Debuginator/sdks/go"

// stack is a captured call stack: just program counters, which is all the hot path records.
// Turning them into functions, files and lines happens on the background goroutine.
type stack struct {
	pcs [maxFrames]uintptr
	n   int
}

// callers records the stack of its caller's caller, skipping `skip` more frames.
func callers(skip int) stack {
	var s stack
	s.n = runtime.Callers(skip+2, s.pcs[:])
	return s
}

// frameRules decides which frames are the app's own, and how a function is named.
type frameRules struct {
	mainModule   string
	inAppInclude []string
}

func newFrameRules(inAppInclude []string) frameRules {
	rules := frameRules{inAppInclude: inAppInclude}
	if info, ok := debug.ReadBuildInfo(); ok {
		rules.mainModule = info.Main.Path
	}
	return rules
}

// frames turns a captured stack into frames, closest to the error first. The Go runtime's own
// frames (such as runtime.gopanic) and this SDK's are left out: they are the same in every
// stack, and are not where the error happened.
func (r frameRules) frames(s stack) []fingerprint.Frame {
	if s.n == 0 {
		return nil
	}
	out := make([]fingerprint.Frame, 0, s.n)
	iter := runtime.CallersFrames(s.pcs[:s.n])
	for {
		f, more := iter.Next()
		pkg := packageOf(f.Function)
		if f.Function != "" && pkg != "runtime" && !isSDK(pkg, f.File) {
			out = append(out, r.frame(f, pkg))
		}
		if !more {
			break
		}
	}
	return out
}

// frame maps one Go frame onto the frame every SDK fingerprints, `function@basename:line`.
//
// PROPOSED, waiting on question 2 in #15. Both rules below change fingerprints:
//   - A frame is the app's own if its package is the main module or under it, is package
//     main, or is under one of the InAppInclude prefixes. Everything else (the standard
//     library, dependencies) is library code.
//   - Functions are named without their import path's directories, as in
//     `billing.(*Service).Charge`, so fingerprints survive a module being renamed or moved.
func (r frameRules) frame(f runtime.Frame, pkg string) fingerprint.Frame {
	name := f.Function
	if i := strings.LastIndexByte(name, '/'); i >= 0 {
		name = name[i+1:]
	}
	file := f.File
	if file == "" {
		file = "<unknown>"
	}
	return fingerprint.Frame{
		Function: name,
		File:     file,
		Line:     max(f.Line, 0),
		InApp:    r.isInApp(pkg),
	}
}

func (r frameRules) isInApp(pkg string) bool {
	if pkg == "main" {
		return true
	}
	if r.mainModule != "" && hasPathPrefix(pkg, r.mainModule) {
		return true
	}
	for _, prefix := range r.inAppInclude {
		if prefix != "" && hasPathPrefix(pkg, prefix) {
			return true
		}
	}
	return false
}

// packageOf returns the import path of a function's package, as runtime.Frame names it:
// "github.com/acme/orders/billing.(*Service).Charge" is in "github.com/acme/orders/billing".
func packageOf(function string) string {
	slash := strings.LastIndexByte(function, '/')
	dot := strings.IndexByte(function[slash+1:], '.')
	if dot < 0 {
		return function
	}
	return function[:slash+1+dot]
}

// isSDK reports frames of this SDK's own code. Its tests count as an app: they are what the
// SDK's test suite captures errors from.
func isSDK(pkg, file string) bool {
	if strings.HasSuffix(file, "_test.go") {
		return false
	}
	return pkg == sdkPackage || strings.HasPrefix(pkg, sdkPackage+"/internal/")
}

func hasPathPrefix(pkg, prefix string) bool {
	return pkg == prefix || strings.HasPrefix(pkg, prefix+"/")
}

// sourceOf is where the error happened, as shown in the dashboard: the first of the app's own
// frames, or else the first frame.
func sourceOf(frames []fingerprint.Frame) fingerprint.Frame {
	for _, f := range frames {
		if f.InApp {
			return f
		}
	}
	if len(frames) > 0 {
		return frames[0]
	}
	return fingerprint.Frame{Function: "<unknown>", File: "<unknown>"}
}

// formatStack writes frames the way Go prints a goroutine's stack, under a first line naming
// the error.
func formatStack(headline string, frames []fingerprint.Frame) string {
	var b strings.Builder
	b.WriteString(headline)
	b.WriteString("\n\n")
	for _, f := range frames {
		b.WriteString(f.Function)
		b.WriteString("()\n\t")
		b.WriteString(f.File)
		b.WriteByte(':')
		b.WriteString(strconv.Itoa(f.Line))
		b.WriteByte('\n')
	}
	return b.String()
}
