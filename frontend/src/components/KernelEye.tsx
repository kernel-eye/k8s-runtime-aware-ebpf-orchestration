import { useEffect, useRef } from "react";

/**
 * The Kernel Eye: the KernelEye logo (public/kerneleye-mark.svg), animated.
 * The eye is the logo's almond lid and yellow hexagon pupil, scaled up. Pods orbit the eye,
 * packets travel from each pod into the pupil, the pupil follows the pointer and the eye
 * blinks every 7 s.
 *
 * Moving parts (pods, packets, pupil, lid) are updated from one requestAnimationFrame loop by
 * setting attributes directly, so React never re-renders per frame. The pupil's pulse is a CSS
 * animation (.ke-eye rules in src/styles/landing.css).
 */

const S = 200; // scale unit, as in the spec
const W = 2.62 * S;
const H = 1.8 * S;
const CX = W / 2;
const CY = H / 2;
const PODS = 24;
const STILL_T = 4; // frame shown for reduced motion and before the first animation frame

// The logo is drawn on a 32-unit grid centred at (16, 16); L maps one logo unit onto this SVG.
const L = 0.052 * S;
const LID_STROKE = 2.4 * L;
const PUPIL_R = 6.5 * L;

const r2 = (n: number) => Math.round(n * 100) / 100;

function hexPath(x: number, y: number, r: number) {
  const pts = Array.from({ length: 6 }, (_, k) => {
    const a = -Math.PI / 2 + (k * Math.PI) / 3;
    return `${r2(x + r * Math.cos(a))} ${r2(y + r * Math.sin(a))}`;
  });
  return `M${pts.join("L")}Z`;
}

/** The logo's lid outline, squashed vertically by `open` (1 = open, 0 = shut) for the blink. */
function lidPath(open: number) {
  const x = (u: number) => r2(CX + u * L);
  const y = (v: number) => r2(CY + v * L * open);
  return (
    `M${x(-14)} ${CY}` +
    `C${x(-10)} ${y(-7.5)} ${x(-5)} ${y(-11)} ${CX} ${y(-11)}` +
    `C${x(5)} ${y(-11)} ${x(10)} ${y(-7.5)} ${x(14)} ${CY}` +
    `C${x(10)} ${y(7.5)} ${x(5)} ${y(11)} ${CX} ${y(11)}` +
    `C${x(-5)} ${y(11)} ${x(-10)} ${y(7.5)} ${x(-14)} ${CY}Z`
  );
}

function podAt(i: number, t: number) {
  const a = (i / PODS) * Math.PI * 2 + t * 0.035;
  const rx = S * (1.2 + 0.05 * Math.sin(i * 2.4));
  const ry = S * (0.8 + 0.05 * Math.cos(i * 1.7));
  return { x: CX + Math.cos(a) * rx, y: CY + Math.sin(a) * ry };
}

function packetAt(i: number, t: number, pod: { x: number; y: number }, px: number, py: number) {
  const k = (t * 0.22 + i * 0.381) % 1;
  return { x: pod.x + (px - pod.x) * k, y: pod.y + (py - pod.y) * k, o: 0.15 + 0.85 * Math.sin(k * Math.PI) };
}

export function KernelEye({ className }: { className?: string }) {
  const svgRef = useRef<SVGSVGElement>(null);
  const lidRef = useRef<SVGPathElement>(null);
  const clipRef = useRef<SVGPathElement>(null);
  const irisRef = useRef<SVGPathElement>(null);
  const pupilRef = useRef<SVGGElement>(null);
  const podRefs = useRef<(SVGPathElement | null)[]>([]);
  const lineRefs = useRef<(SVGLineElement | null)[]>([]);
  const dotRefs = useRef<(SVGCircleElement | null)[]>([]);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    const target = { x: 0, y: 0 };
    const look = { x: 0, y: 0 };
    let raf = 0;
    let visible = true;
    const t0 = performance.now() - STILL_T * 1000;

    const onMove = (e: PointerEvent) => {
      const b = svg.getBoundingClientRect();
      target.x = Math.max(-1, Math.min(1, (e.clientX - (b.left + b.width / 2)) / (b.width / 2)));
      target.y = Math.max(-1, Math.min(1, (e.clientY - (b.top + b.height / 2)) / (b.height / 2)));
    };

    const frame = (now: number) => {
      const t = (now - t0) / 1000;
      look.x += (target.x - look.x) * 0.06;
      look.y += (target.y - look.y) * 0.06;
      const px = CX + look.x * S * 0.09;
      const py = CY + look.y * S * 0.07;

      const phase = t % 7;
      const open = phase < 0.28 ? Math.abs(Math.cos((phase / 0.28) * Math.PI)) : 1;
      const d = lidPath(open);
      lidRef.current?.setAttribute("d", d);
      clipRef.current?.setAttribute("d", d);
      irisRef.current?.setAttribute("d", d);
      pupilRef.current?.setAttribute("transform", `translate(${r2(px)} ${r2(py)})`);

      for (let i = 0; i < PODS; i++) {
        const p = podAt(i, t);
        podRefs.current[i]?.setAttribute("d", hexPath(p.x, p.y, 6));
        const line = lineRefs.current[i];
        if (line) {
          line.setAttribute("x1", `${r2(p.x)}`);
          line.setAttribute("y1", `${r2(p.y)}`);
          line.setAttribute("x2", `${r2(px)}`);
          line.setAttribute("y2", `${r2(py)}`);
        }
        const k = packetAt(i, t, p, px, py);
        const dot = dotRefs.current[i];
        if (dot) {
          dot.setAttribute("cx", `${r2(k.x)}`);
          dot.setAttribute("cy", `${r2(k.y)}`);
          dot.setAttribute("opacity", `${r2(k.o)}`);
        }
      }
      if (visible) raf = requestAnimationFrame(frame);
    };

    // Stop the loop (and the CSS animations) while the eye is off-screen.
    const io = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      svg.classList.toggle("ke-paused", !visible);
      cancelAnimationFrame(raf);
      if (visible) raf = requestAnimationFrame(frame);
    });
    io.observe(svg);
    window.addEventListener("pointermove", onMove, { passive: true });
    return () => {
      io.disconnect();
      cancelAnimationFrame(raf);
      window.removeEventListener("pointermove", onMove);
    };
  }, []);

  // Initial (and reduced-motion) frame, computed at t = STILL_T so the first render is complete.
  const lid0 = lidPath(1);
  const pods0 = Array.from({ length: PODS }, (_, i) => podAt(i, STILL_T));

  return (
    <svg
      ref={svgRef}
      className={`ke-eye${className ? ` ${className}` : ""}`}
      viewBox={`0 0 ${r2(W)} ${H}`}
      role="img"
      aria-label="The Kernel Eye: pods orbit the eye and send packets into the pupil"
    >
      <defs>
        <clipPath id="ke-lid-clip">
          <path ref={clipRef} d={lid0} />
        </clipPath>
      </defs>

      {/* a) orbiting pods with their packet lines */}
      <g className="ke-pods">
        {pods0.map((p, i) => {
          const k = packetAt(i, STILL_T, p, CX, CY);
          return (
            <g key={i}>
              <line
                ref={(el) => {
                  lineRefs.current[i] = el;
                }}
                className="ke-link"
                x1={r2(p.x)}
                y1={r2(p.y)}
                x2={CX}
                y2={CY}
              />
              <circle
                ref={(el) => {
                  dotRefs.current[i] = el;
                }}
                className="ke-packet"
                r="1.9"
                cx={r2(k.x)}
                cy={r2(k.y)}
                opacity={r2(k.o)}
              />
              <path
                ref={(el) => {
                  podRefs.current[i] = el;
                }}
                className={i % 5 === 0 ? "ke-pod hot" : "ke-pod"}
                d={hexPath(p.x, p.y, 6)}
              />
            </g>
          );
        })}
      </g>

      {/* b) iris and pupil (the logo), clipped to the lid */}
      <path ref={irisRef} className="ke-iris" d={lid0} />
      <g clipPath="url(#ke-lid-clip)">
        <g ref={pupilRef} transform={`translate(${CX} ${CY})`}>
          <path className="ke-pupil" d={hexPath(0, 0, PUPIL_R)} />
        </g>
      </g>

      {/* c) lid outline on top */}
      <path ref={lidRef} className="ke-lid" d={lid0} strokeWidth={LID_STROKE} />
    </svg>
  );
}
