# The fleet: Saketh's devices as one network

Goal: any device Saketh talks to can act on any other ("play Coldplay on the tablet" from the phone, "pause the
phone" from the tablet), and over time every device with a processor joins: phones, tablets, computers, the
Wear OS watch, the Echo, Bluetooth speakers (through the device they are paired to), ESP32 / Raspberry Pi boards.

## Shape

```
 phone ─┐                        ┌─ tablet
 watch ─┤  WebSocket /api/fleet  ├─ computer agent
 board ─┤ ───────────────────────┤
        └──── the-system (hub, machinegun) ── Optimus (Qwen + tools)
                    │
                    └─ adapters for things that can't run a client: Echo (Alexa), later MQTT for small boards
```

- **Hub**: the-system server (`src/fleet.js`). It keeps the list of devices (stored in the meta table,
  `fleet_devices`) and one open connection per online device.
- **Devices are capability-based**: on connect, a device says what it is (`kind`) and which tools it can run
  (`tools`). Optimus offers a device tool when the device he talks from, or any online device, has it. New kinds of
  devices need no change to Optimus's core: they announce their tools.
- **One link for everything**: a WebSocket on the server's existing address (Cloudflare tunnel), with the app token.
  Nothing new is exposed to the internet. OkHttp (Android), browsers, Node/Python and ESP32 libraries all speak it.

## Protocol (JSON text frames)

| Direction | Frame | Meaning |
|---|---|---|
| device → hub | `{type:"hello", id, name, kind, tools:[…], aliases?:[…], app?}` | first frame; `kind`: phone, tablet, computer, watch, speaker, board |
| hub → device | `{type:"welcome", id, name}` | joined |
| hub → device | `{type:"run", id, tool, args}` | do this |
| device → hub | `{type:"result", id, ok, text}` | answer (30 s timeout) |

Auth: `Authorization: Bearer <app token>` on the upgrade request. The hub pings every 30 s and drops dead links; a
device that reconnects with the same `id` replaces its old link.

## Routing

- Every device tool (`src/phone.js`) takes an optional `device` (a name, alias or kind: "tab", "my PC").
  Omitted or naming the device he talks from: it runs there, as before (the PhoneTurn round trip). Another device:
  it goes over the fleet.
- Quick commands (no model) understand "… on the tablet", "on my PC, pause", "pause the tab".
- When he has 2+ devices, the prompt gets a `DEVICES:` line (names, kinds, online, which one he talks from).
- `list_devices` tool; HTTP: `GET /api/fleet`, `DELETE /api/fleet/:id`, `POST /api/fleet/:device/run {tool,args}`.

## Safety

- Devices run only their own fixed actions; there is no "run a shell command" tool, on any device.
- Calls and message replies keep the spoken-yes rule on whichever device runs them.
- Message text still never goes to the Claude fallback.

## Steps

1. **Phone + tablet (3.7.0, this step)**: Android `FleetService` (quiet foreground service, type specialUse) keeps
   the link, reconnects (5 s doubling to 5 min, at once when the network returns), starts at boot and after updates.
   Settings > Fleet: join on/off, the device's name, the device list.
2. **Computers**: a small agent (Node, runs as a user service on Linux / a startup task on Windows): media keys,
   volume, open URL / YouTube, say text aloud, notifications, lock screen. Same protocol.
3. **Wear OS watch**: a watch module of the app: talk to Optimus from the wrist (it relays through the hub),
   media control, timers, "find my phone" (ring).
4. **Echo**: (a) speaker: "say/play X on the Echo" through the unofficial Alexa web API (cookie login; can break when
   Amazon changes it), as a hub adapter that registers the Echo as a `speaker` device; (b) "Alexa, ask Optimus …":
   a custom Alexa skill pointing at a public HTTPS endpoint of the hub. Jailbreaking current Echo models is not
   possible; a Raspberry Pi + mic array running the same wake word is the "own Alexa" path.
5. **Bluetooth speakers**: not computers; they are outputs of a device. Tools: `audio_output` (switch the phone /
   tablet / Pi to a paired speaker) so "play on the bedroom speaker" = the device it's paired to + that output.
6. **Boards**: ESP32 (WebSocket client, tools like `relay`, `read_sensor`), Raspberry Pi (Python agent), Arduino
   without Wi-Fi through a Pi or PC over USB serial. If many small boards join, add an MQTT broker behind the hub
   (the hub bridges MQTT topics to fleet devices) rather than changing Optimus.
7. **Smart network**: scenes and rules on the hub ("goodnight": pause everything, lock the PC, lights off), state
   (sensors) the model can read, and a fleet page in the app.

## Known limits

- Android may stop the link under aggressive battery management (Samsung): set The System's battery use to
  "Unrestricted" on each device.
- A locked tablet opens apps behind the lock screen; media apps still play.
