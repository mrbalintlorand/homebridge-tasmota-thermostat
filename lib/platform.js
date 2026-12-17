// Dynamic platform: one MQTT connection for all devices; accessories are cached by Homebridge.
//
// Accessory IDs match the 1.x accessory plugin: Homebridge built those from
// "TasmotaThermostat:<name>" (bridgeService.createHAPAccessory). Reusing the same ID keeps the
// accessory, its name and room in the Home app when moving from 1.x, as long as the device keeps
// its name and the switch happens in one restart (install 2.x and change the config, then restart).
import mqtt from 'mqtt';
import { MODES, TasmotaDevice } from './device.js';

export const PLUGIN_NAME = 'homebridge-tasmota-thermostat';
export const PLATFORM_NAME = 'TasmotaThermostat';

export class TasmotaPlatform {
  /**
   * @param {object} log
   * @param {object} config
   * @param {object} api
   * @param {typeof mqtt.connect} [connect]  injectable for tests
   */
  constructor(log, config, api, connect = mqtt.connect) {
    this.log = log;
    this.config = config ?? {};
    this.api = api;
    this.connect = connect;
    this.cached = new Map();
    this.devices = new Map(); // topic -> TasmotaDevice
    this.client = null;

    api.on('didFinishLaunching', () => this.setup());
    api.on('shutdown', () => this.client?.end(true));
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  setup() {
    const { uuid } = this.api.hap;
    const PlatformAccessory = this.api.platformAccessory;
    const wanted = new Set();

    for (const dev of this.config.devices ?? []) {
      // The ID uses the name exactly as written: 1.x did the same (no trim).
      const rawName = typeof dev?.name === 'string' ? dev.name : '';
      const name = rawName.trim();
      const topic = typeof dev?.topic === 'string' ? dev.topic.trim() : '';
      const id = name ? uuid.generate(`${PLATFORM_NAME}:${rawName}`) : null;
      if (id && wanted.has(id)) {
        this.log.error(`Skipping ${name}: the name is used twice`);
        continue;
      }
      // From here a named device keeps its cached accessory even if its entry is invalid, so a
      // config typo does not remove it (and its room and automations) from the Home app.
      if (id) {
        wanted.add(id);
      }
      if (!name || !topic) {
        this.log.error('Skipping a device without name or topic:', JSON.stringify(dev));
        continue;
      }
      if (/[#+/]/.test(topic)) {
        this.log.error(`Skipping ${name}: topic "${topic}" must be the Tasmota Topic only (no / + #)`);
        continue;
      }
      if (this.devices.has(topic)) {
        this.log.error(`Skipping ${name}: topic ${topic} is listed twice`);
        continue;
      }
      if (dev.mode === 'both') {
        this.log.warn(`${name}: mode "both" was removed, using "thermostat"`);
      } else if (dev.mode !== undefined && !MODES.includes(dev.mode)) {
        this.log.warn(`${name}: unknown mode "${dev.mode}", using "sensor"`);
      }

      let accessory = this.cached.get(id);
      const isNew = !accessory;
      if (isNew) {
        accessory = new PlatformAccessory(name, id);
      }
      const device = new TasmotaDevice({
        log: this.log,
        hap: this.api.hap,
        accessory,
        config: { ...dev, name, topic },
        publish: (t, p) => this.client?.publish(t, p),
      });
      this.devices.set(topic, device);
      if (isNew) {
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.log.info(`Added ${name} (${topic}, ${device.mode})`);
      } else {
        this.api.updatePlatformAccessories([accessory]);
      }
    }

    const stale = [...this.cached.values()].filter((a) => !wanted.has(a.UUID));
    if (stale.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      stale.forEach((a) => this.log.info(`Removed ${a.displayName} (no longer in config)`));
    }

    if (this.devices.size) {
      this.#connect();
    }
  }

  #connect() {
    const m = this.config.mqtt ?? {};
    const url = m.url || 'mqtt://127.0.0.1:1883';
    const opts = {
      clientId: `homebridge-tasmota-${Math.random().toString(16).slice(2, 10)}`,
      reconnectPeriod: 5000,
      connectTimeout: 10000,
    };
    if (m.username) {
      opts.username = m.username;
    }
    if (m.password) {
      opts.password = m.password;
    }
    const safeUrl = url.replace(/\/\/[^@/]*@/, '//***@');
    this.log.info(`Connecting to MQTT ${safeUrl}`);

    const client = this.connect(url, opts);
    this.client = client;
    let wasConnected = false;

    client.on('connect', () => {
      this.log.info(`MQTT connected${wasConnected ? ' again' : ''}`);
      wasConnected = true;
      const topics = [...this.devices.values()].flatMap((d) => d.subscriptions);
      client.subscribe(topics, (err) => {
        if (err) {
          this.log.error(`MQTT subscribe failed: ${err.message}`);
          return;
        }
        this.devices.forEach((d) => d.requestState());
      });
    });
    client.on('message', (topic, payload) => this.#route(topic, payload));
    client.on('error', (err) => this.log.error(`MQTT: ${err.message}`));
    client.on('offline', () => this.log.warn('MQTT offline, retrying every 5 s'));
  }

  #route(topic, payload) {
    const parts = topic.split('/');
    if (parts.length !== 3 || (parts[0] !== 'tele' && parts[0] !== 'stat')) {
      return;
    }
    const device = this.devices.get(parts[1]);
    if (!device) {
      return;
    }
    const text = payload.toString();
    this.log.debug(`${topic}: ${text}`);
    try {
      device.handle(parts[0], parts[2], text);
    } catch (err) {
      // Never let one odd message take Homebridge down.
      this.log.error(`${device.name}: could not handle ${topic}: ${err.message}`);
    }
  }
}
