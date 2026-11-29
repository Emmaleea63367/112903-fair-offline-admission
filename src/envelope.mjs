import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';

// 与资料服务一致的签认信封：payload 是含 issuer 的原始 JSON 的 Base64URL，
// signature 是对 payload 的 ASCII 字节作的 Ed25519 签名。
// 本系统自签的记录使用键名排序的规范 JSON，保证可重复验真。

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function generateKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicJwk: publicKey.export({ format: 'jwk' }),
    privateJwk: privateKey.export({ format: 'jwk' }),
  };
}

export function publicOf(privateJwk) {
  return createPublicKey(createPrivateKey({ key: privateJwk, format: 'jwk' })).export({ format: 'jwk' });
}

export function keyId(jwk) {
  return `sha256:${createHash('sha256').update(canonical(jwk)).digest('hex').slice(0, 16)}`;
}

export function signEnvelope(issuer, record, privateJwk) {
  const payload = Buffer.from(canonical({ issuer, ...record }), 'utf8').toString('base64url');
  const signature = sign(null, Buffer.from(payload, 'ascii'), createPrivateKey({ key: privateJwk, format: 'jwk' }))
    .toString('base64url');
  return { issuer, payload, signature };
}

// 验真并解出记录；验不过返回 null。不重新序列化，直接按收到的 payload 字节验签，
// 因此也能核验资料服务发出的信封。
export function openEnvelope(envelope, publicJwk) {
  try {
    if (!envelope || typeof envelope.payload !== 'string' || typeof envelope.signature !== 'string') return null;
    const key = createPublicKey({ key: publicJwk, format: 'jwk' });
    const ok = verify(null, Buffer.from(envelope.payload, 'ascii'), key, Buffer.from(envelope.signature, 'base64url'));
    if (!ok) return null;
    const record = JSON.parse(Buffer.from(envelope.payload, 'base64url').toString('utf8'));
    if (record.issuer !== envelope.issuer) return null;
    return record;
  } catch {
    return null;
  }
}
