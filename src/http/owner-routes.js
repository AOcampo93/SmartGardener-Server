// The owner's API: everything a person (or a dashboard of yours) needs.
// Every route needs "Authorization: Bearer <ADMIN_TOKEN>".
//
//   POST  /api/pairing-codes                 { plant? }               -> a one-time code for a new node
//   GET   /api/devices                                                -> nodes, online state, last reading
//   PATCH /api/devices/:id                   { plant }                -> what is planted there (the AI reads it)
//   GET   /api/devices/:id/readings?limit=50
//   GET   /api/devices/:id/decisions?limit=50
//   POST  /api/devices/:id/orders            { arm, action, value }   -> manual order, through the same guard
//   GET   /api/readings/:id/photo                                     -> the JPEG of that reading

import { guard } from '../gardener/guard.js';
import { workingArms } from '../gardener/decide.js';
import { newPairingCode, sameSecret } from '../tokens.js';
import { badRequest, HttpError, readJson, sendJson, UUID } from './util.js';

const SMALL_BODY = 16 * 1024;

const limitOf = (url) => {
  const value = Number(url.searchParams.get('limit') ?? 50);
  return Number.isInteger(value) && value > 0 ? Math.min(value, 1000) : 50;
};

const plantOf = (body) => {
  if (body.plant === undefined || body.plant === null) return null;
  if (typeof body.plant !== 'string' || body.plant.trim().length === 0 || body.plant.length > 120) {
    throw badRequest('INVALID_FIELD', 'plant must be a text of 1 to 120 characters');
  }
  return body.plant.trim();
};

export function ownerRoutes({ config, db, broker, orders, photos }) {
  function authorize(req) {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!sameSecret(token, config.adminToken)) throw new HttpError(401, 'UNAUTHORIZED', 'Missing or wrong admin token');
  }

  function deviceOr404(id) {
    const device = db.device(id);
    if (!device) throw new HttpError(404, 'DEVICE_UNKNOWN', 'No such device');
    return device;
  }

  const view = (device) => {
    const last = db.readings(device.device_id, 1)[0] ?? null;
    return {
      device_id: device.device_id,
      plant: device.plant,
      paired: device.paired,
      online: broker.isOnline(device.device_id),
      fw_version: device.fw_version,
      working_arms: [...workingArms(device)],
      last_seen_at: device.last_seen_at,
      last_reading: last && {
        reading_id: last.reading_id,
        received_at: last.received_at,
        soil_moisture: last.soil_moisture,
        air_temp: last.air_temp,
        air_humidity: last.air_humidity,
        light_value: last.light_value,
        light_unit: last.light_unit,
        has_photo: Boolean(last.photo),
      },
    };
  };

  const exact = {
    async 'POST /api/pairing-codes'(req, res) {
      authorize(req);
      const body = await readJson(req, SMALL_BODY);
      let created;
      for (let attempt = 0; !created; attempt += 1) {
        try {
          created = db.createPairingCode(newPairingCode(), plantOf(body), config.pairingCodeTtlMin);
        } catch (error) {
          if (attempt >= 5) throw error; // the same random code twice in a row: try another
        }
      }
      sendJson(res, 201, created);
    },

    async 'GET /api/devices'(req, res) {
      authorize(req);
      sendJson(res, 200, { devices: db.devices().map(view) });
    },
  };

  const patterns = [
    ['PATCH', /^\/api\/devices\/([^/]+)$/, async (req, res, [id]) => {
      authorize(req);
      deviceOr404(id);
      const plant = plantOf(await readJson(req, SMALL_BODY));
      if (!plant) throw badRequest('MISSING_FIELD', 'Missing field: plant');
      db.setPlant(id, plant);
      sendJson(res, 200, view(db.device(id)));
    }],

    ['GET', /^\/api\/devices\/([^/]+)\/readings$/, async (req, res, [id], url) => {
      authorize(req);
      deviceOr404(id);
      const rows = db.readings(id, limitOf(url)).map(({ raw, photo, ...row }) => ({ ...row, has_photo: Boolean(photo) }));
      sendJson(res, 200, { readings: rows });
    }],

    ['GET', /^\/api\/devices\/([^/]+)\/decisions$/, async (req, res, [id], url) => {
      authorize(req);
      deviceOr404(id);
      sendJson(res, 200, { decisions: db.decisions(id, limitOf(url)) });
    }],

    ['POST', /^\/api\/devices\/([^/]+)\/orders$/, async (req, res, [id]) => {
      authorize(req);
      const device = deviceOr404(id);
      const body = await readJson(req, SMALL_BODY);
      const reading = db.readings(id, 1)[0] ?? {};
      const { accepted, blocked } = guard([{ ...body, reason: 'manual order' }], {
        arms: workingArms(device),
        reading,
        limits: config.limits,
        rules: config.rules,
        lastOrders: { valve: db.lastOrder(id, 'valve'), fan: db.lastOrder(id, 'fan') },
        now: Date.now(),
      });
      if (blocked.length) throw new HttpError(409, 'ORDER_BLOCKED', blocked[0].blocked_by);
      const decision = await orders.send(id, accepted[0], { source: 'manual' });
      sendJson(res, decision.status === 'sent' ? 202 : 503, { decision });
    }],

    ['GET', /^\/api\/readings\/([^/]+)\/photo$/, async (req, res, [id]) => {
      authorize(req);
      if (!UUID.test(id)) throw new HttpError(404, 'NOT_FOUND', 'No such reading');
      const reading = db.reading(id);
      if (!reading?.photo) throw new HttpError(404, 'NOT_FOUND', 'That reading has no photo');
      const jpeg = photos.read(reading.photo);
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': jpeg.length, 'cache-control': 'private, max-age=86400' });
      res.end(jpeg);
    }],
  ];

  return { exact, patterns };
}
