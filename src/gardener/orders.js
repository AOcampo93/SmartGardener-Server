// Orders to the node over MQTT, and their ACKs.
//   jardinero/<device_id>/cmd  <- { decision_id, arm, action, value, unit }
//   jardinero/<device_id>/ack  -> { decision_id, executed, result, duration_ms }

import { randomUUID } from 'node:crypto';
import { TOPIC_ROOT } from '../mqtt/broker.js';

export function createOrders({ broker, db, log, ackTimeoutS }) {
  const timers = new Map();

  function onAck(topic, text) {
    const deviceId = topic.split('/')[1];
    let ack;
    try {
      ack = JSON.parse(text);
    } catch {
      log.warn(`ack from ${deviceId} is not JSON`);
      return;
    }
    if (typeof ack?.decision_id !== 'string') return;
    const status = ack.executed === true ? 'done' : 'rejected';
    if (db.ackDecision(ack.decision_id, deviceId, status, ack)) {
      clearTimeout(timers.get(ack.decision_id));
      timers.delete(ack.decision_id);
      log.info(`${deviceId}: order ${ack.decision_id} ${status} (${ack.result ?? 'no result'})`);
    }
  }

  function onEvent(topic, text) {
    const deviceId = topic.split('/')[1];
    db.touchDevice(deviceId);
    log.debug(`${deviceId}: event ${text.slice(0, 200)}`);
  }

  return {
    async start() {
      await broker.subscribe(`${TOPIC_ROOT}/+/ack`, onAck);
      await broker.subscribe(`${TOPIC_ROOT}/+/event`, onEvent);
    },

    /**
     * Records the decision and publishes it. If the node is not connected the order is not queued:
     * an old watering order arriving hours later would be worse than none.
     */
    async send(deviceId, action, { source, readingId = null }) {
      const decisionId = randomUUID();
      const online = broker.isOnline(deviceId);
      const decision = db.insertDecision({
        decision_id: decisionId,
        device_id: deviceId,
        reading_id: readingId,
        source,
        arm: action.arm,
        action: action.action,
        value: action.value,
        reason: action.reason,
        status: online ? 'sent' : 'not_delivered',
      });
      if (!online) {
        log.warn(`${deviceId}: not connected to MQTT, ${action.arm}:${action.action} not sent`);
        return decision;
      }

      await broker.publish(`${TOPIC_ROOT}/${deviceId}/cmd`, {
        decision_id: decisionId,
        arm: action.arm,
        action: action.action,
        value: action.value,
        unit: 's',
      });
      log.info(`${deviceId}: sent ${action.arm}:${action.action} ${action.value}s (${source}) - ${action.reason}`);

      const timer = setTimeout(() => {
        timers.delete(decisionId);
        if (db.expireDecision(decisionId)) log.warn(`${deviceId}: no ACK for order ${decisionId}`);
      }, ackTimeoutS * 1000);
      timer.unref();
      timers.set(decisionId, timer);
      return db.decision(decisionId);
    },

    stop() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
