'use strict';

const { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { parseArgs } = require('node:util');
const { readSource, inventory } = require('./inventory.cjs');

const LEDGER_FILE = 'ledger.json';
const LEDGER_FORMAT = 'synthetic-maintenance-ledger';
const READ_ONLY_ACTIONS = new Set(['inspect', 'read-status', 'diagnose']);
const FORBIDDEN_DEVICE_FIELDS = ['address', 'endpoint', 'host', 'ip', 'port', 'serial', 'serial_port', 'url'];
const TERMINAL_STATES = new Set(['restored', 'withdrawn', 'closed']);

class Denied extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

class Invalid extends Error {}

function ensureFinite(value, name) {
  if (!Number.isFinite(value)) throw new Invalid(`${name} 需要相对分钟数值`);
}

function isReadOnly(action) {
  return READ_ONLY_ACTIONS.has(action);
}

function effectOf(action) {
  return isReadOnly(action) ? 'read-only' : 'state-modify';
}

function factTime(fact) {
  const time = fact.at ?? fact.completed_at;
  return Number.isFinite(time) ? time : null;
}

function assertSynthetic(device) {
  for (const field of FORBIDDEN_DEVICE_FIELDS) {
    if (Object.hasOwn(device, field)) {
      throw new Invalid(`设备 ${device.id} 含实机寻址字段 ${field}，本工具不连接真实设备`);
    }
  }
}

function loadRecords(directory) {
  const packages = readSource(join(directory, 'packages.json'));
  const windows = readSource(join(directory, 'windows.json'));
  const states = readSource(join(directory, 'states.json'));

  const packagesById = new Map();
  for (const pkg of packages) {
    if (typeof pkg.issuer !== 'string' || !pkg.issuer) throw new Invalid(`维护包 ${pkg.id} 缺少发行方`);
    if (typeof pkg.device_class !== 'string' || !pkg.device_class) throw new Invalid(`维护包 ${pkg.id} 缺少设备类别`);
    if (!Array.isArray(pkg.declares) || !pkg.declares.every((action) => typeof action === 'string')) {
      throw new Invalid(`维护包 ${pkg.id} 的声明动作无效`);
    }
    packagesById.set(pkg.id, pkg);
  }

  const devices = new Map();
  const facts = [];
  for (const record of states) {
    if (typeof record.device === 'string') {
      if (!Number.isFinite(factTime(record))) throw new Invalid(`状态事实 ${record.id} 缺少实际发生时间`);
      facts.push(record);
      continue;
    }
    if (typeof record.zone !== 'string' || typeof record.kind !== 'string' || typeof record.revision !== 'string') {
      throw new Invalid(`设备记录 ${record.id} 缺少区域、类别或状态代次`);
    }
    assertSynthetic(record);
    devices.set(record.id, record);
  }

  const maintenance = new Map();
  const urgencies = [];
  for (const record of windows) {
    if (Array.isArray(record.window)) {
      if (record.window.length !== 2 || !record.window.every(Number.isFinite) || !(record.window[0] < record.window[1])) {
        throw new Invalid(`工单 ${record.id} 的窗口无效`);
      }
      if (!Array.isArray(record.zones) || !record.zones.every((zone) => typeof zone === 'string')) {
        throw new Invalid(`工单 ${record.id} 的区域无效`);
      }
      if (!Array.isArray(record.allow) || !record.allow.every((action) => typeof action === 'string')) {
        throw new Invalid(`工单 ${record.id} 的批准动作无效`);
      }
      if (!packagesById.has(record.package)) throw new Invalid(`工单 ${record.id} 引用了未登记的维护包`);
      for (const zone of record.zones) {
        if (![...devices.values()].some((device) => device.zone === zone)) {
          throw new Invalid(`工单 ${record.id} 的区域 ${zone} 没有登记设备`);
        }
      }
      maintenance.set(record.id, record);
      continue;
    }
    if (record.mode === 'production-priority') {
      if (typeof record.zone !== 'string' || !Number.isFinite(record.at)) {
        throw new Invalid(`紧急记录 ${record.id} 无效`);
      }
      urgencies.push(record);
      continue;
    }
    throw new Invalid(`工单记录 ${record.id} 既没有窗口也没有紧急模式`);
  }
  urgencies.sort((left, right) => left.at - right.at);
  for (const job of maintenance.values()) {
    if (urgencies.some((urgency) => urgency.id === job.id)) throw new Invalid(`工单 ${job.id} 与紧急记录重号`);
  }

  return { packages: packagesById, maintenance, urgencies, devices, facts };
}

function getJob(records, jobId) {
  const job = records.maintenance.get(jobId);
  if (job) return job;
  if (records.urgencies.some((urgency) => urgency.id === jobId)) {
    throw new Denied('not-a-maintenance-job', `${jobId} 是紧急生产记录，不是维修工单`);
  }
  throw new Invalid(`没有登记维修工单 ${jobId}`);
}

function getDevice(records, deviceId) {
  const device = records.devices.get(deviceId);
  if (!device) throw new Invalid(`没有登记设备 ${deviceId}`);
  return device;
}

function windowOpen(job, at) {
  return at >= job.window[0] && at < job.window[1];
}

function activeUrgency(records, zone, at) {
  return records.urgencies.find((urgency) => urgency.zone === zone && at >= urgency.at) ?? null;
}

function checkAccess(records, { job: jobId, target, action, at }) {
  const job = getJob(records, jobId);
  ensureFinite(at, '--at');
  const device = getDevice(records, target);
  assertSynthetic(device);
  if (!job.zones.includes(device.zone)) {
    throw new Denied('zone', `设备 ${target} 位于 ${device.zone}，不在工单 ${jobId} 的区域 ${job.zones.join('、')}`);
  }
  const pkg = records.packages.get(job.package);
  if (!pkg) throw new Invalid(`工单 ${jobId} 引用了未登记的维护包 ${job.package}`);
  if (pkg.device_class !== device.kind) {
    throw new Denied('device-class', `维护包 ${pkg.id} 面向 ${pkg.device_class}，设备 ${target} 是 ${device.kind}`);
  }
  if (!Array.isArray(pkg.declares) || !pkg.declares.includes(action)) {
    throw new Denied('undeclared', `维护包 ${pkg.id} 未声明动作 ${action}`);
  }
  const effect = effectOf(action);
  if (!job.allow.includes(action)) {
    const readOnlyOnly = job.allow.length > 0 && job.allow.every((granted) => isReadOnly(granted));
    throw new Denied(
      effect === 'state-modify' && readOnlyOnly ? 'read-only-only' : 'not-granted',
      effect === 'state-modify' && readOnlyOnly
        ? `工单 ${jobId} 只批准只读诊断，不能把权限扩展到状态修改 ${action}`
        : `工单 ${jobId} 未批准动作 ${action}`,
    );
  }
  if (!windowOpen(job, at)) {
    throw new Denied('window', `时间 ${at} 不在工单 ${jobId} 的有效窗口 [${job.window[0]}, ${job.window[1]})`);
  }
  const urgency = activeUrgency(records, device.zone, at);
  if (urgency && effect === 'state-modify' && job.window[0] < urgency.at) {
    throw new Denied('production-priority', `区域 ${device.zone} 自 ${urgency.at} 起紧急生产优先，工单 ${jobId} 不能在原范围内开始新的状态修改；重新开工需要新工单范围核准`);
  }
  return { job, pkg, device, effect };
}

function checkReadCapability(records, job, at) {
  ensureFinite(at, '--at');
  if (!windowOpen(job, at)) {
    throw new Denied('window', `时间 ${at} 不在工单 ${job.id} 的有效窗口 [${job.window[0]}, ${job.window[1]})`);
  }
  const pkg = records.packages.get(job.package);
  const readActions = job.allow.filter((action) => isReadOnly(action) && pkg.declares.includes(action));
  if (readActions.length === 0) {
    throw new Denied('no-read', `工单 ${job.id} 没有可用维护包声明的只读诊断动作，不能复核`);
  }
  return readActions;
}

function emptyTargets(records) {
  const targets = {};
  for (const device of records.devices.values()) {
    targets[device.id] = {
      revision: device.revision,
      base_revision: device.revision,
      high_water: null,
      owner_job: null,
      owner_change: null,
      owner_fact: null,
      simulated: true,
    };
  }
  return targets;
}

function createLedger(records) {
  return {
    format: LEDGER_FORMAT,
    simulated_effects: true,
    connected: false,
    sequence: 0,
    targets: emptyTargets(records),
    changes: {},
    attempts: [],
  };
}

function ledgerFile(stateDirectory) {
  return join(stateDirectory, LEDGER_FILE);
}

function loadLedger(stateDirectory, records) {
  const path = ledgerFile(stateDirectory);
  if (!existsSync(path)) {
    const ledger = createLedger(records);
    for (const device of records.devices.values()) {
      if (!ledger.targets[device.id]) ledger.targets[device.id] = emptyTargets(records)[device.id];
    }
    return ledger;
  }
  let ledger;
  try {
    ledger = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Invalid(`${path} 不是可读的模拟账本`);
  }
  if (ledger?.format !== LEDGER_FORMAT) throw new Invalid(`${path} 不是本工具的模拟账本`);
  if (ledger.simulated_effects !== true || ledger.connected !== false) {
    throw new Invalid(`${path} 记录了非模拟执行，拒绝继续`);
  }
  if (!ledger.targets || typeof ledger.targets !== 'object' || !ledger.changes || typeof ledger.changes !== 'object') {
    throw new Invalid(`${path} 的账本结构无效`);
  }
  for (const device of records.devices.values()) {
    if (!ledger.targets[device.id]) {
      ledger.targets[device.id] = {
        revision: device.revision,
        base_revision: device.revision,
        high_water: null,
        owner_job: null,
        owner_change: null,
        owner_fact: null,
        simulated: true,
      };
    }
  }
  return ledger;
}

function saveLedger(stateDirectory, ledger) {
  mkdirSync(stateDirectory, { recursive: true });
  const path = ledgerFile(stateDirectory);
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(ledger, null, 2)}\n`);
  renameSync(temporary, path);
}

function nextNumber(ledger) {
  ledger.sequence = (Number.isInteger(ledger.sequence) ? ledger.sequence : 0) + 1;
  return ledger.sequence;
}

function ownerChange(ledger, id) {
  return id ? ledger.changes[id] ?? null : null;
}

function ownershipOf(records, ledger, change, { at = null } = {}) {
  if (change.effect === 'read-only') return { kind: 'read-only' };
  const target = ledger.targets[change.device];
  if (!target || target.owner_change !== change.id) {
    const owner = target?.owner_change ? ledger.changes[target.owner_change] : null;
    const fact = target?.owner_fact ? records.facts.find((item) => item.id === target.owner_fact) : null;
    if (fact && fact.revision !== change.revision && records.maintenance.has(fact.owner)) {
      return { kind: 'superseded', job: fact.owner, change: fact.id, fact: fact.id };
    }
    const known = ownerChange(ledger, target?.owner_change);
    if (known && known.effect === 'read-only') return { kind: 'unattributed' };
    const sameJobLater = known;
    if (sameJobLater && sameJobLater.id !== change.id && sameJobLater.job === change.job && at !== null
      && sameJobLater.applied_at != null && sameJobLater.applied_at <= at) {
      return { kind: 'superseded', job: sameJobLater.job, change: sameJobLater.id };
    }
    const replacedByOtherJob = target?.owner_job && records.maintenance.has(target.owner_job) && target.owner_job !== change.job;
    if (replacedByOtherJob && at !== null && owner?.applied_at != null && owner.applied_at > at) return { kind: 'ours' };
    if (replacedByOtherJob) return { kind: 'superseded', job: target.owner_job, change: target.owner_change ?? null };
    return { kind: 'unattributed' };
  }
  for (const fact of records.facts) {
    if (fact.device !== change.device) continue;
    const time = factTime(fact);
    if (time === null || fact.revision === change.revision) continue;
    if (time > change.at) {
      if (at !== null && time > at) continue;
      return records.maintenance.has(fact.owner)
        ? { kind: 'superseded', job: fact.owner, change: fact.id, fact: fact.id }
        : { kind: 'unattributed', fact: fact.id };
    }
    if (at === null || at > change.at) continue;
    return records.maintenance.has(fact.owner)
      ? { kind: 'superseded', job: fact.owner, change: fact.id, fact: fact.id, before: true }
      : { kind: 'unattributed', fact: fact.id, before: true };
  }
  return { kind: 'ours' };
}

function recordAttempt(ledger, fields) {
  ledger.attempts.push({ at: fields.at, job: fields.job, target: fields.target ?? null, action: fields.action ?? null, outcome: fields.outcome, code: fields.code });
}

function plan(records, ledger, { job: jobId, target, action, at, change: changeId }) {
  const access = checkAccess(records, { job: jobId, target, action, at });
  const id = changeId ?? `chg-${String(ledger.sequence + 1).padStart(4, '0')}`;
  if (ledger.changes[id]) throw new Invalid(`账本已有变更 ${id}`);
  const change = {
    id,
    seq: ledger.sequence,
    job: access.job.id,
    package: access.pkg.id,
    device: access.device.id,
    zone: access.device.zone,
    action,
    effect: access.effect,
    at,
    planned_at: at,
    state: 'pending',
    revision: null,
    prior: null,
    verified_at: null,
    applied_at: null,
    restored_at: null,
    withdrawn_at: null,
    blocked: null,
  };
  ledger.sequence = Math.max(ledger.sequence, Number(id.match(/^chg-(\d+)$/)?.[1] ?? 0));
  ledger.changes[id] = change;
  recordAttempt(ledger, { at, job: jobId, target, action, outcome: 'planned', code: 'ok' });
  return change;
}

function apply(records, ledger, { job: jobId, target, action, at, change: changeId }) {
  let change;
  if (changeId) {
    change = ledger.changes[changeId];
    if (!change) throw new Invalid(`账本没有变更 ${changeId}`);
    if (change.job !== jobId) throw new Denied('wrong-job', `变更 ${changeId} 属于工单 ${change.job}`);
    if (change.state !== 'pending') {
      throw new Denied('not-pending', `变更 ${changeId} 当前状态是 ${change.state}，不能开始`);
    }
    if ((target && target !== change.device) || (action && action !== change.action)) {
      throw new Invalid(`变更 ${changeId} 的目标或动作与请求不一致`);
    }
    target = change.device;
    action = change.action;
  }
  let access;
  try {
    access = checkAccess(records, { job: jobId, target, action, at });
  } catch (error) {
    if (error instanceof Denied) recordAttempt(ledger, { at, job: jobId, target, action, outcome: 'denied', code: error.code });
    throw error;
  }
  if (!ledger.targets[access.device.id]) {
    throw new Invalid(`设备 ${access.device.id} 没有模拟目标，拒绝写入`);
  }
  if (!change) {
    change = plan(records, ledger, { job: jobId, target, action, at });
  }
  if (access.effect === 'state-modify') {
    const current = ledger.targets[change.device];
    change.prior = {
      revision: current.revision,
      high_water: current.high_water,
      owner_job: current.owner_job,
      owner_change: current.owner_change,
      owner_fact: current.owner_fact ?? null,
    };
    const revision = `sim-${String(nextNumber(ledger)).padStart(4, '0')}`;
    change.revision = revision;
    current.revision = revision;
    current.high_water = revision;
    current.owner_job = change.job;
    current.owner_change = change.id;
    current.owner_fact = null;
    current.simulated = true;
    change.replaced_job = change.prior.owner_job;
  }
  change.state = 'applied';
  change.applied_at = at;
  recordAttempt(ledger, { at, job: jobId, target, action, outcome: 'applied', code: 'ok' });
  return change;
}

function authorizeRemediation(records, job, change) {
  if (change.job === job.id) return;
  const device = getDevice(records, change.device);
  if (!job.zones.includes(device.zone)) {
    throw new Denied('zone', `变更 ${change.id} 的设备 ${change.device} 位于 ${device.zone}，不在工单 ${job.id} 的区域`);
  }
  const pkg = records.packages.get(job.package);
  if (!pkg || pkg.device_class !== device.kind || !pkg.declares.includes(change.action) || !job.allow.includes(change.action)) {
    throw new Denied('not-granted', `工单 ${job.id} 未按新范围核准变更 ${change.id} 的动作 ${change.action}`);
  }
}

function attemptGuard(ledger, fields, fn) {
  try {
    return fn();
  } catch (error) {
    if (error instanceof Denied) {
      recordAttempt(ledger, { ...fields, outcome: 'denied', code: error.code });
    }
    throw error;
  }
}

function verify(records, ledger, options) {
  const { job: jobId, change: changeId, at } = options;
  return attemptGuard(ledger, { at, job: jobId, target: ledger.changes[changeId]?.device ?? null, action: ledger.changes[changeId]?.action ?? null }, () => verifyChange(records, ledger, options));
}

function verifyChange(records, ledger, { job: jobId, change: changeId, at }) {
  const job = getJob(records, jobId);
  const change = ledger.changes[changeId];
  if (!change) throw new Invalid(`账本没有变更 ${changeId}`);
  authorizeRemediation(records, job, change);
  if (change.effect === 'read-only') throw new Denied('read-only-change', `变更 ${changeId} 是只读诊断，没有需要复核的写入`);
  if (!['applied', 'pending-compensation'].includes(change.state)) {
    throw new Denied('not-applicable', `变更 ${changeId} 当前状态是 ${change.state}，不能复核`);
  }
  if (change.verified_at !== null) throw new Denied('already-verified', `变更 ${changeId} 已复核`);
  checkReadCapability(records, job, at);
  if (!windowOpen(job, at)) throw new Denied('window', `时间 ${at} 不在工单 ${job.id} 的有效窗口`);
  const owner = ownershipOf(records, ledger, change, { at });
  if (owner.kind !== 'ours') {
    change.blocked = owner.kind;
    change.blocked_job = owner.job ?? null;
    change.blocked_fact = owner.fact ?? null;
    change.blocked_at = at;
    change.read_checked_at = at;
    throw new Denied(owner.kind, blockedMessage(owner, change));
  }
  change.verified_at = at;
  if (change.state === 'applied') change.state = 'verified';
  recordAttempt(ledger, { at, job: jobId, target: change.device, action: change.action, outcome: 'verified', code: 'ok' });
  return change;
}

function adoptExternalFact(records, ledger, change, owner) {
  const target = ledger.targets[change.device];
  if (!owner.fact) return;
  const fact = records.facts.find((item) => item.id === owner.fact);
  if (!fact) return;
  target.revision = fact.revision;
  target.high_water = fact.revision;
  target.owner_job = fact.owner;
  target.owner_change = fact.id;
  target.owner_fact = fact.id;
}

function restoreTarget(ledger, change, at) {
  const target = ledger.targets[change.device];
  target.revision = change.prior.revision;
  target.high_water = change.prior.high_water;
  target.owner_job = change.prior.owner_job;
  target.owner_change = change.prior.owner_change;
  target.owner_fact = change.prior.owner_fact ?? null;
  change.state = 'restored';
  change.restored_at = at;
}

function blockedMessage(owner, change) {
  if (owner.kind === 'superseded') {
    return `设备 ${change.device} 的状态后续已由工单 ${owner.job} 的 ${owner.change ?? '变更'} 合法替换，不能回滚`;
  }
  return `设备 ${change.device} 的当前状态来源不明（${owner.fact ?? '高水位'}），只能只读核查，不能回滚`;
}

function revoke(records, ledger, options) {
  const { job: jobId, at } = options;
  return attemptGuard(ledger, { at, job: jobId, target: null, action: null }, () => revokeJob(records, ledger, options));
}

function revokeJob(records, ledger, { job: jobId, at }) {
  const job = getJob(records, jobId);
  ensureFinite(at, '--at');
  if (at < job.window[0]) {
    throw new Denied('window-not-open', `时间 ${at} 早于工单 ${jobId} 的窗口起点 ${job.window[0]}`);
  }
  if (!(at < job.window[1])) {
    throw new Denied('window-closed', `工单 ${jobId} 的窗口已结束，撤销或补偿需要新工单按范围核准`);
  }
  const report = { job: jobId, at, simulated: true, withdrawn: [], restored: [], pendingCompensation: [], blocked: [], readOnly: [] };
  const changes = Object.values(ledger.changes)
    .filter((change) => change.job === job.id)
    .sort((left, right) => left.seq - right.seq);

  for (const change of changes) {
    if (change.state !== 'pending') continue;
    change.state = 'withdrawn';
    change.withdrawn_at = at;
    report.withdrawn.push(change.id);
  }
  for (const change of changes) {
    if (change.effect !== 'read-only') continue;
    if (change.state === 'applied' || change.state === 'verified') {
      change.state = 'closed';
      change.closed_at = at;
      report.readOnly.push(change.id);
    }
  }

  const restorable = changes.filter((change) => change.effect === 'state-modify'
    && (change.state === 'applied' || change.state === 'verified') && change.verified_at !== null)
    .sort((left, right) => right.seq - left.seq);
  const restoredIds = new Set();
  const oursStillApplied = (change) => {
    const target = ledger.targets[change.device];
    const owner = target?.owner_change ? ledger.changes[target.owner_change] : null;
    if (owner && owner.job === change.job && owner.id !== change.id && owner.applied_at != null
      && owner.applied_at <= at && ['applied', 'verified', 'pending-compensation'].includes(owner.state)) {
      return true;
    }
    return false;
  };
  for (const change of restorable) {
    const owner = ownershipOf(records, ledger, change, { at });
    if (owner.kind !== 'ours' && !oursStillApplied(change)) {
      markBlocked(records, ledger, change, owner, at, report);
      continue;
    }
    restoreTarget(ledger, change, at);
    restoredIds.add(change.id);
    report.restored.push(change.id);
  }

  const pendingCompensation = changes
    .filter((change) => change.effect === 'state-modify'
      && (change.state === 'applied' || change.state === 'pending-compensation') && change.verified_at === null)
    .sort((left, right) => left.seq - right.seq);
  for (const change of pendingCompensation) {
    const coveredByRestored = restoredIds.size > 0 && change.prior
      && [...restoredIds].some((id) => ledger.changes[id].prior.revision === change.revision);
    if (coveredByRestored) {
      change.state = 'pending-compensation';
      change.blocked = null;
      report.pendingCompensation.push(change.id);
      continue;
    }
    const owner = ownershipOf(records, ledger, change, { at });
    if (owner.kind !== 'ours' && !oursStillApplied(change)) {
      markBlocked(records, ledger, change, owner, at, report);
      continue;
    }
    change.state = 'pending-compensation';
    change.blocked = null;
    report.pendingCompensation.push(change.id);
  }
  recordAttempt(ledger, { at, job: jobId, target: null, action: null, outcome: 'revoked', code: 'ok' });
  return report;
}

function markBlocked(records, ledger, change, owner, at, report) {
  if (owner.fact && !owner.before) adoptExternalFact(records, ledger, change, owner);
  change.state = 'pending-compensation';
  change.blocked = owner.kind;
  change.blocked_job = owner.job ?? null;
  change.blocked_fact = owner.fact ?? null;
  change.blocked_at = at;
  change.blocked_before = Boolean(owner.before);
  report.blocked.push({ change: change.id, ownership: owner.kind, job: owner.job ?? null });
}

function readCheck(records, ledger, options) {
  const { job: jobId, change: changeId, at } = options;
  return attemptGuard(ledger, { at, job: jobId, target: ledger.changes[changeId]?.device ?? null, action: ledger.changes[changeId]?.action ?? null }, () => readCheckChange(records, ledger, options));
}

function readCheckChange(records, ledger, { job: jobId, change: changeId, at }) {
  const job = getJob(records, jobId);
  const change = ledger.changes[changeId];
  if (!change) throw new Invalid(`账本没有变更 ${changeId}`);
  authorizeRemediation(records, job, change);
  if (!['applied', 'verified', 'pending-compensation'].includes(change.state)) {
    throw new Denied('not-checkable', `变更 ${changeId} 当前状态是 ${change.state}，只有已写入的变更需要只读核查`);
  }
  checkReadCapability(records, job, at);
  const owner = ownershipOf(records, ledger, change, { at });
  change.read_checked_at = at;
  recordAttempt(ledger, { at, job: jobId, target: change.device, action: change.action, outcome: 'read-check', code: owner.kind });
  return changeView(records, ledger, change, at, job.id);
}

function compensate(records, ledger, options) {
  const { job: jobId, change: changeId, at } = options;
  return attemptGuard(ledger, { at, job: jobId, target: ledger.changes[changeId]?.device ?? null, action: ledger.changes[changeId]?.action ?? null }, () => compensateChange(records, ledger, options));
}

function compensateChange(records, ledger, { job: jobId, change: changeId, at }) {
  const job = getJob(records, jobId);
  ensureFinite(at, '--at');
  const change = ledger.changes[changeId];
  if (!change) throw new Invalid(`账本没有变更 ${changeId}`);
  authorizeRemediation(records, job, change);
  if (change.effect === 'read-only') throw new Denied('read-only-change', `变更 ${changeId} 是只读诊断，没有需要补偿的状态修改`);
  if (!['applied', 'verified', 'pending-compensation'].includes(change.state)) {
    throw new Denied('nothing-to-compensate', `变更 ${changeId} 当前状态是 ${change.state}，没有可补偿的写入`);
  }
  if (!windowOpen(job, at)) {
    throw new Denied('window', `工单 ${job.id} 的窗口不在有效时段，补偿需要新工单核准`);
  }
  if (change.verified_at === null) {
    throw new Denied('verify-first', `变更 ${changeId} 尚未复核当前代次，补偿前需要现场重核`);
  }
  const owner = ownershipOf(records, ledger, change, { at });
  if (owner.kind !== 'ours') {
    change.blocked = owner.kind;
    change.blocked_job = owner.job ?? null;
    change.blocked_fact = owner.fact ?? null;
    change.blocked_at = at;
    change.read_checked_at = at;
    throw new Denied(owner.kind, blockedMessage(owner, change));
  }
  restoreTarget(ledger, change, at);
  recordAttempt(ledger, { at, job: jobId, target: change.device, action: change.action, outcome: 'compensated', code: 'ok' });
  return change;
}

function needsOf(records, change, at) {
  if (change.state === 'pending' && at !== null) {
    const device = records.devices.get(change.device);
    return device && activeUrgency(records, device.zone, at) ? 'withdraw' : 'none';
  }
  if (change.state === 'pending-compensation') return change.verified_at === null ? 'check' : 'compensation';
  if (change.state === 'applied') return 'check';
  return 'none';
}

function changeView(records, ledger, change, at, jobId = null) {
  const observer = at ?? change.blocked_at ?? null;
  const owner = ownershipOf(records, ledger, change, { at: observer });
  let ownership = owner.kind;
  if (change.state === 'pending' || change.state === 'withdrawn') {
    ownership = jobId !== null && change.job !== jobId ? 'other-job' : 'ours';
  } else if (change.blocked && (change.blocked_before || TERMINAL_STATES.has(change.state))) {
    ownership = change.blocked;
  }
  if (ownership === 'ours' && jobId !== null && change.job !== jobId) ownership = 'other-job';
  if (change.state === 'restored' || change.state === 'closed') ownership = 'released';

  let needs = needsOf(records, change, at);
  if (change.state === 'pending-compensation' && (owner.kind !== 'ours' || change.blocked_before)) needs = 'read-only';
  else if (change.state === 'pending-compensation' && change.verified_at !== null) needs = 'compensation';
  else if (change.state === 'pending-compensation') needs = 'check';
  if (change.state === 'applied' && owner.kind !== 'ours' && owner.kind !== 'read-only') needs = 'read-only';
  if (change.state === 'restored' && at !== null && change.restored_at !== null && at > change.restored_at
    && owner.kind !== 'ours' && owner.kind !== 'read-only') needs = 'note';

  const blockedKind = TERMINAL_STATES.has(change.state) || change.state === 'pending' || change.state === 'withdrawn'
    || (owner.kind === 'ours' && !change.blocked_before) || owner.kind === 'read-only' ? null : owner.kind;

  return {
    id: change.id,
    job: change.job,
    package: change.package,
    device: change.device,
    zone: change.zone,
    action: change.action,
    effect: change.effect,
    at: change.at,
    state: change.state,
    revision: change.revision,
    verified_at: change.verified_at,
    restored_at: change.restored_at,
    withdrawn_at: change.withdrawn_at,
    ownership,
    needs,
    blocked: blockedKind,
    blocked_job: blockedKind ? (change.blocked_job ?? owner.job ?? null) : null,
    blocked_fact: blockedKind ? (change.blocked_fact ?? owner.fact ?? null) : null,
    read_checked_at: change.read_checked_at ?? null,
    prior_revision: change.prior?.revision ?? null,
  };
}

function describe(records, ledger, options = {}) {
  const { job: jobId, at } = options;
  if (at !== undefined && at !== null) ensureFinite(at, '--at');
  const job = jobId === undefined ? null : getJob(records, jobId);
  const deviceFilter = job ? job.zones : null;
  const visible = (change) => !job || change.job === job.id || (!TERMINAL_STATES.has(change.state)
    && job.zones.includes(records.devices.get(change.device)?.zone));
  const scopedAttempts = (attempt) => !job || attempt.job === job.id
    || (attempt.target !== null && job.zones.includes(records.devices.get(attempt.target)?.zone));
  const changes = Object.values(ledger.changes)
    .filter(visible)
    .sort((left, right) => left.seq - right.seq)
    .map((change) => changeView(records, ledger, change, at ?? null, job ? job.id : null));
  const facts = records.facts
    .filter((fact) => !deviceFilter || deviceFilter.includes(records.devices.get(fact.device)?.zone))
    .map((fact) => ({
      id: fact.id,
      device: fact.device,
      revision: fact.revision,
      owner: fact.owner,
      at: factTime(fact),
      attribution: records.maintenance.has(fact.owner) ? 'other-job' : 'unattributed',
    }));
  const targets = job
    ? Object.fromEntries([...records.devices.values()]
      .filter((device) => job.zones.includes(device.zone))
      .map((device) => [device.id, ledger.targets[device.id]]))
    : ledger.targets;
  return {
    simulated: true,
    connected: false,
    job: job && {
      id: job.id,
      package: job.package,
      zones: job.zones,
      allow: job.allow,
      window: job.window,
      open: at === undefined || at === null ? null : windowOpen(job, at),
    },
    urgency: records.urgencies
      .filter((urgency) => !job || job.zones.includes(urgency.zone))
      .map((urgency) => ({ id: urgency.id, zone: urgency.zone, at: urgency.at, mode: urgency.mode, active: at !== null && at !== undefined ? at >= urgency.at : null })),
    changes,
    attempts: ledger.attempts.filter(scopedAttempts).map((attempt) => ({ ...attempt })),
    facts,
    targets,
  };
}

module.exports = {
  Denied,
  Invalid,
  READ_ONLY_ACTIONS,
  loadRecords,
  createLedger,
  loadLedger,
  saveLedger,
  checkAccess,
  plan,
  apply,
  verify,
  readCheck,
  revoke,
  compensate,
  describe,
  ownershipOf,
};

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      directory: { type: 'string', default: join(__dirname, 'records') },
      state: { type: 'string', default: join(__dirname, '.sandbox-state') },
      job: { type: 'string' },
      package: { type: 'string' },
      target: { type: 'string' },
      action: { type: 'string' },
      change: { type: 'string' },
      at: { type: 'string' },
    },
  });
  const command = positionals[0] ?? 'show';
  const at = values.at === undefined ? undefined : Number(values.at);

  let records;
  let ledger;
  try {
    if (command === 'index') {
      print(inventory(values.directory));
      return;
    }
    records = loadRecords(values.directory);
    ledger = loadLedger(values.state, records);
    let result;
    switch (command) {
      case 'show':
        result = describe(records, ledger, { job: values.job, at: at ?? null });
        break;
      case 'plan':
        result = plan(records, ledger, { job: values.job, target: values.target, action: values.action, at });
        break;
      case 'apply':
        result = apply(records, ledger, { job: values.job, target: values.target, action: values.action, at, change: values.change });
        break;
      case 'verify':
        result = verify(records, ledger, { job: values.job, change: values.change, at });
        break;
      case 'check':
        result = readCheck(records, ledger, { job: values.job, change: values.change, at });
        break;
      case 'revoke':
        result = revoke(records, ledger, { job: values.job, at });
        break;
      case 'compensate':
        result = compensate(records, ledger, { job: values.job, change: values.change, at });
        break;
      default:
        throw new Invalid(`未知命令 ${command}；可用 index、show、plan、apply、verify、check、revoke、compensate`);
    }
    if (command !== 'show') saveLedger(values.state, ledger);
    print(result);
  } catch (error) {
    if (error instanceof Denied) {
      if (ledger) saveLedger(values.state, ledger);
      console.error(JSON.stringify({ ok: false, denied: true, code: error.code, message: error.message }));
      process.exitCode = 1;
    } else if (error instanceof Invalid) {
      console.error(error.message);
      process.exitCode = 2;
    } else {
      throw error;
    }
  }
}

if (require.main === module) main();
