// Turns one Tasmota MQTT message into a partial state update.
//
// Every field is copied only when the message really carries it. The 1.x plugin tested values
// with `if (value)`, so the number 0 (thermostat off, 0 °C) was dropped as "missing".
//
// Message shapes handled (Tasmota 11 and current Tasmota):
//   tele/<t>/LWT                  "Online" | "Offline"
//   tele/<t>/STATE                {"POWER":"ON", ...}
//   tele/<t>/SENSOR               {"BME280":{"Temperature":19.2,"Humidity":48.1}, "Thermostat0":{"ThermostatModeSet":0,"TempTargetSet":20.0}, "TempUnit":"C"}
//   stat/<t>/RESULT               {"POWER":"OFF"} | {"ThermostatModeSet1":0} | {"TempTargetSet1":21.5}
//   stat/<t>/STATUS10 | STATUS11  {"StatusSNS":{...SENSOR...}} | {"StatusSTS":{...STATE...}}
//   stat/<t>/POWER                "ON" (plain text)
//   stat/<t>/<COMMAND>            same JSON as RESULT when SetOption4 is on
// Tasmota 11 names the first thermostat output "Thermostat0", current Tasmota "Thermostat1".

const has = (o, k) => o != null && typeof o === 'object' && Object.hasOwn(o, k);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const fToC = (f) => Math.round(((f - 32) * 5 / 9) * 10) / 10;

function onOff(v) {
  if (typeof v !== 'string') {
    return undefined;
  }
  const s = v.toUpperCase();
  return s === 'ON' ? true : s === 'OFF' ? false : undefined;
}

function pickSensor(obj, name) {
  if (name) {
    return has(obj, name) ? obj[name] : undefined;
  }
  for (const [key, val] of Object.entries(obj)) {
    if (!key.startsWith('Thermostat') && num(val?.Temperature) !== undefined) {
      return val;
    }
  }
  return undefined;
}

// Reads one JSON object (a whole message, or its StatusSNS / StatusSTS part) into `out`.
function readObject(obj, opts, out) {
  const relay = opts.relay ?? 1;
  const powerKey = `POWER${relay}`;
  const power = onOff(has(obj, powerKey) ? obj[powerKey] : relay === 1 ? obj.POWER : undefined);
  if (power !== undefined) {
    out.power = power;
  }

  // Command responses (index 1 = first thermostat output).
  if (num(obj.ThermostatModeSet1) !== undefined) {
    out.mode = obj.ThermostatModeSet1;
  }
  if (num(obj.TempTargetSet1) !== undefined) {
    out.target = obj.TempTargetSet1;
  }

  // Telemetry block of the first thermostat output.
  const th = has(obj, 'Thermostat0') ? obj.Thermostat0 : has(obj, 'Thermostat1') ? obj.Thermostat1 : undefined;
  if (th && typeof th === 'object') {
    if (num(th.ThermostatModeSet) !== undefined) {
      out.mode = th.ThermostatModeSet;
    }
    if (num(th.TempTargetSet) !== undefined) {
      out.target = th.TempTargetSet;
    }
    if (num(th.EmergencyState) !== undefined) {
      out.emergency = th.EmergencyState === 1;
    }
  }

  const sensor = pickSensor(obj, opts.sensor);
  if (sensor) {
    const fahrenheit = obj.TempUnit === 'F';
    const t = num(sensor.Temperature);
    if (t !== undefined) {
      out.temperature = fahrenheit ? fToC(t) : t;
    }
    const h = num(sensor.Humidity);
    if (h !== undefined) {
      out.humidity = Math.min(100, Math.max(0, h));
    }
  }
}

/**
 * @param {string} suffix  last topic level, e.g. "SENSOR", "RESULT", "LWT"
 * @param {string} text    payload as text
 * @param {{relay?: number, sensor?: string}} opts
 * @returns {{online?: boolean, power?: boolean, mode?: number, target?: number,
 *            temperature?: number, humidity?: number, emergency?: boolean}}
 */
export function parseMessage(suffix, text, opts = {}) {
  const out = {};
  const relay = opts.relay ?? 1;

  if (suffix === 'LWT') {
    if (text === 'Online' || text === 'Offline') {
      out.online = text === 'Online';
    }
    return out;
  }

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    // Plain-text replies: stat/<t>/POWER, stat/<t>/POWER1 ...
    if (suffix === `POWER${relay}` || (relay === 1 && suffix === 'POWER')) {
      const power = onOff(text.trim());
      if (power !== undefined) {
        out.power = power;
      }
    }
    return out;
  }
  if (json == null || typeof json !== 'object' || Array.isArray(json)) {
    return out;
  }

  readObject(json, opts, out);
  for (const part of ['StatusSNS', 'StatusSTS']) {
    if (has(json, part) && typeof json[part] === 'object') {
      readObject(json[part], opts, out);
    }
  }
  return out;
}
