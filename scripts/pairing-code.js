// Creates a one-time pairing code for a new node, straight in the database (the server may be running).
//   npm run pairing-code
//   npm run pairing-code -- "basil"
// Type the code in the node's setup portal (or in secrets.h as PAIRING_CODE) before it expires.

import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { newPairingCode } from '../src/tokens.js';

const config = loadConfig();
const plant = process.argv.slice(2).join(' ').trim() || null;
const db = openDb(config.dataDir);
const created = db.createPairingCode(newPairingCode(), plant, config.pairingCodeTtlMin);
db.close();

console.log(`Pairing code: ${created.code}`);
console.log(`Plant:        ${created.plant ?? config.defaultPlant}`);
console.log(`Valid until:  ${new Date(created.expires_at).toLocaleString()} (single use)`);
