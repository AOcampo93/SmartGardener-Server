// The endpoints the ESP32 node calls (see the firmware's src/protocol/protocol.h).
//
//   POST /api/device/hello         brand_key (+ pairing_code the first time) -> paired? device_token?
//   POST /api/device/capabilities  X-Device-Token. Which sensors and arms work -> reading interval
//   POST /api/device/readings      X-Device-Token. One reading (+ optional photo) -> ack, next interval

import { hashToken, newDeviceToken, normalizePairingCode, sameSecret } from '../tokens.js';
import { PhotoError } from '../photos.js';
import {
  badRequest, DEVICE_ID, HttpError, readJson, requireString, sendJson, UUID,
} from './util.js';

const SMALL_BODY = 64 * 1024;
const READING_BODY = 2.5 * 1024 * 1024; // a reading with an SVGA JPEG in base64 fits with room to spare
const UNPAIRED_RETRY_S = 120;
const READING_KEYS = ['air_temp', 'air_humidity', 'soil_moisture', 'soil_temp', 'light_value'];

// A wrong pairing code costs a try. Ten wrong tries from one address lock it out for 15 minutes,
// so the four-character codes cannot be guessed by brute force.
const MAX_BAD_CODES = 10;
const LOCKOUT_MS = 15 * 60_000;

export function deviceRoutes({ config, db, photos, gardener, log }) {
  const badCodes = new Map();

  function authenticate(req, body) {
    const token = req.headers['x-device-token'];
    const device = typeof token === 'string' && token ? db.deviceByTokenHash(hashToken(token)) : null;
    if (!device) throw new HttpError(401, 'TOKEN_INVALID', 'Unknown or revoked device token');
    if (body.device_id !== undefined && body.device_id !== device.device_id) {
      throw new HttpError(403, 'DEVICE_MISMATCH', 'The device_id does not belong to this token');
    }
    return device;
  }

  function nextInterval() {
    return { next_interval_min: config.readIntervalMin };
  }

  async function hello(req, res) {
    const body = await readJson(req, SMALL_BODY);
    const deviceId = requireString(body, 'device_id', DEVICE_ID);
    if (!sameSecret(body.brand_key, config.brandKey)) {
      log.warn(`hello: wrong brand_key from ${deviceId}`);
      throw new HttpError(403, 'BRAND_INVALID', 'This node does not belong to this server');
    }
    const fwVersion = typeof body.fw_version === 'string' ? body.fw_version.slice(0, 32) : null;
    const device = db.seeDevice(deviceId, fwVersion, config.defaultPlant);

    if (body.pairing_code !== undefined && body.pairing_code !== null) {
      const ip = req.socket.remoteAddress ?? 'unknown';
      const record = badCodes.get(ip);
      if (record && record.count >= MAX_BAD_CODES && Date.now() - record.since < LOCKOUT_MS) {
        throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many wrong pairing codes; try again later');
      }

      const code = normalizePairingCode(body.pairing_code);
      const usable = code ? db.usablePairingCode(code) : null;
      if (!usable || !db.usePairingCode(code, deviceId)) {
        const fresh = !record || Date.now() - record.since >= LOCKOUT_MS;
        badCodes.set(ip, fresh ? { count: 1, since: Date.now() } : { ...record, count: record.count + 1 });
        log.warn(`hello: invalid pairing code from ${deviceId}`);
        throw new HttpError(403, 'PAIRING_CODE_INVALID', 'The pairing code is invalid, expired or already used');
      }
      badCodes.delete(ip);

      const token = newDeviceToken();
      db.pairDevice(deviceId, hashToken(token), usable.plant || device.plant || config.defaultPlant);
      log.info(`hello: ${deviceId} paired${usable.plant ? ` with "${usable.plant}"` : ''}`);
      sendJson(res, 200, { recognized: true, paired: true, device_token: token, ...nextInterval() });
      return;
    }

    if (device.paired) {
      sendJson(res, 200, { recognized: true, paired: true, ...nextInterval() });
    } else {
      log.info(`hello: ${deviceId} is waiting for a pairing code`);
      sendJson(res, 200, { recognized: true, paired: false, retry_after_s: UNPAIRED_RETRY_S });
    }
  }

  async function capabilities(req, res) {
    const body = await readJson(req, SMALL_BODY);
    const device = authenticate(req, body);
    if (!Array.isArray(body.sensors) || !Array.isArray(body.arms)) {
      throw badRequest('MISSING_FIELD', 'sensors and arms must be lists');
    }
    const clean = (list, keys) => list.slice(0, 32).map((item) => Object.fromEntries(
      keys.map((k) => [k, item?.[k] ?? null]),
    ));
    const caps = {
      sensors: clean(body.sensors, ['type', 'model', 'ok', 'unit']),
      arms: clean(body.arms, ['type', 'channel', 'ok']),
      features: Array.isArray(body.features) ? body.features.slice(0, 16).filter((f) => typeof f === 'string') : [],
    };
    db.setCapabilities(device.device_id, caps, typeof body.fw_version === 'string' ? body.fw_version.slice(0, 32) : device.fw_version);
    const working = caps.arms.filter((a) => a.ok === true).map((a) => a.type).join(', ') || 'none';
    log.info(`capabilities: ${device.device_id} working arms: ${working}`);
    sendJson(res, 200, nextInterval());
  }

  async function readings(req, res) {
    const body = await readJson(req, READING_BODY);
    const device = authenticate(req, body);
    const readingId = requireString(body, 'reading_id', UUID);
    const reading = body.reading;
    if (!reading || typeof reading !== 'object' || Array.isArray(reading)) {
      throw badRequest('MISSING_FIELD', 'Missing field: reading');
    }
    for (const key of READING_KEYS) {
      const value = reading[key];
      if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
        throw badRequest('INVALID_FIELD', `Invalid field: reading.${key}`);
      }
    }

    if (db.reading(readingId)) {
      // The node retried a reading we already have (the answer was lost on the way back).
      sendJson(res, 200, { ack: true, duplicate: true, ...nextInterval() });
      return;
    }

    let photo = null;
    if (body.image_b64 !== undefined && body.image_b64 !== null) {
      try {
        photo = photos.save(device.device_id, readingId, body.image_b64);
      } catch (error) {
        if (!(error instanceof PhotoError)) throw error;
        log.warn(`readings: ${device.device_id} sent an unusable photo (${error.message}); keeping the reading`);
      }
    }

    const tsDevice = Number.isInteger(body.ts_device) ? body.ts_device : null;
    const stored = db.insertReading(device.device_id, readingId, tsDevice, reading, photo);
    db.touchDevice(device.device_id);
    sendJson(res, 200, { ack: true, duplicate: !stored, ...nextInterval() });
    if (!stored) return;

    log.info(`readings: ${device.device_id} soil ${reading.soil_moisture ?? '-'}% air ${reading.air_temp ?? '-'} °C `
      + `${reading.air_humidity ?? '-'}%${photo ? ' +photo' : ''}`);
    if (config.photosKeep > 0 && photo) photos.remove(db.pruneOldPhotos(device.device_id, config.photosKeep));
    gardener.onReading(device.device_id, readingId);
  }

  return {
    'POST /api/device/hello': hello,
    'POST /api/device/capabilities': capabilities,
    'POST /api/device/readings': readings,
  };
}
