// What the AI is told, and how its answer is read. The answer is only a proposal:
// it still goes through the guard (src/gardener/guard.js) like any other order.

export const SYSTEM_PROMPT = `You are the gardener of a small automated garden. A sensor node next to the plant
measures soil moisture, air temperature, air humidity and light, and it can open a water valve
or run a fan for a number of seconds.

Each time a new reading arrives you decide whether to act right now. Be conservative:
overwatering kills more potted plants than a day of dry soil, and the node will measure again soon.
Use the plant type, the trend of the recent readings and the last orders, not only the latest number.

Answer with ONE JSON object and nothing else, in this shape:
{"actions": [{"arm": "valve", "action": "open", "value": 8, "reason": "short reason"}],
 "summary": "one sentence about the state of the plant"}

Allowed actions: valve/open (value = seconds of water), fan/on (value = seconds), fan/off (value = 0).
Use "actions": [] when nothing should be done. Never exceed the limits you are given:
the server rejects anything beyond them anyway.`;

const pick = (row) => ({
  time: row.received_at,
  soil_moisture: row.soil_moisture,
  air_temp: row.air_temp,
  air_humidity: row.air_humidity,
  light: row.light_value === null ? null : `${row.light_value} ${row.light_unit ?? ''}`.trim(),
});

export function buildUserMessage({ device, reading, history, lastOrders, arms, limits, rules }) {
  const orders = lastOrders.map((d) => ({
    time: d.created_at, arm: d.arm, action: d.action, value: d.value, status: d.status, source: d.source,
  }));
  const facts = {
    plant: device.plant || 'unknown plant',
    local_time: new Date().toString(),
    latest_reading: pick(reading),
    recent_readings_newest_first: history.map(pick),
    recent_orders_newest_first: orders,
    available_arms: [...arms].filter((arm) => arm === 'valve' || arm === 'fan'),
    limits: {
      max_water_seconds: limits.maxWaterSeconds,
      max_fan_seconds: limits.maxFanSeconds,
      never_water_above_soil_moisture: limits.soilMoistureWet,
      min_minutes_between_waterings: rules.waterCooldownMin,
    },
    owner_reference_thresholds: {
      water_below_soil_moisture: rules.soilMoistureMin,
      ventilate_above_air_temp: rules.airTempMax,
      ventilate_above_air_humidity: rules.airHumidityMax,
    },
  };
  return `Units: soil moisture and air humidity in %, temperature in °C. Times are UTC unless noted.\n\n${JSON.stringify(facts, null, 2)}`;
}

/** Reads the JSON object in the reply, even if the model wrapped it in a code fence or added a sentence. */
export function parseAnswer(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('the AI answer has no JSON object');
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error('the AI answer has broken JSON');
  }
  if (!Array.isArray(parsed.actions)) throw new Error('the AI answer has no "actions" list');
  return {
    actions: parsed.actions.filter((item) => item && typeof item === 'object'),
    summary: typeof parsed.summary === 'string' ? parsed.summary.slice(0, 500) : '',
  };
}
