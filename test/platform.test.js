import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as hap from '@homebridge/hap-nodejs';
import { TasmotaPlatform, PLUGIN_NAME, PLATFORM_NAME } from '../lib/platform.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

class FakeClient extends EventEmitter {
  constructor(url, opts) { super(); this.url = url; this.opts = opts; this.subs = []; this.sent = []; }
  subscribe(topics, cb) { this.subs.push(...topics); cb(null); }
  publish(t, p) { this.sent.push([t, p]); }
  end() {}
}

function setup(config, cached = []) {
  const api = new EventEmitter();
  api.hap = hap;
  api.platformAccessory = class extends hap.Accessory { constructor(name, uuid) { super(name, uuid); this.context = {}; } };
  api.registered = [];
  api.removed = [];
  api.registerPlatformAccessories = (p, n, list) => { assert.equal(p, PLUGIN_NAME); assert.equal(n, PLATFORM_NAME); api.registered.push(...list); };
  api.unregisterPlatformAccessories = (p, n, list) => api.removed.push(...list);
  api.updatePlatformAccessories = () => {};
  let client;
  const platform = new TasmotaPlatform(silent, config, api, (url, opts) => (client = new FakeClient(url, opts)));
  cached.forEach((a) => platform.configureAccessory(a));
  api.emit('didFinishLaunching');
  return { platform, api, client };
}

const config = {
  platform: 'TasmotaThermostat',
  mqtt: { url: 'mqtt://127.0.0.1:1883', username: 'homebridge', password: 'p:w@d' },
  devices: [
    { name: 'Bedroom Thermostat', topic: 'tasmota_bedroom' },
    { name: 'Office Thermostat', topic: 'tasmota_office', mode: 'thermostat' },
  ],
};

test('accessory IDs equal the 1.x accessory plugin IDs (keeps Home rooms)', () => {
  const { api } = setup(config);
  // Homebridge 2.5.1 bridgeService.createHAPAccessory: uuid.generate(`${accessoryType}:${uuidBase || displayName}`)
  assert.equal(api.registered[0].UUID, hap.uuid.generate('TasmotaThermostat:Bedroom Thermostat'));
  assert.equal(api.registered.length, 2);
});

test('one MQTT connection with login fields, subscribes, asks for state', () => {
  const { client } = setup(config);
  assert.equal(client.opts.username, 'homebridge');
  assert.equal(client.opts.password, 'p:w@d');
  client.emit('connect');
  assert.deepEqual(client.subs, ['tele/tasmota_bedroom/+', 'stat/tasmota_bedroom/+', 'tele/tasmota_office/+', 'stat/tasmota_office/+']);
  assert.equal(client.sent.length, 4);
});

test('routes messages by topic; garbage does not throw', async () => {
  const { client, platform } = setup(config);
  client.emit('connect');
  client.emit('message', 'tele/tasmota_office/SENSOR', Buffer.from('{"BME280":{"Temperature":22.0,"Humidity":42.4},"Thermostat0":{"ThermostatModeSet":0,"TempTargetSet":20.00}}'));
  assert.equal(platform.devices.get('tasmota_office').state.temperature, 22);
  assert.equal(platform.devices.get('tasmota_bedroom').state.temperature, null);
  assert.doesNotThrow(() => {
    client.emit('message', 'tele/tasmota_office/SENSOR', Buffer.from('{not json'));
    client.emit('message', 'tele/unknown/SENSOR', Buffer.from('{}'));
    client.emit('message', 'a/b', Buffer.from('x'));
  });
});

test('cached accessories are reused; ones no longer configured are removed', () => {
  const keep = new hap.Accessory('Bedroom Thermostat', hap.uuid.generate('TasmotaThermostat:Bedroom Thermostat'));
  const gone = new hap.Accessory('Kitchen Thermostat', hap.uuid.generate('TasmotaThermostat:Kitchen Thermostat'));
  const { api } = setup(config, [keep, gone]);
  assert.deepEqual(api.registered.map((a) => a.displayName), ['Office Thermostat']);
  assert.deepEqual(api.removed, [gone]);
});

test('an invalid entry keeps its cached accessory (a typo must not remove it from Home)', () => {
  const cached = new hap.Accessory('Bedroom Thermostat', hap.uuid.generate('TasmotaThermostat:Bedroom Thermostat'));
  const { api } = setup({ devices: [{ name: 'Bedroom Thermostat', topic: 'tasmota/bedroom' }] }, [cached]);
  assert.deepEqual(api.removed, []);
});

test('the ID uses the name as written, like 1.x; the display name is trimmed', () => {
  const { api } = setup({ devices: [{ name: 'Living Room ', topic: 'lr' }] });
  assert.equal(api.registered[0].UUID, hap.uuid.generate('TasmotaThermostat:Living Room '));
  assert.equal(api.registered[0].displayName, 'Living Room');
});

test('invalid devices are skipped', () => {
  const { api } = setup({ devices: [{ name: 'A' }, { topic: 'x' }, { name: 'B', topic: 'tele/b' }, { name: 'C', topic: 'c' }, { name: 'D', topic: 'c' }] });
  assert.deepEqual(api.registered.map((a) => a.displayName), ['C']);
});

test('no devices: no MQTT connection', () => {
  const { client } = setup({});
  assert.equal(client, undefined);
});
