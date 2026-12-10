// What happens after each new reading:
//   1. If an AI is configured, it proposes actions. If it is not configured, does not answer in time
//      or answers something unreadable, the fixed rules propose them instead.
//   2. The guard checks every proposal against the limits in .env.
//   3. What survives is sent to the node over MQTT. Everything, including what was blocked and
//      "nothing to do", is written to the decisions log.

import { randomUUID } from 'node:crypto';
import { buildUserMessage, parseAnswer, SYSTEM_PROMPT } from '../ai/prompt.js';
import { guard } from './guard.js';
import { decideByRules } from './rules.js';

const HISTORY = 12;

export function workingArms(device) {
  const arms = device?.capabilities?.arms;
  return new Set(Array.isArray(arms) ? arms.filter((a) => a && a.ok === true).map((a) => a.type) : []);
}

export function createGardener({ config, db, orders, ai, photos, log }) {
  const busy = new Set();

  async function propose(device, reading, arms) {
    const rules = (source) => ({ source, actions: decideByRules(reading, config.rules), summary: '' });
    if (!ai) return rules('rules');

    try {
      const history = db.readings(device.device_id, HISTORY + 1).filter((r) => r.reading_id !== reading.reading_id);
      const lastOrders = db.decisions(device.device_id, 10).filter((d) => d.arm);
      const user = buildUserMessage({
        device, reading, history, lastOrders, arms, limits: config.limits, rules: config.rules,
      });
      let imageJpeg = null;
      if (config.ai.sendPhoto && reading.photo) {
        try {
          imageJpeg = photos.read(reading.photo);
        } catch {
          imageJpeg = null;
        }
      }
      const answer = parseAnswer(await ai.chat({ system: SYSTEM_PROMPT, user, imageJpeg }));
      return { source: 'ai', ...answer };
    } catch (error) {
      log.warn(`${device.device_id}: AI unavailable (${error.message}); using the rules`);
      return rules('rules (AI failed)');
    }
  }

  async function decide(deviceId, readingId) {
    const device = db.device(deviceId);
    const reading = db.reading(readingId);
    if (!device || !reading) return;

    const arms = workingArms(device);
    const proposal = await propose(device, reading, arms);
    const { accepted, blocked } = guard(proposal.actions, {
      arms,
      reading,
      limits: config.limits,
      rules: config.rules,
      lastOrders: { valve: db.lastOrder(deviceId, 'valve'), fan: db.lastOrder(deviceId, 'fan') },
      now: Date.now(),
    });

    for (const item of blocked) {
      db.insertDecision({
        decision_id: randomUUID(),
        device_id: deviceId,
        reading_id: readingId,
        source: proposal.source,
        arm: item.arm || null,
        action: item.action || null,
        value: Number.isFinite(Number(item.value)) ? Number(item.value) : null,
        reason: `blocked: ${item.blocked_by}${item.reason ? ` (asked because: ${item.reason})` : ''}`,
        status: 'blocked',
      });
      log.info(`${deviceId}: blocked ${item.arm}:${item.action} - ${item.blocked_by}`);
    }

    for (const item of accepted) {
      await orders.send(deviceId, item, { source: proposal.source, readingId });
    }

    if (accepted.length === 0 && blocked.length === 0) {
      db.insertDecision({
        decision_id: randomUUID(),
        device_id: deviceId,
        reading_id: readingId,
        source: proposal.source,
        reason: proposal.summary || 'nothing to do',
        status: 'nothing',
      });
      log.debug(`${deviceId}: nothing to do (${proposal.source})`);
    }
  }

  return {
    /** Called after a new reading is stored. Runs in the background: the node does not wait for it. */
    onReading(deviceId, readingId) {
      if (!config.decisionsEnabled) return Promise.resolve();
      // One decision at a time per node: if the AI is still thinking about the previous reading, skip this one.
      if (busy.has(deviceId)) {
        log.info(`${deviceId}: still deciding about the previous reading, skipping this one`);
        return Promise.resolve();
      }
      busy.add(deviceId);
      return decide(deviceId, readingId)
        .catch((error) => log.error(`${deviceId}: decision failed: ${error.stack || error.message}`))
        .finally(() => busy.delete(deviceId));
    },
  };
}
