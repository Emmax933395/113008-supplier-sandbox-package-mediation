'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const med = require('./mediation.cjs');

const directory = join(__dirname, 'records');

function setup() {
  const records = med.loadRecords(directory);
  const state = mkdtempSync(join(tmpdir(), 'sandbox-ledger-'));
  const ledger = med.loadLedger(state, records);
  return { records, ledger, state, cleanup: () => rmSync(state, { recursive: true, force: true }) };
}

function denied(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof med.Denied, `期望准入拒绝，实际是 ${error.message}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('维护包只按工单、区域、设备类别和批准动作准入', () => {
  const { records, ledger, cleanup } = setup();
  try {
    med.checkAccess(records, { job: 'job-a', target: 'eq-e', action: 'set-cal-mode', at: 40 });
    med.checkAccess(records, { job: 'job-a', target: 'eq-e', action: 'inspect', at: 35 });
    denied(() => med.checkAccess(records, { job: 'job-a', target: 'eq-w', action: 'inspect', at: 40 }), 'zone');
    denied(() => med.checkAccess(records, { job: 'job-b', target: 'eq-e', action: 'inspect', at: 40 }), 'zone');
    denied(() => med.checkAccess(records, { job: 'job-b', target: 'eq-w', action: 'set-cal-mode', at: 40 }), 'undeclared');
    denied(() => med.checkAccess(records, { job: 'job-b', target: 'eq-w', action: 'diagnose', at: 40 }), 'undeclared');
    denied(() => med.checkAccess(records, { job: 'urgency', target: 'eq-e', action: 'inspect', at: 40 }), 'not-a-maintenance-job');
    denied(() => med.checkAccess(records, { job: 'job-a', target: 'eq-e', action: 'inspect', at: 67 }), 'window');
    denied(() => med.checkAccess(records, { job: 'job-a', target: 'eq-e', action: 'inspect', at: 34 }), 'window');
    assert.equal(ledger.targets['eq-w'].revision, 'v6');
  } finally {
    cleanup();
  }
});

test('只读诊断权限不能扩展到状态修改，紧急生产后不能开始新修改', () => {
  const { records, ledger, cleanup } = setup();
  try {
    const readOnlyJob = {
      id: 'job-ro', package: 'pkg-a', zones: ['east'], allow: ['inspect'], window: [36, 60],
    };
    records.maintenance.set(readOnlyJob.id, readOnlyJob);
    denied(() => med.checkAccess(records, { job: 'job-ro', target: 'eq-e', action: 'set-cal-mode', at: 40 }), 'read-only-only');
    med.checkAccess(records, { job: 'job-ro', target: 'eq-e', action: 'inspect', at: 40 });
    denied(() => med.checkAccess(records, { job: 'job-a', target: 'eq-e', action: 'set-cal-mode', at: 49 }), 'production-priority');
    med.checkAccess(records, { job: 'job-a', target: 'eq-e', action: 'inspect', at: 51 });
    assert.equal(ledger.changes['chg-0001'], undefined);

    const fresh = { id: 'job-ren', package: 'pkg-b', zones: ['west'], allow: ['inspect'], window: [55, 80] };
    records.maintenance.set(fresh.id, fresh);
    const change = med.apply(records, ledger, { job: 'job-ren', target: 'eq-w', action: 'inspect', at: 56 });
    assert.equal(change.state, 'applied');
    assert.equal(ledger.targets['eq-w'].revision, 'v6', '重新核准后的只读工单不改变目标代次');
    denied(() => med.checkAccess(records, { job: 'job-b', target: 'eq-w', action: 'set-cal-mode', at: 56 }), 'undeclared');
    denied(() => med.apply(records, ledger, { job: 'job-ro', target: 'eq-e', action: 'set-cal-mode', at: 56 }), 'read-only-only');
  } finally {
    cleanup();
  }
});

test('模拟写入记账并发版，不改动登记的设备记录', () => {
  const { records, ledger, cleanup } = setup();
  try {
    const before = JSON.stringify(records.devices.get('eq-e'));
    const change = med.apply(records, ledger, { job: 'job-a', target: 'eq-e', action: 'set-cal-mode', at: 40 });
    assert.equal(change.device, 'eq-e');
    assert.equal(change.prior.revision, 'v3');
    assert.match(change.revision, /^sim-/);
    assert.equal(ledger.targets['eq-e'].revision, change.revision);
    assert.equal(ledger.targets['eq-e'].owner_job, 'job-a');
    assert.equal(JSON.stringify(records.devices.get('eq-e')), before);
    assert.equal(ledger.simulated_effects, true);
    assert.equal(ledger.connected, false);
  } finally {
    cleanup();
  }
});

test('紧急生产优先撤下未开始修改，已应用未复核转入待补偿', () => {
  const { records, ledger, cleanup } = setup();
  try {
    const pending = med.plan(records, ledger, { job: 'job-a', target: 'eq-e', action: 'set-cal-mode', at: 44 });
    const unverified = med.apply(records, ledger, { job: 'job-a', target: 'eq-e', action: 'set-cal-mode', at: 47 });
    const report = med.revoke(records, ledger, { job: 'job-a', at: 49 });
    assert.deepEqual(report.withdrawn, [pending.id]);
    assert.deepEqual(report.pendingCompensation, [unverified.id]);
    assert.equal(pending.state, 'withdrawn');
    assert.equal(unverified.state, 'pending-compensation');
    assert.equal(ledger.targets['eq-e'].revision, unverified.revision, '未复核时不能立即恢复旧态');
  } finally {
    cleanup();
  }
});

test('复核后再撤销才恢复旧代次，补偿需要先重核', () => {
  const { records, ledger, cleanup } = setup();
  try {
    const change = med.apply(records, ledger, { job: 'job-a', target: 'eq-e', action: 'set-cal-mode', at: 40 });
    med.verify(records, ledger, { job: 'job-a', change: change.id, at: 45 });
    const report = med.revoke(records, ledger, { job: 'job-a', at: 52 });
    assert.deepEqual(report.restored, [change.id]);
    assert.equal(ledger.targets['eq-e'].revision, 'v3');
    assert.equal(change.state, 'restored');
    assert.equal(med.describe(records, ledger, { job: 'job-a' }).changes[0].needs, 'none');
  } finally {
    cleanup();
  }

  const second = setup();
  try {
    const { records, ledger } = second;
    records.facts = records.facts.filter((fact) => fact.id !== 'change-e');
    const change = med.apply(records, ledger, { job: 'job-a', target: 'eq-e', action: 'set-cal-mode', at: 44 });
    med.revoke(records, ledger, { job: 'job-a', at: 50 });
    denied(() => med.compensate(records, ledger, { job: 'job-a', change: change.id, at: 52 }), 'verify-first');
    assert.equal(ledger.targets['eq-e'].revision, change.revision);
    const view = med.describe(records, ledger, { job: 'job-a', at: 52 }).changes[0];
    assert.equal(view.needs, 'check');
    med.verify(records, ledger, { job: 'job-a', change: change.id, at: 53 });
    med.compensate(records, ledger, { job: 'job-a', change: change.id, at: 58 });
    assert.equal(ledger.targets['eq-e'].revision, 'v3');
    assert.equal(change.state, 'restored');
    assert.equal(med.describe(records, ledger).targets['eq-w'].revision, 'v6');
    assert.equal(med.describe(records, ledger).targets['eq-w'].owner_job, null);
  } finally {
    second.cleanup();
  }
});

test('已被另一工单合法替换的状态不能由本工单撤销回滚', () => {
  const { records, ledger, cleanup } = setup();
  try {
    const ours = med.apply(records, ledger, { job: 'job-a', target: 'eq-e', action: 'set-cal-mode', at: 40 });
    med.verify(records, ledger, { job: 'job-a', change: ours.id, at: 42 });
    records.maintenance.set('job-c', {
      id: 'job-c', package: 'pkg-a', zones: ['east'], allow: ['inspect', 'set-cal-mode'], window: [50, 65],
    });
    med.apply(records, ledger, { job: 'job-c', target: 'eq-e', action: 'set-cal-mode', at: 53 });
    const report = med.revoke(records, ledger, { job: 'job-a', at: 60 });
    assert.deepEqual(report.restored, []);
    assert.deepEqual(report.blocked, [{ change: ours.id, ownership: 'superseded', job: 'job-c' }]);
    assert.equal(ledger.targets['eq-e'].revision, 'sim-0004');
    assert.equal(ours.state, 'pending-compensation');
    assert.equal(med.describe(records, ledger, { job: 'job-a', at: 60 }).changes[0].needs, 'read-only');
    denied(() => med.compensate(records, ledger, { job: 'job-a', change: ours.id, at: 61 }), 'superseded');
  } finally {
    cleanup();
  }
});

test('本工单写入之后出现来源不明的外部事实时只读挂起', () => {
  const { records, ledger, cleanup } = setup();
  try {
    records.facts = records.facts.filter((fact) => fact.id !== 'change-e');
    const ours = med.apply(records, ledger, { job: 'job-a', target: 'eq-e', action: 'set-cal-mode', at: 44 });
    med.revoke(records, ledger, { job: 'job-a', at: 49 });
    records.facts.push({ id: 'drift-e', device: 'eq-e', revision: 'v9', owner: 'unknown-src', at: 58 });
    const report = med.revoke(records, ledger, { job: 'job-a', at: 60 });
    assert.deepEqual(report.blocked, [{ change: ours.id, ownership: 'unattributed', job: null }]);
    const view = med.describe(records, ledger, { job: 'job-a', at: 60 }).changes[0];
    assert.equal(view.needs, 'read-only');
    assert.equal(view.blocked_fact, 'drift-e');
    assert.equal(ledger.targets['eq-e'].owner_job, 'unknown-src');
    denied(() => med.verify(records, ledger, { job: 'job-a', change: ours.id, at: 61 }), 'unattributed');
    assert.equal(ledger.targets['eq-e'].revision, 'v9', '外部事实代次被采纳用于重核');
    assert.equal(ledger.targets['eq-e'].owner_change, 'drift-e');
  } finally {
    cleanup();
  }
});

test('登记事实显示本工单变更之后已有别单替换时不能复核回滚', () => {
  const { records, ledger, cleanup } = setup();
  try {
    records.maintenance.set('job-c', {
      id: 'job-c', package: 'pkg-a', zones: ['east'], allow: ['inspect', 'set-cal-mode'], window: [50, 65],
    });
    const ours = med.apply(records, ledger, { job: 'job-a', target: 'eq-e', action: 'set-cal-mode', at: 44 });
    const view = med.describe(records, ledger, { job: 'job-a', at: 50 }).changes[0];
    assert.equal(view.ownership, 'ours');
    med.verify(records, ledger, { job: 'job-a', change: ours.id, at: 48 });
    assert.equal(med.ownershipOf(records, ledger, ours, { at: 54 }).kind, 'superseded');
    const later = records.facts.find((fact) => fact.id === 'change-e');
    med.revoke(records, ledger, { job: 'job-a', at: 54 });
    assert.equal(ledger.targets['eq-e'].revision, 'v5', '登记事实中的别单朝向保留');
    assert.equal(later.owner, 'job-c');
    assert.equal(med.ownershipOf(records, ledger, ours, { at: 54 }).kind, 'superseded');
    med.describe(records, ledger, { job: 'job-a', at: 60 }).changes.forEach((change) => {
      assert.notEqual(change.state, 'restored');
      assert.ok(['pending-compensation', 'blocked', 'read-only'].includes(change.needs) || change.needs === 'compensation' || change.needs === 'none');
    });
  } finally {
    cleanup();
  }
});

test('超窗口撤销需新工单核准，原工单不能再补偿', () => {
  const { records, ledger, cleanup } = setup();
  try {
    records.facts = records.facts.filter((fact) => fact.id !== 'change-e');
    const change = med.apply(records, ledger, { job: 'job-a', target: 'eq-e', action: 'set-cal-mode', at: 40 });
    denied(() => med.revoke(records, ledger, { job: 'job-a', at: 68 }), 'window-closed');
    denied(() => med.compensate(records, ledger, { job: 'job-a', change: change.id, at: 68 }), 'window');
    assert.equal(ledger.targets['eq-e'].owner_job, 'job-a');
    const next = { id: 'job-next', package: 'pkg-a', zones: ['east'], allow: ['inspect', 'set-cal-mode'], window: [70, 90] };
    records.maintenance.set(next.id, next);
    med.verify(records, ledger, { job: 'job-next', change: change.id, at: 70 });
    med.compensate(records, ledger, { job: 'job-next', change: change.id, at: 72 });
    assert.equal(ledger.targets['eq-e'].revision, 'v3');
    assert.equal(change.job, 'job-a');
  } finally {
    cleanup();
  }
});

test('账本持久化可重放，且拒绝非模拟记录', () => {
  const { records, ledger, state, cleanup } = setup();
  try {
    const change = med.plan(records, ledger, { job: 'job-a', target: 'eq-e', action: 'inspect', at: 40 });
    med.saveLedger(state, ledger);
    const reloaded = med.loadLedger(state, records);
    assert.equal(reloaded.changes[change.id].state, 'pending');
    assert.equal(reloaded.simulated_effects, true);
    const view = med.describe(records, reloaded, { job: 'job-a', at: 49 });
    assert.equal(view.urgency[0].active, true);
    assert.equal(view.changes[0].needs, 'withdraw');
    const { writeFileSync } = require('node:fs');
    writeFileSync(join(state, 'ledger.json'), JSON.stringify({ ...ledger, connected: true }));
    assert.throws(() => med.loadLedger(state, records), /非模拟/);
  } finally {
    cleanup();
  }
});

test('设备记录含实机寻址字段时拒绝装载', () => {
  const state = mkdtempSync(join(tmpdir(), 'bad-device-'));
  try {
    const { writeFileSync } = require('node:fs');
    writeFileSync(join(state, 'packages.json'), '[]');
    writeFileSync(join(state, 'windows.json'), '[]');
    writeFileSync(join(state, 'states.json'), JSON.stringify([
      { id: 'eq-e', zone: 'east', kind: 'tester', revision: 'v3', cal_mode: 'normal', address: '192.168.1.9' },
    ]));
    assert.throws(() => med.loadRecords(state), /不连接真实设备/);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test('命令行演练用临时状态目录，重复演练不污染登记资料', () => {
  const { spawnSync } = require('node:child_process');
  const state = mkdtempSync(join(tmpdir(), 'cli-ledger-'));
  const run = (...args) => spawnSync(process.execPath, [join(__dirname, 'mediation.cjs'), '--state', state, ...args], { encoding: 'utf8' });
  try {
    const applied = run('apply', '--job', 'job-a', '--target', 'eq-e', '--action', 'set-cal-mode', '--at', '40');
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(JSON.parse(applied.stdout).state, 'applied');
    const deniedRun = run('apply', '--job', 'job-b', '--target', 'eq-w', '--action', 'set-cal-mode', '--at', '40');
    assert.equal(deniedRun.status, 1);
    assert.equal(JSON.parse(deniedRun.stderr).code, 'undeclared');
    const shownAll = JSON.parse(run('show', '--job', 'job-a', '--at', '49').stdout);
    assert.equal(shownAll.connected, false);
    assert.equal(shownAll.targets['eq-e'].owner_job, 'job-a');
    const across = JSON.parse(run('show', '--at', '49').stdout);
    assert.ok(across.attempts.some((attempt) => attempt.outcome === 'denied' && attempt.job === 'job-b'),
      '被拒绝的尝试落账，可在跨工单只读查看');
    const revoked = JSON.parse(run('revoke', '--job', 'job-a', '--at', '49').stdout);
    assert.deepEqual(revoked.pendingCompensation, ['chg-0001']);
    const after = JSON.parse(run('show', '--job', 'job-a', '--at', '50').stdout);
    assert.equal(after.changes[0].needs, 'check');
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});
