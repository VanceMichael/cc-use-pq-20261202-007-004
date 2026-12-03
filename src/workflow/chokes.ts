import {
  chokeState, findChoke, findReach, oppositeDirection,
  principal, requireCondition, sameDirection,
} from '../domain/model.js';
import type { Case, ChokeClearance, Interval, Reach, State } from '../domain/model.js';
import { chokeClosureActive, chokeSideCustodians } from '../routing/availability.js';
import { include, sendNotice } from './journal.js';

function sideKeepers(state: State, chokeId: string, direction: [string, string]) {
  return chokeSideCustodians(state, chokeId, direction);
}

function occupied(state: State, chokeId: string) {
  return state.cases.some(record => {
    if (record.travel.inside === undefined) return false;
    return findReach(state.catalog, record.plan.legs[record.travel.inside.leg].reach).choke === chokeId;
  });
}

/**
 * 一端值守人确认本侧已经清空、允许对向接手。
 * 咽喉暂停期间、仍有队伍在咽喉内时不得确认；封闭解除不会自动恢复确认。
 */
export function clearChoke(state: State, actor: string, chokeId: string) {
  findChoke(state.catalog, chokeId);
  requireCondition(principal(state.catalog, actor).role === 'custodian',
    'actor-not-allowed', '只有咽喉两端的值守人能确认清空', 403);
  const current = chokeState(state, chokeId);
  requireCondition(current.direction !== undefined, 'choke-idle',
    '咽喉尚未开始任一方向通行，无需换向确认', 409);
  const target: [string, string] = [current.direction[1], current.direction[0]];
  const allowed = new Set([
    ...sideKeepers(state, chokeId, current.direction),
    ...sideKeepers(state, chokeId, target),
  ]);
  requireCondition(allowed.has(actor), 'actor-not-allowed',
    '只有该咽喉两端的值守人能确认清空', 403);
  requireCondition(!chokeClosureActive(state, chokeId, state.lastAt),
    'choke-closed', '咽喉暂停期间不能确认换向，须先解除封闭', 409);
  requireCondition(!occupied(state, chokeId), 'choke-occupied',
    '仍有队伍在咽喉内，不能确认清空', 409);
  const existing = current.clearances.find(item => item.by === actor);
  if (existing) {
    existing.at = state.lastAt;
  } else {
    current.clearances.push({ direction: target, by: actor, at: state.lastAt });
  }
  include(state, actor, 'choke-clearance-filed', {
    choke: chokeId, target, awaiting: switchAwaiting(state, chokeId),
  });
  if (switchReady(state, chokeId)) {
    for (const keeper of allowed) {
      sendNotice(state, keeper, 'choke-clearance-complete',
        chokeId + ' 两端均已确认清空，最早可在清空时间后换为 ' + target[0] + '→' + target[1]);
    }
    include(state, 'system', 'choke-clearance-complete', { choke: chokeId, target });
  }
  return chokeBoard(state, actor, chokeId);
}

/** 换向尚缺哪些值守确认。 */
export function switchAwaiting(state: State, chokeId: string): string[] {
  const current = chokeState(state, chokeId);
  if (!current.direction) return [];
  const target: [string, string] = [current.direction[1], current.direction[0]];
  const required = [
    ...sideKeepers(state, chokeId, current.direction),
    ...sideKeepers(state, chokeId, target),
  ];
  const filed = new Set(current.clearances.map(item => item.by));
  return required.filter(keeper => !filed.has(keeper));
}

/** 两端确认是否齐备（不代表已满足清空分钟，进入时再核对时间）。 */
export function switchReady(state: State, chokeId: string) {
  return switchAwaiting(state, chokeId).length === 0;
}

export function earliestSwitchAt(state: State, chokeId: string): number | null {
  const current = chokeState(state, chokeId);
  if (current.lastExitAt === undefined) return null;
  const choke = findChoke(state.catalog, chokeId);
  return current.lastExitAt + choke.clearance;
}

/** 进入借用咽喉的路段前的现场校验。 */
export function assertChokeEntry(state: State, reach: Reach, at: number) {
  const chokeId = reach.choke;
  if (!chokeId) return;
  findChoke(state.catalog, chokeId);
  const incoming: [string, string] = [reach.from, reach.to];
  const current = chokeState(state, chokeId);
  if (current.direction === undefined) return;
  if (sameDirection(current.direction, incoming)) {
    // 同一方向可连续进入，仍受各路段自身开放与容量约束。
    return;
  }
  requireCondition(oppositeDirection(current.direction, incoming),
    'invalid-choke', '该路段不属于咽喉登记的通行方向', 400);
  requireCondition(!chokeClosureActive(state, chokeId, at),
    'choke-closed', '咽喉暂停期间不能进入', 409);
  const awaiting = switchAwaiting(state, chokeId);
  requireCondition(!awaiting.length, 'choke-pending-clearance',
    '对向换向尚缺值守清空确认：' + awaiting.join('、'), 409);
  const earliest = earliestSwitchAt(state, chokeId);
  requireCondition(earliest !== null && at >= earliest, 'choke-clearing',
    '咽喉仍处于换向清空时间，最早可进入分钟 ' + earliest, 409);
}

/** 登记一次咽喉方向的实际接手。 */
export function commitChokeSwitch(state: State, actor: string, record: Case, reach: Reach, at: number) {
  const chokeId = reach.choke;
  if (!chokeId) return;
  const current = chokeState(state, chokeId);
  const incoming: [string, string] = [reach.from, reach.to];
  if (current.direction && sameDirection(current.direction, incoming)) return;
  current.direction = incoming;
  current.clearances = [];
  include(state, actor, 'choke-direction-switched', {
    choke: chokeId, direction: incoming, case: record.request.id, at,
  });
  for (const keeper of new Set([
    ...sideKeepers(state, chokeId, incoming),
    ...sideKeepers(state, chokeId, [incoming[1], incoming[0]]),
  ])) {
    sendNotice(state, keeper, 'choke-direction-switched',
      chokeId + ' 当前方向 ' + incoming[0] + '→' + incoming[1]);
  }
}

/** 队伍退出借用路段时刷新咽喉清空计时；取消未进场队伍不会调用到这里。 */
export function recordChokeExit(state: State, record: Case, legIndex: number, at: number) {
  const reach = findReach(state.catalog, record.plan.legs[legIndex].reach);
  if (!reach.choke) return;
  const current = chokeState(state, reach.choke);
  current.lastExitAt = at;
  // 退出后任何既有确认都必须针对最近一次占用重新给出。
  current.clearances = [];
  include(state, 'system', 'choke-exit-recorded', {
    choke: reach.choke, case: record.request.id, at,
    earliestSwitchAt: at + state.catalog.chokepoints.find(item => item.id === reach.choke)!.clearance,
  });
}

export interface ChokeReservation {
  case: string;
  direction: [string, string];
  legs: Array<Interval & { reach: string }>;
  phase: Case['phase'];
}

export function chokeReservations(state: State, chokeId: string): ChokeReservation[] {
  const rows: ChokeReservation[] = [];
  for (const record of state.cases) {
    const chokeLegs = record.plan.legs
      .map((leg, index) => ({ leg, index }))
      .filter(item => findReach(state.catalog, item.leg.reach).choke === chokeId);
    if (!chokeLegs.length) continue;
    const insideIndex = record.travel.inside?.leg;
    const insideItem = insideIndex !== undefined &&
      findReach(state.catalog, record.plan.legs[insideIndex].reach).choke === chokeId
      ? chokeLegs.find(item => item.index === insideIndex) : undefined;
    if (insideItem) {
      const edge = findReach(state.catalog, insideItem.leg.reach);
      rows.push({
        case: record.request.id,
        direction: [edge.from, edge.to],
        legs: [{
          reach: edge.id, start: record.travel.inside!.at,
          end: Math.max(state.lastAt + 1, record.travel.inside!.at + edge.duration),
        }],
        phase: record.phase,
      });
      continue;
    }
    const pending = chokeLegs.filter(item => item.index >= record.travel.cursor);
    if (!pending.length) continue;
    const firstEdge = findReach(state.catalog, pending[0].leg.reach);
    rows.push({
      case: record.request.id,
      direction: [firstEdge.from, firstEdge.to],
      legs: pending.map(item => ({
        reach: item.leg.reach, start: item.leg.start, end: item.leg.end,
      })),
      phase: record.phase,
    });
  }
  return rows;
}

export function chokeBoard(state: State, actor: string, chokeId: string) {
  const choke = findChoke(state.catalog, chokeId);
  const current = chokeState(state, chokeId);
  const inside = state.cases
    .filter(record => record.travel.inside !== undefined &&
      findReach(state.catalog, record.plan.legs[record.travel.inside.leg].reach).choke === chokeId)
    .map(record => ({
      case: record.request.id,
      direction: (() => {
        const leg = record.plan.legs[record.travel.inside!.leg];
        return [leg.from, leg.to] as [string, string];
      })(),
      enteredAt: record.travel.inside!.at,
      people: record.request.party,
    }));
  const target = current.direction ? [current.direction[1], current.direction[0]] as [string, string] : null;
  const clearance: ChokeClearance[] = current.clearances.map(item => ({ ...item }));
  return {
    version: state.version,
    at: state.lastAt,
    choke: {
      id: choke.id,
      label: choke.label,
      ends: choke.ends,
      clearanceMinutes: choke.clearance,
      reaches: state.catalog.reaches.filter(reach => reach.choke === chokeId)
        .map(reach => ({ id: reach.id, from: reach.from, to: reach.to, custodian: reach.custodian })),
    },
    currentDirection: current.direction ?? null,
    inside,
    lastExitAt: current.lastExitAt ?? null,
    earliestSwitchAt: earliestSwitchAt(state, chokeId),
    nextDirection: target,
    clearances: clearance,
    awaiting: switchAwaiting(state, chokeId),
    switchReady: target ? switchReady(state, chokeId) : false,
    closed: state.closures.some(item => item.choke === chokeId && item.liftedAt === undefined)
      ? state.closures.filter(item => item.choke === chokeId && item.liftedAt === undefined)
        .map(({ id, start, end, reason }) => ({ id, start, end, reason }))
      : [],
    reservations: chokeReservations(state, chokeId),
    queriedBy: actor,
  };
}
