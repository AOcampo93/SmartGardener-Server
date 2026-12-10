// Built-in MQTT broker (aedes): no Mosquitto to install or configure.
//
// Who may connect:
//   - a paired node with its own credential: username = device_id, password = device_token
//     (what the firmware does when built with MQTT_PORT 8883);
//   - a paired node with no credential, only if MQTT_ALLOW_ANONYMOUS=true (firmware built with
//     MQTT_PORT 1883, for a home network). Its client id must be the device_id of a paired node.
// Each node can only read and write its own topics: jardinero/<device_id>/...
// The server itself publishes from inside the process, so it needs no MQTT password at all.

import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import { Aedes } from 'aedes';
import { hashToken } from '../tokens.js';

export const TOPIC_ROOT = 'jardinero';

const BAD_CREDENTIALS = 4;
const NOT_AUTHORIZED = 5;

function refuse(message, returnCode) {
  const error = new Error(message);
  error.returnCode = returnCode;
  return error;
}

const ownPrefix = (client) => `${TOPIC_ROOT}/${client.id}/`;

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

export async function startBroker({ config, db, log }) {
  const settings = config.mqtt;

  const broker = await Aedes.createBroker({
    authenticate(client, username, password, done) {
      if (username) {
        const device = password ? db.deviceByTokenHash(hashToken(password.toString())) : null;
        if (!device || device.device_id !== username || client.id !== username) {
          log.warn(`mqtt: rejected credentials for client "${client.id}"`);
          return done(refuse('Bad username or password', BAD_CREDENTIALS), null);
        }
        return done(null, true);
      }
      const device = db.device(client.id);
      if (settings.allowAnonymous && device?.paired) return done(null, true);
      log.warn(`mqtt: rejected anonymous client "${client.id}"`);
      return done(refuse('Not authorized', NOT_AUTHORIZED), null);
    },

    authorizeSubscribe(client, subscription, done) {
      const topic = subscription.topic;
      const ok = topic.startsWith(ownPrefix(client)) && !/[+#]/.test(topic);
      if (!ok) log.warn(`mqtt: ${client.id} may not subscribe to ${topic}`);
      done(null, ok ? subscription : null);
    },

    authorizePublish(client, packet, done) {
      if (!client) return done(null); // the server itself
      const topic = packet.topic;
      // A node reports (ack, event...). It never sends orders, not even to itself.
      const ok = topic.startsWith(ownPrefix(client)) && !/[+#]/.test(topic) && !/cmd$/.test(topic);
      if (!ok) log.warn(`mqtt: ${client.id} may not publish to ${topic}`);
      return done(ok ? null : new Error('Not authorized'));
    },
  });

  broker.on('client', (client) => log.info(`mqtt: ${client.id} connected`));
  broker.on('clientDisconnect', (client) => log.info(`mqtt: ${client.id} disconnected`));

  const servers = [];
  const ports = {};

  if (settings.port || settings.port === 0) {
    const plain = createServer(broker.handle);
    ports.plain = await listen(plain, settings.port, config.host);
    servers.push(plain);
    log.info(`mqtt: listening on port ${ports.plain}${settings.allowAnonymous ? ' (anonymous nodes allowed)' : ''}`);
  }
  if (settings.tlsPort) {
    const secure = createTlsServer({
      cert: readFileSync(settings.tlsCert),
      key: readFileSync(settings.tlsKey),
    }, broker.handle);
    ports.tls = await listen(secure, settings.tlsPort, config.host);
    servers.push(secure);
    log.info(`mqtt: listening with TLS on port ${ports.tls}`);
  }

  return {
    ports,
    isOnline: (deviceId) => Boolean(broker.clients[deviceId]),

    publish(topic, message) {
      return new Promise((resolve, reject) => {
        broker.publish({
          cmd: 'publish', topic, payload: Buffer.from(JSON.stringify(message)), qos: 1, retain: false, dup: false,
        }, (error) => (error ? reject(error) : resolve()));
      });
    },

    /** Listens to a topic pattern from inside the server. `handler(topic, text)`. */
    subscribe(pattern, handler) {
      return new Promise((resolve) => {
        broker.subscribe(pattern, (packet, callback) => {
          try {
            handler(packet.topic, packet.payload.toString());
          } catch (error) {
            log.error(`mqtt: handler for ${packet.topic} failed: ${error.message}`);
          }
          callback();
        }, resolve);
      });
    },

    async close() {
      // The broker first: it disconnects the nodes, so the listening sockets can then close.
      await new Promise((resolve) => broker.close(resolve));
      await Promise.all(servers.map((server) => new Promise((resolve) => {
        server.close(() => resolve());
      })));
    },
  };
}
