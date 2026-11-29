import { randomUUID } from 'node:crypto';
import { openEnvelope, signEnvelope } from './envelope.mjs';

// 报名方（登记处）视角。
// 名册记录即报名方对"代表 + 场次"的签认：group/event/holder/key/effectiveAt/replaces。
// 姓名（display）与报名编号（id/holder）只是标签，绝不作为身份凭证；
// 身份只认名册签认指向的代表凭据公钥。
export function currentAttestation(roster, event, group, atMs) {
  const candidates = roster
    .filter(record => record.event === event && record.group === group && Date.parse(record.effectiveAt) <= atMs)
    .sort((a, b) => Date.parse(a.effectiveAt) - Date.parse(b.effectiveAt));
  return candidates.at(-1) ?? null;
}

export class Registry {
  constructor({ clock, keyPair }) {
    this.clock = clock;
    this.keyPair = keyPair;
    this.roster = []; // 验签后的名册签认
    this.attendance = []; // 公开体验登记
    this.usedCredentials = new Set(); // 当天凭据 nonce，防止重复登记
  }

  // 装入名册签认（信封需已用名册来源公钥验过，或在此验）。
  loadRoster(envelopes, rosterKey) {
    this.roster = envelopes.map(envelope => {
      const record = openEnvelope(envelope, rosterKey);
      if (!record) throw new Error('名册签认验签失败');
      return record;
    });
    return this.roster.length;
  }

  attestationFor(event, group) {
    return currentAttestation(this.roster, event, group, this.clock.now());
  }

  // 签发"当天的报名凭据"：仅依据名册中存在当日已生效的报名签认，与闭门许可链路完全无关。
  issueDayCredential(group, holder) {
    const known = this.roster.some(
      record => record.group === group && record.holder === holder && Date.parse(record.effectiveAt) <= this.clock.now(),
    );
    if (!known) throw new Error('名册中没有该报名方当日生效的报名签认');
    const record = {
      kind: 'day-credential',
      group,
      holder,
      day: this.clock.day(),
      nonce: randomUUID(),
      issuedAt: this.clock.iso(),
    };
    return signEnvelope('registry', record, this.keyPair.privateJwk);
  }

  // 公开体验登记：独立受理，不触碰闭门许可的任何状态。
  registerPublic(credentialEnvelope) {
    const record = openEnvelope(credentialEnvelope, this.keyPair.publicJwk);
    if (!record || record.kind !== 'day-credential') {
      return { ok: false, reason: '报名凭据无法验真' };
    }
    if (record.day !== this.clock.day()) {
      return { ok: false, reason: '报名凭据不是当天的' };
    }
    if (this.usedCredentials.has(record.nonce)) {
      return { ok: false, reason: '该凭据已登记过' };
    }
    this.usedCredentials.add(record.nonce);
    const entry = { group: record.group, holder: record.holder, at: this.clock.iso() };
    this.attendance.push(entry);
    return { ok: true, entry };
  }
}
