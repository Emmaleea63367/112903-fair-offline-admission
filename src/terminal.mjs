import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, fsyncSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { generateKey, openEnvelope, signEnvelope } from './envelope.mjs';
import { currentAttestation } from './registry.mjs';

const CHALLENGE_TTL_MS = 120_000;

// 厅口终端。只凭它实际拿到的交接（排期、许可、撤回、名册签认、代表公钥）判定；
// 一切判定用本地演练时钟。操作日志先落盘（fsync）再返回结果，
// 因此进程重开不会让同一许可重新可用，未送达的报文也不会丢。
export class GateTerminal {
  constructor({ gate, gateKey, deskKey, clock, dir, keyPair }) {
    this.gate = gate;
    this.gateKey = gateKey;
    this.deskKey = deskKey; // 发证台公钥（终端配发时写入）
    this.clock = clock;
    this.dir = dir;
    this.keyPair = keyPair ?? generateKey();
    mkdirSync(dir, { recursive: true });
    this.logFile = join(dir, 'log.jsonl');
    // 以下状态全部由持久日志重放得到
    this.counter = 0;
    this.bundle = null; // { record, permits: Map, attestations: [] }
    this.revocations = new Set();
    this.challenges = new Map(); // id -> { permitId, nonce, expiresAt, consumed }
    this.used = new Map(); // permitId -> { at, messageId }
    this.settled = new Map(); // permitId -> admissionMessageId | null
    this.pendingMessages = new Map(); // messageId -> 待回传报文（信封）
    this.#replay();
  }

  get publicJwk() {
    return this.keyPair.publicJwk;
  }

  #applyBundle(record) {
    const permits = new Map();
    for (const envelope of record.permits ?? []) {
      const permit = openEnvelope(envelope, this.deskKey);
      if (permit) permits.set(permit.id, permit);
    }
    const attestations = [];
    for (const envelope of record.attestations ?? []) {
      const attestation = openEnvelope(envelope, record.rosterKey);
      if (attestation) attestations.push(attestation);
    }
    this.bundle = { record, permits, attestations };
    for (const id of record.revocations ?? []) this.revocations.add(id);
  }

  #messageEnvelope(message) {
    // Ed25519 与规范 JSON 都是确定性的，重放日志可重建同一信封
    return signEnvelope(this.gateKey, message, this.keyPair.privateJwk);
  }

  #replay() {
    if (!existsSync(this.logFile)) return;
    const sent = new Set();
    for (const line of readFileSync(this.logFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      this.counter = Math.max(this.counter, entry.seq);
      if (entry.kind === 'bundle') this.#applyBundle(entry.bundle.record);
      else if (entry.kind === 'challenge') this.challenges.set(entry.challenge.id, { ...entry.challenge, consumed: false });
      else if (entry.kind === 'challenge-used') {
        const challenge = this.challenges.get(entry.challengeId);
        if (challenge) challenge.consumed = true;
      } else if (entry.kind === 'admitted') {
        this.used.set(entry.message.permit, { at: entry.message.at, messageId: entry.message.id });
        this.pendingMessages.set(entry.message.id, this.#messageEnvelope(entry.message));
      } else if (entry.kind === 'closed' || entry.kind === 'settled') {
        if (entry.kind === 'settled') this.settled.set(entry.message.permit, entry.message.admission);
        this.pendingMessages.set(entry.message.id, this.#messageEnvelope(entry.message));
      } else if (entry.kind === 'sent') sent.add(entry.messageId);
    }
    for (const id of sent) this.pendingMessages.delete(id);
  }

  #append(kind, fields) {
    const entry = { seq: this.counter + 1, kind, ...fields };
    const fd = openSync(this.logFile, 'a');
    try {
      appendFileSync(fd, `${JSON.stringify(entry)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.counter = entry.seq;
    return entry;
  }

  #emitMessage(kind, fields) {
    const message = { id: `${this.gateKey}-m${this.counter + 1}`, kind, at: this.clock.iso(), ...fields };
    this.#append(kind, { message });
    const envelope = this.#messageEnvelope(message);
    this.pendingMessages.set(message.id, envelope);
    return { message, envelope };
  }

  // 离线交接：装入发证台签发的交接包。只接受发给本终端、且发证台签名有效的包。
  loadBundle(bundleEnvelope) {
    const record = openEnvelope(bundleEnvelope, this.deskKey);
    if (!record || record.kind !== 'handover') throw new Error('交接包无法验真');
    if (record.gateKey !== this.gateKey) throw new Error('交接包不是发给本终端的');
    this.#append('bundle', { bundle: { envelope: bundleEnvelope, record } });
    this.#applyBundle(record);
    return {
      windows: record.windows.length,
      permits: record.permits.length,
      revocations: record.revocations.length,
    };
  }

  // 终端生成的一次性挑战。签发即落盘，重开后不会重发同一挑战。
  issueChallenge(permitId) {
    const challenge = {
      id: `ch-${randomUUID()}`,
      permitId,
      nonce: randomUUID(),
      issuedAt: this.clock.iso(),
      expiresAt: new Date(this.clock.now() + CHALLENGE_TTL_MS).toISOString(),
    };
    this.#append('challenge', { challenge });
    this.challenges.set(challenge.id, { ...challenge, consumed: false });
    return challenge;
  }

  // 挑战应答中要求代表签认的业务上下文，把应答绑到本厅口、许可与挑战。
  contextFor(challenge) {
    return `permit:${challenge.permitId}|gate:${this.gate}|challenge:${challenge.id}`;
  }

  // 闭门放行核验。返回 { decision: 'ADMITTED' | 'DENIED' | 'MANUAL', reason }。
  // 无法证明终端身份、时间或许可归属时给 MANUAL（转人工），其余不符给 DENIED。
  admit({ permitEnvelope, attestationEnvelope, challengeId, proofEnvelope }) {
    const now = this.clock.now();
    if (!this.bundle) return { decision: 'MANUAL', reason: '终端身份无法证明：未装载有效交接包' };
    if (now < Date.parse(this.bundle.record.generatedAt)) {
      return { decision: 'MANUAL', reason: '终端时间无法证明：本地时钟早于交接时间' };
    }
    const permit = openEnvelope(permitEnvelope, this.deskKey);
    if (!permit || permit.kind !== 'permit') return { decision: 'DENIED', reason: '许可签名无效' };
    if (permit.gate !== this.gate || permit.gateKey !== this.gateKey) {
      return { decision: 'DENIED', reason: '非本厅许可' };
    }
    if (!this.bundle.permits.has(permit.id)) return { decision: 'DENIED', reason: '许可不在本终端交接内' };
    if (this.revocations.has(permit.id)) return { decision: 'DENIED', reason: '许可已撤回' };
    if (this.used.has(permit.id)) return { decision: 'DENIED', reason: '许可已使用' };
    const window = (this.bundle.record.windows ?? []).find(item => item.id === permit.windowId);
    if (!window) return { decision: 'MANUAL', reason: '许可归属无法证明：排期未知' };
    if (now < Date.parse(window.windowStart) || now < Date.parse(permit.windowStart)) {
      return { decision: 'DENIED', reason: '窗口未开始' };
    }
    if (now >= Date.parse(window.windowEnd) || now >= Date.parse(permit.windowEnd)) {
      return { decision: 'DENIED', reason: '窗口已过' };
    }
    const challenge = this.challenges.get(challengeId);
    if (!challenge || challenge.permitId !== permit.id) return { decision: 'DENIED', reason: '挑战无效' };
    if (challenge.consumed) return { decision: 'DENIED', reason: '挑战已使用' };
    if (now > Date.parse(challenge.expiresAt)) return { decision: 'DENIED', reason: '挑战已过期' };
    // 挑战一次性：无论后续核验成败都先落盘消费，防止重放
    this.#append('challenge-used', { challengeId });
    challenge.consumed = true;

    const attestation = openEnvelope(attestationEnvelope, this.bundle.record.rosterKey);
    if (!attestation || attestation.event !== permit.event || attestation.group !== permit.group) {
      return { decision: 'MANUAL', reason: '许可归属无法证明：签认与许可不符' };
    }
    if (!this.bundle.attestations.some(item => item.id === attestation.id)) {
      return { decision: 'MANUAL', reason: '许可归属无法证明：签认不在交接内' };
    }
    const current = currentAttestation(this.bundle.attestations, permit.event, permit.group, now);
    if (!current || current.id !== attestation.id || current.id !== permit.attestationId) {
      return { decision: 'MANUAL', reason: '许可归属无法证明：签认非当前有效' };
    }
    const holderKey = this.bundle.record.holders?.[current.key];
    const proof = holderKey ? openEnvelope(proofEnvelope, holderKey) : null;
    if (!proof || proof.issuer !== current.key) {
      return { decision: 'MANUAL', reason: '许可归属无法证明：代表凭据不符' };
    }
    if (proof.challenge !== challenge.nonce || proof.context !== this.contextFor(challenge)) {
      return { decision: 'MANUAL', reason: '许可归属无法证明：挑战应答不符' };
    }
    const { message, envelope } = this.#emitMessage('admitted', {
      window: permit.windowId,
      permit: permit.id,
      challengeId,
      holder: current.key,
    });
    this.used.set(permit.id, { at: message.at, messageId: message.id });
    return { decision: 'ADMITTED', reason: '放行', permit: permit.id, message: envelope };
  }

  // 窗口关闭：落盘 closed（counterThrough 是终端已保存到的操作序号），
  // 并对该窗口的每份许可给出最终消费事实 settled（放行回执编号或 null）。
  closeWindow(windowId) {
    if (!this.bundle) throw new Error('未装载交接包');
    // counterThrough 取关闭条目自身将占用的操作序号
    const closed = this.#emitMessage('closed', { window: windowId, counterThrough: this.counter + 1 });
    const envelopes = [closed.envelope];
    for (const [permitId, permit] of this.bundle.permits) {
      if (permit.windowId !== windowId || this.settled.has(permitId)) continue;
      const admission = this.used.get(permitId)?.messageId ?? null;
      const settled = this.#emitMessage('settled', { window: windowId, permit: permitId, admission });
      this.settled.set(permitId, admission);
      envelopes.push(settled.envelope);
    }
    return envelopes;
  }

  // 查看待回传报文（不取走）。离线期间由演练方选择何时、按什么顺序送达发证台。
  outbox() {
    return [...this.pendingMessages.entries()].map(([id, envelope]) => ({ id, envelope }));
  }

  // 落盘"已送达"，重开后不会重复送达。
  markSent(ids) {
    for (const id of ids) {
      if (!this.pendingMessages.has(id)) continue;
      this.#append('sent', { messageId: id });
      this.pendingMessages.delete(id);
    }
  }

  // 取走全部待回传报文并落盘"已送达"。
  drainOutbox() {
    const envelopes = [...this.pendingMessages.values()];
    this.markSent([...this.pendingMessages.keys()]);
    return envelopes;
  }
}
