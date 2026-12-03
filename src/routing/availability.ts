import { closureTouchesReach, encloses, live, overlaps, pointIn, sameDirection } from '../domain/model.js';
import type { Case, Closure, Escort, Interval, Reach, State } from '../domain/model.js';

export function blockage(closures: Closure[], catalog: State['catalog'], reach: string, segment: Interval) {
  return closures.filter(item => item.liftedAt === undefined && overlaps(item, segment) &&
    closureTouchesReach(catalog, item, reach));
}

export function reserved(record: Case, now: number): boolean {
  if (!live.has(record.phase)) return false;
  return record.phase !== 'held' || now < record.holdUntil;
}

export function occupant(record: Case, reach: string) {
  if (record.travel.inside === undefined) return false;
  return record.plan.legs[record.travel.inside.leg].reach === reach;
}

function sumUsage(records: Case[], reach: Reach, window: Interval, now: number) {
  const marks = new Int32Array(window.end - window.start + 1);
  const charge = (part: Interval, people: number) => {
    const first = Math.max(window.start, part.start);
    const end = Math.min(window.end, part.end);
    if (first >= end) return;
    marks[first - window.start] += people;
    marks[end - window.start] -= people;
  };
  for (const record of records) {
    if (occupant(record, reach.id)) {
      charge({ start: now, end: window.end }, record.request.party);
      continue;
    }
    if (!reserved(record, now)) continue;
    for (const [i, leg] of record.plan.legs.entries()) {
      if (leg.reach === reach.id && i >= record.travel.cursor) charge(leg, record.request.party);
    }
  }
  return marks;
}

export interface ReachCapacity {
  freeAt(start: number): boolean;
  blockedAt(start: number): boolean;
  peak: number;
}

export function reachCapacity(state: State, reach: Reach, window: Interval,
  party: number, now: number, exclude?: string): ReachCapacity {
  const records = state.cases.filter(record => record.request.id !== exclude);
  const usage = sumUsage(records, reach, window, now);
  const last = window.end - window.start;
  const invalid = new Int32Array(last + 1);
  const closed = new Int32Array(last + 1);
  let people = 0;
  let peak = 0;
  for (let i = 0; i < last; i++) {
    people += usage[i];
    peak = Math.max(people, peak);
    const tick = window.start + i;
    const closing = state.closures.some(item =>
      item.liftedAt === undefined && pointIn(item, tick) &&
      closureTouchesReach(state.catalog, item, reach.id));
    closed[i + 1] = closed[i] + Number(closing);
    invalid[i + 1] = invalid[i] + Number(people + party > reach.capacity);
  }
  function fits(prefix: Int32Array, start: number): boolean {
    const from = start - window.start;
    const end = from + reach.duration;
    return from >= 0 && end <= last && prefix[from] === prefix[end];
  }
  return { freeAt: start => fits(invalid, start), blockedAt: start => !fits(closed, start), peak };
}

function intersect(left: Interval, right: Interval): Interval | undefined {
  const start = Math.max(left.start, right.start);
  const end = Math.min(left.end, right.end);
  return start < end ? { start, end } : undefined;
}

function without(windows: Interval[], busy: Interval): Interval[] {
  return windows.flatMap(window => {
    if (!overlaps(window, busy)) return [window];
    const rest = [];
    if (window.start < busy.start) rest.push({ start: window.start, end: busy.start });
    if (busy.end < window.end) rest.push({ start: busy.end, end: window.end });
    return rest;
  });
}

export function escortLanes(state: State, escort: Escort, range: Interval, now: number, exclude?: string) {
  let windows = escort.availability.flatMap(entry => {
    const part = intersect(entry, range);
    return part ? [part] : [];
  });
  for (const record of state.cases) {
    if (record.request.id === exclude) continue;
    const group = state.catalog.escorts.find(item => item.id === record.plan.escort);
    if (record.plan.escort !== escort.id && !group?.principals.some(member => escort.principals.includes(member))) continue;
    if (record.phase === 'active' && (record.travel.inside || record.plan.end <= now)) {
      windows = without(windows, { start: record.plan.start, end: range.end });
      continue;
    }
    if (reserved(record, now)) windows = without(windows, record.plan);
  }
  return windows;
}

export function openFor(reach: Reach, part: Interval) {
  return reach.openings.some(window => encloses(window, part));
}

export function actualPeople(state: State, reach: string, except: string) {
  return state.cases.reduce((sum, item) =>
    item.request.id !== except && occupant(item, reach) ? sum + item.request.party : sum, 0);
}

export function chokeDirection(reach: Reach): [string, string] {
  return [reach.from, reach.to];
}

interface ChokeUse extends Interval {
  direction: [string, string];
  people: number;
  underway: boolean;
}

function chokeUses(state: State, chokeId: string, window: Interval, now: number, exclude?: string): ChokeUse[] {
  const uses: ChokeUse[] = [];
  for (const record of state.cases) {
    if (record.request.id === exclude) continue;
    for (const [i, leg] of record.plan.legs.entries()) {
      const edge = state.catalog.reaches.find(item => item.id === leg.reach);
      if (edge?.choke !== chokeId || i < record.travel.cursor) continue;
      if (record.travel.inside?.leg === i) {
        uses.push({
          start: now, end: window.end, direction: chokeDirection(edge),
          people: record.request.party, underway: true,
        });
        continue;
      }
      if (!reserved(record, now)) continue;
      uses.push({
        start: leg.start, end: leg.end, direction: chokeDirection(edge),
        people: record.request.party, underway: false,
      });
    }
  }
  return uses;
}

export interface ChokeCalendar {
  /** 候选方向在 start 进入、耗时 duration 时，咽喉是否允许（对向冲突、清空间隔和咽喉封闭）。 */
  clearAt(start: number, duration: number): boolean;
  blockedAt(start: number, duration: number): boolean;
  peak: number;
}

export function chokeCalendar(state: State, chokeId: string, direction: [string, string],
  window: Interval, now: number, exclude?: string): ChokeCalendar {
  const choke = state.catalog.chokepoints.find(item => item.id === chokeId)!;
  const uses = chokeUses(state, chokeId, window, now, exclude);
  const span = window.end - window.start;
  const opposingMarks = new Int32Array(span + 1);
  const peopleMarks = new Int32Array(span + 1);
  const charge = (marks: Int32Array, part: Interval) => {
    const first = Math.max(window.start, part.start);
    const end = Math.min(window.end, part.end);
    if (first >= end) return;
    marks[first - window.start] += 1;
    marks[end - window.start] -= 1;
  };
  for (const use of uses) {
    charge(peopleMarks, use);
    if (!sameDirection(use.direction, direction)) {
      // 对向预约本身及其两侧的换向清空时间都禁止候选方向进入。
      charge(opposingMarks, { start: use.start - choke.clearance, end: use.end + choke.clearance });
      if (use.underway) {
        // 已在咽喉内的对向队伍退出时间未知，保守占满整个查询窗。
        charge(opposingMarks, { start: window.start, end: window.end });
      }
    }
  }
  // 现场实际方向优先于预约：只有对向才受最近一次退出后的换向清空时间约束，同向不受限。
  const runtime = state.chokes[chokeId];
  if (runtime?.direction && !sameDirection(runtime.direction, direction) &&
    runtime.lastExitAt !== undefined) {
    charge(opposingMarks, {
      start: window.start,
      end: Math.min(window.end, runtime.lastExitAt + choke.clearance),
    });
  }
  const closed = new Int32Array(span + 1);
  for (let i = 0; i < span; i++) {
    const tick = window.start + i;
    const closing = state.closures.some(item => item.choke === chokeId &&
      item.liftedAt === undefined && pointIn(item, tick));
    closed[i + 1] = closed[i] + Number(closing);
  }
  let opposing = 0;
  let people = 0;
  let peak = 0;
  const conflictPrefix = new Int32Array(span + 1);
  for (let i = 0; i < span; i++) {
    opposing += opposingMarks[i];
    people += peopleMarks[i];
    peak = Math.max(peak, people);
    conflictPrefix[i + 1] = conflictPrefix[i] + Number(opposing > 0);
  }
  function prefixFit(prefix: Int32Array, start: number, duration: number): boolean {
    const from = start - window.start;
    const end = from + duration;
    return from >= 0 && end <= span && prefix[from] === prefix[end];
  }
  return {
    clearAt: (start, duration) => prefixFit(closed, start, duration) &&
      prefixFit(conflictPrefix, start, duration),
    blockedAt: (start, duration) => !prefixFit(closed, start, duration),
    peak,
  };
}

export function chokeClosureActive(state: State, chokeId: string, at: number) {
  return state.closures.some(item => item.choke === chokeId &&
    item.liftedAt === undefined && pointIn(item, at));
}

export function chokeCustodians(state: State, chokeId: string): string[] {
  return [...new Set(chokeReachesOf(state, chokeId).map(reach => reach.custodian))].sort();
}

function chokeReachesOf(state: State, chokeId: string) {
  return state.catalog.reaches.filter(reach => reach.choke === chokeId);
}

export function chokeSideCustodians(state: State, chokeId: string, direction: [string, string]) {
  // 某一方向的值守人：沿该方向通行的所有借用路段管理人。
  return [...new Set(chokeReachesOf(state, chokeId)
    .filter(reach => reach.from === direction[0] && reach.to === direction[1])
    .map(reach => reach.custodian))].sort();
}
