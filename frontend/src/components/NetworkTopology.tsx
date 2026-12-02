import { useState, useEffect, useRef, useMemo } from 'react';
import { useMetrics } from '../hooks/useMetrics';
import { api, API_BASE } from '../services/api';
import { topologyWebSocket } from '../services/websocket';
import { RecentPodTracker, podHealth } from '../utils/recentPodMetrics';
import {
    layoutTopology, fitCamera, zoomAt, NODE_GAP, NS_HEADER_H,
    type Camera, type LayoutNodeInfo, type Rect,
} from '../utils/topologyLayout';
import { 
    FiTrash2, FiX, FiCheckCircle, 
    FiAlertCircle, FiTerminal, FiRotateCw, FiZap,
    FiServer, FiGlobe, FiZoomIn, FiZoomOut, FiMaximize
} from 'react-icons/fi';
import './NetworkTopology.css';

const NODE_ZONE_COLORS = [
    { fill: 'rgba(30,58,138,0.10)',  stroke: 'rgba(96,165,250,0.55)',  label: 'rgba(147,197,253,0.95)' },
    { fill: 'rgba(22,78,99,0.10)',   stroke: 'rgba(34,211,238,0.55)',  label: 'rgba(103,232,249,0.95)' },
    { fill: 'rgba(20,83,45,0.10)',   stroke: 'rgba(74,222,128,0.55)',  label: 'rgba(134,239,172,0.95)' },
    { fill: 'rgba(88,28,135,0.10)',  stroke: 'rgba(192,132,252,0.55)', label: 'rgba(216,180,254,0.95)' },
    { fill: 'rgba(120,53,15,0.10)',  stroke: 'rgba(251,146,60,0.55)',  label: 'rgba(253,186,116,0.95)'  },
];

const NS_PALETTE = [
    { fill: 'rgba(99,102,241,0.07)',  stroke: 'rgba(99,102,241,0.30)',  label: 'rgba(165,168,255,0.75)' },
    { fill: 'rgba(6,182,212,0.07)',   stroke: 'rgba(6,182,212,0.30)',   label: 'rgba(103,232,249,0.75)' },
    { fill: 'rgba(16,185,129,0.07)',  stroke: 'rgba(16,185,129,0.30)',  label: 'rgba(52,211,153,0.75)'  },
    { fill: 'rgba(245,158,11,0.07)',  stroke: 'rgba(245,158,11,0.30)',  label: 'rgba(252,211,77,0.75)'  },
    { fill: 'rgba(236,72,153,0.07)', stroke: 'rgba(236,72,153,0.30)', label: 'rgba(249,168,212,0.75)' },
];

const HEALTH_STYLE = {
    good:     { fill: 'rgba(30,58,95,0.92)',  stroke: 'rgba(96,165,250,0.60)',  accent: '#60a5fa', label: 'Healthy' },
    warning:  { fill: 'rgba(82,58,14,0.92)',  stroke: 'rgba(251,191,36,0.80)',  accent: '#fbbf24', label: 'Warning' },
    critical: { fill: 'rgba(88,24,28,0.95)',  stroke: 'rgba(248,113,113,0.95)', accent: '#f87171', label: 'Critical' },
};

const FONT = 'system-ui, sans-serif';

function boxPath(ctx: CanvasRenderingContext2D, r: Rect, radius: number, grow = 0) {
    ctx.beginPath();
    ctx.roundRect(r.x - grow, r.y - grow, r.w + grow * 2, r.h + grow * 2, radius + grow);
}

// Shorten in the middle so the unique suffix of a pod name stays visible
function fitText(ctx: CanvasRenderingContext2D, text: string, maxW: number) {
    if (ctx.measureText(text).width <= maxW) return text;
    for (let keep = text.length - 1; keep > 2; keep--) {
        const tail = Math.min(5, Math.floor(keep / 2));
        const short = `${text.slice(0, keep - tail)}…${text.slice(text.length - tail)}`;
        if (ctx.measureText(short).width <= maxW) return short;
    }
    return '…';
}

// Right-angled connector between two boxes; returns its points
function elbow(a: Rect, b: Rect): [number, number][] {
    const aCx = a.x + a.w / 2, aCy = a.y + a.h / 2;
    const bCx = b.x + b.w / 2, bCy = b.y + b.h / 2;
    if (a.x + a.w <= b.x || b.x + b.w <= a.x) {
        const right = a.x + a.w <= b.x;
        const x1 = right ? a.x + a.w : a.x;
        const x2 = right ? b.x : b.x + b.w;
        const mid = (x1 + x2) / 2;
        return [[x1, aCy], [mid, aCy], [mid, bCy], [x2, bCy]];
    }
    const down = aCy <= bCy;
    const y1 = down ? a.y + a.h : a.y;
    const y2 = down ? b.y : b.y + b.h;
    const mid = (y1 + y2) / 2;
    return [[aCx, y1], [aCx, mid], [bCx, mid], [bCx, y2]];
}

function strokePoints(ctx: CanvasRenderingContext2D, points: [number, number][]) {
    ctx.beginPath();
    points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
    ctx.stroke();
}

interface PodNode {
    id: string;
    name: string;
    namespace: string;
    node?: string;
    health: 'good' | 'warning' | 'critical';
    connections: number;
    metrics: {
        dns_latency?: number;
        tcp_retransmissions?: number;
        packet_loss?: number;
        events?: number;
    };
}

interface Connection {
    source: string;
    target: string;
    latency: number;
    packets: number;
}

interface MigrationSuggestion {
    pod: string;
    namespace: string;
    reason: string;
    severity: 'high' | 'medium' | 'low';
    action: string;
    aiSuggestion: string;
    metrics: {
        tcp_issues: number;
        dns_latency: number;
        packet_loss: number;
        cpu_latency: number;
    };
    logs?: string;
}

export function NetworkTopology() {
    // Find node key from selected node name using useMetrics to get availableNodes
    // We need to call useMetrics to get availableNodes, but we'll use a separate call for metrics
    const { availableNodes, clusterMetrics } = useMetrics(3000, null);
    
    // Get selected node key from localStorage (sync with Dashboard)
    const [selectedNodeKey, setSelectedNodeKey] = useState<string | null>(() => {
        const saved = localStorage.getItem('selectedNodeKey');
        return saved || null;
    });
    
    // Auto-select first node when nodes become available (if none selected)
    useEffect(() => {
        if (availableNodes.length > 0 && !selectedNodeKey) {
            setSelectedNodeKey(availableNodes[0].key);
        }
    }, [availableNodes, selectedNodeKey]);
    
    // Find selected node name from key
    const selectedNode = selectedNodeKey 
        ? availableNodes.find(node => node.key === selectedNodeKey)?.name || null
        : null;
    
    // Get metrics for selected node (or first node if none selected)
    const { metrics: displayMetrics } = useMetrics(3000, selectedNodeKey);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const [canvasDims, setCanvasDims] = useState({ w: 1200, h: 700 });
    const [pods, setPods] = useState<PodNode[]>([]);
    const [connections, setConnections] = useState<Connection[]>([]);
    const [realConnections] = useState<any[]>([]);
    const [selectedPod, setSelectedPod] = useState<PodNode | null>(null);
    const [showNamespaceLinks, setShowNamespaceLinks] = useState(false);
    const trackerRef = useRef(new RecentPodTracker());
    const recordedRef = useRef<Record<string, unknown>>({});
    const [showMigrationAdvisor, setShowMigrationAdvisor] = useState(false);
    const [showThresholdPanel, setShowThresholdPanel] = useState(false);
    const [viewMode, setViewMode] = useState<'node' | 'cluster'>('cluster');
    const [migrationSuggestions, setMigrationSuggestions] = useState<MigrationSuggestion[]>([]);
    const [podLogs, setPodLogs] = useState<{pod: string, logs: string} | null>(null);
    const [actionResult, setActionResult] = useState<{type: 'success' | 'error', message: string} | null>(null);
    const [loadingLogs, setLoadingLogs] = useState<{[key: string]: boolean}>({});
    const [clusterTopology, setClusterTopology] = useState<any>(null);

    // Track the space available to the diagram
    useEffect(() => {
        const frame = containerRef.current;
        if (!frame) return;

        const observer = new ResizeObserver(entries => {
            for (const entry of entries) {
                const w = Math.max(400, Math.floor(entry.contentRect.width));
                const h = Math.max(300, Math.floor(entry.contentRect.height));
                setCanvasDims({ w, h });
            }
        });
        observer.observe(frame);
        return () => observer.disconnect();
    }, []);

    // Threshold configuration state
    interface ThresholdConfig {
        dns_latency_critical: number;
        dns_latency_high: number;
        dns_latency_medium: number;
        tcp_retrans_critical: number;
        tcp_retrans_high: number;
        tcp_retrans_medium: number;
        packet_loss_critical: number;
        packet_loss_high: number;
        packet_loss_medium: number;
        cpu_latency_critical: number;
        cpu_latency_high: number;
    }
    
    const [thresholds, setThresholds] = useState<ThresholdConfig>(() => {
        const saved = localStorage.getItem('migrationThresholds');
        return saved ? JSON.parse(saved) : {
            dns_latency_critical: 10000,
            dns_latency_high: 5000,
            dns_latency_medium: 2000,
            tcp_retrans_critical: 10,
            tcp_retrans_high: 3,
            tcp_retrans_medium: 1,
            packet_loss_critical: 5,
            packet_loss_high: 2,
            packet_loss_medium: 0,
            cpu_latency_critical: 20000,
            cpu_latency_high: 10000,
        };
    });
    
    const [editThresholds, setEditThresholds] = useState<ThresholdConfig>(thresholds);

    // Namespace → colour mapping (stable across renders)
    const namespaceColorMap = useMemo(() => {
        const nsSet = [...new Set(pods.map(p => p.namespace))];
        const map: Record<string, typeof NS_PALETTE[0]> = {};
        nsSet.forEach((ns, i) => { map[ns] = NS_PALETTE[i % NS_PALETTE.length]; });
        return map;
    }, [pods]);
    
    // Fetch cluster topology via websocket (includes all nodes)
    useEffect(() => {
        let mounted = true;

        const handleTopologyUpdate = (topologyData: any) => {
            if (mounted && topologyData) {
                setClusterTopology(topologyData);
            }
        };

        // Connect to topology websocket
        topologyWebSocket.connect();
        topologyWebSocket.subscribe('topology', handleTopologyUpdate);

        // Fallback to REST API if websocket fails
        const fetchTopologyFallback = async () => {
            if (!topologyWebSocket.isConnected() && mounted) {
                try {
                    const topology = await api.getClusterTopology();
                    if (mounted) {
                        setClusterTopology(topology);
                    }
                } catch (err) {
                    console.error('[Topology] Failed to fetch topology:', err);
                }
            }
        };

        // Initial fallback after delay
        setTimeout(fetchTopologyFallback, 2000);

        return () => {
            mounted = false;
            topologyWebSocket.unsubscribe('topology', handleTopologyUpdate);
        };
    }, []);

    // Note: Connection topology websocket support is not yet available in the backend
    // Connections would need to be added to the websocket broadcaster in the backend
    // For now, realConnections will remain empty until backend adds websocket support
    // TODO: Add connections to websocket broadcaster in backend (daemon/pkg/api/websocket.go)

    // Health and metrics for one pod, as measured by the node it runs on
    const recentPodState = (nodeName: string | undefined, podKey: string) => {
        const recent = trackerRef.current.get(nodeName || '', podKey, Date.now());
        return {
            health: podHealth(recent),
            metrics: {
                dns_latency: recent.dnsLatencyUs,
                tcp_retransmissions: recent.retransmissions,
                packet_loss: recent.packetLoss,
            },
        };
    };

    // Record live metrics from every node. Must run before the effects that build pods.
    useEffect(() => {
        const now = Date.now();
        Object.entries(clusterMetrics).forEach(([key, data]) => {
            if (recordedRef.current[key] === data) return;
            recordedRef.current[key] = data;
            trackerRef.current.record(data.node_name || key, data.pods, now);
        });

        // Recolour existing pods with the latest state
        setPods(prev => prev.map(pod => {
            const state = recentPodState(pod.node, pod.id);
            return { ...pod, health: state.health, metrics: { ...pod.metrics, ...state.metrics } };
        }));
    }, [clusterMetrics]);

    // Build cluster-wide pod nodes (cluster view)
    useEffect(() => {
        if (viewMode !== 'cluster') return;
        if (!clusterTopology?.nodes?.length) return;

        const newPods: PodNode[] = [];
        clusterTopology.nodes.forEach((node: any) => {
            (node.pods || []).forEach((pod: any) => {
                const namespace = pod.namespace || 'default';
                const podKey = `${namespace}/${pod.name}`;
                newPods.push({
                    id: podKey,
                    name: pod.name,
                    namespace,
                    node: node.name,
                    ...recentPodState(node.name, podKey),
                    connections: 0,
                });
            });
        });

        setPods(newPods);
        setConnections([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [viewMode, clusterTopology]);

    // Build pod nodes (node view)
    useEffect(() => {
        if (viewMode !== 'node') return;
        if (!displayMetrics?.pods) return;

        const newPods: PodNode[] = [];
        // The daemon keeps metrics of terminated pods; show only pods that still exist
        const topologyNode = clusterTopology?.nodes?.find((n: any) => n.name === displayMetrics.node_name);
        const livePodKeys = topologyNode
            ? new Set((topologyNode.pods || []).map((p: any) => `${p.namespace || 'default'}/${p.name}`))
            : null;
        const podEntries = Object.entries(displayMetrics.pods)
            .filter(([podKey]) => !livePodKeys || livePodKeys.has(podKey));

        podEntries.forEach(([podKey, podData]: [string, any]) => {
            const [namespace, name] = podKey.split('/');
            const dnsMetrics = podData.dns_latency;
            const tcpMetrics = podData.tcp_metrics;
            const state = recentPodState(displayMetrics.node_name, podKey);

            newPods.push({
                id: podKey,
                name,
                namespace,
                node: displayMetrics.node_name,
                health: state.health,
                connections: 0,
                metrics: {
                    ...state.metrics,
                    events: (dnsMetrics?.total_events || 0) + (tcpMetrics?.total_events || 0)
                }
            });
        });

        // Build connections
        const newConnections: Connection[] = [];
        const podMap = new Map<string, PodNode>();
        const connectionSet = new Set<string>(); // Track unique connections
        newPods.forEach(pod => podMap.set(pod.id, pod));
        
        realConnections.forEach((conn: any) => {
            // Skip self-connections
            if (!conn.source_pod || !conn.dest_pod || conn.source_pod === conn.dest_pod) {
                return;
            }
            
            const sourcePod = podMap.get(conn.source_pod);
            const destPod = podMap.get(conn.dest_pod);
            
            if (sourcePod && destPod) {
                // Create unique key for bidirectional connections
                const connKey = [conn.source_pod, conn.dest_pod].sort().join('->');
                
                if (!connectionSet.has(connKey)) {
                    connectionSet.add(connKey);
                    newConnections.push({
                        source: conn.source_pod,
                        target: conn.dest_pod,
                        latency: conn.last_srtt_us || 0,
                        packets: conn.event_count || 0
                    });
                    
                    sourcePod.connections++;
                    destPod.connections++;
                }
            }
        });

        setPods(newPods);
        setConnections(newConnections);

    }, [viewMode, displayMetrics, realConnections, clusterTopology]);

    // Analyze metrics for pod recommendations
    useEffect(() => {
        if (!displayMetrics?.pods) {
            return;
        }

        const suggestions: MigrationSuggestion[] = [];
        
        Object.entries(displayMetrics.pods).forEach(([podKey, podData]: [string, any]) => {
            const [namespace, name] = podKey.split('/');
            const dnsMetrics = podData.dns_latency;
            const tcpMetrics = podData.tcp_metrics;
            const schedMetrics = podData.sched_latency;
            
            let issues: string[] = [];
            let severity: 'high' | 'medium' | 'low' = 'low';
            let aiSuggestion = '';
            let action = '';

            const dnsLatency = (dnsMetrics?.avg_latency_ns || 0) / 1000;
            const tcpRetrans = tcpMetrics?.retransmissions || 0;
            const packetLoss = tcpMetrics?.packet_loss || 0;
            const cpuLatency = schedMetrics?.avg_runqueue_latency_us || 0;

            // AI-powered analysis using user-defined thresholds
            if (dnsLatency > thresholds.dns_latency_critical) {
                issues.push('Critical DNS latency');
                severity = 'high';
                action = 'Restart Pod';
                aiSuggestion = 'DNS resolver is severely degraded. Recommend immediate pod restart to re-establish DNS connections.';
            } else if (dnsLatency > thresholds.dns_latency_high) {
                issues.push('High DNS latency');
                severity = 'high';
                action = 'Investigate DNS';
                aiSuggestion = 'DNS queries are slow. Check DNS server health or consider using a local DNS cache.';
            } else if (dnsLatency > thresholds.dns_latency_medium) {
                issues.push('Elevated DNS latency');
                severity = 'medium';
                action = 'Monitor DNS';
                aiSuggestion = 'DNS latency is higher than optimal. Monitor DNS performance and consider optimization.';
            }

            if (tcpRetrans > thresholds.tcp_retrans_critical) {
                issues.push('Excessive TCP retransmissions');
                severity = 'high';
                action = 'Migrate Pod';
                aiSuggestion = 'Network path is unreliable. Recommend migrating pod to a different node with better network connectivity.';
            } else if (tcpRetrans > thresholds.tcp_retrans_high) {
                issues.push('TCP retransmissions detected');
                severity = severity === 'high' ? 'high' : 'medium';
                action = 'Monitor Network';
                aiSuggestion = 'TCP retransmissions indicate network congestion. Monitor node network metrics and consider QoS policies.';
            } else if (tcpRetrans > thresholds.tcp_retrans_medium) {
                issues.push('Minor TCP retransmissions');
                severity = severity === 'high' ? 'high' : severity === 'medium' ? 'medium' : 'low';
                action = 'Monitor';
                aiSuggestion = 'Some TCP retransmissions detected. This is normal but worth monitoring if it increases.';
            }

            if (packetLoss > thresholds.packet_loss_critical) {
                issues.push('Critical packet loss');
                severity = 'high';
                action = 'Urgent: Migrate Pod';
                aiSuggestion = 'Severe packet loss detected. Network interface may be failing. Immediate pod migration recommended.';
            } else if (packetLoss > thresholds.packet_loss_high) {
                issues.push('Packet loss detected');
                severity = 'high';
                action = 'Check Network';
                aiSuggestion = 'Packet loss is affecting performance. Verify network interface health and check for network saturation.';
            } else if (packetLoss > thresholds.packet_loss_medium) {
                issues.push('Minor packet loss');
                severity = severity === 'high' ? 'high' : 'medium';
                action = 'Monitor Network';
                aiSuggestion = 'Packet loss detected. Monitor network health to ensure it doesn\'t worsen.';
            }

            if (cpuLatency > thresholds.cpu_latency_critical) {
                issues.push('High CPU scheduling latency');
                severity = severity === 'high' ? 'high' : 'medium';
                action = 'Reduce CPU Load';
                aiSuggestion = 'Pod is experiencing CPU starvation. Consider increasing CPU limits or moving to a less loaded node.';
            } else if (cpuLatency > thresholds.cpu_latency_high) {
                issues.push('Moderate CPU scheduling latency');
                severity = severity === 'high' ? 'high' : 'medium';
                action = 'Monitor CPU';
                aiSuggestion = 'CPU scheduling latency is elevated. Monitor CPU usage and consider adjusting resource limits.';
            }

            if (issues.length > 0) {
                suggestions.push({
                    pod: name,
                    namespace,
                    reason: issues.join(', '),
                    severity,
                    action: action || 'Monitor',
                    aiSuggestion: aiSuggestion || 'No immediate action required. Continue monitoring pod metrics.',
                    metrics: {
                        tcp_issues: tcpRetrans + packetLoss,
                        dns_latency: dnsLatency,
                        packet_loss: packetLoss,
                        cpu_latency: cpuLatency
                    }
                });
            }
        });

        setMigrationSuggestions(suggestions.sort((a, b) => {
            const severityOrder = { high: 3, medium: 2, low: 1 };
            return severityOrder[b.severity] - severityOrder[a.severity];
        }));

    }, [displayMetrics, thresholds]);

    // Architecture layout: node box > namespace box > pod tile
    const layout = useMemo(() => {
        const topologyNodes: LayoutNodeInfo[] = clusterTopology?.nodes ?? [];
        const names = viewMode === 'cluster'
            ? topologyNodes.map(n => n.name)
            : [...new Set(pods.map(p => p.node || ''))];
        const nodes = names.map(name => topologyNodes.find(n => n.name === name) ?? { name });
        return layoutTopology(nodes, pods);
    }, [pods, clusterTopology, viewMode]);

    // Pan / zoom camera over the diagram. It fits the whole cluster until the
    // user pans or zooms, then stays where they left it.
    const [camera, setCamera] = useState<Camera>({ x: 0, y: 0, k: 1 });
    const userMovedRef = useRef(false);
    const dragRef = useRef<{ x: number; y: number; camX: number; camY: number; moved: boolean } | null>(null);
    const canvasHeight = canvasDims.h;

    const fitToView = () => {
        userMovedRef.current = false;
        setCamera(fitCamera(layout, canvasDims.w, canvasDims.h));
    };

    // A new view (cluster vs single node) always starts fitted
    useEffect(() => { userMovedRef.current = false; }, [viewMode, selectedNodeKey]);

    // Refit when the cluster shape or the frame changes, unless the user has taken over
    const layoutKey = `${viewMode}|${layout.nodes.map(n => `${n.node.name}:${n.podCount}`).join(',')}`;
    useEffect(() => {
        if (!userMovedRef.current) setCamera(fitCamera(layout, canvasDims.w, canvasDims.h));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [layoutKey, canvasDims.w, canvasDims.h]);

    const zoomBy = (factor: number) => {
        userMovedRef.current = true;
        setCamera(c => zoomAt(c, factor, canvasDims.w / 2, canvasDims.h / 2));
    };

    // Wheel zooms around the cursor; needs a non-passive listener to stop page scroll
    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const onWheel = (e: WheelEvent) => {
            e.preventDefault();
            const rect = canvas.getBoundingClientRect();
            userMovedRef.current = true;
            if (e.ctrlKey || Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
                // Trackpad pinch arrives as ctrl+wheel with small deltas
                const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
                setCamera(c => zoomAt(c, factor, e.clientX - rect.left, e.clientY - rect.top));
            } else {
                setCamera(c => ({ ...c, x: c.x - e.deltaX }));
            }
        };
        canvas.addEventListener('wheel', onWheel, { passive: false });
        return () => canvas.removeEventListener('wheel', onWheel);
    }, []);

    // Canvas drawing
    useEffect(() => {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (!canvas || !ctx) return;

        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.round(canvasDims.w * dpr);
        canvas.height = Math.round(canvasHeight * dpr);

        const nsBoxes = layout.nodes.flatMap(n => n.namespaces);
        const tiles = nsBoxes.flatMap(b => b.tiles);
        const tileById = new Map(tiles.map(t => [t.pod.id, t]));
        const hasCritical = tiles.some(t => t.pod.health === 'critical');
        let frame = 0;

        const draw = () => {
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, canvasDims.w, canvasHeight);
            ctx.setTransform(dpr * camera.k, 0, 0, dpr * camera.k, dpr * camera.x, dpr * camera.y);
            // Level of detail: drop secondary text when it would be unreadable
            const showDetail = camera.k >= 0.55;
            const showText = camera.k >= 0.3;
            ctx.textBaseline = 'middle';
            ctx.textAlign = 'left';

            // ── 1. Nodes ────────────────────────────────────────────────────
            layout.nodes.forEach((box, i) => {
                const c = NODE_ZONE_COLORS[i % NODE_ZONE_COLORS.length];
                boxPath(ctx, box, 6);
                ctx.fillStyle = c.fill;
                ctx.fill();
                ctx.strokeStyle = c.stroke;
                ctx.lineWidth = 2;
                ctx.stroke();

                const right = box.x + box.w - 14;
                const count = `${box.podCount} ${box.podCount === 1 ? 'pod' : 'pods'}`;
                ctx.font = `11px ${FONT}`;
                ctx.fillStyle = c.label;
                ctx.textAlign = 'right';
                ctx.fillText(count, right, box.y + 16);
                ctx.textAlign = 'left';

                const nameW = box.w - 40 - ctx.measureText(count).width;
                ctx.font = `bold 13px ${FONT}`;
                ctx.fillText(fitText(ctx, box.node.name || `Node ${i + 1}`, nameW), box.x + 14, box.y + 16);

                const detail = [box.node.role, box.node.ip].filter(Boolean).join(' · ');
                if (detail) {
                    ctx.font = `10px ${FONT}`;
                    ctx.fillStyle = c.label.replace('0.95)', '0.65)');
                    ctx.fillText(fitText(ctx, detail, box.w - 28), box.x + 14, box.y + 32);
                }
                if (box.podCount === 0) {
                    ctx.font = `11px ${FONT}`;
                    ctx.fillStyle = 'rgba(148,163,184,0.7)';
                    ctx.fillText('No pods on this node', box.x + 14, box.y + 62);
                }
            });

            // ── 2. Same namespace on different nodes (optional) ─────────────
            if (showNamespaceLinks) {
                Object.entries(namespaceColorMap).forEach(([ns, colors], nsIdx) => {
                    const boxes = layout.nodes.flatMap(node => node.namespaces
                        .filter(b => b.namespace === ns)
                        .map(b => ({ nodeX: node.x, rect: { x: b.x, y: b.y - 6, w: b.w, h: 0 } })));
                    // Links run in the gap above a box, so end them with a short drop onto its top edge
                    const drop = (r: Rect, [x, y]: [number, number]): [number, number][] => {
                        const inX = x + (x < r.x + r.w / 2 ? 12 : -12);
                        return [[inX, y + 6], [inX, y]];
                    };
                    // Separate parallel lines so namespaces do not overlap in the gutter
                    const shift = ((nsIdx % 7) - 3) * (NODE_GAP / 10);
                    ctx.save();
                    ctx.strokeStyle = colors.stroke.replace('0.30)', '0.75)');
                    ctx.lineWidth = 1.5;
                    ctx.setLineDash([5, 4]);
                    boxes.slice(1).forEach((to, i) => {
                        const from = boxes[i];
                        let points: [number, number][];
                        if (from.nodeX === to.nodeX) {
                            // Stacked nodes: run down the margin, clear of the pods
                            const x = from.nodeX - 10;
                            points = [[from.rect.x, from.rect.y], [x, from.rect.y], [x, to.rect.y], [to.rect.x, to.rect.y]];
                        } else {
                            points = elbow(from.rect, to.rect);
                        }
                        points[1][0] += shift;
                        points[2][0] += shift;
                        strokePoints(ctx, [
                            ...drop(from.rect, points[0]),
                            ...points,
                            ...drop(to.rect, points[3]).reverse(),
                        ]);
                    });
                    ctx.restore();
                });
            }

            // ── 3. Namespaces ───────────────────────────────────────────────
            nsBoxes.forEach(box => {
                const colors = namespaceColorMap[box.namespace];
                if (!colors) return;
                ctx.save();
                boxPath(ctx, box, 4);
                ctx.fillStyle = colors.fill;
                ctx.fill();
                ctx.strokeStyle = colors.stroke;
                ctx.lineWidth = 1;
                ctx.setLineDash([5, 4]);
                ctx.stroke();
                ctx.restore();

                ctx.font = `bold 10px ${FONT}`;
                ctx.fillStyle = colors.label;
                ctx.fillText(fitText(ctx, box.namespace, box.w - 20), box.x + 10, box.y + NS_HEADER_H / 2 + 1);
            });

            // ── 4. Pods ─────────────────────────────────────────────────────
            const pulse = (Date.now() % 1400) / 1400;
            tiles.forEach(tile => {
                const { pod } = tile;
                const style = HEALTH_STYLE[pod.health];
                const isSelected = selectedPod?.id === pod.id;

                if (pod.health === 'critical') {
                    boxPath(ctx, tile, 4, 1 + pulse * 5);
                    ctx.strokeStyle = `rgba(239,68,68,${(1 - pulse) * 0.7})`;
                    ctx.lineWidth = 1.5;
                    ctx.stroke();
                }

                boxPath(ctx, tile, 4);
                ctx.fillStyle = style.fill;
                ctx.fill();
                ctx.strokeStyle = isSelected ? '#ffffff' : style.stroke;
                ctx.lineWidth = isSelected ? 2 : 1;
                ctx.stroke();

                // Status square
                ctx.fillStyle = style.accent;
                ctx.fillRect(tile.x + 10, tile.y + 12, 8, 8);

                if (!showText) return;
                const textX = tile.x + 25;
                const textW = tile.w - 33;
                ctx.font = `600 11px ${FONT}`;
                ctx.fillStyle = '#f1f5f9';
                ctx.fillText(fitText(ctx, pod.name, textW), textX, showDetail ? tile.y + 16 : tile.y + tile.h / 2);
                if (!showDetail) return;

                const dnsMs = (pod.metrics.dns_latency || 0) / 1000;
                const status = dnsMs > 0 ? `${style.label} · DNS ${dnsMs.toFixed(1)} ms` : style.label;
                ctx.font = `10px ${FONT}`;
                ctx.fillStyle = pod.health === 'good' ? 'rgba(203,213,225,0.75)' : style.accent;
                ctx.fillText(fitText(ctx, status, textW), textX, tile.y + 32);
            });

            // ── 5. Observed connections ─────────────────────────────────────
            connections.forEach(conn => {
                const source = tileById.get(conn.source);
                const target = tileById.get(conn.target);
                if (!source || !target) return;

                const color = conn.latency > 10000 ? '#ef4444' : conn.latency > 5000 ? '#f59e0b' : '#3b82f6';
                const points = elbow(source, target);
                ctx.strokeStyle = color;
                ctx.lineWidth = 1.5;
                strokePoints(ctx, points);

                const [px, py] = points[2];
                const [tx, ty] = points[3];
                const a = Math.atan2(ty - py, tx - px);
                ctx.beginPath();
                ctx.moveTo(tx, ty);
                ctx.lineTo(tx - 8 * Math.cos(a - 0.45), ty - 8 * Math.sin(a - 0.45));
                ctx.lineTo(tx - 8 * Math.cos(a + 0.45), ty - 8 * Math.sin(a + 0.45));
                ctx.closePath();
                ctx.fillStyle = color;
                ctx.fill();

                if (conn.latency > 0 && showDetail) {
                    ctx.font = 'bold 10px monospace';
                    ctx.textAlign = 'center';
                    ctx.fillText(
                        `${(conn.latency / 1000).toFixed(1)}ms`,
                        (points[1][0] + points[2][0]) / 2,
                        (points[1][1] + points[2][1]) / 2 - 8,
                    );
                    ctx.textAlign = 'left';
                }
            });

            // Only critical pods are animated
            if (hasCritical) frame = requestAnimationFrame(draw);
        };

        draw();
        return () => cancelAnimationFrame(frame);
    }, [layout, camera, connections, selectedPod, namespaceColorMap, showNamespaceLinks, canvasDims.w, canvasHeight]);

    // Mouse handlers
    const podAt = (e: React.MouseEvent<HTMLCanvasElement>): PodNode | null => {
        const rect = e.currentTarget.getBoundingClientRect();
        const x = (e.clientX - rect.left - camera.x) / camera.k;
        const y = (e.clientY - rect.top - camera.y) / camera.k;
        for (const node of layout.nodes) {
            for (const ns of node.namespaces) {
                const hit = ns.tiles.find(t => x >= t.x && x <= t.x + t.w && y >= t.y && y <= t.y + t.h);
                if (hit) return hit.pod;
            }
        }
        return null;
    };

    const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
        if (e.button !== 0) return;
        dragRef.current = { x: e.clientX, y: e.clientY, camX: camera.x, camY: camera.y, moved: false };
    };

    const handleMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
        const drag = dragRef.current;
        dragRef.current = null;
        // A click selects; a drag only pans
        if (drag && !drag.moved) setSelectedPod(podAt(e));
    };

    const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
        const drag = dragRef.current;
        if (drag) {
            const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
            if (!drag.moved && Math.hypot(dx, dy) < 4) return;
            drag.moved = true;
            userMovedRef.current = true;
            e.currentTarget.style.cursor = 'grabbing';
            setCamera(c => ({ ...c, x: drag.camX + dx, y: drag.camY + dy }));
            return;
        }
        const pod = podAt(e);
        e.currentTarget.style.cursor = pod ? 'pointer' : 'grab';
        e.currentTarget.title = pod ? `${pod.namespace}/${pod.name}` : '';
    };

    // Pod actions
    const handleDeletePod = async () => {
        if (!selectedPod) return;
        if (!window.confirm(`Delete pod ${selectedPod.name}?`)) return;
        
        try {
            const response = await fetch(`${API_BASE}/api/pod/action`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'delete',
                    namespace: selectedPod.namespace,
                    pod_name: selectedPod.name,
                })
            });
            
            const result = await response.json();
            if (result.success) {
                setActionResult({ type: 'success', message: `Pod deleted successfully` });
                setSelectedPod(null);
            } else {
                setActionResult({ type: 'error', message: result.error || 'Failed to delete pod' });
            }
        } catch (error) {
            setActionResult({ type: 'error', message: `Error: ${error}` });
        }
        
        setTimeout(() => setActionResult(null), 5000);
    };

    const handleRestartPod = async () => {
        if (!selectedPod) return;
        if (!window.confirm(`Restart pod ${selectedPod.name}?`)) return;
        
        try {
            const response = await fetch(`${API_BASE}/api/pod/action`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'restart',
                    namespace: selectedPod.namespace,
                    pod_name: selectedPod.name,
                })
            });
            
            const result = await response.json();
            if (result.success) {
                setActionResult({ type: 'success', message: `Pod restart initiated` });
            } else {
                setActionResult({ type: 'error', message: result.error || 'Failed to restart pod' });
            }
        } catch (error) {
            setActionResult({ type: 'error', message: `Error: ${error}` });
        }
        
        setTimeout(() => setActionResult(null), 5000);
    };

    const handleViewLogs = async () => {
        if (!selectedPod) return;
        
        try {
            const response = await fetch(`${API_BASE}/api/pod/logs?namespace=${selectedPod.namespace}&pod=${selectedPod.name}&lines=100`);
            const result = await response.json();
            if (result.success) {
                setPodLogs({ pod: selectedPod.name, logs: result.logs || 'No logs available' });
            } else {
                setPodLogs({ pod: selectedPod.name, logs: `Error: ${result.error}` });
            }
        } catch (error) {
            setPodLogs({ pod: selectedPod.name, logs: `Error fetching logs: ${error}` });
        }
    };

    // Note: fetchLogsForPod removed - automatic log fetching for migration suggestions was disabled
    // Logs can still be fetched manually when viewing suggestion details
    
    // Get pod count for selected node from cluster topology
    // Live view of the selected pod, read from the node it runs on
    const livePod = selectedPod ? pods.find(p => p.id === selectedPod.id) ?? selectedPod : null;
    const selectedPodMetrics: any = livePod
        ? Object.values(clusterMetrics).find(m => m.node_name === livePod.node)?.pods?.[livePod.id] ?? null
        : null;

    const selectedNodePodCount = selectedNode && clusterTopology?.nodes
        ? (() => {
            const selectedNodeData = clusterTopology.nodes.find((node: any) => node.name === selectedNode);
            return selectedNodeData?.pods?.length || 0;
          })()
        : pods.length;

    return (
        <div className="network-topology-pro">
            {/* Header */}
            <div className="topology-header-pro">
                <div>
                    <h2 className="page-title">Pod Network Topology</h2>
                    <span className="topology-stats">
                        {viewMode === 'cluster'
                            ? `${clusterTopology?.nodes?.length ?? 0} Nodes · ${pods.length} Pods`
                            : (selectedNode ? `${selectedNodePodCount} Pods on ${selectedNode}` : `${pods.length} Pods`)
                        }
                    </span>
                </div>
                <div className="topology-controls-pro">
                    {/* Unified view selector: Cluster View + per-node options */}
                    <div className="topology-view-select-wrap">
                        {viewMode === 'cluster' ? <FiGlobe className="topology-view-select-icon" /> : <FiServer className="topology-view-select-icon" />}
                        <select
                            className="topology-view-select"
                            value={viewMode === 'cluster' ? '__cluster__' : (selectedNodeKey || '')}
                            onChange={(e) => {
                                const val = e.target.value;
                                if (val === '__cluster__') {
                                    setViewMode('cluster');
                                } else {
                                    setViewMode('node');
                                    setSelectedNodeKey(val || null);
                                    if (val) localStorage.setItem('selectedNodeKey', val);
                                }
                            }}
                        >
                            <option value="__cluster__">Cluster View — All Nodes</option>
                            {availableNodes.length > 0 && (
                                <optgroup label="Single Node">
                                    {availableNodes.map((node) => (
                                        <option key={node.key} value={node.key}>
                                            {node.name}{node.ip ? ` (${node.ip})` : ''}
                                        </option>
                                    ))}
                                </optgroup>
                            )}
                        </select>
                    </div>

                    <button 
                        className={`control-btn-pro ${showNamespaceLinks ? 'active' : ''}`}
                        onClick={() => setShowNamespaceLinks(!showNamespaceLinks)}
                    >
                        Namespace Links
                    </button>
                    <button 
                        className={`control-btn-pro ${showMigrationAdvisor ? 'active' : ''}`}
                        onClick={() => setShowMigrationAdvisor(!showMigrationAdvisor)}
                    >
                        <FiZap />
                        Pod Recommendations
                        {migrationSuggestions.length > 0 && (
                            <span className="badge">{migrationSuggestions.length}</span>
                        )}
                    </button>
                </div>
            </div>

            {/* Action notification */}
            {actionResult && (
                <div className={`action-notification ${actionResult.type}`}>
                    {actionResult.type === 'success' ? <FiCheckCircle /> : <FiAlertCircle />}
                    <span>{actionResult.message}</span>
                    <button onClick={() => setActionResult(null)}><FiX /></button>
                </div>
            )}

            {/* Namespace bar */}
            {Object.keys(namespaceColorMap).length > 0 && (
                <div className="topology-ns-bar">
                    <span className="topology-ns-bar-label">Namespaces</span>
                    {Object.entries(namespaceColorMap).map(([ns, colors]) => (
                        <span
                            key={ns}
                            className="topology-ns-tag"
                            style={{
                                color: colors.label,
                                borderColor: colors.stroke,
                                background: colors.fill,
                            }}
                        >
                            <span className="topology-ns-tag-dot" style={{ background: colors.stroke }} />
                            {ns}
                        </span>
                    ))}
                    {showNamespaceLinks && (
                    <span
                        className="topology-ns-tag"
                        style={{ color: 'rgba(148,163,184,0.7)', borderColor: 'rgba(148,163,184,0.25)', background: 'transparent', borderStyle: 'dashed', marginLeft: 'auto' }}
                    >
                        ╌╌ same-namespace link
                    </span>
                    )}
                </div>
            )}

            {/* Canvas */}
            <div className="topology-canvas-container">
                <div className="topology-canvas-frame" ref={containerRef}>
                    <canvas
                        ref={canvasRef}
                        onMouseDown={handleMouseDown}
                        onMouseUp={handleMouseUp}
                        onMouseMove={handleMouseMove}
                        onMouseLeave={() => { dragRef.current = null; }}
                        onDoubleClick={fitToView}
                        style={{ width: canvasDims.w, height: canvasHeight }}
                    />

                    {layout.nodes.length > 0 && (
                        <div className="topology-zoom-controls" role="toolbar" aria-label="Zoom controls">
                            <button onClick={() => zoomBy(1.25)} title="Zoom in"><FiZoomIn /></button>
                            <button onClick={() => zoomBy(0.8)} title="Zoom out"><FiZoomOut /></button>
                            <button onClick={fitToView} title="Fit to view (double-click canvas)"><FiMaximize /></button>
                            <span className="topology-zoom-level">{Math.round(camera.k * 100)}%</span>
                        </div>
                    )}
                    {layout.nodes.length > 0 && (
                        <div className="topology-hint">Scroll to zoom · Drag to pan · Double-click to fit</div>
                    )}

                    {pods.length === 0 && layout.nodes.length === 0 && (
                        <div className="topology-empty">
                            <p>No pods available</p>
                            <span>Deploy pods to see network topology</span>
                        </div>
                    )}
                </div>
            </div>


            {/* Selected pod panel with full eBPF metrics */}
            {selectedPod && (
                <div className="selected-pod-panel-expanded">
                    <div className="panel-header">
                        <div>
                            <h3>{selectedPod.name}</h3>
                            <span className="panel-namespace">{selectedPod.namespace}</span>
                        </div>
                        <button onClick={() => setSelectedPod(null)}><FiX /></button>
                    </div>
                    
                    <div className="panel-metrics-expanded">
                        <div className="metrics-section">
                            <h4>Health Status</h4>
                            <div className="panel-metric">
                                <span>Overall Health:</span>
                                <span className={`health-badge ${livePod?.health ?? 'good'}`}>
                                    {(livePod?.health ?? 'good').toUpperCase()}
                                </span>
                            </div>
                            <div className="panel-metric">
                                <span>Connections:</span>
                                <span>{selectedPod.connections}</span>
                            </div>
                        </div>

                        {selectedPodMetrics?.dns_latency && (
                            <div className="metrics-section">
                                <h4>DNS Metrics</h4>
                                <div className="panel-metric">
                                    <span>Recent Latency:</span>
                                    <span>{((livePod?.metrics.dns_latency || 0) / 1000).toFixed(2)} ms</span>
                                </div>
                                <div className="panel-metric">
                                    <span>Avg Latency:</span>
                                    <span>{((selectedPodMetrics.dns_latency?.avg_latency_ns || 0) / 1e6).toFixed(2)} ms</span>
                                </div>
                                <div className="panel-metric">
                                    <span>Max Latency:</span>
                                    <span>{((selectedPodMetrics.dns_latency?.max_latency_ns || 0) / 1e6).toFixed(2)} ms</span>
                                </div>
                                <div className="panel-metric">
                                    <span>Total Queries:</span>
                                    <span>{selectedPodMetrics.dns_latency?.total_events || 0}</span>
                                </div>
                            </div>
                        )}

                        {selectedPodMetrics?.tcp_metrics && (
                            <div className="metrics-section">
                                <h4>TCP Metrics</h4>
                                <div className="panel-metric">
                                    <span>Avg SRTT:</span>
                                    <span>{((selectedPodMetrics.tcp_metrics?.avg_srtt_us || 0) / 1000).toFixed(2)} ms</span>
                                </div>
                                <div className="panel-metric">
                                    <span>Retransmissions:</span>
                                    <span className={(selectedPodMetrics.tcp_metrics?.retransmissions || 0) > 5 ? 'metric-warning' : ''}>
                                        {selectedPodMetrics.tcp_metrics?.retransmissions || 0}
                                    </span>
                                </div>
                                <div className="panel-metric">
                                    <span>Packet Loss:</span>
                                    <span className={(selectedPodMetrics.tcp_metrics?.packet_loss || 0) > 3 ? 'metric-critical' : ''}>
                                        {selectedPodMetrics.tcp_metrics?.packet_loss || 0}
                                    </span>
                                </div>
                                <div className="panel-metric">
                                    <span>Bad Handshakes:</span>
                                    <span>{selectedPodMetrics.tcp_metrics?.bad_handshakes || 0}</span>
                                </div>
                                <div className="panel-metric">
                                    <span>Total Events:</span>
                                    <span>{selectedPodMetrics.tcp_metrics?.total_events || 0}</span>
                                </div>
                            </div>
                        )}

                        {selectedPodMetrics?.sched_latency && (
                            <div className="metrics-section">
                                <h4>CPU Scheduling</h4>
                                <div className="panel-metric">
                                    <span>Avg Run Queue:</span>
                                    <span>{((selectedPodMetrics.sched_latency?.avg_runqueue_latency_us || 0) / 1000).toFixed(2)} ms</span>
                                </div>
                                <div className="panel-metric">
                                    <span>Max Latency:</span>
                                    <span>{((selectedPodMetrics.sched_latency?.max_runqueue_latency_us || 0) / 1000).toFixed(2)} ms</span>
                                </div>
                                <div className="panel-metric">
                                    <span>CPU Starvation:</span>
                                    <span className={(selectedPodMetrics.sched_latency?.cpu_starvation_count || 0) > 10 ? 'metric-warning' : ''}>
                                        {selectedPodMetrics.sched_latency?.cpu_starvation_count || 0}
                                    </span>
                                </div>
                                <div className="panel-metric">
                                    <span>Total Events:</span>
                                    <span>{selectedPodMetrics.sched_latency?.total_events || 0}</span>
                                </div>
                            </div>
                        )}

                        {!selectedPodMetrics && (
                            <div className="metrics-section">
                                <p className="no-metrics">No eBPF metrics available yet. Pod may be starting up.</p>
                            </div>
                        )}
                    </div>

                    <div className="panel-actions">
                        <button className="action-btn primary" onClick={handleViewLogs}>
                            <FiTerminal />
                            View Logs
                        </button>
                        <button className="action-btn warning" onClick={handleRestartPod}>
                            <FiRotateCw />
                            Restart Pod
                        </button>
                        <button className="action-btn danger" onClick={handleDeletePod}>
                            <FiTrash2 />
                            Delete Pod
                        </button>
                    </div>
                </div>
            )}

            {/* Pod logs modal */}
            {podLogs && (
                <div className="logs-modal">
                    <div className="logs-container">
                        <div className="logs-header">
                            <h3>Pod Logs: {podLogs.pod}</h3>
                            <button onClick={() => setPodLogs(null)}><FiX /></button>
                        </div>
                        <pre className="logs-content">{podLogs.logs}</pre>
                    </div>
                </div>
            )}

            {/* Pod Recommendations Panel */}
            {showMigrationAdvisor && (
                <div className="migration-advisor-panel">
                    <div className="advisor-header">
                        <div>
                            <h3>Pod Recommendations</h3>
                            <span className="advisor-subtitle">Real-time eBPF-based recommendations</span>
                        </div>
                        <div style={{ display: 'flex', gap: '0.5rem' }}>
                            <button 
                                onClick={() => setShowThresholdPanel(!showThresholdPanel)}
                                style={{
                                    padding: '0.5rem 1rem',
                                    background: showThresholdPanel ? 'rgba(59, 130, 246, 0.2)' : 'rgba(71, 85, 105, 0.3)',
                                    border: '1px solid rgba(71, 85, 105, 0.5)',
                                    borderRadius: '6px',
                                    color: '#e2e8f0',
                                    cursor: 'pointer',
                                    fontSize: '0.875rem'
                                }}
                            >
                                Configure Thresholds
                            </button>
                            <button onClick={() => setShowMigrationAdvisor(false)}><FiX /></button>
                        </div>
                    </div>
                    
                    {/* Threshold Configuration Panel */}
                    {showThresholdPanel && (
                        <div style={{
                            padding: '1.5rem',
                            background: 'rgba(15, 23, 42, 0.8)',
                            borderBottom: '1px solid rgba(71, 85, 105, 0.3)',
                            borderTop: '1px solid rgba(71, 85, 105, 0.3)'
                        }}>
                            <h4 style={{ margin: '0 0 1rem 0', color: '#e2e8f0', fontSize: '1rem' }}>Metric Thresholds</h4>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '1rem', marginBottom: '1rem' }}>
                                <div>
                                    <label style={{ display: 'block', marginBottom: '0.5rem', color: '#94a3b8', fontSize: '0.875rem' }}>
                                        DNS Latency - Critical (μs)
                                    </label>
                                    <input
                                        type="number"
                                        value={editThresholds.dns_latency_critical}
                                        onChange={(e) => setEditThresholds({...editThresholds, dns_latency_critical: Number(e.target.value)})}
                                        style={{
                                            width: '100%',
                                            padding: '0.5rem',
                                            background: 'rgba(30, 41, 59, 0.8)',
                                            border: '1px solid rgba(71, 85, 105, 0.5)',
                                            borderRadius: '6px',
                                            color: '#e2e8f0'
                                        }}
                                    />
                                </div>
                                <div>
                                    <label style={{ display: 'block', marginBottom: '0.5rem', color: '#94a3b8', fontSize: '0.875rem' }}>
                                        DNS Latency - High (μs)
                                    </label>
                                    <input
                                        type="number"
                                        value={editThresholds.dns_latency_high}
                                        onChange={(e) => setEditThresholds({...editThresholds, dns_latency_high: Number(e.target.value)})}
                                        style={{
                                            width: '100%',
                                            padding: '0.5rem',
                                            background: 'rgba(30, 41, 59, 0.8)',
                                            border: '1px solid rgba(71, 85, 105, 0.5)',
                                            borderRadius: '6px',
                                            color: '#e2e8f0'
                                        }}
                                    />
                                </div>
                                <div>
                                    <label style={{ display: 'block', marginBottom: '0.5rem', color: '#94a3b8', fontSize: '0.875rem' }}>
                                        DNS Latency - Medium (μs)
                                    </label>
                                    <input
                                        type="number"
                                        value={editThresholds.dns_latency_medium}
                                        onChange={(e) => setEditThresholds({...editThresholds, dns_latency_medium: Number(e.target.value)})}
                                        style={{
                                            width: '100%',
                                            padding: '0.5rem',
                                            background: 'rgba(30, 41, 59, 0.8)',
                                            border: '1px solid rgba(71, 85, 105, 0.5)',
                                            borderRadius: '6px',
                                            color: '#e2e8f0'
                                        }}
                                    />
                                </div>
                                <div>
                                    <label style={{ display: 'block', marginBottom: '0.5rem', color: '#94a3b8', fontSize: '0.875rem' }}>
                                        TCP Retransmissions - Critical
                                    </label>
                                    <input
                                        type="number"
                                        value={editThresholds.tcp_retrans_critical}
                                        onChange={(e) => setEditThresholds({...editThresholds, tcp_retrans_critical: Number(e.target.value)})}
                                        style={{
                                            width: '100%',
                                            padding: '0.5rem',
                                            background: 'rgba(30, 41, 59, 0.8)',
                                            border: '1px solid rgba(71, 85, 105, 0.5)',
                                            borderRadius: '6px',
                                            color: '#e2e8f0'
                                        }}
                                    />
                                </div>
                                <div>
                                    <label style={{ display: 'block', marginBottom: '0.5rem', color: '#94a3b8', fontSize: '0.875rem' }}>
                                        TCP Retransmissions - High
                                    </label>
                                    <input
                                        type="number"
                                        value={editThresholds.tcp_retrans_high}
                                        onChange={(e) => setEditThresholds({...editThresholds, tcp_retrans_high: Number(e.target.value)})}
                                        style={{
                                            width: '100%',
                                            padding: '0.5rem',
                                            background: 'rgba(30, 41, 59, 0.8)',
                                            border: '1px solid rgba(71, 85, 105, 0.5)',
                                            borderRadius: '6px',
                                            color: '#e2e8f0'
                                        }}
                                    />
                                </div>
                                <div>
                                    <label style={{ display: 'block', marginBottom: '0.5rem', color: '#94a3b8', fontSize: '0.875rem' }}>
                                        Packet Loss - Critical
                                    </label>
                                    <input
                                        type="number"
                                        value={editThresholds.packet_loss_critical}
                                        onChange={(e) => setEditThresholds({...editThresholds, packet_loss_critical: Number(e.target.value)})}
                                        style={{
                                            width: '100%',
                                            padding: '0.5rem',
                                            background: 'rgba(30, 41, 59, 0.8)',
                                            border: '1px solid rgba(71, 85, 105, 0.5)',
                                            borderRadius: '6px',
                                            color: '#e2e8f0'
                                        }}
                                    />
                                </div>
                                <div>
                                    <label style={{ display: 'block', marginBottom: '0.5rem', color: '#94a3b8', fontSize: '0.875rem' }}>
                                        Packet Loss - High
                                    </label>
                                    <input
                                        type="number"
                                        value={editThresholds.packet_loss_high}
                                        onChange={(e) => setEditThresholds({...editThresholds, packet_loss_high: Number(e.target.value)})}
                                        style={{
                                            width: '100%',
                                            padding: '0.5rem',
                                            background: 'rgba(30, 41, 59, 0.8)',
                                            border: '1px solid rgba(71, 85, 105, 0.5)',
                                            borderRadius: '6px',
                                            color: '#e2e8f0'
                                        }}
                                    />
                                </div>
                                <div>
                                    <label style={{ display: 'block', marginBottom: '0.5rem', color: '#94a3b8', fontSize: '0.875rem' }}>
                                        CPU Latency - Critical (μs)
                                    </label>
                                    <input
                                        type="number"
                                        value={editThresholds.cpu_latency_critical}
                                        onChange={(e) => setEditThresholds({...editThresholds, cpu_latency_critical: Number(e.target.value)})}
                                        style={{
                                            width: '100%',
                                            padding: '0.5rem',
                                            background: 'rgba(30, 41, 59, 0.8)',
                                            border: '1px solid rgba(71, 85, 105, 0.5)',
                                            borderRadius: '6px',
                                            color: '#e2e8f0'
                                        }}
                                    />
                                </div>
                                <div>
                                    <label style={{ display: 'block', marginBottom: '0.5rem', color: '#94a3b8', fontSize: '0.875rem' }}>
                                        CPU Latency - High (μs)
                                    </label>
                                    <input
                                        type="number"
                                        value={editThresholds.cpu_latency_high}
                                        onChange={(e) => setEditThresholds({...editThresholds, cpu_latency_high: Number(e.target.value)})}
                                        style={{
                                            width: '100%',
                                            padding: '0.5rem',
                                            background: 'rgba(30, 41, 59, 0.8)',
                                            border: '1px solid rgba(71, 85, 105, 0.5)',
                                            borderRadius: '6px',
                                            color: '#e2e8f0'
                                        }}
                                    />
                                </div>
                            </div>
                            <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end' }}>
                                <button
                                    onClick={() => {
                                        setThresholds(editThresholds);
                                        localStorage.setItem('migrationThresholds', JSON.stringify(editThresholds));
                                        setShowThresholdPanel(false);
                                    }}
                                    style={{
                                        padding: '0.5rem 1rem',
                                        background: 'rgba(34, 197, 94, 0.2)',
                                        border: '1px solid rgba(34, 197, 94, 0.4)',
                                        borderRadius: '6px',
                                        color: '#4ade80',
                                        cursor: 'pointer',
                                        fontSize: '0.875rem'
                                    }}
                                >
                                    Save
                                </button>
                                <button
                                    onClick={() => {
                                        setEditThresholds(thresholds);
                                        setShowThresholdPanel(false);
                                    }}
                                    style={{
                                        padding: '0.5rem 1rem',
                                        background: 'rgba(71, 85, 105, 0.3)',
                                        border: '1px solid rgba(71, 85, 105, 0.5)',
                                        borderRadius: '6px',
                                        color: '#94a3b8',
                                        cursor: 'pointer',
                                        fontSize: '0.875rem'
                                    }}
                                >
                                    Cancel
                                </button>
                            </div>
                        </div>
                    )}
                    
                    <div className="advisor-content">
                        {migrationSuggestions.length === 0 ? (
                            <div className="advisor-empty">
                                <h4>All Pods Performing Optimally</h4>
                                <p>No migration recommendations at this time</p>
                            </div>
                        ) : (
                            <div className="suggestions-list">
                                {migrationSuggestions.map((suggestion, idx) => (
                                    <div key={idx} className={`suggestion-card ${suggestion.severity}`}>
                                        <div className="suggestion-header">
                                            <div>
                                                <h4>{suggestion.pod}</h4>
                                                <span className="suggestion-namespace">{suggestion.namespace}</span>
                                            </div>
                                            <span className={`severity-badge ${suggestion.severity}`}>
                                                {suggestion.severity.toUpperCase()}
                                            </span>
                                        </div>
                                        
                                        <div className="suggestion-reason">
                                            <span>{suggestion.reason}</span>
                                        </div>
                                        
                                        <div className="suggestion-content">
                                            <div className="notification-section">
                                                <div className="notification-header">
                                                    <span className="notification-badge">Notification</span>
                                                </div>
                                                <p className="notification-text">{suggestion.aiSuggestion}</p>
                                            </div>
                                            <div className="suggestion-section">
                                                <div className="suggestion-header-label">
                                                    <span>Suggestion</span>
                                                </div>
                                                <p className="suggestion-text">{suggestion.action}</p>
                                            </div>
                                        </div>
                                        
                                        <div className="suggestion-metrics">
                                            <div className="metric">
                                                <span>TCP Issues: {suggestion.metrics.tcp_issues}</span>
                                            </div>
                                            <div className="metric">
                                                <span>DNS: {(suggestion.metrics.dns_latency / 1000).toFixed(1)}ms</span>
                                            </div>
                                            <div className="metric">
                                                <span>Packet Loss: {suggestion.metrics.packet_loss}</span>
                                            </div>
                                            {suggestion.metrics.cpu_latency > 0 && (
                                                <div className="metric">
                                                    <span>CPU: {(suggestion.metrics.cpu_latency / 1000).toFixed(1)}ms</span>
                                                </div>
                                            )}
                                        </div>
                                        
                                        <div className="suggestion-action">
                                            <span className="migration-hint">
                                                Recommended Action: {suggestion.action}
                                            </span>
                                        </div>

                                        {suggestion.logs && (
                                            <details className="suggestion-logs">
                                                <summary>Recent Pod Logs</summary>
                                                <pre className="logs-preview">{suggestion.logs}</pre>
                                            </details>
                                        )}

                                        {loadingLogs[`${suggestion.namespace}/${suggestion.pod}`] && (
                                            <div className="logs-loading">Loading logs...</div>
                                        )}
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                </div>
            )}

            {/* Legend */}
            <div className="topology-legend">
                <div className="legend-item">
                    <div className="legend-circle good"></div>
                    <span>Healthy</span>
                </div>
                <div className="legend-item">
                    <div className="legend-circle warning"></div>
                    <span>Warning</span>
                </div>
                <div className="legend-item">
                    <div className="legend-circle critical"></div>
                    <span>Critical</span>
                </div>
                <div className="legend-separator"></div>
                <div className="legend-item">
                    <div className="legend-arrow blue"></div>
                    <span>Good (&lt;5s)</span>
                </div>
                <div className="legend-item">
                    <div className="legend-arrow orange"></div>
                    <span>Slow (5-10s)</span>
                </div>
                <div className="legend-item">
                    <div className="legend-arrow red"></div>
                    <span>Poor (&gt;10s)</span>
                </div>
                <div className="legend-separator"></div>
                {Object.entries(namespaceColorMap).map(([ns, colors]) => (
                    <div key={ns} className="legend-item">
                        <div className="legend-ns-dot" style={{ background: colors.stroke, border: `1px dashed ${colors.stroke}` }} />
                        <span style={{ color: colors.label }}>{ns}</span>
                    </div>
                ))}
                <div className="legend-item" style={{ opacity: 0.6 }}>
                    <div className="legend-ns-dashed" />
                    <span>Same-namespace link</span>
                </div>
            </div>
        </div>
    );
}
