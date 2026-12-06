package scaling

import (
	"testing"
	"time"

	"github.com/IrushiGunawardana/k8s-runtime-aware-ebpf-orchestration/daemon/pkg/telemetry"
)

func TestObserveUsesOnlyRecentEvents(t *testing.T) {
	p, src, now := newPodValues(), metricSources["dns_latency"], time.Now()
	at := func(events, avgTotal float64, after time.Duration) (float64, bool) {
		return p.observe("k", src, map[string]float64{"total_events": events, "total_latency_ns": avgTotal}, now.Add(after))
	}

	if _, ok := at(1000, 1e9, 0); ok {
		t.Fatal("first sight must not count as a value")
	}
	if v, ok := at(1010, 1e9+10*400e6, 5*time.Second); !ok || v != 400e6 {
		t.Fatalf("got %v %v, want the 400 ms of the new events only", v, ok)
	}
	if v, ok := at(1010, 1e9+10*400e6, 20*time.Second); !ok || v != 400e6 {
		t.Fatalf("got %v %v, want the value kept while still fresh", v, ok)
	}
	if _, ok := at(1010, 1e9+10*400e6, 40*time.Second); ok {
		t.Fatal("a value with no new events must expire")
	}
	if _, ok := at(5, 5e6, 45*time.Second); ok {
		t.Fatal("a counter reset must start a new baseline")
	}
}

func TestNumericFieldsLocalAndRemote(t *testing.T) {
	local := numericFields(telemetry.DNSMetricValue{TotalEvents: 3, TotalLatencyNs: 9})
	remote := numericFields(map[string]interface{}{"total_events": 3.0, "total_latency_ns": 9.0, "name": "x"})
	for _, f := range []map[string]float64{local, remote} {
		if f["total_events"] != 3 || f["total_latency_ns"] != 9 {
			t.Fatalf("unexpected fields %v", f)
		}
	}
}

func TestBreachMustBeSustained(t *testing.T) {
	b, now := make(breachTracker), time.Now()
	if b.sustained("r", "scale_up", breachHold, now) || b.sustained("r", "scale_up", breachHold, now.Add(5*time.Second)) {
		t.Fatal("acted before the hold time")
	}
	if !b.sustained("r", "scale_up", breachHold, now.Add(breachHold)) {
		t.Fatal("did not act after the hold time")
	}
	b.sustained("r", "noop", breachHold, now.Add(breachHold+time.Second))
	if b.sustained("r", "scale_up", breachHold, now.Add(breachHold+2*time.Second)) {
		t.Fatal("a recovery must restart the hold time")
	}
}

func TestChangedActionRestartsHold(t *testing.T) {
	b, now := make(breachTracker), time.Now()
	b.sustained("r", "scale_up", breachHold, now)
	if b.sustained("r", "scale_down", breachHold, now.Add(breachHold)) {
		t.Fatal("a different action must wait for its own hold time")
	}
}

func TestValueAveragesTheWindow(t *testing.T) {
	p, src, now := newPodValues(), metricSources["dns_latency"], time.Now()
	total := 0.0
	var v float64
	// One event each second, alternating 0 and 100 ms
	for i := 0; i <= 30; i++ {
		total += float64(i%2) * 100e6
		v, _ = p.observe("k", src, map[string]float64{"total_events": float64(i), "total_latency_ns": total}, now.Add(time.Duration(i)*time.Second))
	}
	if v < 40e6 || v > 60e6 {
		t.Fatalf("value %.0f, want about 50 ms", v/1e6)
	}
	// A lasting change replaces the old value within the window
	for i := 31; i <= 42; i++ {
		total += 200e6
		v, _ = p.observe("k", src, map[string]float64{"total_events": float64(i), "total_latency_ns": total}, now.Add(time.Duration(i)*time.Second))
	}
	if v < 199e6 {
		t.Fatalf("value %.0f, want 200 ms after the window has passed", v/1e6)
	}
}

func TestRetransmissionsAreARate(t *testing.T) {
	p, src, now := newPodValues(), metricSources["tcp_retrans"], time.Now()
	at := func(count float64, after time.Duration) (float64, bool) {
		return p.observe("k", src, map[string]float64{"retransmissions": count}, now.Add(after))
	}

	at(500, 0) // lifetime count before the rule started: only a baseline
	for s := 1; s <= 10; s++ {
		at(500+float64(s)*20, time.Duration(s)*time.Second)
	}
	if v, ok := at(720, 11*time.Second); !ok || v < 19 || v > 21 {
		t.Fatalf("got %v %v, want about 20 retransmissions per second", v, ok)
	}
	for s := 12; s <= 30; s++ {
		at(720, time.Duration(s)*time.Second)
	}
	if v, ok := at(720, 31*time.Second); !ok || v != 0 {
		t.Fatalf("got %v %v, want a current rate of 0 once retransmissions stop", v, ok)
	}
}

func TestDiskLatencyUsesRecentEvents(t *testing.T) {
	p, src, now := newPodValues(), metricSources["disk_read_latency"], time.Now()
	at := func(reads, lifetimeAvg float64, after time.Duration) (float64, bool) {
		return p.observe("k", src, map[string]float64{"total_reads": reads, "avg_read_latency_ns": lifetimeAvg}, now.Add(after))
	}

	at(10000, 1e6, 0) // 10,000 reads at 1 ms
	// 100 new reads at 50 ms raise the lifetime average only to about 1.5 ms
	life := (10000*1e6 + 100*50e6) / 10100
	if v, ok := at(10100, life, 5*time.Second); !ok || v < 49e6 || v > 51e6 {
		t.Fatalf("got %v %v, want the 50 ms of the new reads, not the lifetime average", v, ok)
	}
}
