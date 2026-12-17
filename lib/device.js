// One Tasmota device as a HomeKit accessory.
//
// Modes (config "mode"):
//   sensor      Temperature Sensor + Humidity Sensor. For Tasmotas that only measure.
//   thermostat  Thermostat (Off / Heat, target temperature, current temperature and humidity).
// Switching a device between them replaces its services: automations on the old ones break.
//
// Mapping to Tasmota's thermostat driver (output 1):
//   Target state  Off = ThermostatModeSet 0; Heat = 1 (automatic). Mode 2 (manual, input switch
//                 bypass) is shown as Heat.
//   Current state Heat while the mode is not Off and the relay is on, otherwise Off ("Idle").
//   Offline       tele/<t>/LWT "Offline" -> every read answers "No Response".
//
// State comes only from what Tasmota pushes (telemetry, command results, LWT). Reads from the
// Home app never publish anything: the 1.x plugin queried on every read, and a late answer to
// such a query could flip the tile back to Heat right after the user turned it off.
import { parseMessage } from './parse.js';

export const MODES = ['sensor', 'thermostat'];
// After a write from HomeKit, values from telemetry that disagree with it are ignored for this
// long. Telemetry already in flight still carries the old value. Command results always count.
export const GUARD_MS = 5000;

export class TasmotaDevice {
  /**
   * @param {object} p
   * @param {object} p.log
   * @param {object} p.hap         api.hap
   * @param {object} p.accessory   PlatformAccessory (or hap Accessory in tests)
   * @param {object} p.config      one entry of the platform's "devices"
   * @param {(topic: string, payload: string) => void} p.publish
   * @param {() => number} [p.now]
   */
  constructor({ log, hap, accessory, config, publish, now = Date.now }) {
    this.log = log;
    this.hap = hap;
    this.accessory = accessory;
    this.publish = publish;
    this.now = now;

    this.name = config.name;
    this.topic = config.topic;
    // "both" existed only in pre-release builds of 2.0.0: it becomes "thermostat".
    this.mode = config.mode === 'both' ? 'thermostat' : MODES.includes(config.mode) ? config.mode : 'sensor';
    this.humidity = config.humidity !== false;
    this.parseOpts = { relay: Number(config.relay) || 1, sensor: config.sensor || undefined };
    this.minTemp = Number.isFinite(config.minTemp) ? config.minTemp : 10;
    this.maxTemp = Number.isFinite(config.maxTemp) ? config.maxTemp : 30;
    this.step = Number(config.step) > 0 ? Number(config.step) : 0.5;

    this.state = {
      online: true, // until the LWT says otherwise; a missing reading still answers No Response
      power: null,
      mode: null,
      target: null,
      temperature: null,
      humidity: null,
      emergency: false,
    };
    this.pending = {}; // field -> { value, until }

    accessory.context ??= {};
    this.#setupServices();
  }

  // ------------------------------------------------------------------ MQTT side

  /** Topics this device listens on. */
  get subscriptions() {
    return [`tele/${this.topic}/+`, `stat/${this.topic}/+`];
  }

  /** Called once connected: asks for the full state (sensors + thermostat, relay). */
  requestState() {
    this.publish(`cmnd/${this.topic}/STATUS`, '10');
    this.publish(`cmnd/${this.topic}/STATUS`, '11');
  }

  /**
   * @param {'tele'|'stat'} prefix
   * @param {string} suffix  last topic level
   * @param {string} text
   */
  handle(prefix, suffix, text) {
    const update = parseMessage(suffix, text, this.parseOpts);
    // A command result (stat/RESULT or stat/<COMMAND>) answers our own write: it is the device's
    // real value, even if it refused ours (e.g. a target below its frost protection).
    const isResult = prefix === 'stat' && !suffix.startsWith('STATUS');
    const t = this.now();
    for (const field of ['mode', 'target']) {
      if (update[field] === undefined) {
        continue;
      }
      const p = this.pending[field];
      // Tasmota switching itself off (emergency) is real, not stale.
      const real = isResult || (field === 'mode' && update.emergency === true);
      if (p && t < p.until && !real && update[field] !== p.value) {
        this.log.debug(`${this.name}: ignoring stale ${field} ${update[field]} (just set ${p.value})`);
        delete update[field];
      } else if (p && (real || update[field] === p.value || t >= p.until)) {
        delete this.pending[field];
      }
    }
    if (update.emergency && !this.state.emergency) {
      this.log.warn(`${this.name}: Tasmota reports a thermostat emergency (sensor lost?); it switched itself off`);
    }
    if (update.online === false && this.state.online) {
      this.log.warn(`${this.name}: offline (LWT)`);
    } else if (update.online === true && !this.state.online) {
      this.log.info(`${this.name}: back online`);
      this.requestState();
    }
    Object.assign(this.state, update);
    if (Object.keys(update).length) {
      this.#push();
    }
  }

  // ------------------------------------------------------------------ HomeKit side

  #setupServices() {
    const { Service, Characteristic: C } = this.hap;
    const a = this.accessory;
    const wantThermostat = this.mode === 'thermostat';
    const wantSensors = this.mode === 'sensor';

    a.getService(Service.AccessoryInformation)
      .setCharacteristic(C.Manufacturer, 'Tasmota')
      .setCharacteristic(C.Model, 'Tasmota thermostat')
      .setCharacteristic(C.SerialNumber, this.topic);

    // Drop what this mode does not use (also the 1.x relay Switch).
    const keep = new Set();
    if (wantThermostat) {
      keep.add(Service.Thermostat.UUID);
    }
    if (wantSensors) {
      keep.add(Service.TemperatureSensor.UUID);
      if (this.humidity) {
        keep.add(Service.HumiditySensor.UUID);
      }
    }
    for (const svc of [...a.services]) {
      if (svc.UUID !== Service.AccessoryInformation.UUID && !keep.has(svc.UUID)) {
        a.removeService(svc);
      }
    }

    if (wantThermostat) {
      const t = a.getService(Service.Thermostat) ?? a.addService(Service.Thermostat, this.name);
      t.getCharacteristic(C.CurrentHeatingCoolingState).onGet(() => this.#currentState());
      t.getCharacteristic(C.TargetHeatingCoolingState)
        .setProps({ validValues: [C.TargetHeatingCoolingState.OFF, C.TargetHeatingCoolingState.HEAT] })
        .onGet(() => this.#targetState())
        .onSet((v) => this.#setTargetState(v));
      t.getCharacteristic(C.CurrentTemperature).onGet(() => this.#temperature());
      t.getCharacteristic(C.TargetTemperature)
        .setProps({ minValue: this.minTemp, maxValue: this.maxTemp, minStep: this.step })
        .onGet(() => this.#targetTemp())
        .onSet((v) => this.#setTargetTemp(v));
      t.getCharacteristic(C.TemperatureDisplayUnits)
        .onGet(() => this.accessory.context.displayUnits ?? C.TemperatureDisplayUnits.CELSIUS)
        .onSet((v) => {
          this.accessory.context.displayUnits = v;
        });
      if (this.humidity) {
        t.getCharacteristic(C.CurrentRelativeHumidity).onGet(() => this.#humidityValue());
      } else if (t.testCharacteristic(C.CurrentRelativeHumidity)) {
        t.removeCharacteristic(t.getCharacteristic(C.CurrentRelativeHumidity));
      }
      this.thermostat = t;
    }

    if (wantSensors) {
      const ts = a.getService(Service.TemperatureSensor) ?? a.addService(Service.TemperatureSensor, this.name);
      ts.getCharacteristic(C.CurrentTemperature).onGet(() => this.#temperature());
      ts.getCharacteristic(C.StatusActive).onGet(() => this.state.online);
      ts.getCharacteristic(C.StatusFault).onGet(() => this.#fault());
      this.tempSensor = ts;

      if (this.humidity) {
        const hs = a.getService(Service.HumiditySensor) ?? a.addService(Service.HumiditySensor, this.name);
        hs.getCharacteristic(C.CurrentRelativeHumidity).onGet(() => this.#humidityValue());
        hs.getCharacteristic(C.StatusActive).onGet(() => this.state.online);
        this.humSensor = hs;
      }
    }

    // The primary service leads the accessory's tile in the Home app.
    const primary = this.thermostat ?? this.tempSensor;
    for (const svc of a.services) {
      if (svc.UUID !== Service.AccessoryInformation.UUID) {
        svc.setPrimaryService(svc === primary);
      }
    }
  }

  #offlineError() {
    const { HapStatusError, HAPStatus } = this.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  #check(value) {
    if (!this.state.online || value === null) {
      throw this.#offlineError();
    }
    return value;
  }

  #fault() {
    const { StatusFault } = this.hap.Characteristic;
    return this.state.emergency ? StatusFault.GENERAL_FAULT : StatusFault.NO_FAULT;
  }

  #targetState() {
    const { TargetHeatingCoolingState: T } = this.hap.Characteristic;
    const mode = this.#check(this.state.mode);
    return mode === 0 ? T.OFF : T.HEAT;
  }

  #currentState() {
    const { CurrentHeatingCoolingState: S } = this.hap.Characteristic;
    const mode = this.#check(this.state.mode);
    return mode !== 0 && this.state.power === true ? S.HEAT : S.OFF;
  }

  #temperature() {
    return this.#check(this.state.temperature);
  }

  #humidityValue() {
    return this.#check(this.state.humidity);
  }

  #targetTemp() {
    const v = this.#check(this.state.target);
    return Math.min(this.maxTemp, Math.max(this.minTemp, v));
  }

  #setTargetState(value) {
    if (!this.state.online) {
      throw this.#offlineError();
    }
    const { TargetHeatingCoolingState: T } = this.hap.Characteristic;
    const mode = value === T.OFF ? 0 : 1;
    this.log.info(`${this.name}: mode -> ${mode === 0 ? 'Off' : 'Heat'}`);
    this.pending.mode = { value: mode, until: this.now() + GUARD_MS };
    this.state.mode = mode;
    this.publish(`cmnd/${this.topic}/ThermostatModeSet1`, String(mode));
    this.#push();
  }

  #setTargetTemp(value) {
    if (!this.state.online) {
      throw this.#offlineError();
    }
    const v = Math.round(Number(value) * 10) / 10;
    this.log.info(`${this.name}: target -> ${v} °C`);
    this.pending.target = { value: v, until: this.now() + GUARD_MS };
    this.state.target = v;
    this.publish(`cmnd/${this.topic}/TempTargetSet1`, String(v));
  }

  // Sends the current state to HomeKit (only values that are known).
  #push() {
    const C = this.hap.Characteristic;
    const s = this.state;
    if (this.thermostat && s.online) {
      if (s.mode !== null) {
        this.thermostat.updateCharacteristic(C.TargetHeatingCoolingState, this.#targetState());
        this.thermostat.updateCharacteristic(C.CurrentHeatingCoolingState, this.#currentState());
      }
      if (s.target !== null) {
        this.thermostat.updateCharacteristic(C.TargetTemperature, this.#targetTemp());
      }
      if (s.temperature !== null) {
        this.thermostat.updateCharacteristic(C.CurrentTemperature, s.temperature);
      }
      if (this.humidity && s.humidity !== null) {
        this.thermostat.updateCharacteristic(C.CurrentRelativeHumidity, s.humidity);
      }
    }
    if (this.tempSensor) {
      this.tempSensor.updateCharacteristic(C.StatusActive, s.online);
      this.tempSensor.updateCharacteristic(C.StatusFault, this.#fault());
      if (s.online && s.temperature !== null) {
        this.tempSensor.updateCharacteristic(C.CurrentTemperature, s.temperature);
      }
    }
    if (this.humSensor) {
      this.humSensor.updateCharacteristic(C.StatusActive, s.online);
      if (s.online && s.humidity !== null) {
        this.humSensor.updateCharacteristic(C.CurrentRelativeHumidity, s.humidity);
      }
    }
  }
}
