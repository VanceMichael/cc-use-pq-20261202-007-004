import {
  chokeMemberReaches, chokeState, closureReaches, findChoke, findReach, getClosure, live,
  ordinal, overlaps, principal, requireCondition,
} from '../domain/model.js';
import type { Case, Closure, Interval, State } from '../domain/model.js';
import { broadcast, include, sendNotice } from './journal.js';

function permittedReach(state: State, actor: string, reach: string) {
  const holder = findReach(state.catalog, reach).custodian;
  requireCondition(actor === holder || principal(state.catalog, actor).role === 'dispatcher',
    'actor-not-allowed', '只能封闭自己负责的路段，或由调度员处理', 403);
}

function permittedChoke(state: State, actor: string, chokeId: string) {
  const keepers = new Set(chokeMemberReaches(state.catalog, chokeId).map(reach => reach.custodian));
  requireCondition(keepers.has(actor) || principal(state.catalog, actor).role === 'dispatcher',
    'actor-not-allowed', '只能由借用该咽喉的路段值守人或调度员暂停咽喉', 403);
}

function intersects(record: Case, notice: Closure, state: State, now: number) {
  const affected = new Set(closureReaches(state.catalog, notice).map(reach => reach.id));
  return record.plan.legs.some((leg, i) => {
    if (!affected.has(leg.reach) || i < record.travel.cursor) return false;
    if (record.travel.inside?.leg === i) return notice.end > now;
    return overlaps(leg, notice);
  });
}

export function announce(state: State, actor: string, id: string, reach: string,
  window: Interval, reason: string, chokeId?: string) {
  if (chokeId) {
    findChoke(state.catalog, chokeId);
    permittedChoke(state, actor, chokeId);
  } else {
    permittedReach(state, actor, reach);
  }
  requireCondition(window.start >= state.lastAt, 'retroactive-closure', '封闭起点不能早于公告', 409);
  requireCondition(!state.closures.some(row => row.id === id),
    'duplicate-closure', '封闭编号已经使用', 409);
  const notice: Closure = {
    id, reach, choke: chokeId, ...window, reason, announcedAt: state.lastAt, by: actor,
  };
  state.closures.push(notice);
  if (chokeId) {
    // 咽喉暂停立即作废尚未完成的换向确认，封闭解除后须重新确认。
    chokeState(state, chokeId).clearances = [];
  }
  const impacts = [];
  for (const record of state.cases) {
    if (!(live.has(record.phase) || record.phase === 'suspended') || !intersects(record, notice, state, state.lastAt)) continue;
    if (record.phase !== 'active') record.phase = 'suspended';
    record.suspensions.push(id);
    record.suspensions.sort(ordinal);
    record.changedAt = state.lastAt;
    impacts.push({ case: record.request.id, phase: record.phase, inside: record.travel.inside !== undefined });
    include(state, actor, 'closure-affects-case', { closure: id, choke: chokeId ?? null }, record);
    broadcast(state, record, 'closure-announced', id + ' ' + reason);
  }
  const audience = chokeId ?
    [...new Set(closureReaches(state.catalog, notice).map(reach => reach.custodian))].sort(ordinal) : [];
  for (const keeper of audience) {
    sendNotice(state, keeper, 'choke-closure-announced', id + ' ' + reason);
  }
  include(state, actor, 'closure-announced', { notice, impacts });
  return { notice, impacts };
}

export function lift(state: State, actor: string, id: string) {
  const notice = getClosure(state, id);
  if (notice.choke) permittedChoke(state, actor, notice.choke);
  else permittedReach(state, actor, notice.reach);
  requireCondition(notice.liftedAt === undefined, 'closure-lifted', '该通知已解除', 409);
  notice.liftedAt = state.lastAt;
  notice.liftedBy = actor;
  if (notice.choke) {
    // 封闭解除与换向允许分别记录：解除本身不恢复换向确认。
    chokeState(state, notice.choke).clearances = [];
    const keepers = [...new Set(closureReaches(state.catalog, notice).map(reach => reach.custodian))].sort(ordinal);
    for (const keeper of keepers) {
      sendNotice(state, keeper, 'choke-closure-lifted',
        id + ' 已解除，咽喉换向仍需两端重新确认清空');
    }
  }
  const impacted = [];
  for (const record of state.cases) {
    if (!record.suspensions.includes(id)) continue;
    record.suspensions = record.suspensions.filter(value => value !== id);
    record.changedAt = state.lastAt;
    impacted.push(record.request.id);
    broadcast(state, record, 'closure-lifted', id + ' 已解除，尚未开始的旧许可须重新排程');
    include(state, actor, 'closure-affect-lifted', { closure: id, choke: notice.choke ?? null }, record);
  }
  include(state, actor, 'closure-lifted', { closure: id, impacted, choke: notice.choke ?? null });
  return { notice, impacted };
}
