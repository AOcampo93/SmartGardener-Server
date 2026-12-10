import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import mqtt from 'mqtt';
import {
  AI_ENV, BRAND_KEY, fakeAi, startTestServer, waitFor,
} from './helpers.js';

// A tiny valid JPEG header is enough: the server only checks the magic bytes.
const JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 0xff, 0xd9]).toString('base64');

const decisions = (server, id) => server.app.db.decisions(id, 50);

describe('pairing (POST /api/device/hello)', () => {
  let server;
  before(async () => { server = await startTestServer(); });
  after(() => server.stop());

  it('refuses a node with the wrong brand key', async () => {
    const res = await server.post('/api/device/hello', { device_id: 'esp32-x', brand_key: 'nope', fw_version: '1' });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'BRAND_INVALID');
  });

  it('tells an unknown node to wait for a code', async () => {
    const res = await server.post('/api/device/hello', { device_id: 'esp32-new', brand_key: BRAND_KEY, fw_version: '1' });
    assert.deepEqual(res.body, { recognized: true, paired: false, retry_after_s: 120 });
  });

  it('trades a pairing code for a device token, once', async () => {
    const code = (await server.owner('POST', '/api/pairing-codes', { plant: 'mint' })).body.code;
    assert.match(code, /^GRD-[A-Z2-9]{4}$/);
    const first = await server.post('/api/device/hello', { device_id: 'esp32-a', brand_key: BRAND_KEY, fw_version: '1', pairing_code: code.toLowerCase() });
    assert.equal(first.status, 200);
    assert.equal(first.body.paired, true);
    assert.match(first.body.device_token, /^dt_[\w-]{32}$/);
    assert.equal(first.body.next_interval_min, 30);

    const again = await server.post('/api/device/hello', { device_id: 'esp32-b', brand_key: BRAND_KEY, fw_version: '1', pairing_code: code });
    assert.equal(again.status, 403);
    assert.equal(again.body.code, 'PAIRING_CODE_INVALID');

    const later = await server.post('/api/device/hello', { device_id: 'esp32-a', brand_key: BRAND_KEY, fw_version: '1' });
    assert.deepEqual(later.body, { recognized: true, paired: true, next_interval_min: 30 });
    assert.equal(server.app.db.device('esp32-a').plant, 'mint');
  });

  it('locks out an address that keeps guessing codes', async () => {
    let last;
    for (let i = 0; i < 11; i += 1) {
      last = await server.post('/api/device/hello', { device_id: 'esp32-guess', brand_key: BRAND_KEY, fw_version: '1', pairing_code: 'GRD-ZZZZ' });
    }
    assert.equal(last.status, 429);
  });
});

describe('readings and orders', () => {
  let server;
  let token;
  let node;
  before(async () => {
    server = await startTestServer();
    token = await server.pairNode('esp32-rules');
    node = await server.connectNode('esp32-rules', token);
  });
  after(() => server.stop());

  it('rejects readings without a valid token', async () => {
    const res = await server.reading('dt_wrong', { soil_moisture: 50 });
    assert.equal(res.status, 401);
    assert.equal(res.body.code, 'TOKEN_INVALID');
  });

  it('stores a reading once, even if the node sends it twice', async () => {
    const id = crypto.randomUUID();
    const first = await server.reading(token, { soil_moisture: 55 }, { reading_id: id, image_b64: JPEG_B64 });
    assert.deepEqual(first.body, { ack: true, duplicate: false, next_interval_min: 30 });
    const second = await server.reading(token, { soil_moisture: 55 }, { reading_id: id });
    assert.equal(second.body.duplicate, true);
    assert.equal(server.app.db.readings('esp32-rules').length, 1);

    const photo = await server.owner('GET', `/api/readings/${id}/photo`);
    assert.equal(photo.status, 200);
    assert.equal(photo.body[0], 0xff);
  });

  it('waters dry soil by the rules and records the ACK', async () => {
    await server.reading(token, { soil_moisture: 20 });
    await waitFor(() => node.orders.length === 1);
    assert.deepEqual(
      (({ arm, action, value, unit }) => ({ arm, action, value, unit }))(node.orders[0]),
      { arm: 'valve', action: 'open', value: 8, unit: 's' },
    );
    const done = await waitFor(() => decisions(server, 'esp32-rules').find((d) => d.status === 'done'));
    assert.equal(done.source, 'rules');
    assert.equal(done.ack.result, 'ok');
  });

  it('does not water again before the cooldown', async () => {
    await server.reading(token, { soil_moisture: 18 });
    const blocked = await waitFor(() => decisions(server, 'esp32-rules').find((d) => d.status === 'blocked'));
    assert.match(blocked.reason, /wait at least 180 min/);
    assert.equal(node.orders.length, 1);

    const manual = await server.owner('POST', '/api/devices/esp32-rules/orders', { arm: 'valve', action: 'open', value: 5 });
    assert.equal(manual.status, 409);
    assert.equal(manual.body.code, 'ORDER_BLOCKED');
  });

  it('lets the owner run the fan by hand', async () => {
    const res = await server.owner('POST', '/api/devices/esp32-rules/orders', { arm: 'fan', action: 'on', value: 99999 });
    assert.equal(res.status, 202);
    assert.equal(res.body.decision.value, server.config.limits.maxFanSeconds);
    await waitFor(() => node.orders.length === 2);
  });

  it('shows devices, readings and decisions to the owner only', async () => {
    const list = await server.owner('GET', '/api/devices');
    assert.equal(list.body.devices[0].online, true);
    assert.deepEqual(list.body.devices[0].working_arms.sort(), ['fan', 'valve']);
    const readings = await server.owner('GET', '/api/devices/esp32-rules/readings?limit=2');
    assert.equal(readings.body.readings.length, 2);
    assert.equal('raw' in readings.body.readings[0], false);

    const anonymous = await fetch(`${server.base}/api/devices`);
    assert.equal(anonymous.status, 401);
  });
});

describe('MQTT access', () => {
  let server;
  let token;
  let tokenTwo;
  before(async () => {
    server = await startTestServer();
    token = await server.pairNode('esp32-one');
    tokenTwo = await server.pairNode('esp32-two');
  });
  after(() => server.stop());

  const connect = (options) => new Promise((resolve) => {
    const client = mqtt.connect(`mqtt://127.0.0.1:${server.app.ports.mqtt}`, { reconnectPeriod: 0, ...options });
    client.once('connect', () => resolve({ client, ok: true }));
    client.once('error', (error) => { client.end(true); resolve({ ok: false, error }); });
  });

  it('refuses a wrong password, someone else\'s token and anonymous clients', async () => {
    assert.equal((await connect({ clientId: 'esp32-one', username: 'esp32-one', password: 'dt_bad' })).ok, false);
    assert.equal((await connect({ clientId: 'esp32-two', username: 'esp32-two', password: token })).ok, false);
    assert.equal((await connect({ clientId: 'esp32-one' })).ok, false);
  });

  it('keeps each node inside its own topics', async () => {
    const { client } = await connect({ clientId: 'esp32-one', username: 'esp32-one', password: token });
    // The client library reports any refused topic as an error; the SUBACK says which ones.
    const error = await client.subscribeAsync(['jardinero/esp32-two/cmd', 'jardinero/#', 'jardinero/esp32-one/cmd'])
      .then(() => null, (e) => e);
    assert.deepEqual(error?.packet?.granted, [128, 128, 0]);
    client.end(true);
  });

  it('does not let a node confirm another node\'s orders', async () => {
    const two = await server.connectNode('esp32-two', tokenTwo, { ack: false });
    const order = await server.owner('POST', '/api/devices/esp32-two/orders', { arm: 'fan', action: 'on', value: 30 });
    const decisionId = order.body.decision.decision_id;
    await waitFor(() => two.orders.length === 1);

    const { client } = await connect({ clientId: 'esp32-one', username: 'esp32-one', password: token });
    const closed = new Promise((resolve) => { client.once('close', resolve); });
    client.publish('jardinero/esp32-two/ack', JSON.stringify({ decision_id: decisionId, executed: true, result: 'ok' }));
    await closed; // the broker drops a client that publishes outside its own topics
    assert.equal(server.app.db.decision(decisionId).status, 'sent');
  });

  it('accepts a paired node without password only when allowed', async () => {
    const open = await startTestServer({ MQTT_ALLOW_ANONYMOUS: 'true' });
    await open.pairNode('esp32-lan');
    const ok = await new Promise((resolve) => {
      const client = mqtt.connect(`mqtt://127.0.0.1:${open.app.ports.mqtt}`, { clientId: 'esp32-lan', reconnectPeriod: 0 });
      client.once('connect', () => { client.end(true); resolve(true); });
      client.once('error', () => { client.end(true); resolve(false); });
    });
    const stranger = await new Promise((resolve) => {
      const client = mqtt.connect(`mqtt://127.0.0.1:${open.app.ports.mqtt}`, { clientId: 'esp32-unpaired', reconnectPeriod: 0 });
      client.once('connect', () => { client.end(true); resolve(true); });
      client.once('error', () => { client.end(true); resolve(false); });
    });
    await open.stop();
    assert.equal(ok, true);
    assert.equal(stranger, false);
  });
});

describe('decisions with an AI', () => {
  it('follows the AI, within the limits', async () => {
    const ai = fakeAi('{"actions":[{"arm":"valve","action":"open","value":250,"reason":"very dry"}],"summary":"thirsty"}');
    const server = await startTestServer(AI_ENV, { fetchImpl: ai.fetchImpl });
    try {
      const token = await server.pairNode('esp32-ai', 'tomato');
      const node = await server.connectNode('esp32-ai', token);
      await server.reading(token, { soil_moisture: 30 });
      await waitFor(() => node.orders.length === 1);
      assert.equal(node.orders[0].value, server.config.limits.maxWaterSeconds);
      const decision = await waitFor(() => decisions(server, 'esp32-ai').find((d) => d.status === 'done'));
      assert.equal(decision.source, 'ai');
      const asked = ai.calls[0].body.messages[1].content;
      assert.match(asked, /"plant": "tomato"/);
      assert.match(asked, /"soil_moisture": 30/);
    } finally {
      await server.stop();
    }
  });

  it('cannot make the server water wet soil', async () => {
    const ai = fakeAi('{"actions":[{"arm":"valve","action":"open","value":10,"reason":"just because"}]}');
    const server = await startTestServer(AI_ENV, { fetchImpl: ai.fetchImpl });
    try {
      const token = await server.pairNode('esp32-wet');
      const node = await server.connectNode('esp32-wet', token);
      await server.reading(token, { soil_moisture: 90 });
      const blocked = await waitFor(() => decisions(server, 'esp32-wet').find((d) => d.status === 'blocked'));
      assert.match(blocked.reason, /wet limit/);
      assert.equal(node.orders.length, 0);
    } finally {
      await server.stop();
    }
  });

  it('falls back to the rules when the AI fails', async () => {
    const ai = fakeAi({ status: 503, body: 'overloaded' });
    const server = await startTestServer(AI_ENV, { fetchImpl: ai.fetchImpl });
    try {
      const token = await server.pairNode('esp32-fallback');
      const node = await server.connectNode('esp32-fallback', token);
      await server.reading(token, { soil_moisture: 10 });
      await waitFor(() => node.orders.length === 1);
      const decision = await waitFor(() => decisions(server, 'esp32-fallback').find((d) => d.status === 'done'));
      assert.equal(decision.source, 'rules (AI failed)');
    } finally {
      await server.stop();
    }
  });

  it('records "nothing to do" with the AI\'s summary', async () => {
    const ai = fakeAi('{"actions":[],"summary":"the basil looks fine"}');
    const server = await startTestServer(AI_ENV, { fetchImpl: ai.fetchImpl });
    try {
      const token = await server.pairNode('esp32-calm');
      await server.reading(token, { soil_moisture: 60 });
      const decision = await waitFor(() => decisions(server, 'esp32-calm')[0]);
      assert.equal(decision.status, 'nothing');
      assert.equal(decision.reason, 'the basil looks fine');
    } finally {
      await server.stop();
    }
  });
});
