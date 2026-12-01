export type MetricType = 'dns_latency' | 'rtt' | 'tcp_retrans' | 'disk_read_latency' | 'disk_write_latency';
export type OperatorType = '>' | '<';
export type ScalingAction = 'scale_up' | 'scale_down';

export interface ScalingRule {
    _id: string;
    enabled: boolean;
    namespace: string;
    deployment: string;
    metric: MetricType;
    operator: OperatorType;
    threshold: number;
    minReplicas: number;
    maxReplicas: number;
    step: number;
    action?: ScalingAction;
    /** Scale up only for extra load that most pods feel; release pods when the rest can carry it. */
    loadAware?: boolean;
    podCapacity?: number;
    lastAction?: string;
    lastActionAt?: string;
    lastValue?: number;
    lastFrom?: number;
    lastTo?: number;
}

/** Why a load-aware rule was last judged the way it was. */
export interface ScalingDecision {
    reason: string;
    podsOver: number;
    pods: number;
    rate: number;
    normalRate: number;
    safeRate: number;
    at: string;
}

export interface LatestMetric {
    namespace: string;
    deployment: string;
    metric: MetricType;
    value: number;
    timestamp?: string;
}

export interface DeploymentInfo {
    namespace: string;
    name: string;
    replicas: number;
    availableReplicas?: number;
}

export interface ScalingPlacementPod {
    name: string;
    node: string;
    phase: string;
    ready: boolean;
    startTime?: string;
    ageSeconds: number;
}

export interface ScalingPlacementResponse {
    namespace: string;
    deployment: string;
    pods: ScalingPlacementPod[];
    nodeCounts: Record<string, number>;
}
