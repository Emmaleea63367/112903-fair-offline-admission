import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RehearsalClock } from '../src/clock.mjs';
import { generateKey, signEnvelope } from '../src/envelope.mjs';
import { GateTerminal } from '../src/terminal.mjs';

// 合成一套交接世界：发证台、名册、代表凭据各持密钥
function makeWorld() {
  const deskKey = generateKey();
  const rosterKey = generateKey();
  const holderKey = generateKey();
  const clock = new RehearsalClock('2030-04-18T09:20:00Z');
  const window = {
    id: 'w1', event: 'e1', gate: 'glass', gateKey: 'gk-a',
    windowStart: '2030-04-18T09:55:00Z', windowEnd: '2030-04-18T10:10:00Z',
  };
  const attestation = {
    id: 'nom-1', group: 'g1', event: 'e1', holder: 'h1', key: 'holder-1',
    effectiveAt: '2030-04-18T09:00:00Z',
  };
  const attestationEnvelope = signEnvelope('roster', attestation, rosterKey.privateJwk);
  const permit = {
    kind: 'permit', id: 'e1/g1/1', event: 'e1', group: 'g1', windowId: 'w1',
    gate: 'glass', gateKey: 'gk-a', attestationId: 'nom-1', holderKey: 'holder-1',
    windowStart: window.windowStart, windowEnd: window.windowEnd,
    issuedAt: '2030-04-18T09:20:00Z',
  };
  const permitEnvelope = signEnvelope('desk', permit, deskKey.privateJwk);
  const bundle = (overrides = {}) => signEnvelope('desk', {
    kind: 'handover', gate: 'glass', gateKey: 'gk-a', generatedAt: '2030-04-18T09:20:00Z',
    rosterKey: rosterKey.publicJwk,
    windows: [window],
    permits: [permitEnvelope],
    revocations: [],
    attestations: [attestationEnvelope],
    holders: { 'holder-1': holderKey.publicJwk },
    ...overrides,
  }, deskKey.privateJwk);
  const dir = mkdtempSync(join(tmpdir(), 'gate-test-'));
  const terminal = new GateTerminal({ gate: 'glass', gateKey: 'gk-a', deskKey: deskKey.publicJwk, clock, dir });
  return { deskKey, rosterKey, holderKey, clock, window, attestationEnvelope, permit, permitEnvelope, bundle, terminal, dir };
}

function present(world, { challengeId, proofEnvelope }) {
  return world.terminal.admit({
    permitEnvelope: world.permitEnvelope,
    attestationEnvelope: world.attestationEnvelope,
    challengeId,
    proofEnvelope,
  });
}

function answer(world, challenge, key = null) {
  return signEnvelope('holder-1', {
    challenge: challenge.nonce,
    context: world.terminal.contextFor(challenge),
  }, (key ?? world.holderKey).privateJwk);
}

test('厅口独立核验：有效许可 + 当前签认 + 挑战应答 ⇒ 放行', () => {
  const world = makeWorld();
  world.terminal.loadBundle(world.bundle());
  world.clock.set('2030-04-18T10:00:00Z');
  const challenge = world.terminal.issueChallenge(world.permit.id);
  const result = present(world, { challengeId: challenge.id, proofEnvelope: answer(world, challenge) });
  assert.equal(result.decision, 'ADMITTED');
  assert.equal(result.permit, 'e1/g1/1');
});

test('同一许可只能进入一次；进程重开后仍然不可用', () => {
  const world = makeWorld();
  world.terminal.loadBundle(world.bundle());
  world.clock.set('2030-04-18T10:00:00Z');
  const challenge = world.terminal.issueChallenge(world.permit.id);
  assert.equal(present(world, { challengeId: challenge.id, proofEnvelope: answer(world, challenge) }).decision, 'ADMITTED');
  const again = world.terminal.issueChallenge(world.permit.id);
  assert.equal(present(world, { challengeId: again.id, proofEnvelope: answer(world, again) }).reason, '许可已使用');
  // 重开：新实例读同一日志目录
  const reopened = new GateTerminal({
    gate: 'glass', gateKey: 'gk-a', deskKey: world.deskKey.publicJwk,
    clock: world.clock, dir: world.dir,
  });
  const challenge2 = reopened.issueChallenge(world.permit.id);
  const reused = reopened.admit({
    permitEnvelope: world.permitEnvelope,
    attestationEnvelope: world.attestationEnvelope,
    challengeId: challenge2.id,
    proofEnvelope: signEnvelope('holder-1', {
      challenge: challenge2.nonce, context: reopened.contextFor(challenge2),
    }, world.holderKey.privateJwk),
  });
  assert.equal(reused.decision, 'DENIED');
  assert.equal(reused.reason, '许可已使用');
  // 未送达的报文重开后仍在待回传队列
  assert.ok(reopened.outbox().some(item => item.id.includes('gk-a-m')));
});

test('挑战一次性：应答不符先烧掉挑战，重放同一挑战被拒', () => {
  const world = makeWorld();
  world.terminal.loadBundle(world.bundle());
  world.clock.set('2030-04-18T10:00:00Z');
  const challenge = world.terminal.issueChallenge(world.permit.id);
  const wrong = signEnvelope('holder-1', { challenge: challenge.nonce, context: '别的上下文' }, world.holderKey.privateJwk);
  const first = present(world, { challengeId: challenge.id, proofEnvelope: wrong });
  assert.equal(first.decision, 'MANUAL');
  const replay = present(world, { challengeId: challenge.id, proofEnvelope: answer(world, challenge) });
  assert.equal(replay.decision, 'DENIED');
  assert.equal(replay.reason, '挑战已使用');
});

test('窗口与撤回判定只看终端实际拿到的交接', () => {
  const world = makeWorld();
  world.terminal.loadBundle(world.bundle());
  // 窗口未开始
  let challenge = world.terminal.issueChallenge(world.permit.id);
  let result = present(world, { challengeId: challenge.id, proofEnvelope: answer(world, challenge) });
  assert.equal(result.reason, '窗口未开始');
  // 窗口已过
  world.clock.set('2030-04-18T10:10:00Z');
  challenge = world.terminal.issueChallenge(world.permit.id);
  result = present(world, { challengeId: challenge.id, proofEnvelope: answer(world, challenge) });
  assert.equal(result.reason, '窗口已过');
  // 撤回随新交接到达后，窗口内也拒
  const world2 = makeWorld();
  world2.terminal.loadBundle(world2.bundle({ revocations: [world2.permit.id] }));
  world2.clock.set('2030-04-18T10:00:00Z');
  challenge = world2.terminal.issueChallenge(world2.permit.id);
  result = present(world2, { challengeId: challenge.id, proofEnvelope: answer(world2, challenge) });
  assert.equal(result.reason, '许可已撤回');
});

test('许可只在被指定的厅口可用', () => {
  const world = makeWorld();
  const other = new GateTerminal({
    gate: 'maple', gateKey: 'gk-b', deskKey: world.deskKey.publicJwk, clock: world.clock,
    dir: mkdtempSync(join(tmpdir(), 'gate-test-')),
  });
  other.loadBundle(world.bundle({ gate: 'maple', gateKey: 'gk-b' }));
  world.clock.set('2030-04-18T10:00:00Z');
  const challenge = other.issueChallenge(world.permit.id);
  const result = other.admit({
    permitEnvelope: world.permitEnvelope,
    attestationEnvelope: world.attestationEnvelope,
    challengeId: challenge.id,
    proofEnvelope: signEnvelope('holder-1', {
      challenge: challenge.nonce, context: other.contextFor(challenge),
    }, world.holderKey.privateJwk),
  });
  assert.equal(result.decision, 'DENIED');
  assert.equal(result.reason, '非本厅许可');
});

test('无法证明终端身份、时间或许可归属 ⇒ 转人工', () => {
  const world = makeWorld();
  // 未装载交接包
  let result = present(world, { challengeId: 'x' });
  assert.equal(result.decision, 'MANUAL');
  assert.match(result.reason, /终端身份/);
  // 本地时钟早于交接时间
  const skewed = new GateTerminal({
    gate: 'glass', gateKey: 'gk-a', deskKey: world.deskKey.publicJwk,
    clock: new RehearsalClock('2030-04-18T08:00:00Z'),
    dir: mkdtempSync(join(tmpdir(), 'gate-test-')),
  });
  skewed.loadBundle(world.bundle());
  result = skewed.admit({ permitEnvelope: world.permitEnvelope, challengeId: 'x' });
  assert.equal(result.decision, 'MANUAL');
  assert.match(result.reason, /时间/);
  // 代表凭据与签认归属对不上
  world.terminal.loadBundle(world.bundle());
  world.clock.set('2030-04-18T10:00:00Z');
  const challenge = world.terminal.issueChallenge(world.permit.id);
  const stranger = generateKey();
  result = present(world, { challengeId: challenge.id, proofEnvelope: answer(world, challenge, stranger) });
  assert.equal(result.decision, 'MANUAL');
  assert.match(result.reason, /许可归属/);
});

test('交接包只接受发给本终端且签名有效的', () => {
  const world = makeWorld();
  const other = new GateTerminal({
    gate: 'maple', gateKey: 'gk-b', deskKey: world.deskKey.publicJwk, clock: world.clock,
    dir: mkdtempSync(join(tmpdir(), 'gate-test-')),
  });
  assert.throws(() => other.loadBundle(world.bundle()), /不是发给本终端/);
  const forged = signEnvelope('desk', { kind: 'handover', gate: 'glass', gateKey: 'gk-a', generatedAt: '2030-04-18T09:20:00Z' }, generateKey().privateJwk);
  assert.throws(() => world.terminal.loadBundle(forged), /无法验真/);
});

test('窗口关闭产出 closed 与每份许可的 settled，重开后不重复结算', () => {
  const world = makeWorld();
  world.terminal.loadBundle(world.bundle());
  world.clock.set('2030-04-18T10:00:00Z');
  const challenge = world.terminal.issueChallenge(world.permit.id);
  present(world, { challengeId: challenge.id, proofEnvelope: answer(world, challenge) });
  world.clock.set('2030-04-18T10:09:30Z');
  const envelopes = world.terminal.closeWindow('w1');
  const kinds = envelopes.map(envelope => JSON.parse(Buffer.from(envelope.payload, 'base64url')).kind);
  assert.deepEqual(kinds, ['closed', 'settled']);
  const settled = JSON.parse(Buffer.from(envelopes[1].payload, 'base64url'));
  assert.equal(settled.permit, 'e1/g1/1');
  assert.ok(settled.admission);
  // 重开后再次关闭：已结算的许可不重复出 settled
  const reopened = new GateTerminal({
    gate: 'glass', gateKey: 'gk-a', deskKey: world.deskKey.publicJwk,
    clock: world.clock, dir: world.dir,
  });
  const again = reopened.closeWindow('w1');
  assert.deepEqual(again.map(envelope => JSON.parse(Buffer.from(envelope.payload, 'base64url')).kind), ['closed']);
});
