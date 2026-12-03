import { describe, expect, it } from 'vitest';
import {
  INNER_GAP_MINUTES,
  OUTER_GAP_MINUTES,
  RING_CENTER,
  RING_RADIUS_INNER,
  RING_RADIUS_OUTER,
  RING_STROKE_ACTIVE,
  RING_STROKE_IDLE,
  RING_PAD,
  RING_SIZE,
  boxesOverlap,
  buildDialMarks,
  buildHourLabels,
  buildRingArcs,
  layoutDialLabels,
  buildRingAriaLabel,
  circumferenceOf,
  planDial,
  ringMarkerPosition,
} from '../src/services/ringGeometry';
import type { HalfHourSlotStatus } from '../src/services/scheduleNormalizer';

function slotsFromRanges(on: Array<[number, number]>): HalfHourSlotStatus[] {
  const slots: HalfHourSlotStatus[] = Array(48).fill('off');
  for (const [from, to] of on) {
    for (let m = from; m < to; m += 30) slots[m / 30] = 'on';
  }
  return slots;
}

// light 00:00–03:30, 09:30–12:30, 19:30–22:00
const TODAY = slotsFromRanges([
  [0, 210],
  [570, 750],
  [1170, 1320],
]);
// tomorrow: light 00:00–04:30, 09:00–12:00
const TOMORROW = slotsFromRanges([
  [0, 270],
  [540, 720],
]);

const sum = (arcs: { length: number }[]) => arcs.reduce((s, a) => s + a.length, 0);
const outerFull = () => circumferenceOf(RING_RADIUS_OUTER) * (1 - OUTER_GAP_MINUTES / 720);
const innerFull = () => circumferenceOf(RING_RADIUS_INNER) * (1 - INNER_GAP_MINUTES / 720);

describe('planDial: the rings never change meaning', () => {
  it('inner ring is always 00–12 and outer ring always 12–24, at any time and without «now»', () => {
    for (const now of [0, 615, 719, 720, 900, 1439, 1440, null]) {
      const plan = planDial({ slots: TODAY, nowMinutes: now });
      expect(plan.inner.radius).toBe(RING_RADIUS_INNER);
      expect(plan.outer.radius).toBe(RING_RADIUS_OUTER);
      expect(plan.inner.arcs.every((a) => a.startMinutes >= 0 && a.endMinutes <= 720)).toBe(true);
      expect(plan.outer.arcs.every((a) => a.startMinutes >= 720 && a.endMinutes <= 1440)).toBe(true);
      expect(plan.inner.hourLabels.map((l) => l.text)).toEqual(['00', '03', '06', '09']);
      expect(plan.outer.hourLabels.map((l) => l.text)).toEqual(['12', '15', '18', '21']);
    }
  });

  it('both rings tile their circle minus a small break at the top (no «now»: the whole day is drawn)', () => {
    const plan = planDial({ slots: TODAY, nowMinutes: null });
    expect(sum(plan.inner.arcs)).toBeCloseTo(innerFull(), 0);
    expect(sum(plan.outer.arcs)).toBeCloseTo(outerFull(), 0);
    // the empty track under the arcs is always the full window minus the break
    for (const now of [100, 615, 900, null]) {
      const p = planDial({ slots: TODAY, nowMinutes: now });
      expect(p.inner.base.length).toBeCloseTo(innerFull(), 0);
      expect(p.outer.base.length).toBeCloseTo(outerFull(), 0);
    }
    expect(plan.inner.arcs[0].startMinutes).toBe(INNER_GAP_MINUTES / 2);
    expect(plan.inner.arcs[plan.inner.arcs.length - 1].endMinutes).toBe(720 - INNER_GAP_MINUTES / 2);
    // dasharray offsets are relative to the start of each half (12 o'clock at the top)
    expect(plan.inner.arcs[0].offset).toBeCloseTo(-(INNER_GAP_MINUTES / 2 / 720) * circumferenceOf(RING_RADIUS_INNER), 1);
  });

  it('both breaks have the same angle at the top', () => {
    expect(INNER_GAP_MINUTES).toBe(OUTER_GAP_MINUTES);
  });
});

describe('planDial: which half is emphasised', () => {
  it('before noon the inner ring is thick and the outer one thin; 11:59 is still the morning', () => {
    for (const now of [0, 615, 719]) {
      const plan = planDial({ slots: TODAY, nowMinutes: now });
      expect(plan.activeHalf).toBe(0);
      expect(plan.inner).toMatchObject({ active: true, strokeWidth: RING_STROKE_ACTIVE });
      expect(plan.outer).toMatchObject({ active: false, strokeWidth: RING_STROKE_IDLE });
    }
  });

  it('flips exactly at 12:00 and stays through 23:59 and 24:00', () => {
    for (const now of [720, 1439, 1440]) {
      const plan = planDial({ slots: TODAY, nowMinutes: now });
      expect(plan.activeHalf).toBe(1);
      expect(plan.inner).toMatchObject({ active: false, strokeWidth: RING_STROKE_IDLE });
      expect(plan.outer).toMatchObject({ active: true, strokeWidth: RING_STROKE_ACTIVE });
    }
  });

  it('without «now» (tomorrow tab) the morning is thick, the evening thin, and nothing is dimmed', () => {
    const plan = planDial({ slots: TOMORROW, nowMinutes: null });
    expect(plan.activeHalf).toBeNull();
    expect(plan.nowFraction).toBeNull();
    expect(plan.inner).toMatchObject({ active: true, strokeWidth: RING_STROKE_ACTIVE });
    expect(plan.outer).toMatchObject({ active: false, strokeWidth: RING_STROKE_IDLE });
    expect([...plan.inner.arcs, ...plan.outer.arcs].every((a) => !a.past)).toBe(true);
  });
});

describe('planDial: only the current interval and what is ahead', () => {
  it('in the morning: earlier runs are left out, the current one is drawn from its start and cut at «now»', () => {
    // 10:15 — inside the 09:30–12:30 light run; 00:00–03:30 and 03:30–09:30 have already ended
    const plan = planDial({ slots: TODAY, nowMinutes: 615 });
    expect(plan.inner.arcs.map((a) => [a.status, a.startMinutes, a.endMinutes, a.past])).toEqual([
      ['on', 570, 615, true],
      ['on', 615, 720 - INNER_GAP_MINUTES / 2, false],
    ]);
    // the evening is all ahead
    expect(plan.outer.arcs.some((a) => a.past)).toBe(false);
    expect(sum(plan.outer.arcs)).toBeCloseTo(outerFull(), 0);
  });

  it('in the evening: the morning ring is empty, unless the current interval started before 12:00', () => {
    // 14:20 — off since 12:30
    const evening = planDial({ slots: TODAY, nowMinutes: 14 * 60 + 20 });
    expect(evening.inner.arcs).toEqual([]);
    expect(evening.outer.arcs[0]).toMatchObject({ status: 'off', startMinutes: 750, past: true });
    expect(evening.outer.arcs.find((a) => !a.past)!.startMinutes).toBe(860);

    // 12:15 — light since 09:30: its morning part stays visible on the inner ring
    const noon = planDial({ slots: TODAY, nowMinutes: 735 });
    expect(noon.inner.arcs.map((a) => [a.status, a.startMinutes, a.endMinutes, a.past])).toEqual([
      ['on', 570, 720 - INNER_GAP_MINUTES / 2, true],
    ]);
  });

  it('at 12:00 sharp the current interval started in the morning is still shown there', () => {
    const plan = planDial({ slots: TODAY, nowMinutes: 720 });
    expect(plan.inner.arcs.every((a) => a.status === 'on' && a.past && a.startMinutes === 570)).toBe(true);
    expect(plan.outer.arcs.some((a) => a.past)).toBe(false);
  });

  it('a run crossing 12:00 is split between the two rings', () => {
    const slots = slotsFromRanges([[600, 840]]); // 10:00–14:00
    const plan = planDial({ slots, nowMinutes: 780 });
    expect(plan.inner.arcs.map((a) => [a.startMinutes, a.endMinutes])).toEqual([[600, 720 - INNER_GAP_MINUTES / 2]]);
    expect(plan.outer.arcs.filter((a) => a.status === 'on').map((a) => [a.startMinutes, a.endMinutes])).toEqual([
      [720 + OUTER_GAP_MINUTES / 2, 780],
      [780, 840],
    ]);
  });
});

describe('planDial: tomorrow’s first interval on the inner ring in the evening', () => {
  // today: off from 22:30 to 24:00; tomorrow: off 00:00–03:30, then light
  const today = slotsFromRanges([[0, 1350]]);
  const tomorrow = slotsFromRanges([[210, 1440]]);

  it('continues the current interval past 24:00 until it ends', () => {
    const plan = planDial({ slots: today, nowMinutes: 23 * 60 + 30, nextDaySlots: tomorrow });
    expect(plan.inner.arcs.map((a) => [a.status, a.startMinutes, a.endMinutes, a.past, a.nextDay])).toEqual([
      ['off', INNER_GAP_MINUTES / 2, 210, false, true],
    ]);
    expect(plan.outer.arcs.map((a) => [a.status, a.startMinutes, a.past])).toEqual([
      ['off', 1350, true],
      ['off', 1410, false],
    ]);
  });

  it('also shows a NEW first interval of tomorrow (light now, outage after midnight)', () => {
    // 20:00 — light 19:30–22:00; tomorrow starts with light 00:00–04:30
    expect(
      planDial({ slots: TODAY, nowMinutes: 1200, nextDaySlots: TOMORROW }).inner.arcs.map((a) => [a.status, a.startMinutes, a.endMinutes, a.nextDay])
    ).toEqual([['on', INNER_GAP_MINUTES / 2, 270, true]]);
    // light until 24:00 today, tomorrow off 00:00–03:30
    const lightToday = slotsFromRanges([[1320, 1440]]);
    expect(
      planDial({ slots: lightToday, nowMinutes: 1410, nextDaySlots: tomorrow }).inner.arcs.map((a) => [a.status, a.startMinutes, a.endMinutes])
    ).toEqual([['off', INNER_GAP_MINUTES / 2, 210]]);
  });

  it('shows only the first interval, nothing after it', () => {
    const plan = planDial({ slots: today, nowMinutes: 1410, nextDaySlots: tomorrow });
    expect(plan.inner.arcs.every((a) => a.endMinutes <= 210)).toBe(true);
  });

  it('shows nothing when tomorrow is unknown', () => {
    expect(planDial({ slots: today, nowMinutes: 1410 }).inner.arcs).toEqual([]);
    expect(planDial({ slots: today, nowMinutes: 1410, nextDaySlots: [] }).inner.arcs).toEqual([]);
  });

  it('never in the morning: tomorrow would sit behind the hand', () => {
    // 10:00, off from 08:00 to 24:00 and tomorrow until 10:00
    const slots = slotsFromRanges([[0, 480]]);
    const next = slotsFromRanges([[600, 1440]]);
    const plan = planDial({ slots, nowMinutes: 600, nextDaySlots: next });
    expect(plan.inner.arcs.some((a) => a.nextDay)).toBe(false);
  });

  it('never overlaps today’s part of a current interval that started before 12:00', () => {
    // 13:00, off since 08:00 until 24:00; tomorrow off until 10:00 → tomorrow's part is cut at 08:00
    const slots = slotsFromRanges([[0, 480]]);
    const next = slotsFromRanges([[600, 1440]]);
    const plan = planDial({ slots, nowMinutes: 780, nextDaySlots: next });
    expect(plan.inner.arcs.filter((a) => a.nextDay).map((a) => [a.startMinutes, a.endMinutes])).toEqual([[INNER_GAP_MINUTES / 2, 480]]);
    expect(plan.inner.arcs.filter((a) => !a.nextDay).map((a) => [a.startMinutes, a.endMinutes])).toEqual([[480, 720 - INNER_GAP_MINUTES / 2]]);
  });
});

describe('planDial: hour digits and «now» position', () => {
  it('uses real 24-hour digits for each half', () => {
    expect(buildHourLabels(0).map((l) => l.text)).toEqual(['00', '03', '06', '09']);
    expect(buildHourLabels(1).map((l) => l.text)).toEqual(['12', '15', '18', '21']);
    expect(buildHourLabels(1).map((l) => l.fraction)).toEqual([0, 0.25, 0.5, 0.75]);
  });

  it('now fraction follows the analog clock', () => {
    expect(planDial({ slots: TODAY, nowMinutes: 180 }).nowFraction).toBeCloseTo(0.25, 5);
    expect(planDial({ slots: TODAY, nowMinutes: 15 * 60 }).nowFraction).toBeCloseTo(0.25, 5);
    expect(planDial({ slots: TODAY, nowMinutes: 720 }).nowFraction).toBeCloseTo(0, 5);
  });

  it('marker sits on the inner ring in the morning and on the outer ring in the evening', () => {
    const top = ringMarkerPosition(0);
    expect(top.half).toBe(0);
    expect(top.x).toBeCloseTo(RING_CENTER, 5);
    expect(top.y).toBeCloseTo(RING_CENTER - RING_RADIUS_INNER, 5);
    expect(ringMarkerPosition(6 * 60).y).toBeCloseTo(RING_CENTER + RING_RADIUS_INNER, 5);
    const three = ringMarkerPosition(15 * 60);
    expect(three.half).toBe(1);
    expect(three.x).toBeCloseTo(RING_CENTER + RING_RADIUS_OUTER, 5);
    expect(three.y).toBeCloseTo(RING_CENTER, 5);
  });

  it('24:00 stays at the end of the evening ring instead of wrapping to the morning', () => {
    const end = ringMarkerPosition(1440);
    expect(end.half).toBe(1);
    expect(end.x).toBeCloseTo(RING_CENTER, 0);
  });
});

describe('planDial: edge cases', () => {
  it('handles a full day of light, a full day of outage and an empty list', () => {
    const allOn = planDial({ slots: Array(48).fill('on'), nowMinutes: null });
    expect(allOn.inner.arcs).toHaveLength(1);
    expect(allOn.inner.arcs[0].length).toBeCloseTo(innerFull(), 1);
    expect(allOn.outer.arcs).toHaveLength(1);
    expect(planDial({ slots: Array(48).fill('off'), nowMinutes: null }).inner.arcs).toHaveLength(1);
    const empty = planDial({ slots: [], nowMinutes: null });
    expect(empty.inner.arcs).toEqual([]);
    expect(empty.outer.arcs).toEqual([]);
  });

  it('keeps maybe slots as their own arcs', () => {
    const slots: HalfHourSlotStatus[] = Array(48).fill('on');
    slots[10] = 'maybe';
    slots[11] = 'maybe';
    const arcs = buildRingArcs(slots);
    expect(arcs.map((a) => a.status)).toEqual(['on', 'maybe', 'on']);
    expect(arcs[1].startMinutes).toBe(300);
    expect(arcs[1].endMinutes).toBe(360);
    expect(planDial({ slots, nowMinutes: null }).inner.arcs.some((a) => a.status === 'maybe')).toBe(true);
  });
});

describe('buildRingAriaLabel', () => {
  it('describes the whole day (not split by half)', () => {
    expect(buildRingAriaLabel(buildRingArcs(TODAY))).toBe(
      'Доба: зі світлом 00:00–03:30, 09:30–12:30, 19:30–22:00; без світла решту часу'
    );
    expect(buildRingAriaLabel(buildRingArcs(slotsFromRanges([[600, 840]])))).toBe(
      'Доба: зі світлом 10:00–14:00; без світла решту часу'
    );
    expect(buildRingAriaLabel(buildRingArcs(Array(48).fill('on')))).toBe('Доба: світло є весь день');
    expect(buildRingAriaLabel(buildRingArcs(Array(48).fill('off')))).toBe('Доба: без світла весь день');
    expect(buildRingAriaLabel([])).toBe('Доба: графік відсутній');
  });

  it('labels a light period that runs to midnight as 24:00', () => {
    const slots = slotsFromRanges([[1320, 1440]]);
    expect(buildRingAriaLabel(buildRingArcs(slots))).toContain('22:00–24:00');
  });
});

describe('buildDialMarks: which boundaries get their time on the dial', () => {
  it('in the morning: from the start of the current interval on; the next change is emphasised even across 12:00', () => {
    const marks = buildDialMarks({ slots: TODAY, nowMinutes: 600 });
    expect(marks.map((m) => [m.text, m.role, m.half, m.to])).toEqual([
      ['09:30', 'start', 0, 'on'],
      ['12:30', 'active', 1, 'off'],
      ['19:30', 'idle', 1, 'on'],
      ['22:00', 'idle', 1, 'off'],
    ]);
  });

  it('in the evening: the outer half is «active», plus the end of tomorrow’s first interval inside', () => {
    const marks = buildDialMarks({ slots: TODAY, nowMinutes: 1200, nextDaySlots: TOMORROW });
    expect(marks.map((m) => [m.text, m.role, m.half, m.to, !!m.nextDay])).toEqual([
      ['19:30', 'start', 1, 'on', false],
      ['22:00', 'active', 1, 'off', false],
      ['04:30', 'idle', 0, 'off', true],
    ]);
  });

  it('on the tomorrow tab every boundary is labelled: morning ones active, evening ones idle', () => {
    const marks = buildDialMarks({ slots: TODAY, nowMinutes: null });
    expect(marks.map((m) => [m.text, m.role])).toEqual([
      ['03:30', 'active'],
      ['09:30', 'active'],
      ['12:30', 'idle'],
      ['19:30', 'idle'],
      ['22:00', 'idle'],
    ]);
  });

  it('positions follow the clock: 15:00 is at 3 o’clock of the outer half, 12:00 at the top', () => {
    const slots = slotsFromRanges([[720, 900]]);
    const marks = buildDialMarks({ slots, nowMinutes: null });
    expect(marks.map((m) => [m.text, m.half, m.fraction])).toEqual([
      ['12:00', 1, 0],
      ['15:00', 1, 0.25],
    ]);
  });

  it('no boundaries on a day without changes', () => {
    expect(buildDialMarks({ slots: Array(48).fill('on'), nowMinutes: 600 })).toEqual([]);
  });
});

describe('layoutDialLabels', () => {
  const dist = (x: number, y: number) => Math.hypot(x - RING_CENTER, y - RING_CENTER);

  it('puts 00–12 times inside the inner ring and 12–24 times outside; at 3/9 o’clock at most 12 units past the viewBox (svg overflow: visible)', () => {
    const input = { slots: slotsFromRanges([[0, 210], [570, 900], [1170, 1260]]), nowMinutes: null };
    const labels = layoutDialLabels({ marks: buildDialMarks(input), plan: planDial(input), obstacles: [] });
    for (const l of labels) {
      if (l.half === 0) expect(dist(l.x, l.y)).toBeLessThan(RING_RADIUS_INNER - RING_STROKE_ACTIVE / 2);
      else expect(dist(l.x, l.y)).toBeGreaterThan(RING_RADIUS_OUTER + RING_STROKE_ACTIVE / 2);
      expect(l.box.x).toBeGreaterThanOrEqual(-RING_PAD - 12);
      expect(l.box.x + l.box.w).toBeLessThanOrEqual(RING_SIZE + RING_PAD + 12);
    }
  });

  it('never lets two labels overlap and keeps every transition when there is room', () => {
    const input = { slots: TODAY, nowMinutes: null };
    const labels = layoutDialLabels({ marks: buildDialMarks(input), plan: planDial(input), obstacles: [] });
    labels.forEach((a, i) => labels.slice(i + 1).forEach((b) => expect(boxesOverlap(a.box, b.box)).toBe(false)));
    expect(labels.filter((l) => l.kind === 'mark').map((l) => l.text)).toEqual(['03:30', '09:30', '12:30', '19:30', '22:00']);
  });

  it('a scale digit gives way to a transition at its place', () => {
    const input = { slots: slotsFromRanges([[0, 900]]), nowMinutes: null };
    const labels = layoutDialLabels({ marks: buildDialMarks(input), plan: planDial(input), obstacles: [] });
    expect(labels.map((l) => l.text)).toContain('15:00');
    expect(labels.map((l) => l.text)).not.toContain('15');
    expect(labels.map((l) => l.text)).toContain('18');
  });

  it('the start of the current interval at the seam (12:00) gets no label', () => {
    // outage 12:00–20:00, now 13:27 (owner's screen 2026-12-03)
    const slots: HalfHourSlotStatus[] = Array(48).fill('on');
    for (let i = 24; i < 40; i++) slots[i] = 'off';
    const input = { slots, nowMinutes: 807 };
    const texts = layoutDialLabels({ marks: buildDialMarks(input), plan: planDial(input), obstacles: [] }).map((l) => l.text);
    expect(texts).not.toContain('12:00');
    expect(texts).toContain('20:00');
  });

  it('no scale digit at the seam: neither «00» nor «12», the other six stay', () => {
    const input = { slots: Array(48).fill('on') as HalfHourSlotStatus[], nowMinutes: 600 };
    const texts = layoutDialLabels({ marks: [], plan: planDial(input), obstacles: [] }).map((l) => l.text);
    expect(texts.sort()).toEqual(['03', '06', '09', '15', '18', '21']);
  });

  it('a future change at 12:00 is labelled at the seam with its full time', () => {
    const input = { slots: slotsFromRanges([[0, 720]]), nowMinutes: 600 };
    const texts = layoutDialLabels({ marks: buildDialMarks(input), plan: planDial(input), obstacles: [] }).map((l) => l.text);
    expect(texts).toContain('12:00');
  });

  it('leaves out labels that would hit the centre content', () => {
    const input = { slots: TODAY, nowMinutes: null };
    const plan = planDial(input);
    const centre = { x: 60, y: 60, w: 200, h: 200 };
    const labels = layoutDialLabels({ marks: buildDialMarks(input), plan, obstacles: [centre] });
    expect(labels.some((l) => l.half === 0)).toBe(false);
    expect(labels.filter((l) => l.kind === 'mark').map((l) => l.text)).toEqual(['12:30', '19:30', '22:00']);
  });

  it('with frequent switching keeps the earliest times of the current half and drops the crowded ones', () => {
    // light 08:30–09:00 and 10:00–10:30 only: 30-minute pieces
    const input = { slots: slotsFromRanges([[510, 540], [600, 630]]), nowMinutes: 490 };
    const labels = layoutDialLabels({ marks: buildDialMarks(input), plan: planDial(input), obstacles: [] });
    const texts = labels.filter((l) => l.kind === 'mark').map((l) => l.text);
    expect(texts[0]).toBe('08:30');
    labels.forEach((a, i) => labels.slice(i + 1).forEach((b) => expect(boxesOverlap(a.box, b.box)).toBe(false)));
  });
});
