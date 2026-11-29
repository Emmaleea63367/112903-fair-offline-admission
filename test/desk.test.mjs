import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RehearsalClock } from '../src/clock.mjs';
import { generateKey, signEnvelope } from '../src/envelope.mjs';
import { Desk } from '../src/desk.mjs';

// 合成发证台场景：一个场次 e1、两个报名方 g1/g2、旧厅 glass(gk-a)、新厅 maple(gk-b)
function makeDesk({ start = '2030-04-18T09:00:00Z', replaced = false } = {}) {
  const clock = new RehearsalClock(start);
  const desk = new Desk({ clock });
  const rosterKey = generateKey();
  const termA = generateKey();
  const termB = generateKey();
  const attestations = [
    { id: 'nom-1', group: 'g1', event: 'e1', holder: 'h1', key: 'holder-1', effectiveAt: '2030-04-18T09:00:00Z' },
    { id: 'nom-3', group: 'g2', event: 'e1', holder: 'h2', key: 'holder-2', effectiveAt: '2030-04-18T09:00:00Z' },
  ];
  if (replaced) {
    attestations.push({
      id: 'nom-2', group: 'g1', event: 'e1', holder: 'h3', key: 'holder-3',
      effectiveAt: '2030-04-18T10:06:00Z', replaces: 'nom-1',
    });
  }
  const rosterEnvelopes = attestations.map(record => signEnvelope('roster', record, rosterKey.privateJwk));
  desk.loadRoster(rosterEnvelopes, rosterKey.publicJwk);
  desk.registerTerminal('gk-a', termA.publicJwk, 'glass');
  desk.registerTerminal('gk-b', termB.publicJwk, 'maple');
  desk.addWindow({
    id: 'w1', event: 'e1', gate: 'glass', gateKey: 'gk-a',
    windowStart: '2030-04-18T09:55:00Z', windowEnd: '2030-04-18T10:10:00Z',
  });
  const fromTerminal = (record, key = termA) => signEnvelope('gk-a', record, key.privateJwk);
  return { clock, desk, termA, termB, rosterKey, rosterEnvelopes, fromTerminal };
}

const slot = (desk, group) => desk.slots().find(s => s.group === group);

test('换厅：旧端失联 ⇒ 暂不可知；停止放行 ≠ 未放行；证实已放行 ⇒ 失败', () => {
  const { clock, desk, fromTerminal } = makeDesk();
  desk.issuePermit({ event: 'e1', group: 'g1', windowId: 'w1' });
  const request = { id: 'c1', event: 'e1', group: 'g1', proposedGate: 'maple', proposedGateKey: 'gk-b', requestedAt: clock.iso() };
  const change = desk.requestHallChange(request);
  assert.equal(change.status, 'pending');
  assert.match(slot(desk, 'g1').changes[0].reason, /暂不可知/);
  // 旧端还可以独立放行时，不存在第二份同时能用的许可
  assert.equal(slot(desk, 'g1').permits.length, 1);
  assert.throws(() => desk.issuePermit({ event: 'e1', group: 'g1', windowId: 'w1' }), /不能另发/);
  // closed 到达：停止放行已确认，但是否放行仍未知
  clock.set('2030-04-18T10:09:30Z');
  desk.intake(fromTerminal({ id: 'm1', kind: 'closed', window: 'w1', at: clock.iso(), counterThrough: 7 }));
  assert.match(slot(desk, 'g1').changes[0].reason, /未证实无人进入/);
  // admitted 到达：已放行 ⇒ 换厅失败，记录真实放行厅口
  clock.set('2030-04-18T10:12:00Z');
  desk.intake(fromTerminal({ id: 'm2', kind: 'admitted', window: 'w1', permit: 'e1/g1/1', at: '2030-04-18T10:08:00Z' }));
  const failed = slot(desk, 'g1').changes[0];
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reason, '旧端已放行');
  assert.equal(slot(desk, 'g1').actualAdmission.gate, 'glass');
  assert.equal(slot(desk, 'g1').actualAdmission.at, '2030-04-18T10:08:00Z');
  // 重复请求幂等：返回同一个失败结果
  const again = desk.requestHallChange(request);
  assert.equal(again.status, 'failed');
  assert.equal(again.reason, '旧端已放行');
  // 重复报文被忽略
  const dup = desk.intake(fromTerminal({ id: 'm2', kind: 'admitted', window: 'w1', permit: 'e1/g1/1', at: '2030-04-18T10:08:00Z' }));
  assert.equal(dup.duplicate, true);
});

test('换厅：证实未放行但有效排期已过 ⇒ 失败并给出具体原因；窗口后补交回执仍入库', () => {
  const { clock, desk, fromTerminal } = makeDesk();
  desk.issuePermit({ event: 'e1', group: 'g1', windowId: 'w1' });
  desk.requestHallChange({ id: 'c1', event: 'e1', group: 'g1', proposedGate: 'maple', proposedGateKey: 'gk-b', requestedAt: clock.iso() });
  // 窗口过了、旧端沉默：expired-unknown，不能当作未使用
  clock.set('2030-04-18T10:11:00Z');
  assert.equal(slot(desk, 'g1').permits[0].truth, 'expired-unknown');
  assert.equal(slot(desk, 'g1').changes[0].status, 'pending');
  // 窗口后补交 settled:null ⇒ 证实未放行，但排期已过
  clock.set('2030-04-18T10:13:00Z');
  desk.intake(fromTerminal({ id: 'm9', kind: 'settled', window: 'w1', permit: 'e1/g1/1', admission: null }));
  assert.equal(slot(desk, 'g1').permits[0].truth, 'clear');
  const change = slot(desk, 'g1').changes[0];
  assert.equal(change.status, 'failed');
  assert.match(change.reason, /暂无有效排期/);
  // 补交回执已标注
  assert.ok(desk.reconciliation().lateReceipts.some(r => r.id === 'm9'));
});

test('换厅：证实未放行且排期有效 ⇒ 完成，旧许可作废，新许可在新厅', () => {
  const { clock, desk, fromTerminal } = makeDesk();
  desk.issuePermit({ event: 'e1', group: 'g1', windowId: 'w1' });
  desk.requestHallChange({ id: 'c1', event: 'e1', group: 'g1', proposedGate: 'maple', proposedGateKey: 'gk-b', requestedAt: clock.iso() });
  clock.set('2030-04-18T10:05:00Z');
  desk.intake(fromTerminal({ id: 'm1', kind: 'settled', window: 'w1', permit: 'e1/g1/1', admission: null }));
  // 旧窗口还没完，但新厅还没有排期 ⇒ 失败
  assert.match(slot(desk, 'g1').changes[0].reason, /暂无有效排期/);
  // 场务办理新场次后重新请求 ⇒ 成功
  desk.addWindow({
    id: 'w2', event: 'e1', gate: 'maple', gateKey: 'gk-b',
    windowStart: '2030-04-18T10:30:00Z', windowEnd: '2030-04-18T10:45:00Z',
  });
  const retry = desk.requestHallChange({ id: 'c2', event: 'e1', group: 'g1', proposedGate: 'maple', proposedGateKey: 'gk-b', requestedAt: clock.iso() });
  assert.equal(retry.status, 'completed');
  assert.equal(retry.newPermitId, 'e1/g1/2');
  const permits = slot(desk, 'g1').permits;
  assert.equal(permits.length, 2);
  assert.ok(permits[0].superseded);
  assert.equal(permits[1].gate, 'maple');
  // 新许可出现在新厅终端的交接包里，旧许可不再出现
  const bundle = JSON.parse(Buffer.from(desk.bundleFor('gk-b').payload, 'base64url'));
  assert.equal(bundle.permits.length, 1);
  const handed = JSON.parse(Buffer.from(desk.bundleFor('gk-a').payload, 'base64url'));
  assert.equal(handed.permits.length, 0);
});

test('回执乱序：settled:null 先于 admitted 到达 ⇒ 回执矛盾转人工', () => {
  const { clock, desk, fromTerminal } = makeDesk();
  desk.issuePermit({ event: 'e1', group: 'g1', windowId: 'w1' });
  clock.set('2030-04-18T10:13:00Z');
  desk.intake(fromTerminal({ id: 'm1', kind: 'settled', window: 'w1', permit: 'e1/g1/1', admission: null }));
  assert.equal(slot(desk, 'g1').permits[0].truth, 'clear');
  clock.set('2030-04-18T10:14:00Z');
  desk.intake(fromTerminal({ id: 'm2', kind: 'admitted', window: 'w1', permit: 'e1/g1/1', at: '2030-04-18T10:05:00Z' }));
  assert.equal(slot(desk, 'g1').permits[0].truth, 'conflict');
  assert.ok(slot(desk, 'g1').conflicts.includes('e1/g1/1'));
  assert.ok(desk.manualPrompts.some(p => p.reason.includes('回执矛盾')));
});

test('代表更换：场次已使用则作罢；证实未放行且窗口有效则换发新签认的许可', () => {
  const consumed = makeDesk({ replaced: true });
  consumed.desk.issuePermit({ event: 'e1', group: 'g1', windowId: 'w1' });
  consumed.clock.set('2030-04-18T10:06:00Z');
  consumed.desk.loadRoster(consumed.rosterEnvelopes, consumed.rosterKey.publicJwk);
  assert.equal(slot(consumed.desk, 'g1').replacement.status, 'pending');
  consumed.desk.intake(consumed.fromTerminal({ id: 'm1', kind: 'admitted', window: 'w1', permit: 'e1/g1/1', at: '2030-04-18T10:07:00Z' }));
  assert.equal(slot(consumed.desk, 'g1').replacement.reason, '场次已使用，无需更换');
  assert.equal(slot(consumed.desk, 'g1').permits.length, 1);

  const cleared = makeDesk({ replaced: true });
  cleared.desk.issuePermit({ event: 'e1', group: 'g1', windowId: 'w1' });
  cleared.clock.set('2030-04-18T10:06:00Z');
  cleared.desk.loadRoster(cleared.rosterEnvelopes, cleared.rosterKey.publicJwk);
  cleared.desk.intake(cleared.fromTerminal({ id: 'm1', kind: 'settled', window: 'w1', permit: 'e1/g1/1', admission: null }));
  const replacement = slot(cleared.desk, 'g1').replacement;
  assert.equal(replacement.status, 'done');
  assert.equal(replacement.newPermitId, 'e1/g1/2');
  const permits = slot(cleared.desk, 'g1').permits;
  assert.equal(permits[1].attestationId, 'nom-2');
  assert.equal(permits[1].gate, 'glass'); // 同一有效排期内换发
});

test('终端身份无法证明的报文一律转人工，不入账', () => {
  const { desk, termA } = makeDesk();
  desk.issuePermit({ event: 'e1', group: 'g1', windowId: 'w1' });
  // 未知终端
  let result = desk.intake({ issuer: 'gk-x', payload: 'AA', signature: 'AA' });
  assert.equal(result.accepted, false);
  // 签名无效
  result = desk.intake(signEnvelope('gk-a', { id: 'm1', kind: 'closed', window: 'w1', at: '2030-04-18T10:00:00Z' }, generateKey().privateJwk));
  assert.equal(result.accepted, false);
  // 别厅终端报送本厅许可
  result = desk.intake(signEnvelope('gk-b', { id: 'm2', kind: 'admitted', window: 'w1', permit: 'e1/g1/1', at: '2030-04-18T10:00:00Z' }, termA.privateJwk));
  assert.equal(result.accepted, false);
  // 未知许可
  result = desk.intake(signEnvelope('gk-a', { id: 'm3', kind: 'admitted', window: 'w1', permit: 'e1/g1/99', at: '2030-04-18T10:00:00Z' }, termA.privateJwk));
  assert.equal(result.accepted, false);
  assert.equal(desk.manualPrompts.length, 4);
  assert.ok(desk.manualPrompts.every(p => p.reason.includes('无法证明')));
  assert.equal(desk.messages.length, 0);
});

test('排期换厅请求到 requestedAt 才生效，并作用于旧厅持证各方', () => {
  const { clock, desk } = makeDesk();
  desk.issuePermit({ event: 'e1', group: 'g1', windowId: 'w1' });
  desk.issuePermit({ event: 'e1', group: 'g2', windowId: 'w1' });
  desk.syncVenue([{ id: 'hall-45', event: 'e1', gate: 'glass', proposedGate: 'maple', proposedGateKey: 'gk-b', requestedAt: '2030-04-18T10:06:30Z' }]);
  assert.equal(desk.changes.size, 0); // 还没到点
  clock.set('2030-04-18T10:06:30Z');
  desk.tick();
  assert.equal(desk.changes.size, 2);
  assert.ok(desk.changes.has('hall-45/g1'));
  assert.ok(desk.changes.has('hall-45/g2'));
});
