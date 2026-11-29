import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createApp } from './app.mjs';

function send(response, status, data) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(data));
}

async function json(request) {
  const parts = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 65536) throw new Error('请求太大');
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts));
}

// 场务控制台接口。厅口终端是离线设备，不通过本服务暴露；
// 终端报文经 /desk/intake 入库，离线交接经 /desk/handovers 导出。
export async function openService(app, port = 0) {
  const { clock, desk, registry } = app;
  const routes = {
    'GET /health': () => [200, { status: 'ok' }],
    'GET /clock': () => [200, { now: clock.iso() }],
    'POST /clock': async body => {
      if (body.set) clock.set(body.set);
      if (body.advanceSeconds) clock.advance(body.advanceSeconds);
      desk.tick();
      return [200, { now: clock.iso() }];
    },
    'POST /desk/sync': async () => [200, await app.sync()],
    'POST /desk/sessions': async body => [201, desk.addWindow(body)],
    'POST /desk/permits': async body => [201, desk.issuePermit(body)],
    'POST /desk/handovers': async body => [200, desk.bundleFor(body.gateKey)],
    'POST /desk/hall-changes': async body => [200, desk.requestHallChange(body)],
    'POST /desk/intake': async body => [200, desk.intake(body.envelope)],
    'GET /desk/slots': () => [200, desk.slots()],
    'GET /desk/reconciliation': () => [200, desk.reconciliation()],
    'GET /desk/manual-prompts': () => [200, desk.manualPrompts],
    'POST /registry/day-credentials': async body => [
      201,
      { credential: registry.issueDayCredential(body.group, body.holder) },
    ],
    'POST /public/register': async body => {
      const result = registry.registerPublic(body.credential);
      return [result.ok ? 201 : 409, result];
    },
  };
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const route = routes[`${request.method} ${url.pathname}`];
      if (!route) {
        send(response, 404, { error: '没有此接口' });
        return;
      }
      const body = request.method === 'POST' ? await json(request) : null;
      const [status, data] = await route(body);
      send(response, status, data);
    } catch (error) {
      send(response, 400, { error: error.message });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const labBase = process.env.LAB_BASE ?? 'http://127.0.0.1:4190';
  const runDir = process.env.RUN_DIR ?? new URL('../run', import.meta.url).pathname;
  const app = await createApp({ labBase, runDir, clockStart: process.env.CLOCK_START });
  await app.sync();
  const server = await openService(app, Number(process.env.APP_PORT ?? 4290));
  console.log(`场务控制台就绪 http://127.0.0.1:${server.address().port}（资料服务 ${labBase}）`);
}
