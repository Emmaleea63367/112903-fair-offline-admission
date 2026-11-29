import { openEnvelope } from './envelope.mjs';

// 本地合成资料服务（lab/feeds.mjs）的只读客户端。
// 报名签认、场务排期、厅口报文、代表凭据都从这里取，取回即验签。
export class LabClient {
  constructor(base) {
    this.base = base.replace(/\/$/, '');
  }

  async index() {
    const reply = await fetch(`${this.base}/sources`);
    if (!reply.ok) throw new Error(`资料索引不可用: ${reply.status}`);
    return reply.json();
  }

  async key(id) {
    const reply = await fetch(`${this.base}/sources/${encodeURIComponent(id)}/key`);
    if (!reply.ok) throw new Error(`资料源 ${id} 的密钥不可用: ${reply.status}`);
    return reply.json();
  }

  // 返回 { key, records }：该来源当前的公开 JWK 与全部验签通过的原始记录。
  async records(id) {
    const [key, reply] = [await this.key(id), await fetch(`${this.base}/sources/${encodeURIComponent(id)}/records`)];
    if (!reply.ok) throw new Error(`资料源 ${id} 的记录不可用: ${reply.status}`);
    const envelopes = await reply.json();
    const records = envelopes.map(envelope => {
      const record = openEnvelope(envelope, key);
      if (!record) throw new Error(`资料源 ${id} 存在验签失败的记录`);
      return record;
    });
    return { key, records };
  }

  // 代表凭据的即时挑战签认（模拟演练方已有凭据，不接触真实认证器）。
  async proof(id, challenge, context) {
    const reply = await fetch(`${this.base}/sources/${encodeURIComponent(id)}/proof`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge, context }),
    });
    if (!reply.ok) throw new Error(`代表凭据 ${id} 签认失败: ${reply.status}`);
    return reply.json();
  }
}
