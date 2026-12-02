package scaling

import (
	"testing"
	"time"
)

func reading(rate float64, values ...float64) deploymentReading {
	r := deploymentReading{rate: rate, values: values, settled: true}
	for _, v := range values {
		r.average += v / float64(len(values))
	}
	return r
}

func TestDecideWithLoad(t *testing.T) {
	up := ScalingRule{Threshold: 25, Operator: ">", Action: "scale_up", Step: 1, MinReplicas: 2, MaxReplicas: 4, PodCapacity: 10}
	for _, c := range []struct {
		name    string
		current int32
		r       deploymentReading
		normal  float64
		action  string
		want    int32
	}{
		{"most pods slow under a surge", 2, reading(30, 200, 180), 10, "scale_up", 3},
		{"one slow pod", 2, reading(30, 400, 1), 10, "noop", 2},
		{"one slow pod out of three", 3, reading(30, 400, 1, 1), 10, "noop", 3},
		{"all slow without extra traffic", 2, reading(10, 400, 400), 10, "noop", 2},
		{"normal traffic not learned yet", 2, reading(10, 400, 400), 0, "scale_up", 3},
		{"already at the maximum", 4, reading(60, 90, 90, 90, 90), 10, "noop", 4},
		{"low latency but busy", 4, reading(30, 1, 1, 1, 1), 10, "noop", 4},
		{"low latency and quiet", 4, reading(8, 1, 1, 1, 1), 10, "scale_down", 3},
		{"below the limit but not calm", 4, reading(8, 20, 20, 20, 20), 10, "noop", 4},
		{"most pods not reporting", 4, reading(30, 400), 10, "noop", 4},
		{"quiet but one pod not reporting", 4, reading(8, 1, 1, 1), 10, "noop", 4},
		{"at the minimum", 2, reading(2, 1, 1), 10, "noop", 2},
	} {
		got, action, d := decideWithLoad(c.current, c.r, c.normal, up)
		if got != c.want || action != c.action || d.Reason == "" {
			t.Errorf("%s: got %d %s (%s), want %d %s", c.name, got, action, d.Reason, c.want, c.action)
		}
	}
	up.PodCapacity = 0
	if _, action, _ := decideWithLoad(4, reading(1, 1, 1, 1, 1), 10, up); action != "noop" {
		t.Error("released pods without knowing their capacity")
	}
}

func TestNormalLoadIgnoresSurges(t *testing.T) {
	l, now := newLoadTracker(), time.Now()
	rule := ScalingRule{Threshold: 25, MinReplicas: 2}
	for i := 0; i <= 40; i++ {
		l.learn("r", reading(10, 1, 1), 2, rule, now.Add(time.Duration(i)*time.Second))
	}
	end := now.Add(40 * time.Second)
	if n := l.normal("r", end); n < 9.9 || n > 10.1 {
		t.Fatalf("normal %v, want 10", n)
	}
	if l.normal("r", now.Add(10*time.Second)) != 0 {
		t.Fatal("normal used before enough was seen")
	}
	l.learn("r", reading(40, 1, 1), 2, rule, end.Add(time.Second))
	l.learn("r", reading(5, 400, 400), 2, rule, end.Add(2*time.Second))
	l.learn("r", reading(5, 1), 2, rule, end.Add(3*time.Second))
	l.learn("r", deploymentReading{rate: 2, values: []float64{1, 1}, average: 1}, 2, rule, end.Add(3*time.Second))
	l.learn("r", reading(5, 1, 1, 1), 3, rule, end.Add(3*time.Second))
	if n := l.normal("r", end.Add(3*time.Second)); n < 9.9 || n > 10.2 {
		t.Fatalf("a surge, a slowdown or a scaled-out service changed normal to %v", n)
	}
}

func TestEventRate(t *testing.T) {
	p, src, now := newPodValues(), metricSources["dns_latency"], time.Now()
	for i := 0; i <= 30; i++ {
		p.observe("k", src, map[string]float64{"total_events": float64(i * 4), "total_latency_ns": float64(i) * 4e6}, now.Add(time.Duration(i)*time.Second))
	}
	if r, ok := p.rate("k"); !ok || r < 3.9 || r > 4.1 {
		t.Fatalf("rate %v, want 4 per second", r)
	}
	for i := 31; i <= 60; i++ {
		p.observe("k", src, map[string]float64{"total_events": 120, "total_latency_ns": 120e6}, now.Add(time.Duration(i)*time.Second))
	}
	if r, _ := p.rate("k"); r != 0 {
		t.Fatalf("rate %v after traffic stopped, want 0", r)
	}
}
