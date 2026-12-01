package scaling

import (
	"fmt"
	"sync"
	"time"
)

const (
	// Releasing pods waits longer than adding them, so a short lull does not remove them.
	releaseHold = 60 * time.Second
	// Traffic must be this much above normal before adding pods.
	surgeRatio = 1.2
	// After releasing a pod, the rest must stay below this share of their known capacity.
	safeShare = 0.7
	// Pods are released only while the value is below this share of the limit.
	calmShare = 0.5
	// Normal traffic is learned over this time, and used once this much was seen.
	normalMemory = 120 * time.Second
	normalMinAge = 30 * time.Second
)

// Decision explains the latest judgement of a load-aware rule.
type Decision struct {
	Reason     string    `json:"reason"`
	PodsOver   int       `json:"podsOver"`
	Pods       int       `json:"pods"`
	Rate       float64   `json:"rate"`
	NormalRate float64   `json:"normalRate"`
	SafeRate   float64   `json:"safeRate"`
	At         time.Time `json:"at"`
}

var (
	decisionsMu sync.RWMutex
	decisions   = make(map[string]Decision)
)

func setDecision(ruleID string, d Decision) {
	decisionsMu.Lock()
	defer decisionsMu.Unlock()
	decisions[ruleID] = d
}

// Decisions returns this daemon's latest judgement of each rule.
func Decisions() map[string]Decision {
	decisionsMu.RLock()
	defer decisionsMu.RUnlock()
	out := make(map[string]Decision, len(decisions))
	for k, v := range decisions {
		if time.Since(v.At) < time.Minute {
			out[k] = v
		}
	}
	return out
}

type normalLoad struct {
	rate  float64
	first time.Time
	last  time.Time
}

// loadTracker learns each rule's normal traffic while its service is calm.
type loadTracker struct{ rules map[string]*normalLoad }

func newLoadTracker() *loadTracker { return &loadTracker{rules: make(map[string]*normalLoad)} }

func (l *loadTracker) learn(ruleID string, r deploymentReading, current int32, rule ScalingRule, now time.Time) {
	// Scaled out or slow is not normal
	if !r.settled || r.rate <= 0 || int32(len(r.values)) < current || r.average >= rule.Threshold*calmShare || current > rule.MinReplicas {
		return
	}
	n := l.rules[ruleID]
	if n == nil {
		l.rules[ruleID] = &normalLoad{rate: r.rate, first: now, last: now}
		return
	}
	memory := normalMemory
	if n.known(now) && r.rate > n.rate*surgeRatio {
		// A surge that is not slow yet becomes normal only if it lasts
		memory *= 10
	}
	k := now.Sub(n.last).Seconds() / memory.Seconds()
	if k > 1 {
		k = 1
	}
	n.rate += (r.rate - n.rate) * k
	n.last = now
}

func (n *normalLoad) known(now time.Time) bool { return now.Sub(n.first) >= normalMinAge }

// normal returns the learned traffic, or 0 while it is still unknown.
func (l *loadTracker) normal(ruleID string, now time.Time) float64 {
	if n := l.rules[ruleID]; n != nil && n.known(now) {
		return n.rate
	}
	return 0
}

// decideWithLoad adds pods only for extra load that most pods feel, and releases them
// only when the remaining pods can carry the traffic.
func decideWithLoad(current int32, r deploymentReading, normal float64, rule ScalingRule) (int32, string, Decision) {
	d := Decision{Pods: len(r.values), PodsOver: r.over(rule.Threshold), Rate: r.rate, NormalRate: normal, SafeRate: rule.PodCapacity * safeShare}

	if int32(d.Pods)*2 <= current {
		d.Reason = fmt.Sprintf("Waiting for data: %d of %d pods reporting", d.Pods, current)
		return current, "noop", d
	}
	if r.average > rule.Threshold {
		switch {
		case d.PodsOver*2 <= d.Pods:
			d.Reason = fmt.Sprintf("%d of %d pods over the limit: not a capacity problem", d.PodsOver, d.Pods)
			return current, "noop", d
		case normal > 0 && r.rate < normal*surgeRatio:
			d.Reason = "Slow, but traffic is not above normal: more pods would not help"
			return current, "noop", d
		}
		desired, action := decideReplicas(current, r.average, rule)
		if desired == current {
			d.Reason = "Over the limit, already at the maximum number of pods"
			return current, "noop", d
		}
		d.Reason = fmt.Sprintf("%d of %d pods over the limit and traffic is high: adding pods", d.PodsOver, d.Pods)
		return desired, action, d
	}

	if current <= rule.MinReplicas || current <= 1 {
		d.Reason = "Within the limit"
		return current, "noop", d
	}
	if r.average > rule.Threshold*calmShare {
		d.Reason = "Within the limit, keeping the pods"
		return current, "noop", d
	}
	if int32(d.Pods) < current || !r.settled {
		d.Reason = "Keeping the pods: waiting for data from all of them"
		return current, "noop", d
	}
	if rule.PodCapacity <= 0 {
		d.Reason = "Keeping the pods: capacity per pod is not known"
		return current, "noop", d
	}
	if r.rate/float64(current-1) > d.SafeRate {
		d.Reason = "Latency is low, but traffic is still high: keeping the pods"
		return current, "noop", d
	}
	d.Reason = "Traffic is low: releasing one pod"
	return current - 1, "scale_down", d
}
