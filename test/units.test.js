import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createAiClient } from '../src/ai/client.js';
import { parseAnswer } from '../src/ai/prompt.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { guard } from '../src/gardener/guard.js';
import { decideByRules } from '../src/gardener/rules.js';
import { normalizePairingCode, sameSecret } from '../src/tokens.js';
import { fakeAi, testConfig } from './helpers.js';

describe('configuration', () => {
  it('refuses to start without the secrets', () => {
    assert.throws(() => loadConfig({}), ConfigError);
    assert.throws(() => loadConfig({ BRAND_KEY: 'brand-key-1', ADMIN_TOKEN: 'short' }), /ADMIN_TOKEN/);
  });

  it('needs the three AI settings together, or none', () => {
    assert.equal(testConfig().ai.enabled, false);
    assert.throws(() => testConfig({ AI_API_KEY: 'k' }), /AI_BASE_URL, AI_API_KEY and AI_MODEL/);
    assert.equal(testConfig({ AI_BASE_URL: 'https://x/v1', AI_API_KEY: 'k', AI_MODEL: 'm' }).ai.enabled, true);
  });

  it('never lets a setting go past the firmware ceilings', () => {
    assert.throws(() => testConfig({ MAX_WATER_SECONDS: '301' }), /MAX_WATER_SECONDS/);
    assert.throws(() => testConfig({ WATER_SECONDS: '40', MAX_WATER_SECONDS: '30' }), /WATER_SECONDS/);
    assert.throws(() => testConfig({ READ_INTERVAL_MIN: '0' }), /READ_INTERVAL_MIN/);
  });
});

describe('rules', () => {
  const rules = testConfig().rules;

  it('waters dry soil and ventilates heat', () => {
    const actions = decideByRules({ soil_moisture: 20, air_temp: 35, air_humidity: 50 }, rules);
    assert.deepEqual(actions.map((a) => `${a.arm}:${a.action}:${a.value}`), ['valve:open:8', 'fan:on:300']);
  });

  it('does nothing when all is fine or a sensor is missing', () => {
    assert.deepEqual(decideByRules({ soil_moisture: 50, air_temp: 22, air_humidity: 50 }, rules), []);
    assert.deepEqual(decideByRules({ soil_moisture: null, air_temp: null, air_humidity: null }, rules), []);
  });
});

describe('guard', () => {
  const config = testConfig();
  const ctx = (extra = {}) => ({
    arms: new Set(['valve', 'fan']),
    reading: { soil_moisture: 20 },
    limits: config.limits,
    rules: config.rules,
    lastOrders: { valve: null, fan: null },
    now: Date.now(),
    ...extra,
  });

  it('lets a sane order through', () => {
    const { accepted, blocked } = guard([{ arm: 'valve', action: 'open', value: 8 }], ctx());
    assert.equal(accepted.length, 1);
    assert.equal(blocked.length, 0);
  });

  it('cuts any duration down to the limit', () => {
    const { accepted } = guard([{ arm: 'valve', action: 'open', value: 999 }, { arm: 'fan', action: 'on', value: 99999 }], ctx());
    assert.equal(accepted[0].value, config.limits.maxWaterSeconds);
    assert.equal(accepted[1].value, config.limits.maxFanSeconds);
  });

  it('never waters wet soil', () => {
    const { accepted, blocked } = guard([{ arm: 'valve', action: 'open', value: 5 }], ctx({ reading: { soil_moisture: 80 } }));
    assert.equal(accepted.length, 0);
    assert.match(blocked[0].blocked_by, /wet limit/);
  });

  it('waits between waterings', () => {
    const last = { arm: 'valve', action: 'open', value: 8, created_at: new Date(Date.now() - 10 * 60_000).toISOString() };
    const { blocked } = guard([{ arm: 'valve', action: 'open', value: 5 }], ctx({ lastOrders: { valve: last, fan: null } }));
    assert.match(blocked[0].blocked_by, /watered 10 min ago/);
  });

  it('refuses unknown orders, arms the node lacks, bad values and repeats', () => {
    const { accepted, blocked } = guard([
      { arm: 'heater', action: 'on', value: 10 },
      { arm: 'valve', action: 'drain', value: 10 },
      { arm: 'valve', action: 'open', value: -3 },
      { arm: 'valve', action: 'open', value: 'a lot' },
      { arm: 'valve', action: 'open', value: 5 },
      { arm: 'valve', action: 'open', value: 5 },
    ], ctx());
    assert.equal(accepted.length, 1);
    assert.equal(blocked.length, 5);
    const noFan = guard([{ arm: 'fan', action: 'on', value: 10 }], ctx({ arms: new Set(['valve']) }));
    assert.match(noFan.blocked[0].blocked_by, /did not report a working fan/);
  });

  it('does not restart a fan that is still running', () => {
    const last = { arm: 'fan', action: 'on', value: 600, created_at: new Date(Date.now() - 60_000).toISOString() };
    const { blocked } = guard([{ arm: 'fan', action: 'on', value: 300 }], ctx({ lastOrders: { valve: null, fan: last } }));
    assert.match(blocked[0].blocked_by, /already running/);
    const off = guard([{ arm: 'fan', action: 'off', value: 77 }], ctx({ lastOrders: { valve: null, fan: last } }));
    assert.equal(off.accepted[0].value, 0);
  });
});

describe('AI answer and client', () => {
  it('reads JSON wrapped in prose or code fences', () => {
    const answer = parseAnswer('Sure!\n```json\n{"actions":[{"arm":"valve","action":"open","value":6}],"summary":"dry"}\n```');
    assert.equal(answer.actions[0].value, 6);
    assert.equal(answer.summary, 'dry');
    assert.throws(() => parseAnswer('I would water it.'), /no JSON/);
    assert.throws(() => parseAnswer('{"summary":"ok"}'), /actions/);
  });

  it('calls /chat/completions with a bearer key and no temperature', async () => {
    const ai = fakeAi('{"actions":[]}');
    const client = createAiClient({ baseUrl: 'https://ai.example.test/v1/', apiKey: 'k-123', model: 'm', timeoutMs: 1000, maxTokens: 500 }, { fetchImpl: ai.fetchImpl });
    assert.equal(await client.chat({ system: 's', user: 'u' }), '{"actions":[]}');
    assert.equal(ai.calls[0].url, 'https://ai.example.test/v1/chat/completions');
    assert.equal(ai.calls[0].headers.authorization, 'Bearer k-123');
    assert.equal(ai.calls[0].body.model, 'm');
    assert.equal(ai.calls[0].body.max_tokens, 500);
    assert.equal('temperature' in ai.calls[0].body, false);
    assert.equal(ai.calls[0].body.messages[0].role, 'system');
  });

  it('retries with max_completion_tokens when the model asks for it', async () => {
    const ai = fakeAi((body, n) => (n === 1
      ? { status: 400, body: '{"error":{"message":"Unsupported parameter: max_tokens"}}' }
      : '{"actions":[]}'));
    const client = createAiClient({ baseUrl: 'https://x/v1', apiKey: 'k', model: 'm', timeoutMs: 1000, maxTokens: 300 }, { fetchImpl: ai.fetchImpl });
    await client.chat({ system: 's', user: 'u' });
    assert.equal(ai.calls[1].body.max_completion_tokens, 300);
    assert.equal('max_tokens' in ai.calls[1].body, false);
  });
});

describe('tokens', () => {
  it('normalizes pairing codes the way people type them', () => {
    assert.equal(normalizePairingCode(' grd-ab2c '), 'GRD-AB2C');
    assert.equal(normalizePairingCode('GRDAB2C'), 'GRD-AB2C');
    assert.equal(normalizePairingCode('hello'), null);
    assert.equal(normalizePairingCode(42), null);
  });

  it('compares secrets safely', () => {
    assert.equal(sameSecret('abc', 'abc'), true);
    assert.equal(sameSecret('abc', 'abd'), false);
    assert.equal(sameSecret(undefined, 'abc'), false);
  });
});
