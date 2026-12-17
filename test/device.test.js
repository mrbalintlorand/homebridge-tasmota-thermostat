import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as hap from '@homebridge/hap-nodejs';
import { GUARD_MS, TasmotaDevice } from '../lib/device.js';

const { Characteristic: C, Service } = hap;
const T = C.TargetHeatingCoolingState;
const S = C.CurrentHeatingCoolingState;
const silent = { info() {}, warn() {}, error() {}, debug() {} };
const SENSOR_OFF = '{"BME280":{"Temperature":19.2,"Humidity":48.1},"Thermostat0":{"ThermostatModeSet":0,"TempTargetSet":20.00,"CtrDutyCycleRead":0},"TempUnit":"C"}';
const SENSOR_ON = SENSOR_OFF.replace('"ThermostatModeSet":0', '"ThermostatModeSet":1');

function make(mode, extra = {}, accessory = new hap.Accessory('Bedroom', hap.uuid.generate(String(Math.random())))) {
  const sent = [];
  let clock = 1000;
  const dev = new TasmotaDevice({
    log: silent, hap, accessory,
    config: { name: 'Bedroom', topic: 'tasmota_bedroom', mode, ...extra },
    publish: (t, p) => sent.push([t, p]),
    now: () => clock,
  });
  return { dev, accessory, sent, tick: (ms) => { clock += ms; } };
}
const get = (svc, char) => svc.getCharacteristic(char).handleGetRequest();
const set = (svc, char, v) => svc.getCharacteristic(char).handleSetRequest(v);
// HAP rounds to minStep 0.1 from minValue -270, which leaves float noise (Home shows 19.2).
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const types = (a) => a.services.map((s) => s.constructor.name).filter((n) => n !== 'AccessoryInformation').sort();

test('services per mode', () => {
  assert.deepEqual(types(make('sensor').accessory), ['HumiditySensor', 'TemperatureSensor']);
  assert.deepEqual(types(make('thermostat').accessory), ['Thermostat']);
  assert.deepEqual(types(make('both').accessory), ['Thermostat']); // removed mode -> thermostat
  assert.deepEqual(types(make('sensor', { humidity: false }).accessory), ['TemperatureSensor']);
  assert.deepEqual(types(make(undefined).accessory), ['HumiditySensor', 'TemperatureSensor']);
});

test('switching mode on a cached accessory removes old services, incl. the 1.x Switch', () => {
  const { accessory } = make('sensor');
  accessory.addService(Service.Switch, 'relay');
  make('thermostat', {}, accessory);
  assert.deepEqual(types(accessory), ['Thermostat']);
  make('sensor', {}, accessory);
  assert.deepEqual(types(accessory), ['HumiditySensor', 'TemperatureSensor']);
});

test('sensor mode reports readings; No Response before the first one and when offline', async () => {
  const { dev, accessory } = make('sensor');
  const ts = accessory.getService(Service.TemperatureSensor);
  const hs = accessory.getService(Service.HumiditySensor);
  await assert.rejects(get(ts, C.CurrentTemperature));
  dev.handle('tele', 'SENSOR', SENSOR_OFF);
  near(await get(ts, C.CurrentTemperature), 19.2);
  assert.equal(await get(hs, C.CurrentRelativeHumidity), 48); // HAP humidity step is 1 %
  assert.equal(await get(ts, C.StatusActive), true);
  dev.handle('tele', 'LWT', 'Offline');
  await assert.rejects(get(ts, C.CurrentTemperature));
  assert.equal(ts.getCharacteristic(C.StatusActive).value, false);
  dev.handle('tele', 'LWT', 'Online');
  near(await get(ts, C.CurrentTemperature), 19.2);
});

test('asks for the full state at connect and after coming back online; reads publish nothing', async () => {
  const { dev, accessory, sent } = make('thermostat');
  dev.requestState();
  assert.deepEqual(sent, [['cmnd/tasmota_bedroom/STATUS', '10'], ['cmnd/tasmota_bedroom/STATUS', '11']]);
  sent.length = 0;
  dev.handle('stat', 'STATUS10', `{"StatusSNS":${SENSOR_ON}}`);
  const t = accessory.getService(Service.Thermostat);
  for (const c of [T, S, C.CurrentTemperature, C.TargetTemperature, C.CurrentRelativeHumidity]) {
    await get(t, c);
  }
  assert.deepEqual(sent, []);
  dev.handle('tele', 'LWT', 'Offline');
  dev.handle('tele', 'LWT', 'Online');
  assert.equal(sent.length, 2);
});

test('the device turning itself off reaches Home (1.x dropped mode 0)', async () => {
  const { dev, accessory } = make('thermostat');
  const t = accessory.getService(Service.Thermostat);
  dev.handle('tele', 'SENSOR', SENSOR_ON);
  assert.equal(await get(t, T), T.HEAT);
  dev.handle('tele', 'SENSOR', SENSOR_OFF);
  assert.equal(await get(t, T), T.OFF);
  assert.equal(t.getCharacteristic(T).value, T.OFF); // pushed, not only on read
});

test('Off from Home sticks: stale telemetry is ignored, the command result confirms', async () => {
  const { dev, accessory, sent, tick } = make('thermostat');
  const t = accessory.getService(Service.Thermostat);
  dev.handle('tele', 'SENSOR', SENSOR_ON);
  await set(t, T, T.OFF);
  assert.deepEqual(sent.at(-1), ['cmnd/tasmota_bedroom/ThermostatModeSet1', '0']);
  dev.handle('stat', 'STATUS10', `{"StatusSNS":${SENSOR_ON}}`); // in flight before the write
  dev.handle('tele', 'SENSOR', SENSOR_ON);
  assert.equal(await get(t, T), T.OFF);
  assert.equal(t.getCharacteristic(T).value, T.OFF);
  dev.handle('stat', 'RESULT', '{"ThermostatModeSet1":0}');
  assert.equal(await get(t, T), T.OFF);
  // after the confirmation, a real change elsewhere shows at once
  tick(100);
  dev.handle('tele', 'SENSOR', SENSOR_ON);
  assert.equal(await get(t, T), T.HEAT);
});

test('without a confirmation the guard ends after GUARD_MS', async () => {
  const { dev, accessory, tick } = make('thermostat');
  const t = accessory.getService(Service.Thermostat);
  dev.handle('tele', 'SENSOR', SENSOR_ON);
  await set(t, T, T.OFF);
  tick(GUARD_MS + 1);
  dev.handle('tele', 'SENSOR', SENSOR_ON);
  assert.equal(await get(t, T), T.HEAT);
});

test('an emergency shutdown right after Heat is not mistaken for stale telemetry', async () => {
  const { dev, accessory } = make('thermostat');
  const t = accessory.getService(Service.Thermostat);
  dev.handle('tele', 'SENSOR', SENSOR_OFF);
  await set(t, T, T.HEAT);
  dev.handle('tele', 'SENSOR', '{"Thermostat1":{"ThermostatModeSet":0,"EmergencyState":1}}');
  assert.equal(await get(t, T), T.OFF);
});

test('a refused target: the command result wins', async () => {
  const { dev, accessory, sent } = make('thermostat');
  const t = accessory.getService(Service.Thermostat);
  dev.handle('tele', 'SENSOR', SENSOR_ON);
  await set(t, C.TargetTemperature, 21.5);
  assert.deepEqual(sent.at(-1), ['cmnd/tasmota_bedroom/TempTargetSet1', '21.5']);
  dev.handle('tele', 'SENSOR', SENSOR_ON); // stale 20
  assert.equal(await get(t, C.TargetTemperature), 21.5);
  dev.handle('stat', 'RESULT', '{"TempTargetSet1":20.0}'); // below frost protection, say
  assert.equal(await get(t, C.TargetTemperature), 20);
});

test('Heating follows the relay, Idle when the relay is off, Off when the mode is off', async () => {
  const { dev, accessory } = make('thermostat');
  const t = accessory.getService(Service.Thermostat);
  dev.handle('tele', 'SENSOR', SENSOR_ON);
  assert.equal(await get(t, S), S.OFF); // relay unknown -> idle
  dev.handle('stat', 'RESULT', '{"POWER":"ON"}');
  assert.equal(await get(t, S), S.HEAT);
  dev.handle('stat', 'POWER', 'OFF');
  assert.equal(await get(t, S), S.OFF);
  dev.handle('tele', 'STATE', '{"POWER":"ON"}');
  dev.handle('tele', 'SENSOR', SENSOR_OFF);
  assert.equal(await get(t, S), S.OFF);
  assert.equal(await get(t, T), T.OFF);
});

test('manual mode (2) shows as Heat; target is clamped to the configured range', async () => {
  const { dev, accessory } = make('thermostat', { minTemp: 15, maxTemp: 25 });
  const t = accessory.getService(Service.Thermostat);
  dev.handle('tele', 'SENSOR', SENSOR_OFF.replace('"ThermostatModeSet":0', '"ThermostatModeSet":2').replace('20.00', '28'));
  assert.equal(await get(t, T), T.HEAT);
  assert.equal(await get(t, C.TargetTemperature), 25);
  assert.equal(t.getCharacteristic(C.TargetTemperature).props.minValue, 15);
});

test('writes while offline fail and send nothing', async () => {
  const { dev, accessory, sent } = make('thermostat');
  const t = accessory.getService(Service.Thermostat);
  dev.handle('tele', 'SENSOR', SENSOR_ON);
  dev.handle('tele', 'LWT', 'Offline');
  await assert.rejects(set(t, T, T.OFF));
  assert.deepEqual(sent, []);
});

test('emergency (sensor lost) sets StatusFault on the temperature sensor', async () => {
  const { dev, accessory } = make('sensor');
  const ts = accessory.getService(Service.TemperatureSensor);
  dev.handle('tele', 'SENSOR', SENSOR_ON);
  assert.equal(await get(ts, C.StatusFault), C.StatusFault.NO_FAULT);
  dev.handle('tele', 'SENSOR', '{"Thermostat1":{"ThermostatModeSet":0,"EmergencyState":1}}');
  assert.equal(await get(ts, C.StatusFault), C.StatusFault.GENERAL_FAULT);
});

test('primary service: the thermostat, or the temperature sensor', () => {
  const a = make('thermostat').accessory;
  assert.equal(a.getService(Service.Thermostat).isPrimaryService, true);
  make('sensor', {}, a); // mode change on the cached accessory
  assert.equal(a.getService(Service.TemperatureSensor).isPrimaryService, true);
  assert.equal(a.getService(Service.HumiditySensor).isPrimaryService, false);
});
