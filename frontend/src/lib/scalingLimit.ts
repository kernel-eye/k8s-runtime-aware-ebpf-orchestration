import type { MetricType } from '../types/scaling';

/** What each metric is counted in, for working out a limit from a response target. */
export const LIMIT_UNITS: Partial<Record<MetricType, { share: string; steps: string; defaultSteps: number }>> = {
    dns_latency: { share: 'Share for DNS (%)', steps: 'Lookups per request', defaultSteps: 4 },
    rtt: { share: 'Share for network (%)', steps: 'Round trips per request', defaultSteps: 4 },
    disk_read_latency: { share: 'Share for storage (%)', steps: 'Reads per request', defaultSteps: 4 },
    disk_write_latency: { share: 'Share for storage (%)', steps: 'Writes per request', defaultSteps: 4 },
};

/** Limit in ms for one step: response target × share ÷ steps. Null if the inputs are not usable. */
export function suggestLimit(targetMs: number, sharePct: number, steps: number): number | null {
    if (!(targetMs > 0) || !(sharePct > 0) || sharePct > 100 || !(steps >= 1)) return null;
    return Number(((targetMs * sharePct) / 100 / steps).toPrecision(3));
}

/** Whether a limit sits between what is normal and what the response target allows. */
export function checkLimit(limitMs: number, normalMs: number | null, suggestedMs: number | null): { ok: boolean; text: string } | null {
    if (!(limitMs > 0)) return null;
    if (normalMs !== null && limitMs < normalMs * 3) return { ok: false, text: 'Too close to normal: it may act for no reason.' };
    if (suggestedMs !== null && limitMs > suggestedMs) return { ok: false, text: 'Above what the response target allows: it may act too late.' };
    if (normalMs === null) return { ok: true, text: 'No recent data for this service, so normal is not known yet.' };
    return { ok: true, text: `${Math.round(limitMs / normalMs)}× normal, and within the response target.` };
}
