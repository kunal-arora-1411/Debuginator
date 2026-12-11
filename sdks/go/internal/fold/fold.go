// Package fold counts repeats of the same error between two sends, so an error storm ships as
// a handful of records instead of one per occurrence (ingest-pipeline.md §4).
//
// It is a port of packages/sdk-node/src/worker/fold.ts and must behave the same: the same
// example roles in the same order, the same cap on examples, and the same shared
// "__coarsened__" group once the table is full. It is not safe for concurrent use: only the
// SDK's background goroutine touches it.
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
type Occurrence struct {
	Fingerprint string
	// IsNew is true only the first time this process has seen the fingerprint.
	IsNew      bool
	UserID     string
	Endpoint   string
	DurationMs *float64
	Release    string
	// CausedBy is the issue another service failed with earlier in the same request.
	CausedBy string
	Event    wire.Event
}

type entry struct {
	windowStart    time.Time
	count          int
	userIDs        []string
	userIDSet      map[string]struct{}
	endpointCounts map[string]int
	durations      []float64
	releases       []string
	service        string
	first          *wire.Event
	last           *wire.Event
	slowest        *wire.Event
	slowestMs      float64
	novelStack     *wire.Event
	perRelease     map[string]*wire.Event
	releaseOrder   []string
	causedBy       map[string]int
}

// Table groups occurrences by fingerprint until Drain.
type Table struct {
	maxLive int
	entries map[string]*entry
	order   []string // insertion order, so Drain's output is stable
}

// NewTable returns a table that holds at most maxLive fingerprints, plus the coarsened group.
func NewTable(maxLive int) *Table {
	if maxLive < 1 {
		maxLive = 1
	}
	return &Table{maxLive: maxLive, entries: map[string]*entry{}}
}

// Len is how many groups the table holds.
func (t *Table) Len() int { return len(t.entries) }

// Record counts one occurrence.
func (t *Table) Record(o Occurrence) {
	key := o.Fingerprint
	if _, ok := t.entries[key]; !ok && len(t.entries) >= t.maxLive {
		key = CoarsenedKey
	}
	event := o.Event

	e, ok := t.entries[key]
	if !ok {
		e = &entry{
			windowStart:    time.Time(event.Timestamp),
			count:          1,
			userIDSet:      map[string]struct{}{},
			endpointCounts: map[string]int{},
			service:        event.Service.Name,
			first:          &event,
			last:           &event,
			slowest:        &event,
			slowestMs:      math.Inf(-1),
			perRelease:     map[string]*wire.Event{},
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
			e.perRelease[o.Release] = &event
			e.releaseOrder = append(e.releaseOrder, o.Release)
		}
		if o.IsNew {
			e.novelStack = &event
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
			e.slowest = &event
		}
	}
	if o.Release != "" {
		if _, seen := e.perRelease[o.Release]; !seen {
			e.releases = append(e.releases, o.Release)
			e.perRelease[o.Release] = &event
			e.releaseOrder = append(e.releaseOrder, o.Release)
		}
	}
	e.last = &event
}

func (e *entry) addUser(id string) {
	if _, ok := e.userIDSet[id]; !ok {
		e.userIDSet[id] = struct{}{}
		e.userIDs = append(e.userIDs, id)
	}
}

// Group is one fingerprint's count for the window, and the examples it points to.
type Group struct {
	Delta     wire.FoldDelta
	Exemplars []wire.Event
}

// Drain empties the table into one group per fingerprint, in the order they were first seen.
func (t *Table) Drain(now time.Time) []Group {
	groups := make([]Group, 0, len(t.order))
	for _, key := range t.order {
		e := t.entries[key]
		exemplars := e.selectExemplars()
		ids := make([]string, len(exemplars))
		for i := range exemplars {
			exemplars[i].ExemplarRole = e.roleFor(exemplars[i].EventID)
			ids[i] = exemplars[i].EventID
		}
		delta := wire.FoldDelta{
			Fingerprint:       key,
			WindowStart:       wire.Time(e.windowStart),
			WindowEnd:         wire.Time(now),
			Count:             e.count,
			UserIDs:           e.userIDs,
			EndpointCounts:    e.endpointCounts,
			DurationSamplesMs: e.durations,
			Service:           e.service,
			Exemplars:         ids,
		}
		if len(e.releases) > 0 {
			delta.Release = e.releases[0]
		}
		if len(e.causedBy) > 0 {
			delta.CausedBy = e.causedBy
		}
		groups = append(groups, Group{Delta: delta, Exemplars: exemplars})
	}
	t.entries = map[string]*entry{}
	t.order = nil
	return groups
}

// selectExemplars picks up to MaxExemplars examples, in fold.ts's order of importance.
func (e *entry) selectExemplars() []wire.Event {
	seen := map[string]struct{}{}
	var selected []wire.Event
	push := func(ev *wire.Event) {
		if ev == nil || len(selected) >= MaxExemplars {
			return
		}
		if _, dup := seen[ev.EventID]; dup {
			return
		}
		seen[ev.EventID] = struct{}{}
		selected = append(selected, *ev)
	}
	push(e.novelStack)
	push(e.first)
	push(e.last)
	push(e.slowest)
	for _, release := range e.releaseOrder {
		push(e.perRelease[release])
	}
	return selected
}

func (e *entry) roleFor(eventID string) string {
	switch {
	case e.novelStack != nil && e.novelStack.EventID == eventID:
		return wire.RoleNovelStack
	case e.first.EventID == eventID:
		return wire.RoleFirst
	case e.last.EventID == eventID:
		return wire.RoleLast
	case e.slowest.EventID == eventID:
		return wire.RoleSlowest
	default:
		return wire.RoleOnePerRelease
	}
}
