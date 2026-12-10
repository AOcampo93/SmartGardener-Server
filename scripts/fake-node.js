// A pretend ESP32: speaks the same HTTP and MQTT protocol as the real firmware, so you can try the
// server without any hardware. The soil dries a little on every reading and gets wet when the
// server opens the valve.
//
//   npm run pairing-code -- "basil"          # once, to get a code
//   npm run fake-node -- --code GRD-XXXX     # first run: pairs and keeps the token in DATA_DIR
//   npm run fake-node                        # later runs
// Options: --every <seconds> (default 15), --soil <start %> (default 40), --hot, --id <device_id>

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import mqtt from 'mqtt';

const { values: opts } = parseArgs({
  options: {
    code: { type: 'string' },
    every: { type: 'string', default: '15' },
    soil: { type: 'string', default: '40' },
    hot: { type: 'boolean', default: false },
    id: { type: 'string', default: 'esp32-fakenode01' },
  },
});

const env = process.env;
const api = env.FAKE_NODE_API || `http://127.0.0.1:${env.HTTP_PORT || 8080}`;
const broker = env.FAKE_NODE_MQTT || `mqtt://127.0.0.1:${env.MQTT_PORT || 1883}`;
const dataDir = env.DATA_DIR || './data';
const stateFile = join(dataDir, `${opts.id}.token.json`);
const deviceId = opts.id;

let token = null;
try {
  token = JSON.parse(readFileSync(stateFile, 'utf8')).device_token;
} catch {
  token = null;
}

async function post(path, body, withToken = true) {
  const response = await fetch(`${api}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(withToken && token ? { 'x-device-token': token } : {}) },
    body: JSON.stringify(body),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${json.code ?? ''} ${json.error ?? ''}`);
  return json;
}

const hello = await post('/api/device/hello', {
  device_id: deviceId,
  brand_key: env.BRAND_KEY,
  fw_version: 'fake-1.0.0',
  ...(token ? {} : { pairing_code: opts.code }),
}, false);

if (!hello.paired) {
  console.log('The server knows this node but it is not paired. Run: npm run fake-node -- --code GRD-XXXX');
  process.exit(1);
}
if (hello.device_token) {
  token = hello.device_token;
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ device_token: token }), { mode: 0o600 });
  console.log(`Paired. Token saved in ${stateFile}`);
}

await post('/api/device/capabilities', {
  device_id: deviceId,
  fw_version: 'fake-1.0.0',
  sensors: [
    { type: 'air_temp_hum', model: 'fake', ok: true, unit: null },
    { type: 'soil_moisture', model: 'fake', ok: true, unit: null },
  ],
  arms: [
    { type: 'valve', channel: 'gpio', ok: true },
    { type: 'fan', channel: 'gpio', ok: true },
  ],
});

let soil = Number(opts.soil);
let fanUntil = 0;

const client = mqtt.connect(broker, { clientId: deviceId, username: deviceId, password: token, reconnectPeriod: 2000 });
client.on('connect', () => {
  console.log(`MQTT connected to ${broker}`);
  client.subscribe(`jardinero/${deviceId}/cmd`);
});
client.on('error', (error) => console.log(`MQTT: ${error.message}`));
client.on('message', (_topic, payload) => {
  const order = JSON.parse(payload.toString());
  console.log(`<- order ${order.arm}:${order.action} ${order.value}s`);
  if (order.arm === 'valve') soil = Math.min(95, soil + order.value * 2.5);
  if (order.arm === 'fan') fanUntil = order.action === 'on' ? Date.now() + order.value * 1000 : 0;
  client.publish(`jardinero/${deviceId}/ack`, JSON.stringify({
    device_id: deviceId, decision_id: order.decision_id, executed: true, result: 'ok', duration_ms: order.value * 1000,
  }));
});

async function sendReading() {
  soil = Math.max(5, soil - 3);
  const cooling = Date.now() < fanUntil ? 4 : 0;
  const reading = {
    air_temp: Number(((opts.hot ? 34 : 24) - cooling + Math.random()).toFixed(1)),
    air_humidity: Number((60 + Math.random() * 5).toFixed(1)),
    soil_moisture: Number(soil.toFixed(1)),
    soil_temp: null,
    light_value: null,
    light_unit: null,
  };
  const answer = await post('/api/device/readings', {
    device_id: deviceId, reading_id: randomUUID(), ts_device: Math.floor(Date.now() / 1000), reading,
    light_on_during_capture: false,
  });
  console.log(`-> reading soil ${reading.soil_moisture}% air ${reading.air_temp} °C (ack ${answer.ack})`);
}

await sendReading();
setInterval(() => sendReading().catch((error) => console.log(error.message)), Number(opts.every) * 1000);
