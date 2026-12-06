package scaling

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"time"

	"github.com/IrushiGunawardana/k8s-runtime-aware-ebpf-orchestration/daemon/pkg/telemetry"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/client-go/kubernetes"
)

// podValueMaxAge is how long a pod's value counts as current after its last new event.
const podValueMaxAge = 20 * time.Second

const (
	// A value averages the events of this window, so single slow or fast events do not flip it.
	valueWindow = 10 * time.Second
	// Event rates are measured over this window.
	rateWindow = 20 * time.Second
)

// metricSource says where a rule's metric is found in a pod's cluster-wide telemetry.
// When total is set, the value is the average over new events. When avg is set, the
// total is rebuilt from that lifetime average times the event count, so the value is
// still the average over recent events. When perSecond is set, the value is the rate
// of the events counter. Otherwise it is the field named by value.
type metricSource struct {
	metric    telemetry.MetricType
	events    string
	total     string
	avg       string
	perSecond bool
	value     string
}

var metricSources = map[string]metricSource{
	"dns_latency":        {metric: telemetry.MetricTypeDNS, events: "total_events", total: "total_latency_ns"},
	"rtt":                {metric: telemetry.MetricTypeRTT, events: "total_events", total: "total_rtt_ns"},
	"tcp_retrans":        {metric: telemetry.MetricTypeTCP, events: "retransmissions", perSecond: true},
	"disk_read_latency":  {metric: telemetry.MetricType("disk_io"), events: "total_reads", avg: "avg_read_latency_ns"},
	"disk_write_latency": {metric: telemetry.MetricType("disk_io"), events: "total_writes", avg: "avg_write_latency_ns"},
	// CPU scheduling delay: how long a pod's threads wait for a CPU after waking, in microseconds
	"sched_latency_us": {metric: telemetry.MetricType("sched_latency"), events: "event_count", avg: "avg_runqueue_latency_us"},
}

type podState struct {
	events    float64
	total     float64
	value     float64
	changedAt time.Time
	seenAt    time.Time
	samples   []eventSample
}

type eventSample struct {
	at     time.Time
	events float64
	total  float64
}

// rate returns events per second over the recent window.
func (st *podState) rate() float64 {
	n := len(st.samples)
	if n < 2 {
		return 0
	}
	first, last := st.samples[0], st.samples[n-1]
	secs := last.at.Sub(first.at).Seconds()
	if secs < 1 {
		return 0
	}
	return (last.events - first.events) / secs
}

// average returns the mean value of the events seen in the recent window.
func (st *podState) average(events, total float64, now time.Time) float64 {
	base := st.samples[0]
	for _, s := range st.samples {
		if s.events < events {
			base = s
		}
		if now.Sub(s.at) <= valueWindow {
			break
		}
	}
	return (total - base.total) / (events - base.events)
}

func (st *podState) sample(events, total float64, now time.Time) {
	if n := len(st.samples); n > 0 && now.Sub(st.samples[n-1].at) < time.Second {
		return
	}
	st.samples = append(st.samples, eventSample{now, events, total})
	for len(st.samples) > 2 && now.Sub(st.samples[0].at) > rateWindow {
		st.samples = st.samples[1:]
	}
}

// podValues derives current per-pod values from lifetime counters.
type podValues struct {
	mu   sync.Mutex
	pods map[string]*podState
}

func newPodValues() *podValues {
	return &podValues{pods: make(map[string]*podState)}
}

var currentPodValues = newPodValues()

// observe records the latest counters and returns the pod's current value. It reports
// false until a new event has been seen, and again once events stop arriving.
func (p *podValues) observe(key string, src metricSource, fields map[string]float64, now time.Time) (float64, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()

	events, total := fields[src.events], fields[src.total]
	if src.avg != "" {
		total = fields[src.avg] * events
	}
	st := p.pods[key]
	if st == nil || events < st.events || (src.total != "" && total < st.total) {
		// First sight, or the daemon restarted: this is only a baseline.
		st = &podState{events: events, total: total, seenAt: now}
		st.sample(events, total, now)
		p.pods[key] = st
		return 0, false
	}
	st.seenAt = now
	if src.perSecond {
		// A counter: no new events means a rate of zero, which is a current value.
		st.events, st.total = events, total
		st.sample(events, total, now)
		return st.windowRate(now)
	}
	if events > st.events {
		switch {
		case src.total != "" || src.avg != "":
			st.value = st.average(events, total, now)
		default:
			st.value = fields[src.value]
		}
		st.events, st.total, st.changedAt = events, total, now
	}
	st.sample(events, total, now)
	if st.changedAt.IsZero() || now.Sub(st.changedAt) > podValueMaxAge {
		return 0, false
	}
	return st.value, true
}

// windowRate returns events per second over the last valueWindow, once the samples
// cover at least a few seconds.
func (st *podState) windowRate(now time.Time) (float64, bool) {
	n := len(st.samples)
	if n < 2 {
		return 0, false
	}
	last := st.samples[n-1]
	base := st.samples[0]
	for _, s := range st.samples {
		if last.at.Sub(s.at) <= valueWindow {
			base = s
			break
		}
	}
	secs := last.at.Sub(base.at).Seconds()
	if secs < 3 {
		return 0, false
	}
	return (last.events - base.events) / secs, true
}

// rate returns a pod's events per second, and whether it covers enough time to rely on.
func (p *podValues) rate(key string) (float64, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	st := p.pods[key]
	if st == nil {
		return 0, false
	}
	n := len(st.samples)
	return st.rate(), n > 1 && st.samples[n-1].at.Sub(st.samples[0].at) >= rateWindow*3/4
}

// prune forgets pods that are no longer queried.
func (p *podValues) prune(now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for key, st := range p.pods {
		if now.Sub(st.seenAt) > 10*time.Minute {
			delete(p.pods, key)
		}
	}
}

// numericFields reads a telemetry value that is a struct when local and a decoded JSON
// map when it came from another node.
func numericFields(value interface{}) map[string]float64 {
	raw, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	var decoded map[string]interface{}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return nil
	}
	out := make(map[string]float64, len(decoded))
	for k, v := range decoded {
		if f, ok := v.(float64); ok {
			out[k] = f
		}
	}
	return out
}

// PodValue returns a pod's current value for a scaling metric, from whichever node runs it.
func PodValue(metric, podKey string) (float64, bool) {
	src, ok := metricSources[metric]
	if !ok {
		return 0, false
	}
	m, ok := telemetry.GetClusterPodMetric(podKey, src.metric)
	if !ok {
		return 0, false
	}
	return currentPodValues.observe(metric+"|"+podKey, src, numericFields(m.Value), time.Now())
}

// AveragePodValue averages a metric over the pods that have a current value.
func AveragePodValue(metric string, pods []corev1.Pod) (float64, bool) {
	r, ok := readDeployment(metric, pods)
	return r.average, ok
}

// deploymentReading is what a rule is judged on.
type deploymentReading struct {
	average float64   // over the pods that have a current value
	values  []float64 // one per pod that has a current value
	rate    float64   // events per second, all pods together
	settled bool      // every pod's rate covers enough time
}

// over counts the pods whose own value is above the limit.
func (r deploymentReading) over(limit float64) int {
	n := 0
	for _, v := range r.values {
		if v > limit {
			n++
		}
	}
	return n
}

func readDeployment(metric string, pods []corev1.Pod) (deploymentReading, bool) {
	r := deploymentReading{settled: true}
	for _, pod := range pods {
		if pod.DeletionTimestamp != nil || pod.Status.Phase != corev1.PodRunning {
			continue
		}
		key := pod.Namespace + "/" + pod.Name
		v, ok := PodValue(metric, key)
		rate, settled := currentPodValues.rate(metric + "|" + key)
		r.rate += rate
		r.settled = r.settled && settled
		if ok {
			r.values = append(r.values, v)
			r.average += v
		}
	}
	if len(r.values) == 0 {
		return r, false
	}
	r.average /= float64(len(r.values))
	return r, true
}

// readRule reads a rule's metric from its deployment's pods on all nodes. There is deliberately no node-level fallback: another workload's traffic must
// not scale this deployment.
func readRule(k8sClient *kubernetes.Clientset, rule ScalingRule) (deploymentReading, error) {
	var none deploymentReading
	if k8sClient == nil {
		return none, fmt.Errorf("k8s client not initialized")
	}
	if _, ok := metricSources[rule.Metric]; !ok {
		return none, fmt.Errorf("unknown metric: %s", rule.Metric)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	dep, err := k8sClient.AppsV1().
		Deployments(rule.Namespace).
		Get(ctx, rule.Deployment, metav1.GetOptions{})
	if err != nil {
		return none, err
	}
	if len(dep.Spec.Selector.MatchLabels) == 0 {
		return none, fmt.Errorf("deployment selector is empty")
	}

	selector := labels.SelectorFromSet(dep.Spec.Selector.MatchLabels).String()
	pods, err := k8sClient.CoreV1().Pods(rule.Namespace).List(ctx, metav1.ListOptions{
		LabelSelector: selector,
	})
	if err != nil {
		return none, err
	}

	reading, ok := readDeployment(rule.Metric, pods.Items)
	if !ok {
		return none, fmt.Errorf("no current %s values for deployment pods", rule.Metric)
	}
	return reading, nil
}
