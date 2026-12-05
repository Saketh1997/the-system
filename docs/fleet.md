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

## What Optimus can do across the fleet

- Any device tool on another device (`device: "tablet"`) or on all of them (`device: "all"`): "pause everything",
  "mute everything", "announce dinner is ready".
- `device_status`: battery, charging, network, volume, Do Not Disturb and what is playing, read on demand from each
  device (`device_state` action; nothing is sent in the background).
- `move_media`: "move the music to the tablet": reads what plays (app, title, artist, position), pauses it, and
  continues it on the other device (same app and seek, `play_handoff`; a YouTube video or a computer: YouTube at
  the same second).
- `ring` ("find my phone": loud on the alarm stream, works on silent, 45 s, Stop in the notification or "stop
  ringing"), `speak` (say a text out loud there), `do_not_disturb`, `set_volume`.
- Quick commands (no model) for all of these: "find my tablet", "move the music to the tab", "play this on the
  tablet", "pause everything", "announce …", "say … on the tablet", "device status", "stop ringing".

## Routines (src/routines.js)

Named scenes over the fleet, run by saying a phrase ("goodnight", "study mode"), at a time of day, or when a device's
state crosses a line (phone battery under 15%). Steps: `{device, tool, args}` (device may be "all" or "here"),
`{wait: s}`, `{if: {device, field, op, value}, then, else}`, `{routine: name}`. A failed step is reported and the rest
go on. Defaults: goodnight, good morning optimus, study mode, end study mode, phone battery low (off). Optimus can
make and change routines (`save_routine`); HTTP: `GET/PUT/DELETE /api/routines/:name`, `POST /api/routines/:name/run`.

## Safety and control

- **Kill switch**: `POST /api/fleet/off {off: true}` (the "Fleet on" switch on the fleet page) drops every link and
  refuses every connection and command until it is switched back on.
- **Block** one device (`POST /api/fleet/:id/block`): dropped and refused with any token until unblocked.
  **Forget** (`DELETE /api/fleet/:id`) removes it and revokes its token.
- **Device tokens**: phones and tablets use the app token (they run The System). Computers and boards get their own
  token by pairing: a 6-digit code from the fleet page (10 minutes, one use, 5 wrong tries end it) traded at
  `POST /api/fleet/pair`. That token opens only the fleet link, only for that device id, so a leaked one exposes
  nothing else and blocking or forgetting the device really shuts it out.
- **Log**: every action (who asked, which device, what, result) in `fleet_log` (last 1000); `GET /api/fleet/log`.
- Devices run only their own fixed actions; there is no "run a command" tool on any device. Computers open only
  http(s) addresses.
- Calls and message replies keep the spoken-yes rule on whichever device runs them; message text never goes to the
  Claude fallback.

## Computer agents (agent/)

- **Windows** (`agent/windows/optimus-agent.ps1`, Windows PowerShell 5.1, no installs, no admin): media sessions
  (play/pause/next/previous on whatever plays), volume and mute, open a web page or video, lock, ring, speak, state.
  1. Fleet page > "Add a computer or board" gives a code.
  2. `powershell -ExecutionPolicy Bypass -File optimus-agent.ps1 -Pair <code> -Server <address> -Name "Laptop"`
  3. `powershell -ExecutionPolicy Bypass -File optimus-agent.ps1 -Install` (starts at login from the Startup folder).
  `-Test` prints the state; `-Uninstall` stops it. Log: `%APPDATA%\OptimusAgent\agent.log`.
- **Linux / Raspberry Pi** (`agent/linux/optimus-agent.mjs`, Node 18+): playerctl, wpctl/pactl, xdg-open,
  loginctl, spd-say/espeak-ng, paplay. `npm install`, `node optimus-agent.mjs pair <code> <address> "Name"`, then the
  systemd user unit `optimus-agent.service`.

## Steps

1. **Phone + tablet (3.7, done)**: Android `FleetService` (quiet foreground service, type specialUse) keeps
   the link, reconnects (5 s doubling to 5 min, at once when the network returns), starts at boot and after updates.
   Settings > Fleet: join on/off, the device's name, the device list.
2. **Computers (done, 3.8)**: the agents above. Also done in 3.8: state, all devices, move media, find my device,
   announcements, Do Not Disturb, routines, kill switch, block, pairing tokens, log, and the fleet page in the app.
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
7. **Smart network**: routines grow with sensors and lights from the boards (state the model can read, triggers).

## Known limits

- Android may stop the link under aggressive battery management (Samsung): set The System's battery use to
  "Unrestricted" on each device.
- A locked tablet opens apps behind the lock screen; media apps still play.
