// Deterministic layout for the topology view, drawn as an architecture diagram:
// node lane > namespace group > pod card.
//
// The layout lives in its own "world" coordinates and does not depend on the
// window size. The view pans and zooms over it (as in Hubble UI, Kiali or the
// Grafana node graph), so resizing the window never reshuffles the diagram.
// Nodes sit side by side as vertical lanes; namespaces stack inside each lane.

export interface Rect { x: number; y: number; w: number; h: number; }

export interface LayoutPod { id: string; name: string; namespace: string; node?: string; }

export interface LayoutNodeInfo { name: string; ip?: string; role?: string; }

export interface NamespaceBox<P> extends Rect {
    namespace: string;
    tiles: (Rect & { pod: P })[];
}

export interface NodeBox<P> extends Rect {
    node: LayoutNodeInfo;
    podCount: number;
    namespaces: NamespaceBox<P>[];
}

export interface TopologyLayout<P> {
    width: number;
    height: number;
    nodes: NodeBox<P>[];
}

export const TILE_W = 200;
export const TILE_H = 46;
export const NODE_HEADER_H = 50;
export const NS_HEADER_H = 26;
export const NODE_GAP = 56;

const OUTER_PAD = 40;
const NODE_PAD = 14;
const NS_PAD = 10;
const NS_GAP = 12;
const TILE_GAP = 8;
const EMPTY_BODY_H = 48;
// Pods per column before a lane widens to another column
const PODS_PER_COLUMN = 10;
const MAX_COLUMNS = 3;

const innerWidthFor = (cols: number) => cols * TILE_W + (cols - 1) * TILE_GAP + NS_PAD * 2;

export function layoutTopology<P extends LayoutPod>(
    nodes: LayoutNodeInfo[],
    pods: P[],
): TopologyLayout<P> {
    if (nodes.length === 0) return { width: 0, height: 0, nodes: [] };

    const boxes: NodeBox<P>[] = [];
    let x = OUTER_PAD;
    nodes.forEach(node => {
        const box = layoutNode(node, pods.filter(p => p.node === node.name), x, OUTER_PAD);
        boxes.push(box);
        x += box.w + NODE_GAP;
    });

    // Equal lane heights keep the diagram tidy
    const laneH = Math.max(...boxes.map(b => b.h));
    boxes.forEach(b => { b.h = laneH; });

    return { width: x - NODE_GAP + OUTER_PAD, height: OUTER_PAD * 2 + laneH, nodes: boxes };
}

function layoutNode<P extends LayoutPod>(node: LayoutNodeInfo, pods: P[], x: number, y: number): NodeBox<P> {
    const cols = Math.min(MAX_COLUMNS, Math.max(1, Math.ceil(pods.length / PODS_PER_COLUMN)));
    const nsW = innerWidthFor(cols);
    const w = nsW + NODE_PAD * 2;
    const tileW = (nsW - NS_PAD * 2 - TILE_GAP * (cols - 1)) / cols;

    const byNamespace = new Map<string, P[]>();
    pods.forEach(p => {
        const list = byNamespace.get(p.namespace);
        if (list) list.push(p); else byNamespace.set(p.namespace, [p]);
    });

    const namespaces: NamespaceBox<P>[] = [];
    let cursorY = y + NODE_HEADER_H;
    [...byNamespace.keys()].sort().forEach(namespace => {
        const nsPods = byNamespace.get(namespace)!.sort((a, b) => a.name.localeCompare(b.name));
        const nsCols = Math.min(cols, nsPods.length);
        const rows = Math.ceil(nsPods.length / nsCols);
        const boxX = x + NODE_PAD;
        const tiles = nsPods.map((pod, i) => ({
            pod,
            x: boxX + NS_PAD + (i % nsCols) * (tileW + TILE_GAP),
            y: cursorY + NS_HEADER_H + Math.floor(i / nsCols) * (TILE_H + TILE_GAP),
            w: tileW,
            h: TILE_H,
        }));
        const h = NS_HEADER_H + rows * TILE_H + (rows - 1) * TILE_GAP + NS_PAD;
        namespaces.push({ namespace, x: boxX, y: cursorY, w: nsW, h, tiles });
        cursorY += h + NS_GAP;
    });

    const h = pods.length === 0
        ? NODE_HEADER_H + EMPTY_BODY_H
        : cursorY - NS_GAP - y + NODE_PAD;
    return { node, podCount: pods.length, x, y, w, h, namespaces };
}

// ── Viewport (pan / zoom) ─────────────────────────────────────────────────

export interface Camera { x: number; y: number; k: number; }

export const MIN_ZOOM = 0.2;
export const MAX_ZOOM = 2.5;

export const clampZoom = (k: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k));

// Fit the whole diagram in the view, never enlarging past 100%
export function fitCamera(layout: { width: number; height: number }, viewW: number, viewH: number): Camera {
    if (layout.width === 0 || layout.height === 0) return { x: 0, y: 0, k: 1 };
    const k = clampZoom(Math.min(1, viewW / layout.width, viewH / layout.height));
    return {
        k,
        x: (viewW - layout.width * k) / 2,
        y: Math.max(0, (viewH - layout.height * k) / 2),
    };
}

// Zoom by a factor while keeping the screen point (sx, sy) fixed
export function zoomAt(cam: Camera, factor: number, sx: number, sy: number): Camera {
    const k = clampZoom(cam.k * factor);
    const ratio = k / cam.k;
    return { k, x: sx - (sx - cam.x) * ratio, y: sy - (sy - cam.y) * ratio };
}
