import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { HalfHourSlotStatus } from '../services/scheduleNormalizer';
import {
  DialBox,
  DialRing,
  RING_CENTER,
  RING_PAD,
  RING_RADIUS_INNER,
  RING_RADIUS_OUTER,
  RING_STROKE_EVEN,
  RING_STROKE_IDLE,
  RING_VIEW,
  boxesOverlap,
  buildDialMarks,
  buildRingArcs,
  buildRingAriaLabel,
  layoutDialLabels,
  planDial,
  polar,
} from '../services/ringGeometry';

interface DayRingProps {
  /** 48 half-hour slots of the shown day; omit for the placeholder (dashed) rings */
  slots?: HalfHourSlotStatus[];
  /** Tomorrow's slots: lets the current interval continue past 24:00 on the inner ring */
  nextDaySlots?: HalfHourSlotStatus[];
  /** Minutes since midnight for the «now» hand; null hides it (e.g. tomorrow) */
  nowMinutes: number | null;
  /** Override for the screen-reader label (placeholder ring) */
  ariaLabel?: string;
  /** Content shown in the centre of the dial */
  children?: React.ReactNode;
}

const TICK_START = 80; // ticks sit just inside the inner ring (its inner edge is ≥ 85)
const TICK_END = 77;
const TICK_END_MAJOR = 73;
// The hand starts inside the inner ring for the morning, between the rings for the evening
const HAND_FROM_INNER = 72;
const HAND_FROM_OUTER = 108;
const HAND_PAST_RING = 18;
const MARKER_RADIUS = 8;

/**
 * Parts of the LightBulb drawing (its viewBox «2 0 96 88») that labels must not touch: the round glass as three
 * stacked boxes (its bounding box would block the empty corners where «10:30» fits), the base, and the rays.
 */
const BULB_GLASS: Array<[number, number, number, number]> = [
  [36, 18, 28, 9],
  [26, 27, 48, 35],
  [35, 62, 30, 7],
  [39, 72, 22, 7],
  [42, 81, 16, 6],
];
const BULB_RAYS: Array<[number, number, number, number]> = [
  [47, 0, 6, 10],
  [16, 11, 10, 10],
  [74, 11, 10, 10],
  [3, 38, 12, 6],
  [85, 38, 12, 6],
];

/** Boxes (viewBox units) taken by the centre content, measured from the DOM: its size depends on the text and the screen width */
function measureCentre(svg: SVGSVGElement, centre: HTMLElement): DialBox[] {
  const ref = svg.getBoundingClientRect();
  if (ref.width === 0) return [];
  const k = RING_VIEW / ref.width;
  const toView = (left: number, top: number, w: number, h: number): DialBox => ({
    x: Math.round(((left - ref.left) * k - RING_PAD) * 2) / 2,
    y: Math.round(((top - ref.top) * k - RING_PAD) * 2) / 2,
    w: Math.round(w * k * 2) / 2,
    h: Math.round(h * k * 2) / 2,
  });
  const out: DialBox[] = [];
  for (const el of Array.from(centre.children)) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (el.classList.contains('light-bulb')) {
      const ux = r.width / 96;
      const uy = r.height / 88;
      const parts = el.classList.contains('is-on') ? [...BULB_GLASS, ...BULB_RAYS] : BULB_GLASS;
      for (const [x, y, w, h] of parts) out.push(toView(r.left + (x - 2) * ux, r.top + y * uy, w * ux, h * uy));
    } else {
      out.push(toView(r.left, r.top, r.width, r.height));
    }
  }
  return out;
}

export const DayRing: React.FC<DayRingProps> = ({ slots, nextDaySlots, nowMinutes, ariaLabel, children }) => {
  const rawId = useId();
  const svgRef = useRef<SVGSVGElement>(null);
  const centreRef = useRef<HTMLDivElement>(null);
  const [centreBoxes, setCentreBoxes] = useState<DialBox[]>([]);
  const [resizeTick, setResizeTick] = useState(0);
  const hatchId = `maybe-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const plan = slots ? planDial({ slots, nowMinutes, nextDaySlots }) : null;
  const hasMaybe = !!plan && [...plan.inner.arcs, ...plan.outer.arcs].some((a) => a.status === 'maybe');
  const label = ariaLabel ?? buildRingAriaLabel(slots ? buildRingArcs(slots) : []);

  // Measure the centre after every render (its text changes with the status) — before paint, so labels never flash over it
  useLayoutEffect(() => {
    if (!svgRef.current || !centreRef.current) return;
    const next = measureCentre(svgRef.current, centreRef.current);
    setCentreBoxes((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  });
  useEffect(() => {
    const el = svgRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setResizeTick((t) => t + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  void resizeTick;

  const marks = slots ? buildDialMarks({ slots, nowMinutes, nextDaySlots }) : [];
  const markerBox: DialBox[] = [];
  if (plan && plan.nowFraction !== null) {
    const m = polar(plan.activeHalf === 1 ? RING_RADIUS_OUTER : RING_RADIUS_INNER, plan.nowFraction);
    const r = MARKER_RADIUS + 3;
    markerBox.push({ x: m.x - r, y: m.y - r, w: 2 * r, h: 2 * r });
  }
  const labels = plan ? layoutDialLabels({ marks, plan, obstacles: [...centreBoxes, ...markerBox] }) : [];
  const innerLabelBoxes = labels.filter((l) => l.half === 0).map((l) => l.box);

  const renderRing = (ring: DialRing) => (
    <g
      transform={`rotate(-90 ${RING_CENTER} ${RING_CENTER})`}
      fill="none"
      strokeWidth={ring.strokeWidth}
      className={ring.active ? 'ring-active' : 'ring-idle'}
    >
      {/* Empty track: shows where already finished intervals were, without any data */}
      <circle
        cx={RING_CENTER}
        cy={RING_CENTER}
        r={ring.radius}
        className="ring-base"
        strokeDasharray={`${ring.base.length} ${ring.base.circumference.toFixed(1)}`}
        strokeDashoffset={ring.base.offset}
      />
      {ring.arcs.map((arc) => (
        <circle
          key={`${arc.nextDay ? 'n' : 't'}-${arc.startMinutes}-${arc.status}-${arc.past ? 'p' : 'f'}`}
          cx={RING_CENTER}
          cy={RING_CENTER}
          r={ring.radius}
          className={`ring-arc ring-arc-${arc.status}${arc.past ? ' ring-arc-past' : ''}`}
          style={arc.status === 'maybe' ? { stroke: `url(#${hatchId})` } : undefined}
          strokeDasharray={`${arc.length} ${arc.circumference.toFixed(1)}`}
          strokeDashoffset={arc.offset}
        />
      ))}
    </g>
  );

  // A thin cut across the ring at every labelled boundary ties the time to its place on the ring
  const renderNotches = (ring: DialRing) =>
    marks
      .filter((m) => m.half === ring.half && m.fraction > 0)
      .map((m) => {
        const a = polar(ring.radius - ring.strokeWidth / 2 - 1, m.fraction);
        const b = polar(ring.radius + ring.strokeWidth / 2 + 1, m.fraction);
        return <line key={`n-${m.nextDay ? 'n' : 't'}-${m.minutes}`} x1={a.x} y1={a.y} x2={b.x} y2={b.y} className="ring-notch" />;
      });

  // «No data» placeholders: two plain faint rings, deliberately unlike the coloured arcs
  const emptyRings = (
    <>
      <circle cx={RING_CENTER} cy={RING_CENTER} r={RING_RADIUS_INNER} fill="none" className="ring-empty ring-empty-main" strokeWidth={RING_STROKE_EVEN} />
      <circle
        cx={RING_CENTER}
        cy={RING_CENTER}
        r={RING_RADIUS_OUTER}
        fill="none"
        className="ring-empty"
        strokeWidth={RING_STROKE_IDLE / 4}
        strokeLinecap="round"
        strokeDasharray="0.1 7"
      />
    </>
  );

  const activeRadius = plan?.activeHalf === 1 ? RING_RADIUS_OUTER : RING_RADIUS_INNER;
  const handFrom = plan?.activeHalf === 1 ? HAND_FROM_OUTER : HAND_FROM_INNER;

  return (
    <div className="day-ring">
      <svg
        ref={svgRef}
        viewBox={`${-RING_PAD} ${-RING_PAD} ${RING_VIEW} ${RING_VIEW}`}
        role="img"
        aria-label={label}
      >
        {hasMaybe && (
          <defs>
            <pattern
              id={hatchId}
              width="8"
              height="8"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <rect width="8" height="8" className="ring-fill-on" />
              <rect width="4" height="8" className="ring-fill-off" />
            </pattern>
          </defs>
        )}

        {plan ? (
          <>
            {renderRing(plan.inner)}
            {renderRing(plan.outer)}
            <g aria-hidden="true">
              {renderNotches(plan.inner)}
              {renderNotches(plan.outer)}
            </g>
          </>
        ) : (
          emptyRings
        )}

        <g aria-hidden="true">
          {Array.from({ length: 12 }, (_, k) => {
            const major = k % 3 === 0;
            const a = polar(TICK_START, k / 12);
            const b = polar(major ? TICK_END_MAJOR : TICK_END, k / 12);
            const tickBox = {
              x: Math.min(a.x, b.x) - 1,
              y: Math.min(a.y, b.y) - 1,
              w: Math.abs(a.x - b.x) + 2,
              h: Math.abs(a.y - b.y) + 2,
            };
            if (innerLabelBoxes.some((box) => boxesOverlap(box, tickBox))) return null;
            return (
              <line
                key={k}
                x1={a.x}
                y1={a.y}
                x2={b.x}
                y2={b.y}
                className={major ? 'ring-tick ring-tick-major' : 'ring-tick'}
              />
            );
          })}
          {/* Times of 00–12 always inside, of 12–24 always outside; scale digits give way to them */}
          {labels.map((l) => {
            const m = l.mark;
            const cls =
              l.kind === 'scale'
                ? 'ring-scale'
                : `ring-mark ring-mark-${m!.role} ring-mark-to-${m!.to}`;
            return (
              <text
                key={l.key}
                x={l.x}
                y={l.y}
                textAnchor="middle"
                dominantBaseline="central"
                fontSize={l.fontSize}
                className={cls}
              >
                {l.text}
              </text>
            );
          })}

          {plan && plan.nowFraction !== null && (
            <>
              {(() => {
                const a = polar(handFrom, plan.nowFraction);
                const b = polar(activeRadius + HAND_PAST_RING, plan.nowFraction);
                return <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} className="ring-hand" />;
              })()}
              {(() => {
                const m = polar(activeRadius, plan.nowFraction);
                return <circle cx={m.x} cy={m.y} r={MARKER_RADIUS} className="ring-marker" strokeWidth={3} />;
              })()}
            </>
          )}
        </g>
      </svg>
      <div className="day-ring-center" ref={centreRef}>
        {children}
      </div>
    </div>
  );
};
