package bugbuster

import (
	"encoding/binary"

	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/fingerprint"
	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/redact"
	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/wire"
)

// stackInfo is everything worked out from one stack: what the occurrence is grouped under,
// where the dashboard says it happened, and its frames as text, already redacted.
type stackInfo struct {
	fingerprint string
	source      wire.Source
	frames      string
}

// defaultStackCacheBytes is room for a few thousand typical stacks, as in the Node SDK
// (DEFAULT_STACK_CACHE_BYTES in packages/sdk-node/src/worker/stack-cache.ts).
const defaultStackCacheBytes = 4 * 1024 * 1024

// entryOverheadBytes is a flat allowance for the map entry and its bookkeeping.
const entryOverheadBytes = 200

// stackCache remembers, per stack, what was worked out from it, so an error captured from the
// same place again costs a map lookup instead of reading frames, a SHA-256 and a redaction
// pass. In a storm of one repeated error that is every occurrence after the first. It is the
// Go version of the Node SDK's StackCache.
//
// The key is the error's type plus the stack's program counters: exactly what the fingerprint,
// the source and the frame text are worked out from, so a hit always gives what working them
// out again would. The message is not part of it; it never enters the fingerprint.
//
// It is capped in bytes, like every buffer in the SDK: past the cap the oldest entries go
// first. A storm of more different stacks than fit just misses the cache, which costs what
// every error cost without one. Only the background goroutine uses it.
type stackCache struct {
	service  string
	rules    frameRules
	capacity int
	entries  map[string]cacheEntry
	order    []string // keys, oldest first from head
	head     int
	used     int
	key      []byte // reused, so a lookup that hits allocates nothing
}

type cacheEntry struct {
	info  *stackInfo
	bytes int
}

func newStackCache(service string, rules frameRules, capacity int) *stackCache {
	return &stackCache{service: service, rules: rules, capacity: capacity, entries: map[string]cacheEntry{}}
}

// lookup returns what an error of type typeName captured with stack s works out to.
func (c *stackCache) lookup(typeName string, s *stack) *stackInfo {
	c.lookupKey(typeName, s)
	if hit, ok := c.entries[string(c.key)]; ok {
		return hit.info
	}

	frames := c.rules.frames(*s)
	source := sourceOf(frames)
	info := &stackInfo{
		fingerprint: fingerprint.Compute(typeName, frames, c.service),
		source:      wire.Source{Function: source.Function, File: source.File, Line: source.Line},
		frames:      redact.String(formatFrames(frames)),
	}

	size := len(c.key) + len(info.frames) + len(source.Function) + len(source.File) + entryOverheadBytes
	if size > c.capacity {
		return info
	}
	key := string(c.key)
	c.entries[key] = cacheEntry{info: info, bytes: size}
	c.order = append(c.order, key)
	c.used += size
	for c.used > c.capacity && c.head < len(c.order) {
		old := c.order[c.head]
		c.order[c.head] = ""
		c.head++
		c.used -= c.entries[old].bytes
		delete(c.entries, old)
	}
	if c.head > len(c.order)/2 {
		c.order = append([]string(nil), c.order[c.head:]...)
		c.head = 0
	}
	return info
}

// lookupKey writes the key for a stack into c.key.
func (c *stackCache) lookupKey(typeName string, s *stack) {
	c.key = append(c.key[:0], typeName...)
	c.key = append(c.key, 0)
	for _, pc := range s.pcs[:s.n] {
		c.key = binary.LittleEndian.AppendUint64(c.key, uint64(pc))
	}
}

// len is how many stacks the cache holds.
func (c *stackCache) len() int { return len(c.entries) }
