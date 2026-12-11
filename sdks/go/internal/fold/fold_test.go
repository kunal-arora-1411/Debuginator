package fold

import (
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/wire"
)

var start = time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)

func event(id, fingerprint string) wire.Event {
	return wire.Event{
		EventID:     id,
		Fingerprint: fingerprint,
		Timestamp:   wire.Time(start),
		Service:     wire.Service{Name: "orders-api", Version: "1", Environment: "production"},
	}
}

func ms(v float64) *float64 { return &v }

func roles(g Group) map[string]string {
	out := map[string]string{}
	for _, e := range g.Exemplars {
		out[e.EventID] = e.ExemplarRole
	}
	return out
}

func TestRepeatsAreCountedNotSent(t *testing.T) {
	table := NewTable(10)
	for i := 0; i < 1000; i++ {
		table.Record(Occurrence{Fingerprint: "fp_a", IsNew: i == 0, Event: event(fmt.Sprint(i), "fp_a")})
	}
	groups := table.Drain(start.Add(5 * time.Second))
	if len(groups) != 1 {
		t.Fatalf("got %d groups, want 1", len(groups))
	}
	g := groups[0]
	if g.Delta.Count != 1000 {
		t.Errorf("count = %d, want 1000", g.Delta.Count)
	}
	// The first occurrence is both new and first: kept once, as the novel stack.
	want := map[string]string{"0": wire.RoleNovelStack, "999": wire.RoleLast}
	if got := roles(g); !reflect.DeepEqual(got, want) {
		t.Errorf("roles = %v, want %v", got, want)
	}
	if !reflect.DeepEqual(g.Delta.Exemplars, []string{"0", "999"}) {
		t.Errorf("delta exemplars = %v", g.Delta.Exemplars)
	}
	if time.Time(g.Delta.WindowStart) != start || time.Time(g.Delta.WindowEnd) != start.Add(5*time.Second) {
		t.Errorf("window = %v..%v", g.Delta.WindowStart, g.Delta.WindowEnd)
	}
	if table.Len() != 0 || len(table.Drain(start)) != 0 {
		t.Error("Drain should empty the table")
	}
}

func TestExemplarRolesAndCap(t *testing.T) {
	table := NewTable(10)
	rec := func(id string, isNew bool, d float64, release string) {
		table.Record(Occurrence{Fingerprint: "fp_a", IsNew: isNew, DurationMs: ms(d), Release: release, Event: event(id, "fp_a")})
	}
	rec("first", false, 10, "r1")
	rec("slow", false, 99, "r1")
	rec("r2", false, 1, "r2")
	rec("r3", false, 1, "r3")
	rec("r4", false, 1, "r4")
	rec("r5", false, 1, "r5")
	rec("last", false, 1, "r1")

	g := table.Drain(start)[0]
	want := map[string]string{
		"first": wire.RoleFirst,
		"last":  wire.RoleLast,
		"slow":  wire.RoleSlowest,
		"r2":    wire.RoleOnePerRelease,
		"r3":    wire.RoleOnePerRelease,
		"r4":    wire.RoleOnePerRelease,
	}
	if got := roles(g); !reflect.DeepEqual(got, want) {
		t.Errorf("roles = %v, want %v (capped at %d)", got, want, MaxExemplars)
	}
	if g.Delta.Release != "r1" {
		t.Errorf("release = %q, want the first one seen", g.Delta.Release)
	}
	if !reflect.DeepEqual(g.Delta.DurationSamplesMs, []float64{10, 99, 1, 1, 1, 1, 1}) {
		t.Errorf("durations = %v", g.Delta.DurationSamplesMs)
	}
}

func TestUsersEndpointsAndCauses(t *testing.T) {
	table := NewTable(10)
	for i := 0; i < 20; i++ {
		table.Record(Occurrence{
			Fingerprint: "fp_a",
			UserID:      []string{"u1", "u2", "u1"}[i%3],
			Endpoint:    "GET /orders",
			CausedBy:    fmt.Sprintf("fp_%016d", i),
			Event:       event(fmt.Sprint(i), "fp_a"),
		})
	}
	d := table.Drain(start)[0].Delta
	if !reflect.DeepEqual(d.UserIDs, []string{"u1", "u2"}) {
		t.Errorf("users = %v", d.UserIDs)
	}
	if d.EndpointCounts["GET /orders"] != 20 {
		t.Errorf("endpoint counts = %v", d.EndpointCounts)
	}
	if len(d.CausedBy) != MaxCauses {
		t.Errorf("kept %d causes, want at most %d", len(d.CausedBy), MaxCauses)
	}
}

func TestNoCausesMeansNoCausedByField(t *testing.T) {
	table := NewTable(10)
	table.Record(Occurrence{Fingerprint: "fp_a", Event: event("1", "fp_a")})
	if d := table.Drain(start)[0].Delta; d.CausedBy != nil {
		t.Errorf("causedBy = %v, want it left out", d.CausedBy)
	}
}

func TestFullTableCoarsensNewFingerprints(t *testing.T) {
	table := NewTable(2)
	table.Record(Occurrence{Fingerprint: "fp_a", Event: event("a", "fp_a")})
	table.Record(Occurrence{Fingerprint: "fp_b", Event: event("b", "fp_b")})
	table.Record(Occurrence{Fingerprint: "fp_c", Event: event("c", "fp_c")})
	table.Record(Occurrence{Fingerprint: "fp_d", Event: event("d", "fp_d")})
	table.Record(Occurrence{Fingerprint: "fp_a", Event: event("a2", "fp_a")}) // still tracked

	counts := map[string]int{}
	for _, g := range table.Drain(start) {
		counts[g.Delta.Fingerprint] = g.Delta.Count
	}
	want := map[string]int{"fp_a": 2, "fp_b": 1, CoarsenedKey: 2}
	if !reflect.DeepEqual(counts, want) {
		t.Errorf("counts = %v, want %v", counts, want)
	}
}
