import {
  DomainError, maximumParty, maximumPlanMinutes, maximumTime, ordinal, requireCondition,
} from './model.js';
import type { Catalog, Chokepoint, Escort, Interval, Post, Principal, Purpose, Reach, Request, Role, TravelMode } from './model.js';

export function obj(value: unknown, label: string): Record<string, unknown> {
  requireCondition(value && typeof value === 'object' && !Array.isArray(value),
    'invalid-shape', label + ' 应为对象', 400);
  return value as Record<string, unknown>;
}

export function fields(data: Record<string, unknown>, allowed: string[], label: string) {
  const extra = Object.keys(data).find(key => !allowed.includes(key));
  requireCondition(extra === undefined, 'unknown-field', label + ' 含未知字段 ' + extra, 400);
}

export function string(value: unknown, label: string, minimum = 1, maximum = 200): string {
  requireCondition(typeof value === 'string', 'invalid-text', label + ' 应为文本', 400);
  const result = value.trim();
  requireCondition(result.length >= minimum && result.length <= maximum,
    'invalid-text', label + ' 长度超出范围', 400);
  return result;
}

export function id(value: unknown, label: string): string {
  const result = string(value, label, 1, 64);
  requireCondition(/^[A-Za-z][A-Za-z0-9_-]*$/.test(result),
    'invalid-id', label + ' 标识格式错误', 400);
  return result;
}

export function int(value: unknown, label: string, minimum = 0, maximum = maximumTime): number {
  requireCondition(typeof value === 'number' && Number.isSafeInteger(value) &&
    value >= minimum && value <= maximum, 'invalid-number', label + ' 超出整数范围', 400);
  return value;
}

export function bool(value: unknown, label: string): boolean {
  requireCondition(typeof value === 'boolean', 'invalid-boolean', label + ' 应为布尔值', 400);
  return value;
}

export function choose<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  requireCondition(typeof value === 'string' && (allowed as readonly string[]).includes(value),
    'invalid-enum', label + ' 不在允许的选项中', 400);
  return value as T;
}

export function array<T>(
  value: unknown, label: string, min: number, max: number,
  reader: (entry: unknown, path: string) => T,
): T[] {
  requireCondition(Array.isArray(value) && value.length >= min && value.length <= max,
    'invalid-array', label + ' 数量超出范围', 400);
  return value.map((item, index) => reader(item, label + '[' + index + ']'));
}

export function unique<T>(items: T[], key: (entry: T) => string, label: string, sort = true): T[] {
  const keys = new Set<string>();
  for (const item of items) {
    const value = key(item);
    requireCondition(!keys.has(value), 'duplicate-item', label + ' 重复 ' + value, 400);
    keys.add(value);
  }
  return sort ? items.sort((a, b) => ordinal(key(a), key(b))) : items;
}

export function interval(start: unknown, end: unknown, path: string): Interval {
  const first = int(start, path + '.start');
  return { start: first, end: int(end, path + '.end', first + 1) };
}

function intervals(value: unknown, path: string): Interval[] {
  const result = array(value, path, 1, 64, (input, label) => {
    const data = obj(input, label);
    fields(data, ['start', 'end'], label);
    return interval(data.start, data.end, label);
  }).sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < result.length; i++) {
    requireCondition(result[i].start >= result[i - 1].end,
      'overlapping-interval', path + ' 的区间不能相交', 400);
  }
  return result;
}

const modes: TravelMode[] = ['walk', 'assisted'];
const purposes: Purpose[] = ['survey', 'inspection'];
const roles: Role[] = ['dispatcher', 'custodian', 'escort', 'crew'];

function post(input: unknown, path: string): Post {
  const data = obj(input, path);
  fields(data, ['id', 'label', 'allowWait'], path);
  return {
    id: id(data.id, path + '.id'),
    label: string(data.label, path + '.label', 1, 80),
    allowWait: bool(data.allowWait, path + '.allowWait'),
  };
}

function reach(input: unknown, path: string): Reach {
  const data = obj(input, path);
  fields(data, ['id', 'from', 'to', 'custodian', 'duration', 'capacity', 'assisted', 'purposes', 'openings', 'choke'], path);
  const from = id(data.from, path + '.from');
  const to = id(data.to, path + '.to');
  requireCondition(from !== to, 'invalid-edge', path + ' 不得从同一站点出发并到达', 400);
  return {
    id: id(data.id, path + '.id'),
    from, to,
    custodian: id(data.custodian, path + '.custodian'),
    duration: int(data.duration, path + '.duration', 1, 120),
    capacity: int(data.capacity, path + '.capacity', 1, maximumParty),
    assisted: bool(data.assisted, path + '.assisted'),
    purposes: unique(array(data.purposes, path + '.purposes', 1, 2,
      (v, p) => choose(v, purposes, p)), v => v, path + '.purposes'),
    openings: intervals(data.openings, path + '.openings'),
    choke: data.choke === undefined ? undefined : id(data.choke, path + '.choke'),
  };
}

function chokepoint(input: unknown, path: string): Chokepoint {
  const data = obj(input, path);
  fields(data, ['id', 'label', 'ends', 'clearance'], path);
  const ends = array(data.ends, path + '.ends', 2, 2, (value, label) => id(value, label), );
  requireCondition(ends[0] !== ends[1], 'invalid-choke', path + ' 的两端必须是不同站点', 400);
  return {
    id: id(data.id, path + '.id'),
    label: string(data.label, path + '.label', 1, 80),
    ends: [ends[0], ends[1]] as [string, string],
    clearance: int(data.clearance, path + '.clearance', 1, 60),
  };
}

function escort(input: unknown, path: string): Escort {
  const data = obj(input, path);
  fields(data, ['id', 'principals', 'reaches', 'modes', 'availability', 'maximumParty'], path);
  return {
    id: id(data.id, path + '.id'),
    principals: unique(array(data.principals, path + '.principals', 1, 10, id), v => v, path + '.principals'),
    reaches: unique(array(data.reaches, path + '.reaches', 1, 200, id), v => v, path + '.reaches'),
    modes: unique(array(data.modes, path + '.modes', 1, 2, (v, p) => choose(v, modes, p)), v => v, path + '.modes'),
    availability: intervals(data.availability, path + '.availability'),
    maximumParty: int(data.maximumParty, path + '.maximumParty', 1, maximumParty),
  };
}

function principalInput(input: unknown, path: string): Principal {
  const data = obj(input, path);
  fields(data, ['id', 'role'], path);
  return { id: id(data.id, path + '.id'), role: choose(data.role, roles, path + '.role') };
}

export function readCatalog(input: unknown): Catalog {
  const data = obj(input, 'catalog');
  fields(data, ['id', 'posts', 'reaches', 'chokepoints', 'escorts', 'principals'], 'catalog');
  const posts = unique(array(data.posts, 'posts', 2, 90, post), v => v.id, 'posts');
  const chokepoints = unique(array(data.chokepoints ?? [], 'chokepoints', 0, 20, chokepoint),
    v => v.id, 'chokepoints');
  const reaches = unique(array(data.reaches, 'reaches', 1, 200, reach), v => v.id, 'reaches');
  const escorts = unique(array(data.escorts, 'escorts', 1, 30, escort), v => v.id, 'escorts');
  const principals = unique(array(data.principals, 'principals', 3, 150, principalInput), v => v.id, 'principals');
  const names = new Set(posts.map(item => item.id));
  const edgeIds = new Set(reaches.map(item => item.id));
  const roleById = new Map(principals.map(item => [item.id, item.role]));
  const chokeById = new Map(chokepoints.map(item => [item.id, item]));
  for (const choke of chokepoints) {
    requireCondition(choke.ends.every(end => names.has(end)),
      'invalid-reference', choke.id + ' 的端点未登记', 400);
    const members = reaches.filter(segment => segment.choke === choke.id);
    requireCondition(members.length >= 2,
      'invalid-choke', choke.id + ' 至少需要两条借用咽喉的有向路段', 400);
    for (const segment of members) {
      const aligned = choke.ends.includes(segment.from) && choke.ends.includes(segment.to) &&
        segment.from !== segment.to;
      requireCondition(aligned,
        'invalid-choke', segment.id + ' 借用咽喉时必须从咽喉的一端通行到另一端', 400);
    }
    const directions = new Set(members.map(segment => segment.from + '>' + segment.to));
    requireCondition(directions.size >= 2,
      'invalid-choke', choke.id + ' 必须同时登记两个方向的借用路段', 400);
    for (const segment of members) {
      const opposing = members.find(other => other.id !== segment.id &&
        other.from === segment.to && other.to === segment.from);
      requireCondition(opposing && opposing.custodian !== segment.custodian,
        'invalid-choke', choke.id + ' 的对向路段须由不同值守人负责', 400);
    }
  }
  for (const segment of reaches) {
    requireCondition(names.has(segment.from) && names.has(segment.to),
      'invalid-reference', segment.id + ' 的端点未登记', 400);
    requireCondition(roleById.get(segment.custodian) === 'custodian',
      'invalid-reference', segment.id + ' 的管理人未登记', 400);
    if (segment.choke !== undefined) {
      requireCondition(chokeById.has(segment.choke),
        'invalid-reference', segment.id + ' 借用了未登记的咽喉设施', 400);
    }
  }
  for (const crew of escorts) {
    requireCondition(crew.reaches.every(edge => edgeIds.has(edge)),
      'invalid-reference', crew.id + ' 有未登记的通行资质', 400);
    requireCondition(crew.principals.every(actor => roleById.get(actor) === 'escort'),
      'invalid-reference', crew.id + ' 有未登记的引导人员', 400);
  }
  requireCondition(principals.some(person => person.role === 'dispatcher') &&
    principals.some(person => person.role === 'crew'), 'invalid-reference', '缺少调度员或申请人员', 400);
  return { id: id(data.id, 'catalog.id'), posts, reaches, chokepoints, escorts, principals };
}

export function readRequest(input: unknown, catalog: Catalog, owner: string): Request {
  const data = obj(input, 'request');
  fields(data, ['id', 'party', 'mode', 'purpose', 'from', 'to', 'earliest', 'deadline', 'milestones'], 'request');
  const earliest = int(data.earliest, 'earliest');
  const deadline = int(data.deadline, 'deadline', earliest + 1,
    Math.min(earliest + maximumPlanMinutes, maximumTime));
  const from = id(data.from, 'from');
  const to = id(data.to, 'to');
  const milestones = unique(array(data.milestones ?? [], 'milestones', 0, 8, id),
    v => v, 'milestones', false);
  const names = new Set(catalog.posts.map(item => item.id));
  requireCondition(names.has(from) && names.has(to) && milestones.every(item => names.has(item)),
    'invalid-reference', '踏勘起点、终点和经停点必须已登记', 400);
  requireCondition(from !== to && !milestones.includes(from) && !milestones.includes(to),
    'invalid-route', '起终点不可重复，也不能作为经停点', 400);
  return {
    id: id(data.id, 'request.id'), owner, from, to, earliest, deadline, milestones,
    party: int(data.party, 'party', 1, maximumParty),
    mode: choose(data.mode, modes, 'mode'),
    purpose: choose(data.purpose, purposes, 'purpose'),
  };
}

export function readJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new DomainError('invalid-json', '材料不是有效的 JSON', 400);
  }
}

export function page(value: unknown, label: string, max: number, fallback: number) {
  if (value === undefined || value === null) return fallback;
  requireCondition(typeof value === 'string' && /^\d{1,12}$/.test(value),
    'invalid-query', label + ' 应为整数', 400);
  return int(Number(value), label, 0, max);
}
