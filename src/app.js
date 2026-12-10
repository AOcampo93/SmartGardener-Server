// Builds the whole server from a configuration: storage, MQTT broker, gardener and HTTP.
// src/server.js starts it for real; the tests start it on random ports with an in-memory database.

import { createAiClient } from './ai/client.js';
import { openDb } from './db.js';
import { createGardener } from './gardener/decide.js';
import { createOrders } from './gardener/orders.js';
import { deviceRoutes } from './http/device-routes.js';
import { ownerRoutes } from './http/owner-routes.js';
import { createHttpServer } from './http/server.js';
import { createLogger } from './log.js';
import { startBroker } from './mqtt/broker.js';
import { createPhotoStore } from './photos.js';

export async function startApp(config, { dbFile, log = createLogger(config.logLevel), fetchImpl } = {}) {
  const db = openDb(config.dataDir, dbFile);
  const photos = createPhotoStore(config.dataDir);
  const broker = await startBroker({ config, db, log });
  const orders = createOrders({ broker, db, log, ackTimeoutS: config.mqtt.ackTimeoutS });
  await orders.start();
  const ai = config.ai.enabled ? createAiClient(config.ai, { fetchImpl }) : null;
  const gardener = createGardener({ config, db, orders, ai, photos, log });

  const owner = ownerRoutes({ config, db, broker, orders, photos });
  const http = createHttpServer({
    exact: { ...deviceRoutes({ config, db, photos, gardener, log }), ...owner.exact },
    patterns: owner.patterns,
    health: () => ({ ok: true, decisions: config.decisionsEnabled ? (ai ? 'ai+rules' : 'rules') : 'off' }),
    log,
  });
  await new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(config.httpPort, config.host, resolve);
  });
  const httpPort = http.address().port;
  log.info(`http: listening on port ${httpPort}; decisions by ${ai ? `AI (${config.ai.model}) with rules as fallback` : 'rules'}`);

  return {
    db,
    gardener,
    ports: { http: httpPort, mqtt: broker.ports.plain, mqttTls: broker.ports.tls },
    async stop() {
      orders.stop();
      http.closeAllConnections?.();
      await new Promise((resolve) => http.close(() => resolve()));
      await broker.close();
      db.close();
    },
  };
}
