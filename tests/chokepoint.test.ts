import assert from 'node:assert/strict';
import test from 'node:test';
import { readCatalog } from '../src/domain/input.js';
import { Ledger } from '../src/service/ledger.js';
import type { Case } from '../src/domain/model.js';
import { plan } from '../src/routing/planner.js';
import { chokeCalendar } from '../src/routing/availability.js';
import { chokeView, chokeListView, occupancy } from '../src/service/views.js';
import { readiness } from '../src/routing/readiness.js';
import { catalog, command, expectCode, request } from './support.js';

const eastbound = (overrides: Record<string, unknown> = {}) => request({
  id: 'East', party: 2, mode: 'walk', purpose: 'survey',
  from: 'Gate', to: 'Gorge', earliest: 20, deadline: 90, milestones: [], ...overrides,
});
const westbound = (overrides: Record<string, unknown> = {}) => request({
  id: 'West', party: 2, mode: 'walk', purpose: 'survey',
  from: 'Gorge', to: 'Gate', earliest: 20, deadline: 120, milestones: [], ...overrides,
});

/** 两个方向分别配独立引导组，使两队可同时在现场（咽喉的对向互斥由本特性而非引导组保证）。 */
function splitGuides(clearance?: number) {
  const depot = catalog();
  return readCatalog({
    ...depot,
    chokepoints: depot.chokepoints.map(choke =>
      choke.id === 'StoneSluice' && clearance !== undefined ? { ...choke, clearance } : choke),
    escorts: [
      { ...depot.escorts[0], id: 'EastEscort', principals: ['GuideA'], reaches: ['GorgeIn'] },
      { ...depot.escorts[1], id: 'WestEscort', principals: ['GuideB'], reaches: ['GorgeOut'] },
    ],
  });
}

function hold(ledger: Ledger, draft: ReturnType<typeof eastbound>, actor = 'CrewA', at = 1) {
  return command(ledger, 'hold', actor, 'hold-' + draft.id, at,
    { request: draft, expiresIn: 40 }).response.result as Case;
}

function confirmAll(ledger: Ledger, held: Case, at = 2) {
  for (const [i, keeper] of held.requiredConfirmers.entries()) {
    command(ledger, 'confirm', keeper, 'confirm-' + held.request.id + '-' + i, at,
      { case: held.request.id, revision: held.revision });
  }
}

function issue(ledger: Ledger, held: Case, at = 3) {
  confirmAll(ledger, held, at);
  const record = command(ledger, 'issue', 'Dispatch', 'issue-' + held.request.id, at,
    { case: held.request.id, revision: held.revision }).response.result as Case;
  return { record, receipt: { case: held.request.id, revision: held.revision, digest: record.receipt!.digest } };
}

test('catalog registers the shared sluice throat and validates opposing, separately staffed reaches', () => {
  const depot = catalog();
  const choke = depot.chokepoints.find(item => item.id === 'StoneSluice')!;
  assert.deepEqual(choke.ends, ['Gate', 'Gorge']);
  assert.equal(choke.clearance, 3);
  const members = depot.reaches.filter(reach => reach.choke === 'StoneSluice');
  assert.deepEqual(members.map(reach => reach.id).sort(), ['GorgeIn', 'GorgeOut']);
  assert.notEqual(members[0].custodian, members[1].custodian);
  const noMembers = {
    ...depot,
    reaches: depot.reaches.filter(reach => reach.choke !== 'StoneSluice'),
  };
  expectCode(() => readCatalog(noMembers), 'invalid-choke');
  const sameCustodian = {
    ...depot,
    reaches: depot.reaches.map(reach =>
      reach.id === 'GorgeOut' ? { ...reach, custodian: 'KeeperA' } : reach),
  };
  expectCode(() => readCatalog(sameCustodian), 'invalid-choke');
  const detached = {
    ...depot,
    reaches: depot.reaches.map(reach =>
      reach.id === 'GorgeOut' ? { ...reach, from: 'Bank' } : reach),
  };
  expectCode(() => readCatalog(detached), 'invalid-choke');
  const dangling = {
    ...depot,
    reaches: depot.reaches.map(reach =>
      reach.id === 'Main' ? { ...reach, choke: 'Missing' } : reach),
  };
  expectCode(() => readCatalog(dangling), 'invalid-reference');
});

test('opposing teams get separate ledgers with space but the planner forbids meeting in the throat', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const east = hold(ledger, eastbound());
    assert.deepEqual(east.plan.legs.map(leg => [leg.reach, leg.start, leg.end]),
      [['GorgeIn', 20, 24]]);
    assert.deepEqual(east.requiredConfirmers, ['KeeperA']);
    const west = hold(ledger, westbound({ id: 'West' }), 'CrewB', 1);
    // 对向最早只能在东向退出（24）+ 清空 3 分钟后进入，即 27；通行 4 分钟。
    assert.deepEqual(west.plan.legs.map(leg => [leg.reach, leg.start, leg.end]),
      [['GorgeOut', 27, 31]]);
    assert.deepEqual(west.requiredConfirmers, ['KeeperB']);
    // 两支队伍的台账各自显示本路段仍有空位。
    const main = occupancy(ledger.snapshot(), 'KeeperA', 'GorgeIn', 18, 33);
    assert.equal(main.choke, 'StoneSluice');
    assert.deepEqual(main.bands.map(band => [band.start, band.end, band.remaining]),
      [[18, 20, 4], [20, 24, 2], [24, 33, 4]]);
    const board = chokeView(ledger.snapshot(), 'Dispatch', 'StoneSluice');
    assert.equal(board.currentDirection, null);
    assert.deepEqual(board.reservations.map(item => [item.case, item.direction.join('>')]),
      [['East', 'Gate>Gorge'], ['West', 'Gorge>Gate']]);
    // 咽喉日历直接验证：20 对向被占，27 才放行。
    const state = ledger.snapshot();
    const calendar = chokeCalendar(state, 'StoneSluice', ['Gorge', 'Gate'],
      { start: 18, end: 40 }, 1);
    assert.equal(calendar.clearAt(20, 4), false);
    assert.equal(calendar.clearAt(26, 4), false);
    assert.equal(calendar.clearAt(27, 4), true);
  } finally {
    ledger.close();
  }
});

test('same-direction teams may enter back-to-back up to reach capacity without a clearance gap', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const first = hold(ledger, eastbound({ id: 'One' }));
    const second = hold(ledger, eastbound({ id: 'Two', earliest: 21 }), 'CrewB', 1);
    assert.equal(second.plan.legs[0].start, 21);
    assert.equal(second.plan.legs[0].reach, 'GorgeIn');
    const third = hold(ledger, eastbound({ id: 'Three', earliest: 21, party: 1 }), 'CrewC', 1);
    // 容量 4：2+2 在 21 已占满，第三人须等首批 24 退出后进入。
    assert.equal(third.plan.legs[0].start, 24);
    assert.equal(first.plan.legs[0].reach, 'GorgeIn');
  } finally {
    ledger.close();
  }
});

test('a direction switch needs both end clearances and the clearance minutes; a late real exit holds the other side', () => {
  // 清空间隔 5 分钟：东向计划 20-24，对向计划最早 29（24+5）开始。
  const ledger = new Ledger(':memory:', splitGuides(5));
  try {
    const eastHeld = hold(ledger, eastbound());
    const westHeld = hold(ledger, westbound(), 'CrewB', 1);
    assert.deepEqual(westHeld.plan.legs.map(leg => [leg.reach, leg.start, leg.end]),
      [['GorgeOut', 29, 33]]);
    const east = issue(ledger, eastHeld);
    // 对向队伍先保持占位，等实际咽喉事实明确后再重排与签发。
    command(ledger, 'checkIn', 'GuideA', 'check-east', 20, east.receipt);
    command(ledger, 'enter', 'GuideA', 'enter-east', 20, { ...east.receipt, leg: 0 });
    let board = chokeView(ledger.snapshot(), 'Dispatch', 'StoneSluice');
    assert.deepEqual(board.currentDirection, ['Gate', 'Gorge']);
    assert.deepEqual(board.inside.map(item => item.case), ['East']);
    // 咽喉里还有人时，值守确认不被接受。
    expectCode(() => command(ledger, 'clearChoke', 'KeeperA', 'clear-a-busy', 27,
      { choke: 'StoneSluice' }), 'choke-occupied');
    // 东向实际退出晚于计划（计划 24，实际 26），清空门槛随之推到 31。
    command(ledger, 'leave', 'GuideA', 'leave-east', 26, { ...east.receipt, leg: 0 });
    board = chokeView(ledger.snapshot(), 'Dispatch', 'StoneSluice');
    assert.equal(board.lastExitAt, 26);
    assert.equal(board.earliestSwitchAt, 31);
    // 只有一端确认时，对向仍缺确认，且清空分钟未到，对向不得进入。
    command(ledger, 'clearChoke', 'KeeperA', 'clear-a', 26, { choke: 'StoneSluice' });
    board = chokeView(ledger.snapshot(), 'Dispatch', 'StoneSluice');
    assert.deepEqual(board.awaiting, ['KeeperB']);
    assert.equal(board.switchReady, false);
    command(ledger, 'clearChoke', 'KeeperB', 'clear-b', 26, { choke: 'StoneSluice' });
    board = chokeView(ledger.snapshot(), 'Dispatch', 'StoneSluice');
    assert.equal(board.switchReady, true);
    // 对向原预约 29 已因实际延误而无法按点进入，调度按最新咽喉事实重新排到 31。
    const rebooked = command(ledger, 'recover', 'Dispatch', 'recover-west', 28,
      { case: 'West', revision: 1, expiresIn: 30 }).response.result as Case;
    assert.equal(rebooked.plan.legs[0].start, 31);
    const west2 = issue(ledger, rebooked, 28);
    command(ledger, 'checkIn', 'GuideB', 'check-west', 31, west2.receipt);
    command(ledger, 'enter', 'GuideB', 'enter-west-ok', 31, { ...west2.receipt, leg: 0 });
    board = chokeView(ledger.snapshot(), 'Dispatch', 'StoneSluice');
    assert.deepEqual(board.currentDirection, ['Gorge', 'Gate']);
    assert.deepEqual(board.inside.map(item => item.case), ['West']);
    assert.deepEqual(board.clearances, []);
    command(ledger, 'leave', 'GuideB', 'leave-west', 35, { ...west2.receipt, leg: 0 });
    command(ledger, 'finish', 'GuideB', 'finish-west', 35, { ...west2.receipt, disposition: 'normal' });
    const eastCase = ledger.snapshot().cases.find(item => item.request.id === 'East')!;
    command(ledger, 'finish', 'GuideA', 'finish-east', 35, { ...east.receipt, disposition: 'normal' });
    assert.equal(eastCase.travel.crossings[0].leftAt, 26);
  } finally {
    ledger.close();
  }
});

test('cancelling a team that never entered does not release a team already inside the throat', () => {
  const ledger = new Ledger(':memory:', splitGuides());
  try {
    const eastHeld = hold(ledger, eastbound());
    const westHeld = hold(ledger, westbound(), 'CrewB', 1);
    const east = issue(ledger, eastHeld);
    void westHeld;
    command(ledger, 'checkIn', 'GuideA', 'check', 20, east.receipt);
    command(ledger, 'enter', 'GuideA', 'enter', 20, { ...east.receipt, leg: 0 });
    command(ledger, 'cancel', 'CrewB', 'cancel-west', 22,
      { case: 'West', revision: westHeld.revision, reason: '队伍解散' });
    const inside = occupancy(ledger.snapshot(), 'KeeperA', 'GorgeIn', 20, 28);
    assert.equal(inside.bands.some(band => band.present > 0), true);
    assert.equal(inside.bands[0].present, 2);
    // 已在咽喉内的队伍仍可正常退出交接。
    command(ledger, 'leave', 'GuideA', 'leave', 24, { ...east.receipt, leg: 0 });
    command(ledger, 'finish', 'GuideA', 'finish', 24, { ...east.receipt, disposition: 'normal' });
    const after = occupancy(ledger.snapshot(), 'KeeperA', 'GorgeIn', 24, 30);
    assert.equal(after.bands.every(band => band.present === 0), true);
  } finally {
    ledger.close();
  }
});

test('a throat suspension immediately blocks every borrowing reach while inside teams exit at a reachable end', () => {
  const ledger = new Ledger(':memory:', splitGuides());
  try {
    const eastHeld = hold(ledger, eastbound());
    const queuedHeld = hold(ledger, westbound({ id: 'Queued' }), 'CrewB', 1);
    const east = issue(ledger, eastHeld);
    const queued = issue(ledger, queuedHeld, 3);
    command(ledger, 'checkIn', 'GuideA', 'check', 20, east.receipt);
    command(ledger, 'enter', 'GuideA', 'enter', 20, { ...east.receipt, leg: 0 });
    const announced = command(ledger, 'announce', 'KeeperB', 'shut-throat', 22,
      { id: 'ThroatStop', choke: 'StoneSluice', start: 22, end: 40, reason: '石闸落架检修' });
    const impacts = (announced.response.result as { impacts: { case: string; inside: boolean; phase: string }[] }).impacts;
    // 已在咽喉内的 East 保留 active 但仍登记受影响，未出发的 Queued 被暂停。
    assert.deepEqual(impacts.map(item => [item.case, item.phase, item.inside]).sort(),
      [['East', 'active', true], ['Queued', 'suspended', false]]);
    const eastRecord = ledger.snapshot().cases.find(item => item.request.id === 'East')!;
    assert.equal(eastRecord.phase, 'active');
    // 两个方向的借用路段都被同一封闭影响；无关值守人看不到占用表。
    expectCode(() => occupancy(ledger.snapshot(), 'KeeperC', 'GorgeOut', 22, 30), 'actor-not-allowed');
    const eastView = occupancy(ledger.snapshot(), 'KeeperA', 'GorgeIn', 22, 30);
    assert.equal(eastView.closures[0].id, 'ThroatStop');
    const westView = occupancy(ledger.snapshot(), 'KeeperB', 'GorgeOut', 22, 30);
    assert.equal(westView.closures[0].id, 'ThroatStop');
    // 咽喉暂停期间不能提交换向确认。
    expectCode(() => command(ledger, 'clearChoke', 'KeeperA', 'clear-during-stop', 25,
      { choke: 'StoneSluice' }), 'choke-closed');
    // 已在里面的队伍仍按实际可达端退出。
    const left = command(ledger, 'leave', 'GuideA', 'leave-under-stop', 26,
      { ...east.receipt, leg: 0 }).response.result as Case;
    assert.equal(left.travel.crossings[0].disposition, 'closed-while-inside');
    // 解除封闭本身不恢复换向允许，必须重新两端确认。
    command(ledger, 'lift', 'KeeperA', 'lift-throat', 27, { id: 'ThroatStop' });
    let board = chokeView(ledger.snapshot(), 'Dispatch', 'StoneSluice');
    assert.deepEqual(board.clearances, []);
    assert.deepEqual([...board.awaiting].sort(), ['KeeperA', 'KeeperB']);
    // 值守确认可以在咽喉空出后随时登记，但换向的清空分钟门槛仍在进入时把关。
    command(ledger, 'clearChoke', 'KeeperA', 'clear-a2', 27, { choke: 'StoneSluice' });
    command(ledger, 'clearChoke', 'KeeperB', 'clear-b2', 27, { choke: 'StoneSluice' });
    board = chokeView(ledger.snapshot(), 'Dispatch', 'StoneSluice');
    assert.equal(board.switchReady, true);
    command(ledger, 'tick', 'Dispatch', 'to-29', 29, {});
    // 被暂停的预约需要重新排程，旧凭证保留可查。
    assert.equal(ledger.snapshot().cases.find(item => item.request.id === 'Queued')!.phase, 'suspended');
    const replanned = command(ledger, 'recover', 'Dispatch', 'recover-queued', 30,
      { case: 'Queued', revision: queued.record.revision, expiresIn: 20 }).response.result as Case;
    assert.equal(replanned.plan.legs[0].reach, 'GorgeOut');
  } finally {
    ledger.close();
  }
});

test('dispatcher and both ends read the same auditable throat facts, and readiness flags switch gaps', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const westHeld = hold(ledger, westbound(), 'CrewB', 1);
    issue(ledger, hold(ledger, eastbound()));
    const west = westHeld;
    const list = chokeListView(ledger.snapshot(), 'KeeperB');
    assert.deepEqual(list.chokepoints.map(item => item.id), ['StoneSluice']);
    expectCode(() => chokeListView(ledger.snapshot(), 'KeeperC'), 'actor-not-allowed');
    const board = chokeView(ledger.snapshot(), 'KeeperA', 'StoneSluice');
    assert.match(board.digest, /^[a-f\d]{64}$/);
    assert.equal(board.choke.reaches.length, 2);
    // 排程阶段已避开对向冲突：两个占位在复核表上都没有咽喉冲突项。
    const boardView = readiness(ledger.snapshot(), 'Dispatch', { start: 18, end: 40 }, false);
    for (const row of boardView.summary) {
      assert.equal(row.issues.some(issue => issue.type === 'chokepoint-conflict'), false);
    }
    // 无关支线（不引用咽喉）行为不变：Main 仍可独立排程。
    const detour = plan(ledger.snapshot(),
      { ...request({ id: 'Detour', from: 'Gate', to: 'Bank', earliest: 20, deadline: 60 }),
        owner: 'CrewA' }, 1);
    assert.deepEqual(detour.plan!.legs.map(leg => leg.reach), ['Main', 'StoneBank']);
    assert.equal(west.revision, 1);
  } finally {
    ledger.close();
  }
});

test('readiness flags the opposing reservation once the live direction and clearance diverge', () => {
  const ledger = new Ledger(':memory:', splitGuides(5));
  try {
    const eastHeld = hold(ledger, eastbound());
    const westHeld = hold(ledger, westbound(), 'CrewB', 1);
    const east = issue(ledger, eastHeld);
    command(ledger, 'checkIn', 'GuideA', 'check', 20, east.receipt);
    command(ledger, 'enter', 'GuideA', 'enter', 20, { ...east.receipt, leg: 0 });
    // 咽喉当前为东向，对向预约在复核表上出现换向缺口提示。
    let view = readiness(ledger.snapshot(), 'Dispatch', { start: 18, end: 45 }, false);
    const westRow = view.summary.find(item => item.id === 'West')!;
    assert.ok(westRow.issues.some(issue => issue.type === 'chokepoint-switch'));
    command(ledger, 'leave', 'GuideA', 'leave', 26, { ...east.receipt, leg: 0 });
    // 两端确认后，缺确认类提示消失；只要清空分钟未满足仍保留时间提示。
    command(ledger, 'clearChoke', 'KeeperA', 'ca', 26, { choke: 'StoneSluice' });
    command(ledger, 'clearChoke', 'KeeperB', 'cb', 26, { choke: 'StoneSluice' });
    view = readiness(ledger.snapshot(), 'Dispatch', { start: 18, end: 45 }, false);
    const row = view.summary.find(item => item.id === 'West')!;
    assert.equal(row.issues.some(issue => issue.type === 'chokepoint-switch'),
      westHeld.plan.legs[0].start < 31);
  } finally {
    ledger.close();
  }
});

test('the throat can reverse twice and re-admit the original direction under fresh clearances', () => {
  const ledger = new Ledger(':memory:', splitGuides(3));
  try {
    // 东向 A 队先进。
    const a = issue(ledger, hold(ledger, eastbound({ id: 'Alpha' })));
    command(ledger, 'checkIn', 'GuideA', 'ci-a', 20, a.receipt);
    command(ledger, 'enter', 'GuideA', 'en-a', 20, { ...a.receipt, leg: 0 });
    command(ledger, 'leave', 'GuideA', 'lv-a', 24, { ...a.receipt, leg: 0 });
    command(ledger, 'finish', 'GuideA', 'fn-a', 24, { ...a.receipt, disposition: 'normal' });
    command(ledger, 'clearChoke', 'KeeperA', 'ca1', 24, { choke: 'StoneSluice' });
    command(ledger, 'clearChoke', 'KeeperB', 'cb1', 24, { choke: 'StoneSluice' });
    // 第一次换向：西向 B 队（清空间隔 3，最早 27）。
    const bHeld = hold(ledger, westbound({ id: 'Bravo' }), 'CrewB', 25);
    assert.equal(bHeld.plan.legs[0].start, 27);
    const b = issue(ledger, bHeld, 25);
    command(ledger, 'checkIn', 'GuideB', 'ci-b', 27, b.receipt);
    command(ledger, 'enter', 'GuideB', 'en-b', 27, { ...b.receipt, leg: 0 });
    assert.deepEqual(chokeView(ledger.snapshot(), 'Dispatch', 'StoneSluice').currentDirection,
      ['Gorge', 'Gate']);
    command(ledger, 'leave', 'GuideB', 'lv-b', 31, { ...b.receipt, leg: 0 });
    command(ledger, 'finish', 'GuideB', 'fn-b', 31, { ...b.receipt, disposition: 'normal' });
    // 第二次换向回东向：必须重新两端确认，旧确认已随退出作废。
    const boardBefore = chokeView(ledger.snapshot(), 'Dispatch', 'StoneSluice');
    assert.deepEqual([...boardBefore.awaiting].sort(), ['KeeperA', 'KeeperB']);
    command(ledger, 'clearChoke', 'KeeperA', 'ca2', 31, { choke: 'StoneSluice' });
    command(ledger, 'clearChoke', 'KeeperB', 'cb2', 31, { choke: 'StoneSluice' });
    const cHeld = hold(ledger, eastbound({ id: 'Charlie', earliest: 31 }), 'CrewC', 32);
    assert.equal(cHeld.plan.legs[0].start, 34);
    const c = issue(ledger, cHeld, 32);
    command(ledger, 'checkIn', 'GuideA', 'ci-c', 34, c.receipt);
    command(ledger, 'enter', 'GuideA', 'en-c', 34, { ...c.receipt, leg: 0 });
    assert.deepEqual(chokeView(ledger.snapshot(), 'Dispatch', 'StoneSluice').currentDirection,
      ['Gate', 'Gorge']);
    command(ledger, 'leave', 'GuideA', 'lv-c', 38, { ...c.receipt, leg: 0 });
    command(ledger, 'finish', 'GuideA', 'fn-c', 38, { ...c.receipt, disposition: 'normal' });
  } finally {
    ledger.close();
  }
});

test('same-direction re-entry after the direction was established needs no clearance filings', () => {
  const ledger = new Ledger(':memory:', splitGuides(3));
  try {
    const first = issue(ledger, hold(ledger, eastbound({ id: 'One' })));
    command(ledger, 'checkIn', 'GuideA', 'ci1', 20, first.receipt);
    command(ledger, 'enter', 'GuideA', 'en1', 20, { ...first.receipt, leg: 0 });
    command(ledger, 'leave', 'GuideA', 'lv1', 24, { ...first.receipt, leg: 0 });
    command(ledger, 'finish', 'GuideA', 'fn1', 24, { ...first.receipt, disposition: 'normal' });
    // 同向再排：记录退出会清空旧换向确认，但同向后继不依赖这些确认。
    const secondHeld = hold(ledger, eastbound({ id: 'Two', earliest: 24 }), 'CrewC', 25);
    // 同向不受换向清空间隔；当前时钟为 25，最早下一分钟 26 即可进入。
    assert.equal(secondHeld.plan.legs[0].start, 26);
    const second = issue(ledger, secondHeld, 25);
    command(ledger, 'checkIn', 'GuideA', 'ci2', 26, second.receipt);
    // 关键断言：同向进入不要求任何换向清空确认，直接放行。
    command(ledger, 'enter', 'GuideA', 'en2', 26, { ...second.receipt, leg: 0 });
    const board = chokeView(ledger.snapshot(), 'Dispatch', 'StoneSluice');
    assert.deepEqual(board.currentDirection, ['Gate', 'Gorge']);
    assert.deepEqual(board.inside.map(item => item.case), ['Two']);
    command(ledger, 'leave', 'GuideA', 'lv2', 30, { ...second.receipt, leg: 0 });
    command(ledger, 'finish', 'GuideA', 'fn2', 30, { ...second.receipt, disposition: 'normal' });
  } finally {
    ledger.close();
  }
});

test('throat notifications are personal, case-free facility notices and stay in the inbox', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const east = issue(ledger, hold(ledger, eastbound()));
    command(ledger, 'checkIn', 'GuideA', 'check', 20, east.receipt);
    command(ledger, 'enter', 'GuideA', 'enter', 20, { ...east.receipt, leg: 0 });
    command(ledger, 'leave', 'GuideA', 'leave', 24, { ...east.receipt, leg: 0 });
    command(ledger, 'clearChoke', 'KeeperA', 'ca', 24, { choke: 'StoneSluice' });
    const notices = ledger.snapshot().outbox.filter(item =>
      item.kind.startsWith('choke-')).map(item => ({ kind: item.kind, recipient: item.recipient }));
    assert.ok(notices.some(item => item.kind === 'choke-direction-switched' && item.recipient === 'KeeperB'));
    assert.ok(notices.every(item => ['KeeperA', 'KeeperB'].includes(item.recipient)));
  } finally {
    ledger.close();
  }
});
