import { HalfHourSlotStatus } from './scheduleNormalizer';

/**
 * Geometry of the «Кільце доби» (variant B): a 12-hour clock dial with two FIXED rings.
 *  - Inner ring = always 00–12, outer ring = always 12–24 of the shown day; 12 at the top, clockwise.
 *  - The half that contains «now» is drawn thick (active), the other one thin; the past is dimmed.
 *  - Without «now» (tomorrow tab) the morning 00–12 — the first period ahead — is thick, the evening thin; nothing is dimmed.
 * The rings never change meaning during the day — only the emphasis moves (H11).
 *  - Today: only the CURRENT interval (from its start) and what is still ahead are drawn; runs that already
 *    ended are left out (an empty track remains), so nothing behind the hand can be mistaken for the future.
 *    In the evening the inner ring also shows tomorrow's first interval (00:00 → its end), if published.
 */
export const RING_SIZE = 320;
export const RING_CENTER = RING_SIZE / 2;
export const RING_RADIUS_INNER = 100;
export const RING_RADIUS_OUTER = 134;
export const RING_STROKE_ACTIVE = 30;
export const RING_STROKE_IDLE = 10;
/** Width of the «no data» placeholder ring */
export const RING_STROKE_EVEN = 20;
export const MINUTES_PER_DAY = 1440;
export const MINUTES_PER_HALF = 720;
/** Visible break of the outer ring at 12 o'clock (total, split evenly between its start and end) */
export const OUTER_GAP_MINUTES = 12;
/**
 * Break of the inner ring at 00 so it reads as a bounded 12-hour span, not an endless circle.
 * Same angle as the outer break (owner's choice over equal on-screen length, ≈16 min).
 */
export const INNER_GAP_MINUTES = 12;
/**
 * Extra room around the dial (viewBox units) for the transition times outside the outer ring
 * («14:30» at 3 o'clock needs ~28 units beyond the ring). The dial is ~8% smaller than with the old 12.
 */
export const RING_PAD = 28;
/** Side of the whole viewBox (the SVG is drawn this many units wide) */
export const RING_VIEW = RING_SIZE + 2 * RING_PAD;

export type DialHalf = 0 | 1;

export const circumferenceOf = (radius: number): number => 2 * Math.PI * radius;

/** A contiguous same-status run within the day. */
export interface RingArc {
  status: HalfHourSlotStatus;
  startMinutes: number;
  endMinutes: number;
}

/** A drawable arc on one of the two rings. */
export interface DialArc {
  status: HalfHourSlotStatus;
  /** Minutes since midnight of the shown day */
  startMinutes: number;
  endMinutes: number;
  /** True when the arc lies entirely before «now» (the elapsed part of the current interval, drawn softer) */
  past: boolean;
  /** True for tomorrow's first interval shown on the inner ring in the evening (after 24:00) */
  nextDay?: boolean;
  /** stroke-dasharray first value: arc length for this ring's radius */
  length: number;
  /** stroke-dashoffset (negative: shifts the dash clockwise from 12 o'clock) */
  offset: number;
  /** full circumference of this ring (second dasharray value) */
  circumference: number;
}

export interface DialHourLabel {
  text: string;
  /** Position on the face, 0..1 of a half, 0 = 12 o'clock */
  fraction: number;
}

export interface DialRing {
  /** 0 = inner ring (00–12), 1 = outer ring (12–24) */
  half: DialHalf;
  radius: number;
  strokeWidth: number;
  /** True for the emphasised (thick) half: the one with «now», or 00–12 when there is no «now» */
  active: boolean;
  arcs: DialArc[];
  /** The whole 12-hour window (minus the top break) as one dash: the empty track under the arcs */
  base: { length: number; offset: number; circumference: number };
  /** Real 24-hour digits of this half: 00/03/06/09 (inner) or 12/15/18/21 (outer) */
  hourLabels: DialHourLabel[];
}

export interface DialPlan {
  /** Half that contains «now»; null when there is no «now» (tomorrow tab) */
  activeHalf: DialHalf | null;
  inner: DialRing;
  outer: DialRing;
  /** «now» hand and marker position (0..1 of the active half); null when nowMinutes is null */
  nowFraction: number | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Merges the 48 half-hour slots into contiguous same-status runs over the whole day. */
export function buildRingArcs(slots: HalfHourSlotStatus[]): RingArc[] {
  if (!slots || slots.length === 0) return [];
  const slotMinutes = MINUTES_PER_DAY / slots.length;
  const arcs: RingArc[] = [];
  let runStart = 0;
  for (let i = 1; i <= slots.length; i++) {
    if (i === slots.length || slots[i] !== slots[runStart]) {
      arcs.push({
        status: slots[runStart],
        startMinutes: runStart * slotMinutes,
        endMinutes: i * slotMinutes,
      });
      runStart = i;
    }
  }
  return arcs;
}

/**
 * Cuts the day's runs to a 12-hour window and converts them to drawable arcs on a ring of the given radius.
 * If `splitAt` falls inside a run, the run is cut there so the past part can be dimmed.
 */
function windowArcs(
  slots: HalfHourSlotStatus[],
  windowStart: number,
  radius: number,
  splitAt: number | null,
  gapMinutes = 0,
  hideBefore: number | null = null,
  nextDay = false
): DialArc[] {
  const c = circumferenceOf(radius);
  const from = windowStart + gapMinutes / 2;
  const windowEnd = windowStart + MINUTES_PER_HALF - gapMinutes / 2;
  const out: DialArc[] = [];

  const push = (status: HalfHourSlotStatus, start: number, end: number, past: boolean) => {
    if (end <= start) return;
    out.push({
      status,
      startMinutes: start,
      endMinutes: end,
      past,
      length: round2(((end - start) / MINUTES_PER_HALF) * c),
      offset: -round2(((start - windowStart) / MINUTES_PER_HALF) * c),
      circumference: c,
      ...(nextDay ? { nextDay: true } : {}),
    });
  };

  for (const run of buildRingArcs(slots)) {
    const start = Math.max(run.startMinutes, from, hideBefore ?? 0);
    const end = Math.min(run.endMinutes, windowEnd);
    if (end <= start) continue;
    if (splitAt !== null && splitAt > start && splitAt < end) {
      push(run.status, start, splitAt, true);
      push(run.status, splitAt, end, false);
    } else {
      push(run.status, start, end, splitAt !== null && end <= splitAt);
    }
  }
  return out;
}

/** Point at `fraction` of a half (0 = 12 o'clock, clockwise) on a circle of the given radius. */
export function polar(radius: number, fraction: number): { x: number; y: number } {
  const angle = fraction * 2 * Math.PI;
  return {
    x: round2(RING_CENTER + radius * Math.sin(angle)),
    y: round2(RING_CENTER - radius * Math.cos(angle)),
  };
}

/** Half and clock-face fraction (0..1) for a time of day. 24:00 is clamped just before the end of the second half. */
export function dialPosition(nowMinutes: number): { half: DialHalf; fraction: number } {
  const clamped = Math.max(0, Math.min(MINUTES_PER_DAY - 0.01, nowMinutes));
  const half: DialHalf = clamped >= MINUTES_PER_HALF ? 1 : 0;
  return { half, fraction: (clamped % MINUTES_PER_HALF) / MINUTES_PER_HALF };
}

/** Radius of a ring: the inner one is always 00–12, the outer one always 12–24. */
export const ringRadius = (half: DialHalf): number => (half === 0 ? RING_RADIUS_INNER : RING_RADIUS_OUTER);

/** Position of the «now» marker: on the ring of the current half (viewBox coordinates). */
export function ringMarkerPosition(nowMinutes: number): { x: number; y: number; half: DialHalf } {
  const { half, fraction } = dialPosition(nowMinutes);
  return { ...polar(ringRadius(half), fraction), half };
}

/** 24-hour digits for a half: 00/03/06/09 or 12/15/18/21. */
export function buildHourLabels(half: DialHalf): DialHourLabel[] {
  return [0, 1, 2, 3].map((k) => ({
    text: String(half * 12 + k * 3).padStart(2, '0'),
    fraction: k / 4,
  }));
}

/**
 * Plans what the dial draws.
 *  - Inner ring: the day's 00–12; outer ring: the day's 12–24 (each with a small break at the top).
 *  - nowMinutes != null (today): the half containing «now» is thick, the other thin; only the current interval
 *    (its elapsed part softer) and the rest of the day are drawn; in the evening also tomorrow's first interval.
 *  - nowMinutes == null (tomorrow or any day without a «now»): inner ring thick, outer thin, nothing dimmed.
 */
export function planDial(input: {
  slots: HalfHourSlotStatus[];
  nowMinutes: number | null;
  /** Tomorrow's slots: only used for tomorrow's first interval on the inner ring in the evening */
  nextDaySlots?: HalfHourSlotStatus[];
}): DialPlan {
  const { slots, nowMinutes, nextDaySlots } = input;
  const pos = nowMinutes === null ? null : dialPosition(nowMinutes);
  const activeHalf: DialHalf | null = pos ? pos.half : null;
  const splitAt = nowMinutes === null ? null : Math.max(0, Math.min(MINUTES_PER_DAY, nowMinutes));

  // The current interval: everything before its start has already ended and is not drawn
  const runs = buildRingArcs(slots);
  const probe = splitAt === null ? null : Math.min(splitAt, MINUTES_PER_DAY - 0.01);
  const current = probe === null ? undefined : runs.find((r) => probe >= r.startMinutes && probe < r.endMinutes);
  const hideBefore = current ? current.startMinutes : null;

  // In the evening the inner ring is «after 24:00»: it shows tomorrow's FIRST interval (00:00 → its end) —
  // the continuation of the current one or a new one. Never in the morning: there it would sit behind the hand.
  let continuationEnd = 0;
  if (activeHalf === 1 && nextDaySlots && nextDaySlots.length > 0) {
    const first = buildRingArcs(nextDaySlots)[0];
    // never overlap today's part of a current interval that started before 12:00
    const todayFrom = current && current.startMinutes < MINUTES_PER_HALF ? current.startMinutes : MINUTES_PER_HALF;
    if (first) continuationEnd = Math.min(first.endMinutes, todayFrom);
  }

  const ring = (half: DialHalf): DialRing => {
    const radius = ringRadius(half);
    // Without «now» (tomorrow) the first period ahead — the morning — is emphasised
    const active = (activeHalf ?? 0) === half;
    const gap = half === 1 ? OUTER_GAP_MINUTES : INNER_GAP_MINUTES;
    const c = circumferenceOf(radius);
    const windowStart = half * MINUTES_PER_HALF;
    let arcs = windowArcs(slots, windowStart, radius, splitAt, gap, hideBefore);
    if (half === 0 && continuationEnd > 0 && nextDaySlots) {
      const tomorrow = windowArcs(nextDaySlots, 0, radius, null, gap, null, true).filter((a) => a.startMinutes < continuationEnd);
      const last = tomorrow[tomorrow.length - 1];
      if (last && last.endMinutes > continuationEnd) {
        const len = round2(((continuationEnd - last.startMinutes) / MINUTES_PER_HALF) * c);
        tomorrow[tomorrow.length - 1] = { ...last, endMinutes: continuationEnd, length: len };
      }
      arcs = [...tomorrow, ...arcs];
    }
    return {
      half,
      radius,
      strokeWidth: active ? RING_STROKE_ACTIVE : RING_STROKE_IDLE,
      active,
      arcs,
      base: {
        length: round2(((MINUTES_PER_HALF - gap) / MINUTES_PER_HALF) * c),
        offset: -round2((gap / 2 / MINUTES_PER_HALF) * c),
        circumference: c,
      },
      hourLabels: buildHourLabels(half),
    };
  };

  return {
    activeHalf,
    inner: ring(0),
    outer: ring(1),
    nowFraction: pos ? pos.fraction : null,
  };
}

function fmt(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Screen-reader description of the whole day, e.g. «Доба: зі світлом 00:00–03:30, 09:30–12:30; без світла решту часу». */
export function buildRingAriaLabel(arcs: RingArc[]): string {
  if (arcs.length === 0) return 'Доба: графік відсутній';
  const range = (a: RingArc) => `${fmt(a.startMinutes)}–${a.endMinutes >= MINUTES_PER_DAY ? '24:00' : fmt(a.endMinutes)}`;
  const on = arcs.filter((a) => a.status === 'on');
  const off = arcs.filter((a) => a.status === 'off');
  const maybe = arcs.filter((a) => a.status === 'maybe');

  const parts: string[] = [];
  if (on.length === 0 && maybe.length === 0) return 'Доба: без світла весь день';
  if (off.length === 0 && maybe.length === 0) return 'Доба: світло є весь день';
  if (on.length > 0) parts.push(`зі світлом ${on.map(range).join(', ')}`);
  if (maybe.length > 0) parts.push(`можливі відключення ${maybe.map(range).join(', ')}`);
  if (off.length > 0) parts.push('без світла решту часу');
  return `Доба: ${parts.join('; ')}`;
}


/* ───────────── Transition times on the dial ─────────────
 * Every boundary of the drawn intervals gets its clock time next to its own ring, at the boundary's angle:
 * 00–12 inside the inner ring, 12–24 outside the outer ring (the place never depends on the time of day,
 * only the emphasis does — H11). The scale digits 00/03/…/21 stay, smaller and quieter, and give way to
 * a transition time that needs their place. A label that would hit the centre (bulb, «до …»), the «now»
 * marker or another label is left out: the notch on the ring still shows the boundary.
 */

/** Emphasis of a transition label: on the thick (current) half, on the thin half, or the start of the current interval */
export type DialMarkRole = 'active' | 'idle' | 'start';

export interface DialMark {
  /** Minutes since midnight (of tomorrow when nextDay) */
  minutes: number;
  half: DialHalf;
  /** Position on the face, 0..1 of a half, 0 = 12 o'clock */
  fraction: number;
  /** Status that begins at this moment: decides the colour of the label */
  to: HalfHourSlotStatus;
  role: DialMarkRole;
  /** End of tomorrow's first interval shown on the inner ring in the evening */
  nextDay?: boolean;
  /** «HH:MM» */
  text: string;
}

/**
 * Boundaries to label, in the same scope as the arcs of planDial: today only from the start of the current
 * interval on (that start itself is role 'start'), plus the end of tomorrow's first interval in the evening.
 */
export function buildDialMarks(input: {
  slots: HalfHourSlotStatus[];
  nowMinutes: number | null;
  nextDaySlots?: HalfHourSlotStatus[];
}): DialMark[] {
  const { slots, nowMinutes, nextDaySlots } = input;
  const plan = planDial(input);
  const activeHalf: DialHalf = plan.activeHalf ?? 0;
  const runs = buildRingArcs(slots);
  let hideBefore: number | null = null;
  if (nowMinutes !== null) {
    const probe = Math.max(0, Math.min(MINUTES_PER_DAY - 0.01, nowMinutes));
    const current = runs.find((r) => probe >= r.startMinutes && probe < r.endMinutes);
    hideBefore = current ? current.startMinutes : null;
  }

  const marks: DialMark[] = [];
  for (let i = 1; i < runs.length; i++) {
    const t = runs[i].startMinutes;
    if (hideBefore !== null && t < hideBefore) continue;
    const half: DialHalf = t >= MINUTES_PER_HALF ? 1 : 0;
    marks.push({
      minutes: t,
      half,
      fraction: (t - half * MINUTES_PER_HALF) / MINUTES_PER_HALF,
      to: runs[i].status,
      role: t === hideBefore ? 'start' : half === activeHalf ? 'active' : 'idle',
      text: fmt(t),
    });
  }

  // Evening: tomorrow's first interval on the inner ring — label its end if a new status really begins there
  const tomorrowArcs = plan.inner.arcs.filter((a) => a.nextDay);
  if (tomorrowArcs.length > 0 && nextDaySlots) {
    const end = Math.max(...tomorrowArcs.map((a) => a.endMinutes));
    const next = buildRingArcs(nextDaySlots).find((r) => r.startMinutes === end);
    if (next && end < MINUTES_PER_HALF) {
      marks.push({
        minutes: end,
        half: 0,
        fraction: end / MINUTES_PER_HALF,
        to: next.status,
        role: 'idle',
        nextDay: true,
        text: fmt(end),
      });
    }
  }
  // The very next change is always emphasised, even when it lies on the other ring (interval across 12:00)
  if (nowMinutes !== null) {
    const next = marks.find((m) => m.role !== 'start');
    if (next) next.role = 'active';
  }
  return marks;
}

/** Axis-aligned box in viewBox units */
export interface DialBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const boxesOverlap = (a: DialBox, b: DialBox): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Font sizes (viewBox units) of the dial texts */
export const DIAL_FONT = {
  activeOuter: 17,
  /** Inside the inner ring there is less room (bulb, «до …»): one step smaller than outside */
  activeInner: 15,
  idleOuter: 14,
  idleInner: 13,
  start: 13,
  scale: 12,
} as const;

/** Clearance around every label and obstacle */
const LABEL_GAP = 2;
/** Labels inside the inner ring keep this far from its inner edge, outside ones from the thick outer ring */
const INNER_LABEL_CLEARANCE = 3;
const OUTER_LABEL_CLEARANCE = 4;

/** Approximate size of a short label of digits and colons in the bold system font (viewBox units) */
export function estimateLabelSize(text: string, fontSize: number): { w: number; h: number } {
  let em = 0;
  for (const ch of text) em += ch === ':' ? 0.32 : 0.62;
  return { w: em * fontSize + 1, h: fontSize * 1.2 };
}

/**
 * Centre of a label at `fraction` hugging its ring: inside the inner ring (half 0) or outside the outer one
 * (half 1). The distance adapts to the label's size along the radius, so «10:30» at 45° sits as close to the
 * ring as «00» at the top. `innerEdge` is the radius of the inner ring's inner edge (it depends on its width).
 */
export function dialLabelPosition(
  half: DialHalf,
  fraction: number,
  size: { w: number; h: number },
  innerEdge: number
): { x: number; y: number; box: DialBox } {
  const angle = fraction * 2 * Math.PI;
  // half-extent of the text along the radius; 0.36 of the box height ≈ half the cap height of digits
  const ext = Math.abs(Math.sin(angle)) * (size.w / 2) + Math.abs(Math.cos(angle)) * size.h * 0.36;
  const r =
    half === 0
      ? innerEdge - INNER_LABEL_CLEARANCE - ext
      : RING_RADIUS_OUTER + RING_STROKE_ACTIVE / 2 + OUTER_LABEL_CLEARANCE + ext;
  const { x, y } = polar(r, fraction);
  return {
    x,
    y,
    box: {
      x: round2(x - size.w / 2 - LABEL_GAP),
      y: round2(y - size.h / 2 - LABEL_GAP),
      w: round2(size.w + 2 * LABEL_GAP),
      h: round2(size.h + 2 * LABEL_GAP),
    },
  };
}

export type DialLabelKind = 'mark' | 'scale';

export interface DialLabel {
  key: string;
  kind: DialLabelKind;
  text: string;
  half: DialHalf;
  fraction: number;
  fontSize: number;
  /** Only for kind 'mark' */
  mark?: DialMark;
  x: number;
  y: number;
  box: DialBox;
}

/**
 * Places the transition times and the scale digits, most important first:
 * transitions of the thick half (in time order) → of the thin half → the start of the current interval →
 * the scale digits. Whatever would overlap an obstacle or an already placed label is left out.
 */
export function layoutDialLabels(input: {
  marks: DialMark[];
  plan: DialPlan;
  /** Centre content, «now» marker etc. in viewBox units */
  obstacles: DialBox[];
}): DialLabel[] {
  const { marks, plan, obstacles } = input;
  const innerEdge = RING_RADIUS_INNER - plan.inner.strokeWidth / 2;
  const order: DialMarkRole[] = ['active', 'idle', 'start'];
  const fontOf = (m: DialMark) =>
    m.role === 'active'
      ? m.half === 1
        ? DIAL_FONT.activeOuter
        : DIAL_FONT.activeInner
      : m.role === 'idle'
      ? m.half === 1
        ? DIAL_FONT.idleOuter
        : DIAL_FONT.idleInner
      : DIAL_FONT.start;

  const candidates: Omit<DialLabel, 'x' | 'y' | 'box'>[] = [];
  // The start of the current interval on a scale position (15:00, 18:00…) is already said by the scale digit;
  // at the seam (12:00) nothing is drawn either: that start lies behind the hand anyway
  const onScale = (m: DialMark) => m.minutes % (MINUTES_PER_HALF / 4) === 0;
  for (const role of order) {
    marks
      .filter((m) => m.role === role && !(role === 'start' && onScale(m)))
      .sort((a, b) => (a.nextDay ? 1440 : 0) + a.minutes - ((b.nextDay ? 1440 : 0) + b.minutes))
      .forEach((m) =>
        candidates.push({
          key: `m-${m.nextDay ? 'n' : 't'}-${m.minutes}`,
          kind: 'mark',
          text: m.text,
          half: m.half,
          fraction: m.fraction,
          fontSize: fontOf(m),
          mark: m,
        })
      );
  }
  // No scale digit at the seam (top): there the inner ring both starts (00) and ends (12) and the outer one
  // starts (12) and ends (24) — «00» next to «12» at one point read as a contradiction. The break marks it.
  for (const ring of [plan.inner, plan.outer]) {
    for (const l of ring.hourLabels.filter((h) => h.fraction > 0)) {
      candidates.push({ key: `s-${l.text}`, kind: 'scale', text: l.text, half: ring.half, fraction: l.fraction, fontSize: DIAL_FONT.scale });
    }
  }

  const taken = [...obstacles];
  const placed: DialLabel[] = [];
  for (const c of candidates) {
    const pos = dialLabelPosition(c.half, c.fraction, estimateLabelSize(c.text, c.fontSize), innerEdge);
    if (taken.some((b) => boxesOverlap(b, pos.box))) continue;
    taken.push(pos.box);
    placed.push({ ...c, ...pos });
  }
  return placed;
}
