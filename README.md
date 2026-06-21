# signalk-celllog-8s

A [Signal K](https://signalk.org/) plugin for the **Junsi CellLog 8S** cell-voltage
monitor/logger. It reads the device over USB-serial (Silicon Labs CP210x), decodes
its offset frame protocol, and publishes per-cell voltage, pack voltage and cell
deviation (ΔV) as Signal K deltas, with current-gated LFP-style cell alarms. A
bundled webapp replicates the device's LCD and runs on any Signal K server the data
reaches.

Works for any pack size the CellLog supports (1–8S); the cell count is
auto-detected by default.

<p align="center">
  <img src="media/webapp.png" alt="CellLog 8S webapp — an LCD replica showing pack voltage, highest/lowest cell, ΔV and per-cell bars" width="458">
</p>

## ⚠️ The device only transmits in logging mode

The CellLog 8S is **silent over USB until logging is armed**. On the device, from
the voltage screen, **hold the `HOLD` button (~3 s) until "Start logging…"** appears
and the clock in the top-right corner blinks. It then sends one data row every
*Record Interval* seconds (default 2 s).

- Entering any menu **stops** the stream — re-arm it afterwards.
- Logging survives USB re-enumeration and a Signal K restart; only a menu entry or
  removing power from the device stops it.
- Keep the internal flash log set to `Logs OFF` in the device's `Log Files` menu.
  The USB stream runs regardless, and this avoids filling the ~16 Mbit flash.

If the plugin shows *"port open but silent — device probably NOT in logging mode"*,
this is why.

## Installation

### From the Signal K App Store
Search for **CellLog 8S** in the Signal K admin UI (Appstore → Available) and install.

### Manual / from source
```bash
cd ~/signalk-celllog-8s
npm install
npm link
cd ~/.signalk
npm link signalk-celllog-8s
# restart signalk-server → the plugin appears under Server → Plugin Config
```
For a permanent install without `npm link`, drop the folder into
`~/.signalk/node_modules/`.

`serialport` ships native bindings; if `npm install` fails on a Raspberry Pi it is
almost always missing build tools (`python3`, `make`, `g++`), not a plugin fault.

## Configuration

| Option | Default | Notes |
|--------|---------|-------|
| `device` | *(empty → auto-detect)* | Serial port. **Leave blank to auto-detect** the CellLog by its by-id name (the `/dev/serial/by-id/*` entry matching `CellLog_8S`, which also survives re-enumeration). Set an explicit path only to override (list ports at `GET /plugins/signalk-celllog-8s/ports`). **On a display-only server with no device attached, leave blank: auto-detect finds nothing, so the plugin just serves the webapp and every setting below — cells, battery, thresholds — is inert. Cell data and alarm notifications come from the server that owns the device.** |
| `baudRate` | `115200` | The CellLog 8S transmits at 115200. |
| `cellCount` | `0` (auto) | `0` auto-detects connected cells (channels reporting a valid voltage). Set `1`–`8` to force a fixed count. |
| `batteryId` | `House` | Paths become `electrical.batteries.<id>.…`. Match an existing battery instance to merge the cells into it. |
| `publishPackVoltage` | `false` | Publish pack voltage to `…<id>.voltage`. Leave off if another monitor (e.g. a shunt) owns that path; if on and shared, set source priorities in `settings.json`. |
| `chemistry` | `LiFePO4` | Free-text label published once to `…<id>.chemistry`. Blank to skip. |
| `faultLower` / `warnLower` | `2.5` / `3.0` | Lower alarm/warn thresholds per cell (V). |
| `warnUpper` / `faultUpper` | `3.45` / `3.65` | Upper warn/alarm thresholds per cell (V). |
| `loadSuppressAmps` | `50` | Suppress the low **warn** while battery discharge exceeds this (A) — expected load sag, not a flat cell. See [Current-gated cell alarms](#current-gated-cell-alarms). `0` disables gating. |
| `lowAlarmHoldSeconds` | `5` | A cell must stay in an abnormal zone this long before its notification fires — debounces sub-second sag transients (engine cranking). |
| `reconnectSeconds` | `3` | Auto-reconnect delay after a dropped link. |
| `staleSeconds` | `15` | After this much silence, status reports the device is probably not logging. |

The thresholds default to LiFePO4. Adjust them for LiPo/Li-ion (e.g. `2.9 / 3.3 /
4.1 / 4.25`) or any other chemistry.

## Published Signal K paths

- `electrical.batteries.<id>.cells.<n>.voltage` (V) — one per detected cell. The
  plugin raises the per-cell alarm notifications itself (see
  [Current-gated cell alarms](#current-gated-cell-alarms)), so no meta zones are
  published on this path.
- `electrical.batteries.<id>.cells.deviation` (V) — device-reported ΔV.
- `electrical.batteries.<id>.chemistry` — static label (if set).
- `electrical.batteries.<id>.voltage` (V) — **only if `publishPackVoltage` is on.**
- `notifications.electrical.batteries.<id>.cells.<n>.voltage` — per-cell alarm state,
  emitted on change (see below).

## Current-gated cell alarms

The low cell **warn** is a *resting-voltage* threshold, but under heavy discharge a
healthy cell sags well below it — an inverter or induction hob can pull 100–180 A,
and engine cranking peaks far higher for a fraction of a second. A plain threshold
alarms on both, producing false low-voltage warnings.

So the plugin raises the cell notifications itself (rather than via Signal K meta
zones) and gates them:

- **Hold-off debounce** (`lowAlarmHoldSeconds`, default 5 s): a cell must stay in an
  abnormal zone this long before its notification fires, riding out sub-second sag
  transients such as cranking.
- **Current gate** (`loadSuppressAmps`, default 50 A): the low warn is held off while
  battery discharge exceeds this — expected load sag, not a flat cell. Reads
  `electrical.batteries.<id>.current` (e.g. a BMV shunt); with no current source the
  warn behaves un-gated.
- The **critical-low alarm** (`faultLower`) is **never** current-suppressed, so a
  genuinely collapsing cell still alarms under load.
- **High-side** warn/alarm (over-voltage) fire immediately, un-gated — over-voltage
  is a sustained charging fault, not a transient.

## Webapp

The bundled webapp is an LCD replica showing pack voltage, highest/lowest cell, ΔV
and per-cell bars, and clearly indicates when the device is **not** logging.

It reads the **Signal K REST API of whichever server serves it**, so it is
host-agnostic:

- On the server running the plugin, it shows the locally-decoded data.
- On any **other** Signal K server the data is federated to (e.g. a central server
  pulling from a sensor Pi over the usual connection), install this package there
  too **and enable the plugin** — Signal K only serves the webapp while the plugin
  is enabled. With no device configured the plugin decodes nothing locally, but the
  webapp is still served and will display the forwarded cell data.

Open it from the admin UI (Webapps) or at `http://<server>:3000/signalk-celllog-8s/`.

Query overrides:

| Param | Default | Purpose |
|-------|---------|---------|
| `battery` | `House` | Battery id to read (`?battery=House`). |
| `context` | `vessels/self` | Signal K context. |
| `stale` | `15` | Seconds before data is treated as stale. |

## Protocol (for the curious)

The CellLog 8S USB output is not officially documented. This protocol was
**reverse-engineered** by sniffing the serial stream and verified against a
device (firmware V2.0) — the decoded cell voltages and pack voltage matched the
LCD, and pack equals the sum of the cells. Other firmware revisions may differ.

- 115200 baud, raw. Each frame ends with the byte sequence `0x8D 0x8A`.
- **Every byte is offset — subtract `0x60` (mod 256) to get clean ASCII.**
- Decoded data frame, `;`-separated:
  `$1;1;;3318;3349;3350;3346;0;0;0;0;13363;30`
  - fields 3–10 = cell 1–8 in mV (unused channels = 0)
  - field 11 = pack voltage in mV (= sum of cells)
  - field 12 = device ΔV in mV
- A header line `$TIMEVALUE;2000;120` is also sent and is ignored.

## Known hardware quirks

- The USB link on some units **re-enumerates intermittently** (the device's own USB
  stack). The plugin auto-reconnects; using a stable `by-id` symlink ensures it
  re-attaches cleanly.
- On a multi-adapter Pi, `ttyUSB0/1` may belong to other devices — always configure
  the `by-id` symlink, never a bare `ttyUSBn`.

## REST API

- `GET /plugins/signalk-celllog-8s/ports` — available serial ports.

## License

MIT
