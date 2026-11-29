import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RehearsalClock } from './clock.mjs';
import { generateKey } from './envelope.mjs';
import { LabClient } from './sources.mjs';
import { Registry } from './registry.mjs';
import { Desk } from './desk.mjs';
import { GateTerminal } from './terminal.mjs';
import { Holder } from './holder.mjs';

// 应用接线：把报名方、发证台和厅口串起来。
// 运行目录保存各方密钥与状态，终端另有各自的持久日志目录。
export async function createApp({ labBase, runDir, clockStart }) {
  mkdirSync(runDir, { recursive: true });
  const clock = new RehearsalClock(clockStart);
  const keysFile = join(runDir, 'keys.json');
  let keys;
  if (existsSync(keysFile)) {
    keys = JSON.parse(readFileSync(keysFile, 'utf8'));
  } else {
    keys = { desk: generateKey(), registry: generateKey(), terminals: {} };
    writeFileSync(keysFile, JSON.stringify(keys, null, 2));
  }
  const lab = new LabClient(labBase);
  const desk = new Desk({
    clock,
    keyPair: keys.desk,
    stateFile: join(runDir, 'desk-state.json'),
  });
  const registry = new Registry({ clock, keyPair: keys.registry });
  const terminals = new Map();

  function openTerminal(gate, gateKey) {
    if (terminals.has(gateKey)) return terminals.get(gateKey);
    keys.terminals[gateKey] ??= generateKey();
    writeFileSync(keysFile, JSON.stringify(keys, null, 2));
    const terminal = new GateTerminal({
      gate,
      gateKey,
      deskKey: desk.publicJwk,
      clock,
      keyPair: keys.terminals[gateKey],
      dir: join(runDir, 'terminals', gateKey),
    });
    desk.registerTerminal(gateKey, terminal.publicJwk, gate);
    terminals.set(gateKey, terminal);
    return terminal;
  }

  // 从资料服务同步：名册签认、场务排期、终端公钥、代表公钥。
  async function sync() {
    const [roster, venue] = await Promise.all([lab.records('roster'), lab.records('venue')]);
    const rosterEnvelopes = await fetchRosterEnvelopes();
    registry.loadRoster(rosterEnvelopes, roster.key);
    desk.loadRoster(rosterEnvelopes, roster.key);
    desk.syncVenue(venue.records);
    const holderKeys = {};
    for (const record of roster.records) {
      if (!holderKeys[record.key]) holderKeys[record.key] = await lab.key(record.key);
    }
    desk.setHolderKeys(holderKeys);
    // 排期里出现的终端：本地未开的，按资料源登记其公钥（本地终端以 openTerminal 为准）
    const gateKeys = new Map();
    for (const record of venue.records) {
      if (record.gateKey) gateKeys.set(record.gateKey, record.gate);
      if (record.proposedGateKey && !gateKeys.has(record.proposedGateKey)) {
        gateKeys.set(record.proposedGateKey, record.proposedGate);
      }
    }
    for (const [gateKey, gate] of gateKeys) {
      if (!desk.terminalKeys.has(gateKey)) {
        desk.registerTerminal(gateKey, await lab.key(gateKey), gate ?? gateKey);
      }
    }
    return { roster: roster.records.length, venue: venue.records.length };
  }

  async function fetchRosterEnvelopes() {
    const reply = await fetch(`${lab.base}/sources/roster/records`);
    if (!reply.ok) throw new Error(`名册记录不可用: ${reply.status}`);
    return reply.json();
  }

  function holder(keySource) {
    return new Holder({ keySource, lab });
  }

  return { clock, lab, desk, registry, terminals, openTerminal, sync, holder, runDir };
}
