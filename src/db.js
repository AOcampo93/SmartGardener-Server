// Storage: one SQLite file (built into Node, no database server to run).
// Every query of the project lives here, so the rest of the code never writes SQL.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS devices (
  device_id     TEXT PRIMARY KEY,
  token_hash    TEXT,
  plant         TEXT,
  fw_version    TEXT,
  capabilities  TEXT,
  created_at    TEXT NOT NULL,
  paired_at     TEXT,
  last_seen_at  TEXT
);

CREATE TABLE IF NOT EXISTS pairing_codes (
  code        TEXT PRIMARY KEY,
  plant       TEXT,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  used_by     TEXT,
  used_at     TEXT
);

CREATE TABLE IF NOT EXISTS readings (
  reading_id     TEXT PRIMARY KEY,
  device_id      TEXT NOT NULL REFERENCES devices(device_id),
  received_at    TEXT NOT NULL,
  ts_device      INTEGER,
  air_temp       REAL,
  air_humidity   REAL,
  soil_moisture  REAL,
  soil_temp      REAL,
  light_value    REAL,
  light_unit     TEXT,
  photo          TEXT,
  raw            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS readings_by_device ON readings(device_id, received_at);

CREATE TABLE IF NOT EXISTS decisions (
  decision_id  TEXT PRIMARY KEY,
  device_id    TEXT NOT NULL REFERENCES devices(device_id),
  reading_id   TEXT,
  source       TEXT NOT NULL,
  arm          TEXT,
  action       TEXT,
  value        REAL,
  reason       TEXT,
  status       TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  acked_at     TEXT,
  ack          TEXT
);
CREATE INDEX IF NOT EXISTS decisions_by_device ON decisions(device_id, created_at);
`;

const now = () => new Date().toISOString();
const json = (value) => (value === undefined || value === null ? null : JSON.stringify(value));
const parse = (text) => (text ? JSON.parse(text) : null);

function deviceRow(row) {
  if (!row) return null;
  const { token_hash: tokenHash, capabilities, ...rest } = row;
  return { ...rest, paired: Boolean(tokenHash), capabilities: parse(capabilities) };
}

function decisionRow(row) {
  return row ? { ...row, ack: parse(row.ack) } : null;
}

/** Opens (or creates) the database in `dataDir`. Use ':memory:' as `file` in tests. */
export function openDb(dataDir, file = 'smartgardener.db') {
  if (file !== ':memory:') mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(file === ':memory:' ? file : join(dataDir, file));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);

  const q = (sql) => db.prepare(sql);
  const st = {
    device: q('SELECT * FROM devices WHERE device_id = ?'),
    deviceByToken: q('SELECT * FROM devices WHERE token_hash = ?'),
    devices: q('SELECT * FROM devices ORDER BY created_at'),
    upsertDevice: q(`INSERT INTO devices (device_id, fw_version, plant, created_at, last_seen_at)
                     VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT(device_id) DO UPDATE SET fw_version = excluded.fw_version, last_seen_at = excluded.last_seen_at`),
    pairDevice: q('UPDATE devices SET token_hash = ?, plant = ?, paired_at = ? WHERE device_id = ?'),
    setPlant: q('UPDATE devices SET plant = ? WHERE device_id = ?'),
    setCapabilities: q('UPDATE devices SET capabilities = ?, fw_version = ?, last_seen_at = ? WHERE device_id = ?'),
    touch: q('UPDATE devices SET last_seen_at = ? WHERE device_id = ?'),

    insertCode: q('INSERT INTO pairing_codes (code, plant, created_at, expires_at) VALUES (?, ?, ?, ?)'),
    usableCode: q('SELECT * FROM pairing_codes WHERE code = ? AND used_at IS NULL AND expires_at > ?'),
    useCode: q('UPDATE pairing_codes SET used_by = ?, used_at = ? WHERE code = ? AND used_at IS NULL'),

    insertReading: q(`INSERT INTO readings (reading_id, device_id, received_at, ts_device, air_temp, air_humidity,
                        soil_moisture, soil_temp, light_value, light_unit, photo, raw)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                      ON CONFLICT(reading_id) DO NOTHING`),
    reading: q('SELECT * FROM readings WHERE reading_id = ?'),
    readings: q('SELECT * FROM readings WHERE device_id = ? ORDER BY received_at DESC LIMIT ?'),
    oldPhotos: q(`SELECT reading_id, photo FROM readings WHERE device_id = ? AND photo IS NOT NULL
                  ORDER BY received_at DESC LIMIT -1 OFFSET ?`),
    dropPhoto: q('UPDATE readings SET photo = NULL WHERE reading_id = ?'),

    insertDecision: q(`INSERT INTO decisions (decision_id, device_id, reading_id, source, arm, action, value, reason, status, created_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    decision: q('SELECT * FROM decisions WHERE decision_id = ?'),
    decisions: q('SELECT * FROM decisions WHERE device_id = ? ORDER BY created_at DESC LIMIT ?'),
    ackDecision: q(`UPDATE decisions SET status = ?, acked_at = ?, ack = ?
                    WHERE decision_id = ? AND device_id = ? AND status IN ('sent', 'no_ack')`),
    expireDecision: q(`UPDATE decisions SET status = 'no_ack' WHERE decision_id = ? AND status = 'sent'`),
    // 'no_ack' counts: the node may have carried the order out and lost the ACK on the way back.
    lastDone: q(`SELECT * FROM decisions WHERE device_id = ? AND arm = ? AND status IN ('sent', 'done', 'no_ack')
                 ORDER BY created_at DESC LIMIT 1`),
  };

  return {
    close: () => db.close(),

    // --- devices ---
    device: (id) => deviceRow(st.device.get(id)),
    deviceByTokenHash: (hash) => deviceRow(st.deviceByToken.get(hash)),
    devices: () => st.devices.all().map(deviceRow),
    seeDevice(id, fwVersion, plant) {
      const t = now();
      st.upsertDevice.run(id, fwVersion ?? null, plant ?? null, t, t);
      return deviceRow(st.device.get(id));
    },
    pairDevice(id, tokenHash, plant) {
      st.pairDevice.run(tokenHash, plant, now(), id);
    },
    setPlant: (id, plant) => st.setPlant.run(plant, id).changes > 0,
    setCapabilities: (id, capabilities, fwVersion) => st.setCapabilities.run(json(capabilities), fwVersion ?? null, now(), id),
    touchDevice: (id) => st.touch.run(now(), id),

    // --- pairing codes ---
    createPairingCode(code, plant, ttlMinutes) {
      const created = new Date();
      const expires = new Date(created.getTime() + ttlMinutes * 60_000);
      st.insertCode.run(code, plant ?? null, created.toISOString(), expires.toISOString());
      return { code, plant: plant ?? null, expires_at: expires.toISOString() };
    },
    usablePairingCode: (code) => st.usableCode.get(code, now()) ?? null,
    /** Marks the code as used. False if someone used it first (two nodes with the same code at once). */
    usePairingCode: (code, deviceId) => st.useCode.run(deviceId, now(), code).changes === 1,

    // --- readings ---
    /** True if it is new; false if that reading_id was already stored (a retry from the node). */
    insertReading(deviceId, readingId, tsDevice, r, photo) {
      const value = (k) => (typeof r[k] === 'number' && Number.isFinite(r[k]) ? r[k] : null);
      const result = st.insertReading.run(
        readingId, deviceId, now(), Number.isInteger(tsDevice) && tsDevice > 0 ? tsDevice : null,
        value('air_temp'), value('air_humidity'), value('soil_moisture'), value('soil_temp'),
        value('light_value'), typeof r.light_unit === 'string' ? r.light_unit : null, photo ?? null, JSON.stringify(r),
      );
      return result.changes === 1;
    },
    reading: (id) => st.reading.get(id) ?? null,
    readings: (deviceId, limit = 50) => st.readings.all(deviceId, limit),
    /** Forgets the photos beyond the newest `keep` of a device and returns their file names, to delete them. */
    pruneOldPhotos(deviceId, keep) {
      const old = st.oldPhotos.all(deviceId, keep);
      for (const row of old) st.dropPhoto.run(row.reading_id);
      return old.map((row) => row.photo);
    },

    // --- decisions ---
    insertDecision(d) {
      st.insertDecision.run(d.decision_id, d.device_id, d.reading_id ?? null, d.source, d.arm ?? null,
        d.action ?? null, d.value ?? null, d.reason ?? null, d.status, d.created_at ?? now());
      return decisionRow(st.decision.get(d.decision_id));
    },
    decision: (id) => decisionRow(st.decision.get(id)),
    decisions: (deviceId, limit = 50) => st.decisions.all(deviceId, limit).map(decisionRow),
    /** Closes an open decision with the node's ACK. False if it was unknown, from another node or already closed. */
    ackDecision: (id, deviceId, status, ack) => st.ackDecision.run(status, now(), json(ack), id, deviceId).changes === 1,
    expireDecision: (id) => st.expireDecision.run(id).changes === 1,
    /** The last order of that arm that was sent or carried out (for the cooldowns). */
    lastOrder: (deviceId, arm) => decisionRow(st.lastDone.get(deviceId, arm)),
  };
}
