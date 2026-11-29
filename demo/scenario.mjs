import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openFeeds } from '../lab/feeds.mjs';
import { createApp } from '../src/app.mjs';
import { GateTerminal } from '../src/terminal.mjs';
import { RehearsalClock } from '../src/clock.mjs';

// 端到端演练：报名方、发证台、厅口三方串行。
// 时间以可推进的本地演练时钟为准；gate-a 是地下原厅的离线终端，
// 它的报文由演练脚本选择送达时刻与顺序（模拟没联网时的延迟与乱序）。

const decode = envelope => JSON.parse(Buffer.from(envelope.payload, 'base64url').toString('utf8'));

function say(step, text) {
  console.log(`\n[${step}] ${text}`);
}

function show(text, data) {
  console.log(`    ${text}`, data === undefined ? '' : JSON.stringify(data));
}

const lab = await openFeeds();
const labBase = `http://127.0.0.1:${lab.address().port}`;
const runDir = mkdtempSync(join(tmpdir(), 'admission-demo-'));
const app = await createApp({ labBase, runDir, clockStart: '2030-04-18T09:00:00Z' });
const { clock, desk, registry } = app;

const failures = [];
function check(label, condition, detail) {
  if (condition) {
    console.log(`    ✔ ${label}`);
  } else {
    failures.push(label);
    console.log(`    ✘ ${label}`, detail === undefined ? '' : JSON.stringify(detail));
  }
}

// 把离线终端的报文按挑选条件送达发证台
function deliver(terminal, predicate, note) {
  const picked = terminal.outbox().filter(item => predicate(decode(item.envelope)));
  for (const item of picked) desk.intake(item.envelope);
  terminal.markSent(picked.map(item => item.id));
  if (note) show(note + `（${picked.length} 条）`);
  return picked.map(item => item.envelope);
}

const slotOf = group => desk.slots().find(slot => slot.group === group);
const changeOf = (group, id) => slotOf(group).changes.find(change => change.id === id);

try {
  say('09:00', '场务开机，同步名册签认与排期；公开体验开始登记');
  await app.sync();
  const northbayPermit = desk.issuePermit({ event: 'optics', group: 'northbay', windowId: 'hall-44' });
  show('签发闭门许可', { id: northbayPermit.id, 签认: northbayPermit.attestationId, 厅: northbayPermit.gate });
  const dayPass = registry.issueDayCredential('northbay', 'mr-29');
  show('公开体验登记（按当天报名凭据）', registry.registerPublic(dayPass));

  say('09:20', '另一采购团的签认生效，补发许可；向地下原厅终端做离线交接');
  clock.set('2030-04-18T09:20:00Z');
  const eastwindPermit = desk.issuePermit({ event: 'optics', group: 'eastwind', windowId: 'hall-44' });
  show('签发闭门许可', { id: eastwindPermit.id, 签认: eastwindPermit.attestationId });
  const gateA = app.openTerminal('glass', 'gate-a');
  show('gate-a 装入交接包', gateA.loadBundle(desk.bundleFor('gate-a')));
  show('交接包只含已生效签认（nom-2 尚未生效，不在其内）',
    decode(desk.bundleFor('gate-a')).attestations.map(decode).map(record => record.id));

  say('10:06', '报名方更换代表（nom-2 替换 nom-1）。旧端离线，撤回无法送达');
  clock.set('2030-04-18T10:06:00Z');
  await app.sync();
  check('代表更换挂起：旧许可等待撤回证实', slotOf('northbay').replacement.status === 'pending');
  show('更换状态', slotOf('northbay').replacement);

  say('10:06:30', '客服请求把闭门场次换到 maple 厅（hall-45）');
  clock.set('2030-04-18T10:06:30Z');
  await app.sync();
  check('换厅挂起：旧厅终端未回执，暂不可知',
    changeOf('northbay', 'hall-45/northbay').reason.includes('暂不可知'),
    changeOf('northbay', 'hall-45/northbay'));
  check('此时不会另发同时能用的许可', slotOf('northbay').permits.length === 1);

  say('10:08:11', '地下原厅：旧代表凭旧许可到场。终端只认它拿到的交接，独立核验后放行');
  clock.set('2030-04-18T10:08:11Z');
  const challenge = gateA.issueChallenge(northbayPermit.id);
  const proof = await app.holder('holder-a').prove(challenge, gateA.contextFor(challenge));
  const attestationOf = id => desk.rosterEnvelopes.find(envelope => decode(envelope).id === id);
  const admission = gateA.admit({
    permitEnvelope: northbayPermit.envelope,
    attestationEnvelope: attestationOf('nom-1'),
    challengeId: challenge.id,
    proofEnvelope: proof,
  });
  check('旧端独立放行（它没收到撤回）', admission.decision === 'ADMITTED', admission);

  say('10:09:30', '原厅窗口关闭，终端落盘 closed 与每份许可的 settled');
  clock.set('2030-04-18T10:09:30Z');
  gateA.closeWindow('hall-44');
  show('gate-a 待回传报文', gateA.outbox().map(item => decode(item.envelope).kind));

  say('10:10:05', '窗口已过，原厅终端还没回执：时限届满本身不能证明未使用');
  clock.set('2030-04-18T10:10:05Z');
  check('northbay 换厅仍挂起：窗口已过但未证实',
    changeOf('northbay', 'hall-45/northbay').reason.includes('时限届满'),
    changeOf('northbay', 'hall-45/northbay'));
  check('eastwind 许可状态是“窗口已过仍未证实”',
    slotOf('eastwind').permits[0].truth === 'expired-unknown', slotOf('eastwind').permits);

  say('10:12:00', 'closed 送到（放行回执还在路上）。停止放行 ≠ 没人进去过');
  clock.set('2030-04-18T10:12:00Z');
  deliver(gateA, message => message.kind === 'closed', '送达 closed');
  check('换厅仍挂起：已停止放行但未证实无人进入',
    changeOf('northbay', 'hall-45/northbay').reason.includes('未证实无人进入'),
    changeOf('northbay', 'hall-45/northbay'));

  say('10:12:23', '放行回执送到：旧端其实已放行，换厅失败');
  clock.set('2030-04-18T10:12:23Z');
  const [admittedEnvelope] = deliver(gateA, message => message.kind === 'admitted', '送达 admitted');
  check('换厅失败原因：旧端已放行', changeOf('northbay', 'hall-45/northbay').reason === '旧端已放行');
  check('真实放行发生在 glass 厅', slotOf('northbay').actualAdmission.gate === 'glass');
  check('代表更换作罢：场次已使用', slotOf('northbay').replacement.reason === '场次已使用，无需更换');

  say('10:13:00/01', '两份 settled 补送到（窗口后的补交回执，照常入库对账）');
  clock.set('2030-04-18T10:13:00Z');
  deliver(gateA, message => message.kind === 'settled' && message.permit === 'optics/northbay/1');
  clock.set('2030-04-18T10:13:01Z');
  deliver(gateA, message => message.kind === 'settled' && message.permit === 'optics/eastwind/1');
  check('eastwind 证实未放行', slotOf('eastwind').permits[0].truth === 'clear');
  check('但新厅暂无有效排期，换厅失败', changeOf('eastwind', 'hall-45/eastwind').reason.includes('暂无有效排期'),
    changeOf('eastwind', 'hall-45/eastwind'));

  say('10:15', '场务办理新场次：optics 在 maple 加开 10:30–10:45；eastwind 重新换厅');
  clock.set('2030-04-18T10:15:00Z');
  desk.addWindow({
    id: 'hall-47', event: 'optics', gate: 'maple', gateKey: 'gate-b',
    windowStart: '2030-04-18T10:30:00Z', windowEnd: '2030-04-18T10:45:00Z',
  });
  const retry = desk.requestHallChange({
    id: 'hall-47/eastwind', event: 'optics', group: 'eastwind',
    proposedGate: 'maple', proposedGateKey: 'gate-b', requestedAt: clock.iso(),
  });
  check('证实未放行 + 有效排期 ⇒ 换厅成功', retry.status === 'completed', retry);
  show('新许可', retry.newPermitId);
  const gateB = app.openTerminal('maple', 'gate-b');
  gateB.loadBundle(desk.bundleFor('gate-b'));

  say('10:31', 'maple 厅：先有人拿对不上归属的代表凭据 ⇒ 人工；公开登记照常；真正代表随后入场');
  clock.set('2030-04-18T10:31:00Z');
  const moved = desk.permits.get(retry.newPermitId);
  const challengeX = gateB.issueChallenge(moved.id);
  const proofB = await app.holder('holder-b').prove(challengeX, gateB.contextFor(challengeX));
  const manual = gateB.admit({
    permitEnvelope: moved.envelope,
    attestationEnvelope: attestationOf('nom-3'),
    challengeId: challengeX.id,
    proofEnvelope: proofB,
  });
  check('许可归属无法证明 ⇒ 转人工', manual.decision === 'MANUAL', manual);
  const stillOpen = registry.registerPublic(registry.issueDayCredential('eastwind', 'mr-12'));
  check('公开体验登记照常独立开放', stillOpen.ok === true, stillOpen);
  const challengeB = gateB.issueChallenge(moved.id);
  const proofC = await app.holder('holder-c').prove(challengeB, gateB.contextFor(challengeB));
  const admissionB = gateB.admit({
    permitEnvelope: moved.envelope,
    attestationEnvelope: attestationOf('nom-3'),
    challengeId: challengeB.id,
    proofEnvelope: proofC,
  });
  check('新厅放行', admissionB.decision === 'ADMITTED', admissionB);
  deliver(gateB, () => true, 'gate-b 在线，回执即时送达');

  say('10:32', '时钟异常的终端与来路不明的报文都转人工，不误判');
  const skewed = new GateTerminal({
    gate: 'maple', gateKey: 'gate-c', deskKey: desk.publicJwk,
    clock: new RehearsalClock('2030-04-18T08:00:00Z'),
    dir: join(runDir, 'terminals', 'gate-c'),
  });
  desk.registerTerminal('gate-c', skewed.publicJwk, 'maple');
  skewed.loadBundle(desk.bundleFor('gate-c'));
  const skewedResult = skewed.admit({ permitEnvelope: moved.envelope, challengeId: 'x' });
  check('终端时间无法证明 ⇒ 转人工', skewedResult.decision === 'MANUAL' && skewedResult.reason.includes('时间'), skewedResult);
  const forged = desk.intake({ issuer: 'gate-x', payload: 'AA', signature: 'AA' });
  check('未知终端报文 ⇒ 转人工', forged.accepted === false && desk.manualPrompts.at(-1).reason.includes('终端身份'));

  say('10:33', '重复换厅请求与重复报文都是幂等的');
  const again = desk.requestHallChange({
    id: 'hall-45/northbay', event: 'optics', group: 'northbay',
    proposedGate: 'maple', proposedGateKey: 'gate-b', requestedAt: '2030-04-18T10:06:30Z',
  });
  check('重复请求返回原结果（旧端已放行）', again.status === 'failed' && again.reason === '旧端已放行', again);
  const dup = desk.intake(admittedEnvelope);
  check('重复报文被忽略', dup.duplicate === true && desk.duplicatesIgnored > 0, dup);

  say('10:45', 'maple 厅窗口关闭；gate-a 进程重开，同一许可不能再用');
  clock.set('2030-04-18T10:45:00Z');
  gateB.closeWindow('hall-47');
  deliver(gateB, () => true);
  const reopened = new GateTerminal({
    gate: 'glass', gateKey: 'gate-a', deskKey: desk.publicJwk, clock,
    keyPair: gateA.keyPair, dir: gateA.dir,
  });
  const reuse = reopened.admit({ permitEnvelope: northbayPermit.envelope, challengeId: 'any' });
  check('重开后旧许可仍不可用', reuse.decision === 'DENIED' && reuse.reason === '许可已使用', reuse);

  say('对账', '场务看到的场次现状与补交回执');
  const report = desk.reconciliation();
  for (const slot of report.slots) {
    show(`${slot.event}/${slot.group}`, {
      许可: slot.permits.map(p => `${p.id}@${p.gate}:${p.truth}`),
      实际放行: slot.actualAdmission,
      换厅: slot.changes.map(c => `${c.id}→${c.status}${c.reason ? `（${c.reason}）` : ''}`),
      代表更换: slot.replacement && `${slot.replacement.status}${slot.replacement.reason ? `（${slot.replacement.reason}）` : ''}`,
    });
  }
  show('窗口后补交的回执', report.lateReceipts.map(r => r.id));
  show('人工处理提示', report.manualPrompts.map(p => p.reason));
  check('northbay 真实放行在 glass', report.slots.find(s => s.group === 'northbay').actualAdmission.gate === 'glass');
  check('eastwind 真实放行在 maple', report.slots.find(s => s.group === 'eastwind').actualAdmission.gate === 'maple');
  check('补交回执已标注', report.lateReceipts.length >= 3, report.lateReceipts);
} finally {
  lab.close();
}

if (failures.length) {
  console.error(`\n演练未通过：\n - ${failures.join('\n - ')}`);
  process.exit(1);
}
console.log('\n演练通过。');
