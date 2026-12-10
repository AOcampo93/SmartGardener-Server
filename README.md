# SmartGardener · Server (lite)

A small indoor greenhouse that takes care of itself. This repository holds the **server**: it receives the readings of the ESP32 node, decides whether the plant needs water or air, and sends the order back to the node.

> **This is part 2 of a two part project.**
> **Part 1:** the hardware and the firmware of the node → [SmartGardener-Firmware](https://github.com/AOcampo93/SmartGardener-Firmware)
> **Part 2 (this repo):** the server that stores the data and makes the decisions, with fixed rules or with an AI.

**This is the lite version.** The server I use at home (the one in the video) also has a web app, a 3D view of the greenhouse, notifications, user accounts and more. This repository keeps only the core: the backend that talks to the node and decides. It is small enough to read in an afternoon, it runs with **your own keys** from a `.env` file, and it has no dependency on any account or service of mine.

## Video

Watch how the server and the AI gardener work on YouTube (the video shows the full version I run at home; this repository is its lite version):

[![SmartGardener part 2 on YouTube](https://img.youtube.com/vi/T_dFPnqouvY/maxresdefault.jpg)](https://youtu.be/T_dFPnqouvY)

* **Part 2** (the server and the AI gardener): https://youtu.be/T_dFPnqouvY
* **Part 1** (hardware, circuit and firmware): https://youtu.be/HjnZTu2s9HE

## What it does

* **Pairs nodes** with a one-time code (`GRD-XXXX`). The node trades it for its own device token, and from then on every request carries that token.
* **Stores every reading** (soil moisture, air temperature and humidity, light, and the photo of the plant) in a local SQLite file. A reading sent twice is saved once.
* **Decides after every reading**: water (open the valve for N seconds), run the fan, or do nothing.
  * **With fixed rules** from `.env`: water below X % soil moisture, ventilate above Y °C or Z % humidity.
  * **With an AI** if you configure one: it gets the plant type, the recent readings and the last orders, and proposes what to do. If the AI is not configured, does not answer or answers nonsense, **the rules take over**. The garden never depends on the AI to stay alive.
* **Checks every order against hard limits** before it leaves the server (see *Safety*), whoever asked for it: the rules, the AI or you.
* **Sends orders over MQTT** with its own built-in broker, and records the node's confirmation of each one.
* **Gives you a small API** to create pairing codes, see the readings, photos and decisions, and send orders by hand.

What the lite version leaves out on purpose: the web app, the 3D simulator, notifications, user accounts, the infrared lamp control, camera calibration, firmware updates over the air and the chat with the AI. The node works fine without them: it simply never receives those commands.

## How it works

```
   ┌──────── NODE (part 1) ────────┐                ┌────────────── SERVER (this repo) ────────────────┐
   │                               │    HTTP(S)     │                                                  │
   │  1. measure + photo ─────────────────────────────▶ 2. save in SQLite                              │
   │                               │   readings     │   3. the AI proposes (rules if it fails)         │
   │                               │                │   4. the guard checks the limits                 │
   │  6. move the arm ◀──────────────────────────────── 5. send the order                              │
   │                               │   MQTT cmd     │                                                  │
   │  7. confirm ─────────────────────────────────────▶ 8. mark the order as done                      │
   │                               │   MQTT ack     │                                                  │
   └───────────────────────────────┘                └──────────────────────────────────────────────────┘
```

* **Up (node to server): HTTP**, or HTTPS on the internet. The node starts the conversation and carries the heavy data, like the photo.
* **Down (server to node): MQTT.** The node lives behind a home router with no public address, so it opens the connection to the broker and stays listening. The broker runs **inside this server** (no Mosquitto to install), and each node can only read and write its own topics.

The node endpoints are the ones the firmware already speaks:

| Endpoint | Who | What |
|---|---|---|
| `POST /api/device/hello` | node, with the brand key | pairing; trades the pairing code for a device token |
| `POST /api/device/capabilities` | node, with its token | which sensors and arms work; the server answers the reading interval |
| `POST /api/device/readings` | node, with its token | one reading (+ optional photo); the server answers `ack` and the next interval |
| MQTT `jardinero/<id>/cmd` | server → node | `{ decision_id, arm, action, value, unit }` |
| MQTT `jardinero/<id>/ack` | node → server | `{ decision_id, executed, result, duration_ms }` |

(`jardinero` is "gardener" in Spanish: the topic prefix is part of the firmware's protocol, so it stays.)

## The AI

The AI part is a separate, optional module (`src/ai/`). It speaks the OpenAI-style **chat completions** format, which most providers and local runners accept, so you can use **any model you like**: you only set three values in `.env`.

```ini
AI_BASE_URL=   # the provider's base URL (the server adds /chat/completions)
AI_API_KEY=    # your key, sent as "Authorization: Bearer <key>"
AI_MODEL=      # the model name
```

### Using Claude (what I use in the video)

In the video the gardener is **Claude**, by Anthropic. To use it, create an API key in the [Claude Console](https://platform.claude.com/) and point the server at Anthropic's OpenAI-compatible endpoint:

```ini
AI_BASE_URL=https://api.anthropic.com/v1/
AI_API_KEY=your-anthropic-api-key
AI_MODEL=claude-haiku-5-5
```

`claude-haiku-5-5` is cheap and more than enough to read a few numbers; use `claude-sonnet-5-5` or `claude-opus-5-5` if you want more careful reasoning, or `AI_SEND_PHOTO=true` so it also looks at the plant. Keep in mind that Anthropic describes this compatibility endpoint as meant mainly for testing and comparing models, not as a long-term production solution.

### Other providers

Any service with a chat completions API works the same way, for example a model running on your own computer with [Ollama](https://ollama.com/) (`AI_BASE_URL=http://localhost:11434/v1`, any non-empty `AI_API_KEY`, and the model name you pulled).

### What the AI is told, and what it cannot do

The AI receives the plant type, the latest reading, the last 12 readings, the last orders, the arms the node has and the limits (the full prompt is in [`src/ai/prompt.js`](src/ai/prompt.js)). It answers with JSON:

```json
{ "actions": [{ "arm": "valve", "action": "open", "value": 8, "reason": "soil is drying fast" }],
  "summary": "The basil is fine but the soil will be dry by the evening." }
```

That answer is **only a proposal**. It goes through the same guard as everything else, and every decision (sent, blocked, or "nothing to do" with the AI's summary) is written to the decisions log, so you can always see what the AI wanted and why it was or was not done.

The AI is called once per reading: with the default interval of 30 minutes that is 48 calls a day per node.

## Safety

Three independent layers stand between a bad decision and a flooded table:

1. **The guard on the server** ([`src/gardener/guard.js`](src/gardener/guard.js)). Only `valve:open`, `fan:on` and `fan:off`, only for arms the node reported as working, at most one order per arm, durations cut to `MAX_WATER_SECONDS` / `MAX_FAN_SECONDS`, **never water above `SOIL_MOISTURE_WET`**, and at least `WATER_COOLDOWN_MIN` minutes between waterings. It applies to the rules, to the AI and to your manual orders alike.
2. **The firmware's compiled limits.** The node rejects any order above its own ceilings (300 s of pump, 1 h of fan), whatever the server says.
3. **A hardware timer on the node** switches the pump and the fan off, so a busy loop can never leave the pump running.

Orders are never queued: if the node is offline when a decision is made, the order is dropped and recorded as `not_delivered`. A watering order arriving hours late would be worse than none.

## Project structure

```
src/
├── server.js            # entry point (npm start)
├── app.js               # builds the whole server from the configuration
├── config.js            # reads and validates .env
├── db.js                # SQLite storage: every query lives here
├── tokens.js            # device tokens, pairing codes, constant-time checks
├── photos.js            # one JPEG per reading in DATA_DIR/photos/
├── http/
│   ├── device-routes.js # hello, capabilities, readings (what the node calls)
│   ├── owner-routes.js  # the owner API
│   └── server.js        # tiny router on node:http
├── mqtt/
│   └── broker.js        # built-in MQTT broker, with per-node access rules
├── gardener/
│   ├── decide.js        # after each reading: AI or rules -> guard -> orders
│   ├── rules.js         # the fixed rules
│   ├── guard.js         # the hard limits
│   └── orders.js        # MQTT orders and their ACKs
└── ai/
    ├── client.js        # generic chat completions client
    └── prompt.js        # what the AI is told and how its answer is read
scripts/
├── pairing-code.js      # npm run pairing-code
├── fake-node.js         # npm run fake-node: a pretend ESP32 to try everything without hardware
└── make-mqtt-certs.sh   # certificates for MQTT over TLS
test/                    # npm test: no hardware and no AI key needed
```

Only two dependencies: [`aedes`](https://github.com/moscajs/aedes) (MQTT broker) and [`mqtt`](https://github.com/mqttjs/MQTT.js) (used by the fake node and the tests). Storage uses the SQLite built into Node.js.

## Quick start (no hardware needed)

You need **Node.js 22.19 or newer**.

```bash
git clone https://github.com/AOcampo93/SmartGardener-Server.git
cd SmartGardener-Server
npm install
cp .env.example .env
```

Open `.env` and fill in the two required secrets. Any long random string works:

```bash
openssl rand -hex 32   # once for BRAND_KEY, once for ADMIN_TOKEN
```

Start the server, then, in a second terminal, create a pairing code and start the pretend node:

```bash
npm start
```

```bash
npm run pairing-code -- "basil"
npm run fake-node -- --code GRD-XXXX --hot --every 10
```

The fake node starts with dry soil and a hot room, so within a few seconds you will see the server open the valve and run the fan, and the node confirm both. Stop it with Ctrl+C; next time just run `npm run fake-node` (it remembers its token in `DATA_DIR`).

## Connecting the real node

The firmware is in [SmartGardener-Firmware](https://github.com/AOcampo93/SmartGardener-Firmware). In its `src/config/secrets.h` set the same brand key and the address of the computer running this server.

### At home (same WiFi network)

```c
#define API_BASE   "http://192.168.1.50:8080"   // the IP of the computer running the server
#define MQTT_HOST  "192.168.1.50"
#define MQTT_PORT  1883
#define MQTT_USER  ""
#define MQTT_PASS  ""
#define BRAND_KEY  "the same BRAND_KEY as in .env"
```

In `.env` keep `MQTT_ALLOW_ANONYMOUS=true`: with port 1883 the firmware connects without a password, and the broker only accepts it if its device id belongs to a paired node. Flash the node, join its setup WiFi, and type your WiFi and a fresh pairing code (`npm run pairing-code`). The node pairs itself, runs its self test and starts sending readings.

### On the internet

* Put the HTTP port behind a reverse proxy with a **Let's Encrypt** certificate ([Caddy](https://caddyserver.com/) does it in two lines). The firmware trusts the Let's Encrypt root for `https://` addresses.
* Turn on MQTT over TLS: run `./scripts/make-mqtt-certs.sh mqtt.your-domain.com`, set `MQTT_TLS_PORT=8883`, `MQTT_TLS_CERT=certs/mqtt.crt` and `MQTT_TLS_KEY=certs/mqtt.key`, and paste `certs/ca.crt` into the firmware's `src/config/root_ca_mqtt.h`.
* Set `MQTT_ALLOW_ANONYMOUS=false` and do not expose port 1883.
* In `secrets.h` use `https://` for `API_BASE`, `MQTT_PORT 8883`, and leave `MQTT_USER` / `MQTT_PASS` empty: the node logs in to the broker with its device id and its own token.

## Docker

```bash
cp .env.example .env    # and fill it in
docker compose up -d
docker compose exec server node scripts/pairing-code.js "basil"
```

Readings and photos are kept in the `gardener-data` volume.

## The owner API

Every route needs `Authorization: Bearer <ADMIN_TOKEN>`.

| Method and path | What |
|---|---|
| `POST /api/pairing-codes` `{ "plant": "basil" }` | a one-time code for a new node |
| `GET /api/devices` | nodes, online state, working arms, last reading |
| `PATCH /api/devices/:id` `{ "plant": "tomato" }` | what is planted there (the AI reads it) |
| `GET /api/devices/:id/readings?limit=50` | latest readings |
| `GET /api/devices/:id/decisions?limit=50` | every decision: sent, done, blocked, nothing to do |
| `POST /api/devices/:id/orders` `{ "arm": "valve", "action": "open", "value": 5 }` | a manual order (through the same guard) |
| `GET /api/readings/:id/photo` | the JPEG of a reading |
| `GET /api/health` | no token needed |

```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" http://localhost:8080/api/devices
curl -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
     -d '{"arm":"fan","action":"on","value":120}' \
     http://localhost:8080/api/devices/esp32-fakenode01/orders
```

## Configuration

Everything lives in `.env`, and [`.env.example`](.env.example) explains every value. The main ones:

| Variable | Default | What |
|---|---|---|
| `BRAND_KEY` | (required) | shared with the firmware; a node without it is refused |
| `ADMIN_TOKEN` | (required) | your password for the owner API |
| `READ_INTERVAL_MIN` | 30 | minutes between readings |
| `SOIL_MOISTURE_MIN` / `WATER_SECONDS` | 35 % / 8 s | the watering rule |
| `AIR_TEMP_MAX` / `AIR_HUMIDITY_MAX` / `FAN_SECONDS` | 32 °C / 85 % / 300 s | the fan rule |
| `MAX_WATER_SECONDS` / `MAX_FAN_SECONDS` | 30 s / 1800 s | nobody goes past these |
| `SOIL_MOISTURE_WET` | 75 % | the valve never opens above this |
| `WATER_COOLDOWN_MIN` | 180 | minimum minutes between waterings |
| `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` | empty | the optional AI; all three or none |
| `AI_SEND_PHOTO` | false | also send the latest photo to the AI |

The server refuses to start with a missing secret, a half configured AI or a limit above the firmware's ceilings, and tells you which value is wrong.

## Tests

```bash
npm test
```

The tests start the real server on random ports with an in-memory database, connect a pretend node over MQTT, and use a fake AI, so they need no hardware and no API key. They cover pairing, duplicate readings, the rules, the guard, MQTT access between nodes, the AI path and the fallback to the rules.

## License

[GNU AGPL-3.0](LICENSE). You can use, change and share this server. If you change it and let other people use it over a network, you must share your changes under the same license.
