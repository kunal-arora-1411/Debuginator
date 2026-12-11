// Package bugbuster reports a Go service's errors and panics to BugBuster.
//
// It sends the same wire format as the Node and Python SDKs (packages/types in the
// BugBuster repository, checked by sdks/contract), so the same error groups the same way
// whichever language reported it.
//
// Work in progress: see https://github.com/kunal-arora-1411/Debuginator/issues/15.
package bugbuster
