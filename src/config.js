// Settings, read once from the environment (.env). Nothing secret has a default:
// the server refuses to start without BRAND_KEY and ADMIN_TOKEN.

const ARM_LIMITS = Object.freeze({
  // Hard ceilings compiled into the firmware (src/arms/limits.h). The server never
  // sends more than this, whatever the rules, the AI or a manual order say.
  valve: 300,
  fan: 3600,
});

export class ConfigError extends Error {}

function text(env, name, fallback) {
  const value = env[name];
  return value === undefined || value.trim() === '' ? fallback : value.trim();
}

function number(env, name, fallback, { min = -Infinity, max = Infinity, integer = false } = {}) {
  const raw = text(env, name, undefined);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new ConfigError(`${name} must be ${integer ? 'an integer' : 'a number'} between ${min} and ${max} (got "${raw}")`);
  }
  return value;
}

function flag(env, name, fallback) {
  const raw = text(env, name, undefined);
  if (raw === undefined) return fallback;
  if (/^(1|true|yes|on)$/i.test(raw)) return true;
  if (/^(0|false|no|off)$/i.test(raw)) return false;
  throw new ConfigError(`${name} must be true or false (got "${raw}")`);
}

function required(env, name, minLength) {
  const value = text(env, name, undefined);
  if (value === undefined) throw new ConfigError(`${name} is required (see .env.example)`);
  if (value.length < minLength) throw new ConfigError(`${name} must be at least ${minLength} characters long`);
  return value;
}

/** Builds the configuration from `env` (process.env by default). Throws ConfigError with a readable message. */
export function loadConfig(env = process.env) {
  const config = {
    host: text(env, 'HOST', '0.0.0.0'),
    httpPort: number(env, 'HTTP_PORT', 8080, { min: 0, max: 65535, integer: true }),
    dataDir: text(env, 'DATA_DIR', './data'),
    logLevel: text(env, 'LOG_LEVEL', 'info'),

    // Shared with the firmware (secrets.h -> BRAND_KEY): a node that does not know it is not ours.
    brandKey: required(env, 'BRAND_KEY', 8),
    // Bearer token for the owner API (/api/...). Long and random.
    adminToken: required(env, 'ADMIN_TOKEN', 16),

    mqtt: {
      port: number(env, 'MQTT_PORT', 1883, { min: 0, max: 65535, integer: true }),
      tlsPort: number(env, 'MQTT_TLS_PORT', 0, { min: 0, max: 65535, integer: true }),
      tlsCert: text(env, 'MQTT_TLS_CERT', ''),
      tlsKey: text(env, 'MQTT_TLS_KEY', ''),
      // Plain port only: lets a node in your own network connect without a password (firmware
      // built with MQTT_PORT 1883). It still has to be a paired node. Never expose that port to the internet.
      allowAnonymous: flag(env, 'MQTT_ALLOW_ANONYMOUS', false),
      ackTimeoutS: number(env, 'ACK_TIMEOUT_S', 120, { min: 5, max: 3600, integer: true }),
    },

    readIntervalMin: number(env, 'READ_INTERVAL_MIN', 30, { min: 1, max: 2880, integer: true }),
    pairingCodeTtlMin: number(env, 'PAIRING_CODE_TTL_MIN', 60, { min: 1, max: 10080, integer: true }),
    photosKeep: number(env, 'PHOTOS_KEEP', 500, { min: 0, max: 100000, integer: true }),
    defaultPlant: text(env, 'DEFAULT_PLANT', 'a potted plant'),
    decisionsEnabled: flag(env, 'DECISIONS_ENABLED', true),

    rules: {
      soilMoistureMin: number(env, 'SOIL_MOISTURE_MIN', 35, { min: 0, max: 100 }),
      waterSeconds: number(env, 'WATER_SECONDS', 8, { min: 1, max: ARM_LIMITS.valve, integer: true }),
      waterCooldownMin: number(env, 'WATER_COOLDOWN_MIN', 180, { min: 0, max: 10080, integer: true }),
      airTempMax: number(env, 'AIR_TEMP_MAX', 32, { min: -20, max: 60 }),
      airHumidityMax: number(env, 'AIR_HUMIDITY_MAX', 85, { min: 0, max: 100 }),
      fanSeconds: number(env, 'FAN_SECONDS', 300, { min: 1, max: ARM_LIMITS.fan, integer: true }),
    },

    limits: {
      maxWaterSeconds: number(env, 'MAX_WATER_SECONDS', 30, { min: 1, max: ARM_LIMITS.valve, integer: true }),
      maxFanSeconds: number(env, 'MAX_FAN_SECONDS', 1800, { min: 1, max: ARM_LIMITS.fan, integer: true }),
      // Above this soil moisture the valve never opens, whoever asks (rules, AI or you).
      soilMoistureWet: number(env, 'SOIL_MOISTURE_WET', 75, { min: 1, max: 100 }),
    },

    ai: {
      baseUrl: text(env, 'AI_BASE_URL', ''),
      apiKey: text(env, 'AI_API_KEY', ''),
      model: text(env, 'AI_MODEL', ''),
      timeoutMs: number(env, 'AI_TIMEOUT_MS', 60000, { min: 1000, max: 600000, integer: true }),
      maxTokens: number(env, 'AI_MAX_TOKENS', 4000, { min: 256, max: 64000, integer: true }),
      sendPhoto: flag(env, 'AI_SEND_PHOTO', false),
    },
  };

  const ai = config.ai;
  const aiParts = [ai.baseUrl, ai.apiKey, ai.model].filter(Boolean).length;
  if (aiParts > 0 && aiParts < 3) {
    throw new ConfigError('To use the AI set AI_BASE_URL, AI_API_KEY and AI_MODEL together (or leave all three empty to use only the rules)');
  }
  if (ai.baseUrl && !/^https?:\/\//.test(ai.baseUrl)) throw new ConfigError('AI_BASE_URL must start with http:// or https://');
  ai.enabled = aiParts === 3;

  const m = config.mqtt;
  if (m.tlsPort && (!m.tlsCert || !m.tlsKey)) throw new ConfigError('MQTT_TLS_PORT needs MQTT_TLS_CERT and MQTT_TLS_KEY');
  if (!['debug', 'info', 'warn', 'error', 'silent'].includes(config.logLevel)) {
    throw new ConfigError('LOG_LEVEL must be debug, info, warn, error or silent');
  }
  if (config.rules.soilMoistureMin >= config.limits.soilMoistureWet) {
    throw new ConfigError('SOIL_MOISTURE_MIN must be lower than SOIL_MOISTURE_WET');
  }
  if (config.rules.waterSeconds > config.limits.maxWaterSeconds) {
    throw new ConfigError('WATER_SECONDS cannot be greater than MAX_WATER_SECONDS');
  }
  if (config.rules.fanSeconds > config.limits.maxFanSeconds) {
    throw new ConfigError('FAN_SECONDS cannot be greater than MAX_FAN_SECONDS');
  }
  return Object.freeze(config);
}

export { ARM_LIMITS };
