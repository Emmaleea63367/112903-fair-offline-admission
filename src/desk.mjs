import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { generateKey, openEnvelope, signEnvelope } from './envelope.mjs';
import { currentAttestation } from './registry.mjs';

// 发证台（场务）。签发终端可独立核验的许可；按自己的排期与撤回信息办理
// 新场次、代表更换、离线交接和事后对账。
//
// 换厅/换代表的铁律：旧端还可以独立放行时，绝不另发一份同时能用的闭门许可。
// 只有"证实未放行"（旧端签认的 settled:null）才能在有效排期内把机会交给新厅或新代表。
// 旧端"已停止放行"不等于没人进去过；窗口时限届满本身也不能证明未使用。

export class Desk {
  constructor({ clock, keyPair, stateFile }) {
    this.clock = clock;
    this.keyPair = keyPair ?? generateKey();
    this.stateFile = stateFile ?? null;
    this.windows = new Map(); // id -> 排期窗口
    this.permits = new Map(); // id -> 许可（含信封）
    this.roster = []; // 名册签认（解码后）
    this.rosterEnvelopes = [];
    this.rosterKey = null;
    this.holderKeys = {}; // 代表凭据来源 -> 公开 JWK
    this.terminalKeys = new Map(); // gateKey -> { gate, jwk }
    this.messages = []; // 已入库的终端报文（含 observedAt）
    this.seenMessages = new Set();
    this.duplicatesIgnored = 0;
    this.revocations = new Set(); // 已请求撤回的许可
    this.changes = new Map(); // 换厅请求 id -> 记录
    this.venueRequests = new Map(); // 排期里的换厅请求（未到 requestedAt 先挂着）
    this.replacements = new Map(); // 场次槽 -> 代表更换记录
    this.manualPrompts = []; // 人工处理提示
    if (this.stateFile && existsSync(this.stateFile)) this.#load();
  }

  get publicJwk() {
    return this.keyPair.publicJwk;
  }

  #load() {
    const state = JSON.parse(readFileSync(this.stateFile, 'utf8'));
    this.windows = new Map(state.windows);
    this.permits = new Map(state.permits);
    this.roster = state.roster;
    this.rosterEnvelopes = state.rosterEnvelopes;
    this.rosterKey = state.rosterKey;
    this.holderKeys = state.holderKeys;
    this.terminalKeys = new Map(state.terminalKeys);
    this.messages = state.messages;
    this.seenMessages = new Set(state.seenMessages);
    this.duplicatesIgnored = state.duplicatesIgnored;
    this.revocations = new Set(state.revocations);
    this.changes = new Map(state.changes);
    this.venueRequests = new Map(state.venueRequests);
    this.replacements = new Map(state.replacements);
    this.manualPrompts = state.manualPrompts;
  }

  #save() {
    if (!this.stateFile) return;
    const state = {
      windows: [...this.windows],
      permits: [...this.permits],
      roster: this.roster,
      rosterEnvelopes: this.rosterEnvelopes,
      rosterKey: this.rosterKey,
      holderKeys: this.holderKeys,
      terminalKeys: [...this.terminalKeys],
      messages: this.messages,
      seenMessages: [...this.seenMessages],
      duplicatesIgnored: this.duplicatesIgnored,
      revocations: [...this.revocations],
      changes: [...this.changes],
      venueRequests: [...this.venueRequests],
      replacements: [...this.replacements],
      manualPrompts: this.manualPrompts,
    };
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const tmp = join(dirname(this.stateFile), `.desk-${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, this.stateFile);
  }

  #manual(reason, detail = {}) {
    const prompt = { at: this.clock.iso(), reason, ...detail };
    this.manualPrompts.push(prompt);
    return prompt;
  }

  // ---- 登记与排期 -------------------------------------------------------

  registerTerminal(gateKey, jwk, gate) {
    this.terminalKeys.set(gateKey, { gate, jwk });
    this.#save();
  }

  loadRoster(envelopes, rosterKey) {
    this.rosterKey = rosterKey;
    this.rosterEnvelopes = envelopes;
    this.roster = envelopes.map(envelope => {
      const record = openEnvelope(envelope, rosterKey);
      if (!record) throw new Error('名册签认验签失败');
      return record;
    });
    this.#applyReplacements();
    this.#save();
    return this.roster.length;
  }

  setHolderKeys(holderKeys) {
    this.holderKeys = { ...this.holderKeys, ...holderKeys };
    this.#save();
  }

  // 新场次：场务办理新的排期窗口。
  addWindow({ id, event, gate, gateKey, windowStart, windowEnd }) {
    if (this.windows.has(id)) return this.windows.get(id);
    if (!(Date.parse(windowStart) < Date.parse(windowEnd))) throw new Error('通行窗口无效');
    const window = { id, event, gate, gateKey, windowStart, windowEnd };
    this.windows.set(id, window);
    this.#save();
    return window;
  }

  // 同步场务排期来源：windowStart 记录是窗口，proposedGate 记录是换厅请求。
  // 换厅请求到 requestedAt 才生效（以本地演练时钟为准）。
  syncVenue(records) {
    for (const record of records) {
      if (record.windowStart) {
        this.addWindow(record);
      } else if (record.proposedGate && !this.venueRequests.has(record.id)) {
        this.venueRequests.set(record.id, record);
      }
    }
    this.tick();
    this.#save();
  }

  // 应用到点的排期请求（时钟推进后调用）。
  tick() {
    const now = this.clock.now();
    for (const [id, request] of this.venueRequests) {
      if (Date.parse(request.requestedAt) > now) continue;
      this.venueRequests.delete(id);
      // 换厅请求作用于该场次在该旧厅持有许可的每个报名方
      const groups = new Set();
      for (const permit of this.permits.values()) {
        if (permit.event === request.event && permit.gate === request.gate && !permit.superseded) {
          groups.add(permit.group);
        }
      }
      for (const group of groups) {
        this.requestHallChange({
          id: `${id}/${group}`,
          event: request.event,
          group,
          proposedGate: request.proposedGate,
          proposedGateKey: request.proposedGateKey,
          requestedAt: request.requestedAt,
        });
      }
    }
  }

  // ---- 许可 -------------------------------------------------------------

  attestationFor(event, group) {
    return currentAttestation(this.roster, event, group, this.clock.now());
  }

  #createPermit(event, group, window, attestation) {
    const count = [...this.permits.values()].filter(p => p.event === event && p.group === group).length;
    const record = {
      kind: 'permit',
      id: `${event}/${group}/${count + 1}`,
      event,
      group,
      windowId: window.id,
      gate: window.gate,
      gateKey: window.gateKey,
      attestationId: attestation.id,
      holderKey: attestation.key,
      windowStart: window.windowStart,
      windowEnd: window.windowEnd,
      issuedAt: this.clock.iso(),
    };
    const envelope = signEnvelope('desk', record, this.keyPair.privateJwk);
    const permit = { ...record, envelope, superseded: false };
    this.permits.set(record.id, permit);
    return permit;
  }

  // 签发许可。若同一报名方在该场次仍有可独立放行或未被证实未放行的许可，
  // 且窗口有重叠，则拒发——不能出现两份同时能用的闭门许可。
  issuePermit({ event, group, windowId }) {
    const attestation = this.attestationFor(event, group);
    if (!attestation) throw new Error('没有当前有效的报名签认');
    const window = this.windows.get(windowId);
    if (!window) throw new Error(`未知排期窗口: ${windowId}`);
    for (const existing of this.permits.values()) {
      if (existing.event !== event || existing.group !== group || existing.superseded) continue;
      const overlap = Date.parse(existing.windowEnd) > Date.parse(window.windowStart)
        && Date.parse(window.windowEnd) > Date.parse(existing.windowStart);
      if (overlap && this.truthOf(existing.id) !== 'clear') {
        throw new Error('旧端仍可独立放行或未证实未放行，不能另发同时可用的许可');
      }
    }
    const permit = this.#createPermit(event, group, window, attestation);
    this.#save();
    return permit;
  }

  // ---- 许可事实状态（由终端报文推导，不按时钟臆断） ----------------------

  messagesFor(permitId) {
    return this.messages.filter(message => message.permit === permitId);
  }

  truthOf(permitId) {
    const permit = this.permits.get(permitId);
    if (!permit) return 'unknown';
    const messages = this.messagesFor(permitId);
    const settled = messages.filter(m => m.kind === 'settled').at(-1);
    const admitted = messages.find(m => m.kind === 'admitted');
    // closed 是终端/窗口级报文：指明许可的归属该许可，未指明的归属该窗口全部许可
    const closed = this.messages
      .filter(m => m.kind === 'closed' && (m.permit === permitId || (!m.permit && m.window === permit.windowId)))
      .at(-1);
    if (settled) {
      if (settled.admission) return 'consumed'; // 已放行
      return admitted ? 'conflict' : 'clear'; // 证实未放行；与放行回执矛盾则转人工
    }
    if (admitted) return 'consumed';
    if (closed) return 'closed-unproven'; // 已停止放行，但是否放行未证实
    if (this.clock.now() >= Date.parse(permit.windowEnd)) return 'expired-unknown'; // 时限届满≠未使用
    if (this.revocations.has(permitId)) return 'revocation-pending';
    return 'active';
  }

  actualAdmission(permitId) {
    const permit = this.permits.get(permitId);
    const messages = this.messagesFor(permitId);
    const admitted = messages.find(m => m.kind === 'admitted');
    const settled = messages.filter(m => m.kind === 'settled').at(-1);
    if (!admitted && !settled?.admission) return null;
    return {
      permitId,
      gate: permit.gate,
      gateKey: permit.gateKey,
      at: admitted?.at ?? null, // 真实放行时刻以放行回执为准
      messageId: admitted?.id ?? settled.admission,
    };
  }

  // ---- 换厅与代表更换 ----------------------------------------------------

  requestHallChange(request) {
    if (this.changes.has(request.id)) return this.changes.get(request.id); // 重复请求幂等
    const change = { ...request, status: 'pending', reason: null, resolvedAt: null, newPermitId: null };
    this.changes.set(request.id, change);
    this.#evaluateChange(change);
    this.#save();
    return change;
  }

  #latestPermit(event, group) {
    return [...this.permits.values()]
      .filter(p => p.event === event && p.group === group && !p.superseded)
      .at(-1) ?? null;
  }

  #validWindow(gate, event) {
    const now = this.clock.now();
    return [...this.windows.values()]
      .filter(w => w.gate === gate && w.event === event && Date.parse(w.windowEnd) > now)
      .sort((a, b) => Date.parse(a.windowStart) - Date.parse(b.windowStart))[0] ?? null;
  }

  #evaluateChange(change) {
    if (change.status !== 'pending') return;
    const permit = this.#latestPermit(change.event, change.group);
    if (!permit) {
      change.status = 'failed';
      change.reason = '没有可换的许可';
      return;
    }
    const truth = this.truthOf(permit.id);
    if (truth === 'consumed') {
      change.status = 'failed';
      change.reason = '旧端已放行';
      change.actualAdmission = this.actualAdmission(permit.id);
    } else if (truth === 'clear') {
      const window = this.#validWindow(change.proposedGate, change.event);
      if (!window) {
        change.status = 'failed';
        change.reason = '已证实未放行，但新厅暂无有效排期，无法改到新厅';
      } else {
        const attestation = this.attestationFor(change.event, change.group);
        permit.superseded = true;
        const created = this.#createPermit(change.event, change.group, window, attestation);
        change.status = 'completed';
        change.newPermitId = created.id;
        change.resolvedAt = this.clock.iso();
      }
    } else if (truth === 'conflict') {
      // 回执矛盾：不自动处理，转人工
    } else {
      this.revocations.add(permit.id); // 尽快让旧许可在未来不可用，等旧端证实
    }
  }

  #applyReplacements() {
    const seen = new Set();
    for (const permit of this.permits.values()) {
      const slotKey = `${permit.event}/${permit.group}`;
      if (seen.has(slotKey)) continue;
      seen.add(slotKey);
      const { event, group } = permit;
      const current = this.attestationFor(event, group);
      const latest = this.#latestPermit(event, group);
      if (!current || !latest || latest.attestationId === current.id) continue;
      if (!this.replacements.has(slotKey)) {
        this.replacements.set(slotKey, {
          event, group, from: latest.attestationId, to: current.id,
          status: 'pending', reason: null, newPermitId: null,
        });
      }
      this.#evaluateReplacement(slotKey);
    }
  }

  #evaluateReplacement(slotKey) {
    const replacement = this.replacements.get(slotKey);
    if (!replacement || replacement.status !== 'pending') return;
    const permit = this.#latestPermit(replacement.event, replacement.group);
    if (!permit) return;
    const truth = this.truthOf(permit.id);
    if (truth === 'consumed') {
      replacement.status = 'done';
      replacement.reason = '场次已使用，无需更换';
    } else if (truth === 'clear') {
      if (this.clock.now() < Date.parse(permit.windowEnd)) {
        const attestation = this.attestationFor(replacement.event, replacement.group);
        const window = this.windows.get(permit.windowId);
        permit.superseded = true;
        const created = this.#createPermit(replacement.event, replacement.group, window, attestation);
        replacement.status = 'done';
        replacement.newPermitId = created.id;
      } else {
        replacement.status = 'done';
        replacement.reason = '已证实未放行，但有效排期已过，未补发';
      }
    } else if (truth !== 'conflict') {
      this.revocations.add(permit.id);
    }
  }

  // ---- 离线交接 -----------------------------------------------------------

  // 导出某台终端的交接包：它应看到的排期、许可、撤回、名册签认与代表公钥。
  // 签认只含交接时刻已生效的——厅口只凭它实际拿到的信息判定。
  bundleFor(gateKey) {
    const terminal = this.terminalKeys.get(gateKey);
    if (!terminal) throw new Error(`未知终端: ${gateKey}`);
    const now = this.clock.now();
    const effective = new Set(
      this.roster.filter(record => Date.parse(record.effectiveAt) <= now).map(record => record.id),
    );
    const record = {
      kind: 'handover',
      gate: terminal.gate,
      gateKey,
      generatedAt: this.clock.iso(),
      rosterKey: this.rosterKey,
      windows: [...this.windows.values()].filter(w => w.gateKey === gateKey),
      permits: [...this.permits.values()]
        .filter(p => p.gateKey === gateKey && !p.superseded)
        .map(p => p.envelope),
      revocations: [...this.revocations],
      attestations: this.rosterEnvelopes.filter(envelope => {
        const record = openEnvelope(envelope, this.rosterKey);
        return record && effective.has(record.id);
      }),
      holders: this.holderKeys,
    };
    return signEnvelope('desk', record, this.keyPair.privateJwk);
  }

  // ---- 终端报文入库 -------------------------------------------------------

  intake(envelope) {
    const issuer = envelope?.issuer;
    const terminal = this.terminalKeys.get(issuer);
    if (!terminal) {
      this.#manual('终端身份无法证明：未知终端', { issuer });
      this.#save();
      return { accepted: false, reason: '未知终端' };
    }
    const message = openEnvelope(envelope, terminal.jwk);
    if (!message) {
      this.#manual('终端身份无法证明：报文签名无效', { issuer });
      this.#save();
      return { accepted: false, reason: '签名无效' };
    }
    if (this.seenMessages.has(message.id)) {
      this.duplicatesIgnored += 1;
      this.#save();
      return { accepted: true, duplicate: true };
    }
    // 报文归属：指明许可的按许可核对；窗口级 closed 按排期核对并归属窗口全部许可
    let affected = [];
    if (message.permit) {
      const permit = this.permits.get(message.permit);
      if (!permit) {
        this.#manual('许可归属无法证明：报文指向未知许可', { messageId: message.id });
        this.#save();
        return { accepted: false, reason: '未知许可' };
      }
      if (permit.gateKey !== issuer) {
        this.#manual('终端身份无法证明：报文与许可归属不符', { messageId: message.id });
        this.#save();
        return { accepted: false, reason: '报文与许可归属不符' };
      }
      affected = [permit];
    } else if (message.kind === 'closed') {
      const window = this.windows.get(message.window);
      if (!window) {
        this.#manual('许可归属无法证明：报文指向未知排期', { messageId: message.id });
        this.#save();
        return { accepted: false, reason: '未知排期' };
      }
      if (window.gateKey !== issuer) {
        this.#manual('终端身份无法证明：报文与排期归属不符', { messageId: message.id });
        this.#save();
        return { accepted: false, reason: '报文与排期归属不符' };
      }
      affected = [...this.permits.values()].filter(p => p.windowId === message.window);
    }
    this.seenMessages.add(message.id);
    this.messages.push({ ...message, issuer, observedAt: this.clock.iso() });
    for (const permit of affected) {
      if (this.truthOf(permit.id) === 'conflict') {
        this.#manual('终端回执矛盾：结算与放行回执不一致，转人工核对', { permit: permit.id });
      }
      for (const change of this.changes.values()) {
        if (change.event === permit.event && change.group === permit.group) this.#evaluateChange(change);
      }
      this.#evaluateReplacement(`${permit.event}/${permit.group}`);
    }
    this.#save();
    return { accepted: true };
  }

  // ---- 现状与对账 ----------------------------------------------------------

  #pendingReason(permitId) {
    switch (this.truthOf(permitId)) {
      case 'active': return '等待旧厅终端确认撤回';
      case 'revocation-pending': return '旧厅终端未回执，放行与否暂不可知';
      case 'closed-unproven': return '旧端已停止放行，但未证实无人进入';
      case 'expired-unknown': return '旧窗口已过，仍未证实未放行（时限届满不能证明未使用）';
      case 'conflict': return '终端回执矛盾，转人工核对';
      default: return '等待旧端证实';
    }
  }

  slots() {
    const bySlot = new Map();
    for (const p of this.permits.values()) {
      const key = `${p.event}/${p.group}`;
      if (!bySlot.has(key)) bySlot.set(key, { event: p.event, group: p.group });
    }
    return [...bySlot.values()].map(({ event, group }) => {
      const slotKey = `${event}/${group}`;
      const permits = [...this.permits.values()]
        .filter(p => p.event === event && p.group === group)
        .map(p => ({
          id: p.id, gate: p.gate, windowId: p.windowId, windowEnd: p.windowEnd,
          attestationId: p.attestationId, superseded: p.superseded, truth: this.truthOf(p.id),
        }));
      const consumed = permits.find(p => p.truth === 'consumed');
      const changes = [...this.changes.values()]
        .filter(c => c.event === event && c.group === group)
        .map(c => ({
          ...c,
          reason: c.status === 'pending'
            ? this.#pendingReason(this.#latestPermit(event, group)?.id)
            : c.reason,
        }));
      const replacement = this.replacements.get(slotKey) ?? null;
      return {
        event,
        group,
        attestation: this.attestationFor(event, group)?.id ?? null,
        permits,
        actualAdmission: consumed ? this.actualAdmission(consumed.id) : null,
        changes,
        replacement: replacement && replacement.status === 'pending'
          ? { ...replacement, reason: this.#pendingReason(this.#latestPermit(event, group)?.id) }
          : replacement,
        conflicts: permits.filter(p => p.truth === 'conflict').map(p => p.id),
      };
    });
  }

  // 事后对账：场次现状、未能换厅的具体原因、真实放行发生在哪个厅口、
  // 窗口后补交的回执、被忽略的重复报文与人工处理提示。
  reconciliation() {
    const lateReceipts = this.messages.filter(message => {
      if (message.kind !== 'admitted' && message.kind !== 'settled') return false;
      const permit = this.permits.get(message.permit);
      return permit && Date.parse(message.observedAt) > Date.parse(permit.windowEnd);
    }).map(message => ({ id: message.id, permit: message.permit, observedAt: message.observedAt }));
    return {
      generatedAt: this.clock.iso(),
      slots: this.slots(),
      lateReceipts,
      manualPrompts: this.manualPrompts,
      duplicatesIgnored: this.duplicatesIgnored,
    };
  }
}
