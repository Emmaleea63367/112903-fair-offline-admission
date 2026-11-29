import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openFeeds } from '../lab/feeds.mjs';
import { createApp } from '../src/app.mjs';
import { openService } from '../src/service.mjs';

const decode = envelope => JSON.parse(Buffer.from(envelope.payload, 'base64url').toString('utf8'));

async function boot(t, clockStart = '2030-04-18T09:00:00Z') {
  const lab = await openFeeds();
  const runDir = mkdtempSync(join(tmpdir(), 'admission-test-'));
  const app = await createApp({
    labBase: `http://127.0.0.1:${lab.address().port}`,
    runDir,
    clockStart,
  });
  t.after(() => lab.close());
  return { lab, app };
}

test('回放合成厅口报文：乱序与补交到达后，场次现状与真实放行厅口仍准确', async t => {
  const { app } = await boot(t);
  const { clock, desk } = app;
  await app.sync();
  desk.issuePermit({ event: 'optics', group: 'northbay', windowId: 'hall-44' });
  clock.set('2030-04-18T09:20:00Z');
  desk.issuePermit({ event: 'optics', group: 'eastwind', windowId: 'hall-44' });
  // 代表更换生效；换厅请求到点
  clock.set('2030-04-18T10:06:00Z');
  await app.sync();
  assert.equal(desk.slots().find(s => s.group === 'northbay').replacement.status, 'pending');
  clock.set('2030-04-18T10:06:30Z');
  desk.tick();
  // 按台账收到时刻回放 gate-a 的合成报文（乱序：closed 先于 admitted）
  const envelopes = await fetch(`${app.lab.base}/sources/gate-a/records`).then(reply => reply.json());
  const feed = new Map(envelopes.map(envelope => [decode(envelope).id, envelope]));
  for (const id of ['g-close', 'g-entry', 'g-settle', 'g-unused']) {
    clock.set(decode(feed.get(id)).observedAt);
    const result = desk.intake(feed.get(id));
    assert.equal(result.accepted, true, id);
  }
  const report = desk.reconciliation();
  const northbay = report.slots.find(s => s.group === 'northbay');
  const eastwind = report.slots.find(s => s.group === 'eastwind');
  // 真实放行发生在原厅 glass，时刻以放行回执为准
  assert.equal(northbay.actualAdmission.gate, 'glass');
  assert.equal(northbay.actualAdmission.at, '2030-04-18T10:08:11Z');
  assert.equal(northbay.changes.find(c => c.id === 'hall-45/northbay').reason, '旧端已放行');
  assert.equal(northbay.replacement.reason, '场次已使用，无需更换');
  // eastwind 证实未放行，但新厅暂无有效排期
  assert.equal(eastwind.permits[0].truth, 'clear');
  assert.match(eastwind.changes.find(c => c.id === 'hall-45/eastwind').reason, /暂无有效排期/);
  // 窗口后补交的回执全部标注在案
  assert.deepEqual(report.lateReceipts.map(r => r.id).sort(), ['g-entry', 'g-settle', 'g-unused']);
});

test('场务控制台接口：同步、许可、交接、公开登记、对账', async t => {
  const { app } = await boot(t);
  const server = await openService(app);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  assert.equal((await fetch(`${base}/health`)).status, 200);
  const sync = await (await post('/desk/sync', {})).json();
  assert.deepEqual(sync, { roster: 3, venue: 3 });

  // 公开体验：当天报名凭据登记，与闭门链路无关
  const { credential } = await (await post('/registry/day-credentials', { group: 'northbay', holder: 'mr-29' })).json();
  const registered = await post('/public/register', { credential });
  assert.equal(registered.status, 201);
  assert.equal((await post('/public/register', { credential })).status, 409); // 重复登记

  // 闭门许可与离线交接
  const permit = await (await post('/desk/permits', { event: 'optics', group: 'northbay', windowId: 'hall-44' })).json();
  assert.equal(permit.id, 'optics/northbay/1');
  app.openTerminal('glass', 'gate-a');
  const handover = await post('/desk/handovers', { gateKey: 'gate-a' });
  assert.equal(handover.status, 200);
  assert.equal(decode(await handover.json()).kind, 'handover');

  // 新场次与换厅请求
  const session = await post('/desk/sessions', {
    id: 'hall-47', event: 'optics', gate: 'maple', gateKey: 'gate-b',
    windowStart: '2030-04-18T10:30:00Z', windowEnd: '2030-04-18T10:45:00Z',
  });
  assert.equal(session.status, 201);
  const change = await (await post('/desk/hall-changes', {
    id: 'c1', event: 'optics', group: 'northbay',
    proposedGate: 'maple', proposedGateKey: 'gate-b', requestedAt: '2030-04-18T09:30:00Z',
  })).json();
  assert.equal(change.status, 'pending'); // 旧端未证实，不能另发
  const slots = await (await fetch(`${base}/desk/slots`)).json();
  assert.equal(slots.find(s => s.group === 'northbay').permits.length, 1);

  // 推进演练时钟，对账可读
  await post('/clock', { set: '2030-04-18T10:11:00Z' });
  const report = await (await fetch(`${base}/desk/reconciliation`)).json();
  assert.equal(report.slots.find(s => s.group === 'northbay').permits[0].truth, 'expired-unknown');
  const now = await (await fetch(`${base}/clock`)).json();
  assert.equal(now.now, '2030-04-18T10:11:00.000Z');
});

test('资料服务停止后，厅口凭交接包独立核验放行', async t => {
  const { app, lab } = await boot(t);
  await app.sync();
  const permit = app.desk.issuePermit({ event: 'optics', group: 'northbay', windowId: 'hall-44' });
  const terminal = app.openTerminal('glass', 'gate-a');
  terminal.loadBundle(app.desk.bundleFor('gate-a'));
  app.clock.set('2030-04-18T10:00:00Z');
  const challenge = terminal.issueChallenge(permit.id);
  const proof = await app.holder('holder-a').prove(challenge, terminal.contextFor(challenge));
  lab.close(); // 资料服务停止（演练密钥随之作废），厅口链路不受影响
  const attestationEnvelope = app.desk.rosterEnvelopes.find(envelope => decode(envelope).id === 'nom-1');
  const result = terminal.admit({
    permitEnvelope: permit.envelope,
    attestationEnvelope,
    challengeId: challenge.id,
    proofEnvelope: proof,
  });
  assert.equal(result.decision, 'ADMITTED');
});
