import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mqtt from 'mqtt';
import { startApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

export const BRAND_KEY = 'test-brand-key';
export const ADMIN_TOKEN = 'test-admin-token-0123456789';

export function testConfig(env = {}) {
  return loadConfig({
    BRAND_KEY,
    ADMIN_TOKEN,
    HOST: '127.0.0.1',
    HTTP_PORT: '0',
    MQTT_PORT: '0',
    LOG_LEVEL: 'silent',
    ...env,
  });
}

/** Starts a full server on random ports with an in-memory database. */
export async function startTestServer(env = {}, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sg-test-'));
  const config = testConfig({ DATA_DIR: dataDir, ...env });
  const app = await startApp(config, { dbFile: ':memory:', ...options });
  const base = `http://127.0.0.1:${app.ports.http}`;
  const clients = [];

  const server = {
    app,
    config,
    base,
    async post(path, body, headers = {}) {
      const response = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    },
    async owner(method, path, body) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const type = response.headers.get('content-type') ?? '';
      return { status: response.status, body: type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer()) };
    },
    /** Pairs a node and declares a working valve and fan. Returns its token. */
    async pairNode(deviceId = 'esp32-test0001', plant = 'basil') {
      const code = (await server.owner('POST', '/api/pairing-codes', { plant })).body.code;
      const hello = await server.post('/api/device/hello', { device_id: deviceId, brand_key: BRAND_KEY, fw_version: '1.0.0', pairing_code: code });
      const token = hello.body.device_token;
      await server.post('/api/device/capabilities', {
        device_id: deviceId,
        fw_version: '1.0.0',
        sensors: [{ type: 'soil_moisture', model: 'x', ok: true, unit: null }],
        arms: [{ type: 'valve', channel: 'gpio', ok: true }, { type: 'fan', channel: 'gpio', ok: true }],
      }, { 'x-device-token': token });
      return token;
    },
    /** An MQTT client that behaves like the node: subscribes to its orders and collects them. */
    async connectNode(deviceId, token, { ack = true } = {}) {
      const client = mqtt.connect(`mqtt://127.0.0.1:${app.ports.mqtt}`, {
        clientId: deviceId, username: deviceId, password: token, reconnectPeriod: 0,
      });
      clients.push(client);
      await new Promise((resolve, reject) => {
        client.once('connect', resolve);
        client.once('error', reject);
      });
      await client.subscribeAsync(`jardinero/${deviceId}/cmd`);
      client.orders = [];
      client.on('message', (_topic, payload) => {
        const order = JSON.parse(payload.toString());
        client.orders.push(order);
        if (ack) {
          client.publish(`jardinero/${deviceId}/ack`, JSON.stringify({
            device_id: deviceId, decision_id: order.decision_id, executed: true, result: 'ok', duration_ms: 10,
          }));
        }
      });
      return client;
    },
    reading(token, values, extra = {}) {
      return server.post('/api/device/readings', {
        reading_id: crypto.randomUUID(),
        ts_device: Math.floor(Date.now() / 1000),
        reading: { air_temp: 22, air_humidity: 55, soil_moisture: 50, ...values },
        light_on_during_capture: false,
        ...extra,
      }, { 'x-device-token': token });
    },
    async stop() {
      for (const client of clients) client.end(true);
      await app.stop();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
  return server;
}

export async function waitFor(check, { timeout = 3000, every = 20 } = {}) {
  const until = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > until) throw new Error('waitFor: timed out');
    await new Promise((resolve) => setTimeout(resolve, every));
  }
}

/** A fake chat-completions endpoint: `reply` is the text the "model" answers (or a function of the request). */
export function fakeAi(reply) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    const text = typeof reply === 'function' ? reply(body, calls.length) : reply;
    if (text instanceof Error) throw text;
    if (text && typeof text === 'object' && text.status) {
      return new Response(text.body ?? '', { status: text.status });
    }
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }] }), { status: 200 });
  };
  return { fetchImpl, calls };
}

export const AI_ENV = { AI_BASE_URL: 'https://ai.example.test/v1/', AI_API_KEY: 'test-ai-key', AI_MODEL: 'test-model' };
