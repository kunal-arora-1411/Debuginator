package fold

import (
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/wire"
)

var start = time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)

// occurrence is one occurrence of fingerprint, whose example is just an id.
func occurrence(id, fingerprint string) Occurrence[string] {
	return Occurrence[string]{Fingerprint: fingerprint, At: start, Service: "orders-api", Example: id}
}

func ms(v float64) *float64 { return &v }

func roles(g Group[string]) map[string]string {
	out := map[string]string{}
	for _, e := range g.Examples {
		out[e.Value] = e.Role
	}
	return out
}

func ids(g Group[string]) []string {
	var out []string
	for _, e := range g.Examples {
		out = append(out, e.Value)
	}
	return out
}

func TestRepeatsAreCountedNotSent(t *testing.T) {
	table := NewTable[string](10)
	for i := 0; i < 1000; i++ {
		o := occurrence(fmt.Sprint(i), "fp_a")
		o.IsNew = i == 0
		table.Record(o)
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
	if !reflect.DeepEqual(ids(g), []string{"0", "999"}) {
		t.Errorf("examples = %v, want them in fold.ts's order", ids(g))
	}
	if g.Delta.Service != "orders-api" || len(g.Delta.Exemplars) != 0 {
		t.Errorf("delta = %+v, want the service, and exemplar ids left to the caller", g.Delta)
	}
	if time.Time(g.Delta.WindowStart) != start || time.Time(g.Delta.WindowEnd) != start.Add(5*time.Second) {
		t.Errorf("window = %v..%v", g.Delta.WindowStart, g.Delta.WindowEnd)
	}
	if table.Len() != 0 || len(table.Drain(start)) != 0 {
		t.Error("Drain should empty the table")
	}
}

func TestExemplarRolesAndCap(t *testing.T) {
	table := NewTable[string](10)
	rec := func(id string, isNew bool, d float64, release string) {
		o := occurrence(id, "fp_a")
		o.IsNew, o.DurationMs, o.Release = isNew, ms(d), release
		table.Record(o)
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
	if want := []string{"first", "last", "slow", "r2", "r3", "r4"}; !reflect.DeepEqual(ids(g), want) {
		t.Errorf("examples = %v, want %v", ids(g), want)
	}
	if g.Delta.Release != "r1" {
		t.Errorf("release = %q, want the first one seen", g.Delta.Release)
	}
	if !reflect.DeepEqual(g.Delta.DurationSamplesMs, []float64{10, 99, 1, 1, 1, 1, 1}) {
		t.Errorf("durations = %v", g.Delta.DurationSamplesMs)
	}
}

func TestUsersEndpointsAndCauses(t *testing.T) {
	table := NewTable[string](10)
	for i := 0; i < 20; i++ {
		o := occurrence(fmt.Sprint(i), "fp_a")
		o.UserID = []string{"u1", "u2", "u1"}[i%3]
		o.Endpoint = "GET /orders"
		o.CausedBy = fmt.Sprintf("fp_%016d", i)
		table.Record(o)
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
	table := NewTable[string](10)
	table.Record(occurrence("1", "fp_a"))
	if d := table.Drain(start)[0].Delta; d.CausedBy != nil {
		t.Errorf("causedBy = %v, want it left out", d.CausedBy)
	}
}

func TestFullTableCoarsensNewFingerprints(t *testing.T) {
	table := NewTable[string](2)
	table.Record(occurrence("a", "fp_a"))
	table.Record(occurrence("b", "fp_b"))
	table.Record(occurrence("c", "fp_c"))
	table.Record(occurrence("d", "fp_d"))
	table.Record(occurrence("a2", "fp_a")) // still tracked

	counts := map[string]int{}
	for _, g := range table.Drain(start) {
		counts[g.Delta.Fingerprint] = g.Delta.Count
	}
	want := map[string]int{"fp_a": 2, "fp_b": 1, CoarsenedKey: 2}
	if !reflect.DeepEqual(counts, want) {
		t.Errorf("counts = %v, want %v", counts, want)
	}
}

func TestOnlyKeptExamplesAreHandedBack(t *testing.T) {
	// The point of holding raw examples: however many occurrences there are, Drain hands back at
	// most MaxExemplars, so at most that many events get built.
	table := NewTable[string](10)
	for i := 0; i < 50_000; i++ {
		o := occurrence(fmt.Sprint(i), "fp_a")
		o.Release = []string{"r1", "r2", "r3", "r4", "r5", "r6", "r7"}[i%7]
		table.Record(o)
	}
	g := table.Drain(start)[0]
	if g.Delta.Count != 50_000 || len(g.Examples) != MaxExemplars {
		t.Errorf("count = %d with %d examples, want 50000 with %d", g.Delta.Count, len(g.Examples), MaxExemplars)
	}
}
