// Package fold counts repeats of the same error between two sends, so an error storm ships as
// a handful of records instead of one per occurrence (ingest-pipeline.md §4).
//
// It is a port of packages/sdk-node/src/worker/fold.ts and must behave the same: the same
// example roles in the same order, the same cap on examples, and the same shared
// "__coarsened__" group once the table is full. It is not safe for concurrent use: only the
// SDK's background goroutine touches it.
//
// Like fold.ts's lazyEvent, the table does not hold events. Each occurrence carries an example
// of type E, the cheap raw material an event is built from, and Drain hands back only the few
// it keeps, so in a storm the work of building an event (ids, redaction) is done a handful of
// times per window instead of once per occurrence.
package fold

import (
	"math"
	"time"

	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/wire"
)

// CoarsenedKey is the group that new fingerprints join once the table is full (§4.5), so a
// burst of many different errors still shows up as an issue and not only as a drop count.
const CoarsenedKey = "__coarsened__"

// MaxExemplars is the most examples kept per fingerprint per window.
const MaxExemplars = 6

// MaxCauses is MAX_CAUSES_PER_DELTA in packages/types/src/issue.ts.
const MaxCauses = 16

// Occurrence is one error to count.
type Occurrence[E any] struct {
	Fingerprint string
	// IsNew is true only the first time this process has seen the fingerprint.
	IsNew      bool
	UserID     string
	Endpoint   string
	DurationMs *float64
	Release    string
	// CausedBy is the issue another service failed with earlier in the same request.
	CausedBy string
	// At is when it happened, and Service the service it happened in.
	At      time.Time
	Service string
	// Example is what to build this occurrence's event from, if it is kept as an example.
	Example E
}

// slot is a kept example. seq tells occurrences apart, as fold.ts does with event ids.
type slot[E any] struct {
	seq   uint64
	value E
}

type entry[E any] struct {
	windowStart    time.Time
	count          int
	userIDs        []string
	userIDSet      map[string]struct{}
	endpointCounts map[string]int
	durations      []float64
	releases       []string
	service        string
	first          slot[E]
	last           slot[E]
	slowest        slot[E]
	slowestMs      float64
	novelStack     *slot[E]
	perRelease     map[string]slot[E]
	releaseOrder   []string
	causedBy       map[string]int
}

// Table groups occurrences by fingerprint until Drain.
type Table[E any] struct {
	maxLive int
	entries map[string]*entry[E]
	order   []string // insertion order, so Drain's output is stable
	seq     uint64
}

// NewTable returns a table that holds at most maxLive fingerprints, plus the coarsened group.
func NewTable[E any](maxLive int) *Table[E] {
	if maxLive < 1 {
		maxLive = 1
	}
	return &Table[E]{maxLive: maxLive, entries: map[string]*entry[E]{}}
}

// Len is how many groups the table holds.
func (t *Table[E]) Len() int { return len(t.entries) }

// Record counts one occurrence.
func (t *Table[E]) Record(o Occurrence[E]) {
	key := o.Fingerprint
	if _, ok := t.entries[key]; !ok && len(t.entries) >= t.maxLive {
		key = CoarsenedKey
	}
	t.seq++
	s := slot[E]{seq: t.seq, value: o.Example}

	e, ok := t.entries[key]
	if !ok {
		e = &entry[E]{
			windowStart:    o.At,
			count:          1,
			userIDSet:      map[string]struct{}{},
			endpointCounts: map[string]int{},
			service:        o.Service,
			first:          s,
			last:           s,
			slowest:        s,
			slowestMs:      math.Inf(-1),
			perRelease:     map[string]slot[E]{},
			causedBy:       map[string]int{},
		}
		if o.UserID != "" {
			e.addUser(o.UserID)
		}
		if o.Endpoint != "" {
			e.endpointCounts[o.Endpoint] = 1
		}
		if o.DurationMs != nil {
			e.durations = append(e.durations, *o.DurationMs)
			e.slowestMs = *o.DurationMs
		}
		if o.Release != "" {
			e.releases = append(e.releases, o.Release)
			e.perRelease[o.Release] = s
			e.releaseOrder = append(e.releaseOrder, o.Release)
		}
		if o.IsNew {
			e.novelStack = &s
		}
		if o.CausedBy != "" {
			e.causedBy[o.CausedBy] = 1
		}
		t.entries[key] = e
		t.order = append(t.order, key)
		return
	}

	e.count++
	if o.CausedBy != "" {
		if n, ok := e.causedBy[o.CausedBy]; ok {
			e.causedBy[o.CausedBy] = n + 1
		} else if len(e.causedBy) < MaxCauses {
			e.causedBy[o.CausedBy] = 1
		}
	}
	if o.UserID != "" {
		e.addUser(o.UserID)
	}
	if o.Endpoint != "" {
		e.endpointCounts[o.Endpoint]++
	}
	if o.DurationMs != nil {
		e.durations = append(e.durations, *o.DurationMs)
		if *o.DurationMs > e.slowestMs {
			e.slowestMs = *o.DurationMs
			e.slowest = s
		}
	}
	if o.Release != "" {
		if _, seen := e.perRelease[o.Release]; !seen {
			e.releases = append(e.releases, o.Release)
			e.perRelease[o.Release] = s
			e.releaseOrder = append(e.releaseOrder, o.Release)
		}
	}
	e.last = s
}

func (e *entry[E]) addUser(id string) {
	if _, ok := e.userIDSet[id]; !ok {
		e.userIDSet[id] = struct{}{}
		e.userIDs = append(e.userIDs, id)
	}
}

// Example is one kept example and the role it was kept for.
type Example[E any] struct {
	Role  string
	Value E
}

// Group is one fingerprint's count for the window, and the examples kept for it. Delta's
// Exemplars is left empty: the caller fills it with the ids of the events it builds from
// Examples, in the same order.
type Group[E any] struct {
	Delta    wire.FoldDelta
	Examples []Example[E]
}

// Drain empties the table into one group per fingerprint, in the order they were first seen.
func (t *Table[E]) Drain(now time.Time) []Group[E] {
	groups := make([]Group[E], 0, len(t.order))
	for _, key := range t.order {
		e := t.entries[key]
		delta := wire.FoldDelta{
			Fingerprint:       key,
			WindowStart:       wire.Time(e.windowStart),
			WindowEnd:         wire.Time(now),
			Count:             e.count,
			UserIDs:           e.userIDs,
			EndpointCounts:    e.endpointCounts,
			DurationSamplesMs: e.durations,
			Service:           e.service,
		}
		if len(e.releases) > 0 {
			delta.Release = e.releases[0]
		}
		if len(e.causedBy) > 0 {
			delta.CausedBy = e.causedBy
		}
		groups = append(groups, Group[E]{Delta: delta, Examples: e.selectExamples()})
	}
	t.entries = map[string]*entry[E]{}
	t.order = nil
	return groups
}

// selectExamples picks up to MaxExemplars examples, in fold.ts's order of importance, each
// with the role fold.ts gives it.
func (e *entry[E]) selectExamples() []Example[E] {
	seen := map[uint64]struct{}{}
	var selected []Example[E]
	push := func(s *slot[E]) {
		if s == nil || len(selected) >= MaxExemplars {
			return
		}
		if _, dup := seen[s.seq]; dup {
			return
		}
		seen[s.seq] = struct{}{}
		selected = append(selected, Example[E]{Role: e.roleFor(s.seq), Value: s.value})
	}
	push(e.novelStack)
	push(&e.first)
	push(&e.last)
	push(&e.slowest)
	for _, release := range e.releaseOrder {
		s := e.perRelease[release]
		push(&s)
	}
	return selected
}

func (e *entry[E]) roleFor(seq uint64) string {
	switch {
	case e.novelStack != nil && e.novelStack.seq == seq:
		return wire.RoleNovelStack
	case e.first.seq == seq:
		return wire.RoleFirst
	case e.last.seq == seq:
		return wire.RoleLast
	case e.slowest.seq == seq:
		return wire.RoleSlowest
	default:
		return wire.RoleOnePerRelease
	}
}
