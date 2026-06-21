/*
 * signalk-celllog-8s
 *
 * Signal K plugin for the Junsi CellLog 8S cell-voltage monitor.
 *
 * Hardware / protocol notes (verified against the device 2026-06-01):
 *   - USB CP210x bridge -> /dev/ttyUSB*. Prefer a /dev/serial/by-id symlink so
 *     the path survives re-enumeration and is not stolen by other USB-serial
 *     adapters that may also claim ttyUSB0/1.
 *   - The device only transmits in LOGGING mode (hold HOLD ~3 s until
 *     "Start logging…"). Entering the menu stops the stream and it must be
 *     re-armed.
 *   - Serial: 115200 baud, raw. Each frame ends with the byte sequence 0x8D 0x8A.
 *   - Every byte is offset: subtract 0x60 (mod 256) to get clean ASCII.
 *   - Decoded frame is ';'-separated, e.g.:
 *       $1;1;;3318;3349;3350;3346;0;0;0;0;13363;30
 *     field 0 = "$1", 1 = "1", 2 = empty,
 *     fields 3..10 = cell 1..8 in mV (unused channels report 0),
 *     field 11 = pack voltage in mV (= sum of cells),
 *     field 12 = device-reported deviation (dV) in mV.
 *     A header line "$TIMEVALUE;2000;120" is also sent and is ignored.
 */

const fs = require('fs')
const { SerialPort } = require('serialport')
const { DelimiterParser } = require('@serialport/parser-delimiter')

const FRAME_DELIMITER = Buffer.from([0x8d, 0x8a])
const BYTE_OFFSET = 0x60

// Auto-detect the CellLog's stable by-id symlink. Its CP210x bridge enumerates as
// usb-Silicon_Labs_Junsi_CellLog_8S_<serial>-if00-port0, so the name is self-
// identifying. Returns the by-id path (preferred — survives re-enumeration) or null
// if none is present (e.g. a display-only server with no device attached).
function autodetectDevice () {
  const dir = '/dev/serial/by-id'
  try {
    const match = fs.readdirSync(dir).find((e) => /CellLog_8S/i.test(e))
    return match ? `${dir}/${match}` : null
  } catch (e) {
    return null
  }
}

// A channel reading within this mV window is treated as a connected cell.
// Unused channels report exactly 0, so the low bound only needs to sit just above
// 0 to exclude them. Keeping it low means even a deeply-discharged cell keeps
// publishing and tripping its alarm rather than silently dropping out. The one
// case that stays indistinguishable from an unused channel is a fully
// shorted/reversed cell reading at (or below) the floor.
const CELL_MIN_MV = 100
const CELL_MAX_MV = 5000
// The device guarantees pack (field 11) == sum of all cell fields. A mismatch
// beyond this tolerance (mV) means a corrupted frame.
const SUM_TOLERANCE_MV = 10

module.exports = function (app) {
  const plugin = {}

  let port = null
  let parser = null
  let reconnectTimer = null
  let watchdogTimer = null
  let stopping = false
  let options = {}

  let lastFrameAt = 0
  let framesDecoded = 0
  let framesBad = 0
  let staleReported = false // throttles the "not logging" status to once per silence
  let thresholdError = null // message while alarm thresholds are misordered, else null
  const metaPublished = new Set() // cell numbers whose meta has been sent
  const cellAbnormalSince = new Map() // cell n -> ms it first entered an abnormal zone
  const cellAlarmState = new Map() // cell n -> last emitted notification state

  // Live link state; drives the plugin status line and the stale watchdog.
  let snapshot = { connected: false, logging: false }

  // Status routes through here so a misconfigured threshold stays visible as a
  // plugin error in the admin UI even while live frames keep arriving.
  function reportStatus (msg) {
    if (thresholdError) {
      app.setPluginError(`${thresholdError} — ${msg}`)
    } else {
      app.setPluginStatus(msg)
    }
  }

  plugin.id = 'signalk-celllog-8s'
  plugin.name = 'CellLog 8S'
  plugin.description =
    'Reads the Junsi CellLog 8S over USB-serial, decodes per-cell voltages and ' +
    'publishes them to Signal K. Includes a webapp replicating the device LCD.'

  plugin.schema = () => ({
    type: 'object',
    title: 'CellLog 8S',
    description:
      '⚠️ HOW TO START THE DATA STREAM: the CellLog 8S only sends data over USB ' +
      'while logging is armed ON THE DEVICE. From the voltage/cell screen, press ' +
      'and HOLD the middle button (HOLD) for ~3 seconds until "Start logging…" ' +
      'appears and the clock in the top-right corner blinks. The stream then runs ' +
      'until you enter a menu (which stops it — just hold HOLD again to re-arm) or ' +
      'the device loses power. Tip: in the device\'s "Log Files" menu keep ' +
      '"Logs OFF" — that only disables the internal flash log; the USB stream still ' +
      'runs. Until logging is armed this plugin reports "port open, no frames yet".',
    properties: {
      device: {
        type: 'string',
        title: 'Serial device',
        description:
          'Serial port path. Leave blank to AUTO-DETECT the CellLog by its by-id ' +
          'name (recommended) — the plugin picks the /dev/serial/by-id/* entry ' +
          'matching "CellLog_8S". Set an explicit path only to override, ideally a ' +
          'stable /dev/serial/by-id/* symlink (list ports at ' +
          'GET /plugins/signalk-celllog-8s/ports). On a display-only server with no ' +
          'device attached, leave blank: auto-detect finds nothing, so the plugin ' +
          'just serves the webapp and every setting below — cells, battery, ' +
          'thresholds — is inert. Cell data and alarm notifications come from the ' +
          'server that owns the device.',
        default: ''
      },
      baudRate: {
        type: 'number',
        title: 'Baud rate',
        default: 115200
      },
      cellCount: {
        type: 'number',
        title: 'Number of cells',
        description:
          '0 = auto-detect (publish every channel reporting a valid voltage). ' +
          'Set 1–8 to force a fixed count.',
        default: 0,
        minimum: 0,
        maximum: 8
      },
      batteryId: {
        type: 'string',
        title: 'Battery instance id (Signal K path segment)',
        description: 'Paths become electrical.batteries.<id>.… Match an existing battery instance to merge cells into it.',
        default: 'House'
      },
      publishPackVoltage: {
        type: 'boolean',
        title: 'Publish pack voltage to electrical.batteries.<id>.voltage',
        description:
          'Leave OFF if another monitor (e.g. a shunt) should remain the sole ' +
          'source for pack voltage. If ON and another source publishes the same ' +
          'path, set source priorities in settings.json to pick the winner.',
        default: false
      },
      chemistry: {
        type: 'string',
        title: 'Battery chemistry label (static, published once)',
        description: 'Free-text label published to …<id>.chemistry. Leave blank to skip.',
        default: 'LiFePO4'
      },
      faultLower: {
        type: 'number',
        title: 'Cell alarm — critical low (V)',
        description:
          'Below this a cell raises an "alarm" notification. The four thresholds ' +
          'must ascend: critical low ≤ warn low ≤ warn high ≤ critical high.',
        default: 2.5,
        minimum: 0,
        maximum: 5
      },
      warnLower: {
        type: 'number',
        title: 'Cell alarm — warn low (V)',
        description: 'Below this a cell raises a "warn". Must sit between critical low and warn high.',
        default: 3.0,
        minimum: 0,
        maximum: 5
      },
      warnUpper: {
        type: 'number',
        title: 'Cell alarm — warn high (V)',
        description: 'Above this a cell raises a "warn". Must sit between warn low and critical high.',
        default: 3.45,
        minimum: 0,
        maximum: 5
      },
      faultUpper: {
        type: 'number',
        title: 'Cell alarm — critical high (V)',
        description: 'Above this a cell raises an "alarm" notification. Must be ≥ warn high.',
        default: 3.65,
        minimum: 0,
        maximum: 5
      },
      loadSuppressAmps: {
        type: 'number',
        title: 'Suppress low-cell WARN above this discharge current (A)',
        description:
          'The low warn (warnLower) is a resting-voltage threshold; under heavy load a ' +
          'healthy cell sags below it (inverter/induction hob draws ~100–180 A). When ' +
          'battery discharge exceeds this, the low warn is held off as expected load sag. ' +
          'The critical low alarm (faultLower) is NEVER suppressed. 0 disables current ' +
          'gating. Reads electrical.batteries.<id>.current (e.g. the BMV shunt); if no ' +
          'current source is present the warn behaves as un-gated.',
        default: 50,
        minimum: 0
      },
      lowAlarmHoldSeconds: {
        type: 'number',
        title: 'Cell alarm hold-off / debounce (s)',
        description:
          'A cell must stay in an abnormal zone this long before its notification is ' +
          'raised. Filters sub-second sag transients such as engine cranking (~720 A peak, ' +
          'gone in <0.5 s) that the slow CellLog sampling would otherwise latch onto.',
        default: 5,
        minimum: 0
      },
      reconnectSeconds: {
        type: 'number',
        title: 'Reconnect delay after a dropped link (s)',
        description: 'The USB link can flap; the feeder auto-reconnects after this delay.',
        default: 3,
        minimum: 1
      },
      staleSeconds: {
        type: 'number',
        title: 'Mark "no data / not logging" after this many seconds of silence',
        description:
          'If the device is not in logging mode the port is silent. After this ' +
          'timeout the plugin status reports that logging is probably off.',
        default: 15,
        minimum: 1
      }
    }
  })

  plugin.start = function (opts) {
    stopping = false
    options = Object.assign(
      {
        baudRate: 115200,
        cellCount: 0,
        batteryId: 'House',
        publishPackVoltage: false,
        chemistry: 'LiFePO4',
        faultLower: 2.5,
        warnLower: 3.0,
        warnUpper: 3.45,
        faultUpper: 3.65,
        loadSuppressAmps: 50,
        lowAlarmHoldSeconds: 5,
        reconnectSeconds: 3,
        staleSeconds: 15
      },
      opts || {}
    )

    if (!options.device) {
      options.device = autodetectDevice()
      if (options.device) {
        app.debug(`Auto-detected CellLog at ${options.device}`)
      } else {
        app.setPluginError(
          'No serial device configured and none auto-detected at /dev/serial/by-id ' +
            '(display-only server, or attach/arm the CellLog)'
        )
        return
      }
    }

    const t = options
    thresholdError =
      t.faultLower <= t.warnLower && t.warnLower <= t.warnUpper && t.warnUpper <= t.faultUpper
        ? null
        : 'Alarm thresholds out of order (need faultLower ≤ warnLower ≤ warnUpper ≤ ' +
          `faultUpper, got ${t.faultLower}/${t.warnLower}/${t.warnUpper}/${t.faultUpper})`
    if (thresholdError) {
      app.error(thresholdError)
      app.setPluginError(thresholdError)
    }

    metaPublished.clear()
    cellAbnormalSince.clear()
    cellAlarmState.clear()
    lastFrameAt = 0
    framesDecoded = 0
    framesBad = 0
    staleReported = false
    snapshot = { connected: false, logging: false }
    publishStaticValues()
    publishDeviationMeta()
    openPort()
    startWatchdog()
  }

  plugin.stop = function () {
    stopping = true
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (watchdogTimer) {
      clearInterval(watchdogTimer)
      watchdogTimer = null
    }
    closePort()
    snapshot.connected = false
    snapshot.logging = false
  }

  // ---- Serial handling -----------------------------------------------------

  function openPort () {
    if (stopping) return
    closePort()

    app.debug(`Opening ${options.device} @ ${options.baudRate}`)
    try {
      port = new SerialPort(
        { path: options.device, baudRate: options.baudRate },
        (err) => {
          if (err) {
            app.setPluginError(`Open failed: ${err.message}`)
            scheduleReconnect()
          }
        }
      )
    } catch (e) {
      app.setPluginError(`Open threw: ${e.message}`)
      scheduleReconnect()
      return
    }

    port.on('open', () => {
      snapshot.connected = true
      reportStatus(`Port open on ${options.device} — waiting for frames`)
    })

    port.on('error', (err) => {
      app.error(`Serial error: ${err.message}`)
      snapshot.connected = false
      scheduleReconnect()
    })

    port.on('close', () => {
      snapshot.connected = false
      snapshot.logging = false
      if (!stopping) {
        reportStatus('Port closed (USB flap?) — reconnecting')
        scheduleReconnect()
      }
    })

    parser = port.pipe(new DelimiterParser({ delimiter: FRAME_DELIMITER }))
    parser.on('data', onFrame)
  }

  function closePort () {
    if (parser) {
      parser.removeAllListeners('data')
      parser = null
    }
    if (port) {
      try {
        if (port.isOpen) port.close()
      } catch (e) {
        /* ignore */
      }
      port.removeAllListeners()
      port = null
    }
  }

  function scheduleReconnect () {
    if (stopping || reconnectTimer) return
    const delay = Math.max(1, options.reconnectSeconds) * 1000
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      openPort()
    }, delay)
  }

  // ---- Protocol decode -----------------------------------------------------

  function decodeFrame (raw) {
    // raw is a Buffer for one frame (delimiter already stripped).
    // Subtract the 0x60 offset from every byte -> ASCII, then drop residue.
    const ascii = Buffer.alloc(raw.length)
    for (let i = 0; i < raw.length; i++) {
      ascii[i] = (raw[i] - BYTE_OFFSET) & 0xff
    }
    return ascii.toString('ascii').replace(/[^\x20-\x7e]/g, '').trim()
  }

  function toMv (s) {
    const v = parseInt(s, 10)
    return Number.isFinite(v) ? v : null
  }

  // Returns [{ n, mv }] for the cells we should publish, or null for a bad frame.
  function extractCells (fields) {
    if (options.cellCount && options.cellCount > 0) {
      const cells = []
      for (let i = 0; i < options.cellCount; i++) {
        const mv = toMv(fields[3 + i])
        if (mv === null) return null
        cells.push({ n: i + 1, mv })
      }
      return cells
    }
    // Auto-detect: keep channels reporting a plausible cell voltage.
    const cells = []
    for (let i = 0; i < 8; i++) {
      const mv = toMv(fields[3 + i])
      if (mv !== null && mv >= CELL_MIN_MV && mv <= CELL_MAX_MV) {
        cells.push({ n: i + 1, mv })
      }
    }
    return cells.length ? cells : null
  }

  function onFrame (raw) {
    const line = decodeFrame(raw)
    if (!line) return

    // Ignore the header line, e.g. "$TIMEVALUE;2000;120".
    if (line.startsWith('$TIME')) return

    const fields = line.split(';')
    // A data frame is "$1;1;;c1..c8;pack;dv" -> at least 13 fields.
    if (!fields[0] || fields[0][0] !== '$' || fields.length < 13) {
      framesBad++
      return
    }

    const cells = extractCells(fields)
    if (!cells) {
      framesBad++
      return
    }
    const packMv = toMv(fields[11])
    const devMv = toMv(fields[12])

    // Integrity check: the device guarantees pack == sum of all cell fields.
    // A mismatch means the frame was corrupted (and slipped past the offset/ascii
    // decode), so drop it rather than publish wrong voltages.
    let total = 0
    for (let i = 0; i < 8; i++) {
      const m = toMv(fields[3 + i])
      if (m) total += m
    }
    if (packMv !== null && Math.abs(packMv - total) > SUM_TOLERANCE_MV) {
      framesBad++
      return
    }

    framesDecoded++
    lastFrameAt = Date.now()
    staleReported = false
    snapshot.connected = true
    snapshot.logging = true

    ensureCellMeta(cells)
    sendDeltas(cells, packMv, devMv)
    evaluateCellAlarms(cells)

    reportStatus(
      `Logging — ${cells.length}S, pack ${packMv !== null ? (packMv / 1000).toFixed(2) : '?'} V, ` +
        `ΔV ${devMv !== null ? devMv : '?'} mV (${framesDecoded} frames, ${framesBad} bad)`
    )
  }

  // ---- Signal K output -----------------------------------------------------

  function basePath () {
    return `electrical.batteries.${options.batteryId}`
  }

  function sendDeltas (cells, packMv, devMv) {
    const values = []

    cells.forEach((c) => {
      values.push({
        path: `${basePath()}.cells.${c.n}.voltage`,
        value: c.mv / 1000
      })
    })

    if (devMv !== null) {
      values.push({ path: `${basePath()}.cells.deviation`, value: devMv / 1000 })
    }

    if (options.publishPackVoltage && packMv !== null) {
      values.push({ path: `${basePath()}.voltage`, value: packMv / 1000 })
    }

    app.handleMessage(plugin.id, {
      updates: [
        {
          source: { label: plugin.id, type: 'serial', src: options.device },
          timestamp: new Date().toISOString(),
          values
        }
      ]
    })
  }

  function publishStaticValues () {
    if (!options.chemistry) return
    app.handleMessage(plugin.id, {
      updates: [
        {
          source: { label: plugin.id },
          timestamp: new Date().toISOString(),
          values: [{ path: `${basePath()}.chemistry`, value: options.chemistry }]
        }
      ]
    })
  }

  // Latest pack discharge current as a positive magnitude; 0 if unknown or charging.
  // The BMV shunt owns electrical.batteries.<id>.current (negative = discharge).
  function dischargeAmps () {
    const v = app.getSelfPath(`electrical.batteries.${options.batteryId}.current`)
    const a =
      v && Number.isFinite(v.value) ? v.value : Number.isFinite(v) ? v : null
    return a !== null && a < 0 ? -a : 0
  }

  // The plugin owns the cell-voltage notifications outright (no meta zones, so Signal
  // K's own zone handler stays off this path). That lets the LOW warn be gated on
  // discharge current: a healthy cell sags under heavy load (inverter ~100–180 A), so
  // that warn is held off while the critical-low alarm is not. A hold-off debounce
  // rides out sub-second transients (engine cranking) on every level. High-side
  // alarms are raised straight from the thresholds, un-gated.
  function evaluateCellAlarms (cells) {
    const now = Date.now()
    const suppressLowWarn =
      options.loadSuppressAmps > 0 && dischargeAmps() > options.loadSuppressAmps
    const values = []

    for (const c of cells) {
      const v = c.mv / 1000
      let state = 'normal'
      let kind = null // 'low' | 'high' — which side, so gating only touches the low warn
      if (v < options.faultLower) { state = 'alarm'; kind = 'low' }
      else if (v > options.faultUpper) { state = 'alarm'; kind = 'high' }
      else if (v < options.warnLower) { state = 'warn'; kind = 'low' }
      else if (v > options.warnUpper) { state = 'warn'; kind = 'high' }

      if (state === 'normal' || kind === 'high') {
        // High-side alarms fire immediately: over-voltage is a sustained charging
        // fault, not a cranking transient, so it gets no debounce. The hold-off timer
        // only tracks low-side sag.
        cellAbnormalSince.delete(c.n)
      } else {
        const since = cellAbnormalSince.get(c.n) ?? now
        cellAbnormalSince.set(c.n, since)
        const held = now - since >= options.lowAlarmHoldSeconds * 1000
        if (!held) {
          state = 'normal' // debounce: ride out sub-second sag transients (cranking)
        } else if (state === 'warn' && suppressLowWarn) {
          state = 'normal' // current gate: only the low warn, never the critical alarm
        }
      }

      const prev = cellAlarmState.get(c.n) ?? 'normal'
      if (prev === state) continue // emit on transition only
      cellAlarmState.set(c.n, state)

      let notification = null // null clears the notification
      if (state !== 'normal') {
        const label = state === 'alarm' ? `critically ${kind}` : kind
        notification = {
          state,
          method: state === 'alarm' ? ['visual', 'sound'] : ['visual'],
          message: `Cell ${c.n} ${label} (${v.toFixed(3)} V)`
        }
      }
      values.push({
        path: `notifications.${basePath()}.cells.${c.n}.voltage`,
        value: notification
      })
    }

    if (values.length) {
      app.handleMessage(plugin.id, {
        updates: [
          { source: { label: plugin.id }, timestamp: new Date().toISOString(), values }
        ]
      })
    }
  }

  // Publish per-cell meta lazily as cells are first seen (count is auto-detected).
  // No zones: the plugin raises the cell notifications itself (evaluateCellAlarms),
  // so Signal K's zone handler must not also fire on this path. The webapp colours
  // cells from its own built-in default zones, so display is unaffected.
  function ensureCellMeta (cells) {
    const meta = []
    for (const c of cells) {
      if (metaPublished.has(c.n)) continue
      metaPublished.add(c.n)
      meta.push({
        path: `${basePath()}.cells.${c.n}.voltage`,
        value: {
          units: 'V',
          displayName: `Cell ${c.n}`,
          shortName: `C${c.n}`,
          // Thresholds for the webapp to colour cells by. Deliberately a custom
          // field, NOT `zones` — `zones` would re-arm Signal K's own notification
          // handler on this path, which the plugin now owns (evaluateCellAlarms).
          // Federated to display-only servers, so their webapp tracks these too.
          alarmThresholds: {
            faultLower: options.faultLower,
            warnLower: options.warnLower,
            warnUpper: options.warnUpper,
            faultUpper: options.faultUpper
          }
        }
      })
    }
    if (meta.length) {
      app.handleMessage(plugin.id, { updates: [{ meta }] })
    }
  }

  function publishDeviationMeta () {
    app.handleMessage(plugin.id, {
      updates: [
        {
          meta: [
            {
              path: `${basePath()}.cells.deviation`,
              value: { units: 'V', displayName: 'Cell deviation', shortName: 'ΔV' }
            }
          ]
        }
      ]
    })
  }

  // ---- Watchdog: detect "device not logging" -------------------------------

  function startWatchdog () {
    if (watchdogTimer) clearInterval(watchdogTimer)
    watchdogTimer = setInterval(() => {
      if (stopping) return
      const silentMs = Date.now() - lastFrameAt
      if (snapshot.connected && silentMs > options.staleSeconds * 1000) {
        snapshot.logging = false
        if (!staleReported) {
          staleReported = true
          if (lastFrameAt > 0) {
            reportStatus(
              'Port open but silent — device probably NOT in logging mode (hold HOLD ~3 s)'
            )
          } else {
            reportStatus(
              'Port open, no frames yet — arm logging on the CellLog (hold HOLD ~3 s)'
            )
          }
        }
      }
    }, 2000)
  }

  // ---- REST API for the webapp ---------------------------------------------

  plugin.registerWithRouter = function (router) {
    // GET /plugins/signalk-celllog-8s/ports -> available serial ports
    router.get('/ports', async (req, res) => {
      try {
        const ports =
          typeof app.getSerialPorts === 'function' ? await app.getSerialPorts() : []
        res.status(200).json(ports)
      } catch (e) {
        res.status(500).json({ error: e.message })
      }
    })
  }

  plugin.getOpenApi = () => ({
    openapi: '3.0.0',
    info: { title: 'CellLog 8S plugin API', version: '0.1.0' },
    paths: {
      '/ports': {
        get: {
          summary: 'List available serial ports',
          responses: { 200: { description: 'Ports JSON' } }
        }
      }
    }
  })

  return plugin
}
