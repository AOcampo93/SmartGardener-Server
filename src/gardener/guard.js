// The guard: every proposed action passes through here before it reaches the node, whether it comes
// from the rules, from the AI or from you. It cannot be talked out of its limits.
//
// It only allows what this server knows how to drive (valve and fan), what the node declared it has,
// within the seconds set in .env, and it refuses to water wet soil or to water again too soon.

export const ALLOWED = Object.freeze({
  valve: ['open'],
  fan: ['on', 'off'],
});

const minutesSince = (iso, now) => (now - Date.parse(iso)) / 60_000;

/**
 * @param {Array} proposed  [{ arm, action, value, reason }]
 * @param {object} ctx      { arms: Set<string>, reading, limits, rules, lastOrders: { valve, fan }, now: ms }
 * @returns {{ accepted: Array, blocked: Array }}  blocked items carry `blocked_by`
 */
export function guard(proposed, ctx) {
  const accepted = [];
  const blocked = [];
  const seenArms = new Set();
  const block = (item, why) => blocked.push({ ...item, blocked_by: why });

  for (const raw of Array.isArray(proposed) ? proposed : []) {
    const item = {
      arm: typeof raw?.arm === 'string' ? raw.arm : String(raw?.arm ?? ''),
      action: typeof raw?.action === 'string' ? raw.action : String(raw?.action ?? ''),
      value: raw?.value,
      reason: typeof raw?.reason === 'string' ? raw.reason.slice(0, 500) : '',
    };

    if (!ALLOWED[item.arm]?.includes(item.action)) {
      block(item, `unknown order ${item.arm}:${item.action}`);
      continue;
    }
    if (!ctx.arms.has(item.arm)) {
      block(item, `the node did not report a working ${item.arm}`);
      continue;
    }
    if (seenArms.has(item.arm)) {
      block(item, `only one order per arm at a time`);
      continue;
    }

    if (item.action === 'off') {
      item.value = 0;
    } else {
      const seconds = Number(item.value);
      if (!Number.isFinite(seconds) || seconds < 1) {
        block(item, 'the duration must be at least 1 second');
        continue;
      }
      const max = item.arm === 'valve' ? ctx.limits.maxWaterSeconds : ctx.limits.maxFanSeconds;
      item.value = Math.min(Math.round(seconds), max);
    }

    if (item.arm === 'valve') {
      const soil = ctx.reading?.soil_moisture;
      if (typeof soil === 'number' && soil >= ctx.limits.soilMoistureWet) {
        block(item, `soil moisture ${soil}% is at or above the wet limit (${ctx.limits.soilMoistureWet}%)`);
        continue;
      }
      const last = ctx.lastOrders.valve;
      if (last && minutesSince(last.created_at, ctx.now) < ctx.rules.waterCooldownMin) {
        const ago = Math.floor(minutesSince(last.created_at, ctx.now));
        const when = ago < 1 ? 'less than a minute ago' : `${ago} min ago`;
        block(item, `watered ${when}; wait at least ${ctx.rules.waterCooldownMin} min between waterings`);
        continue;
      }
    }

    if (item.arm === 'fan' && item.action === 'on') {
      const last = ctx.lastOrders.fan;
      const stillRunning = last && last.action === 'on'
        && Date.parse(last.created_at) + last.value * 1000 > ctx.now;
      if (stillRunning) {
        block(item, 'the fan is already running');
        continue;
      }
    }

    seenArms.add(item.arm);
    accepted.push(item);
  }

  return { accepted, blocked };
}
