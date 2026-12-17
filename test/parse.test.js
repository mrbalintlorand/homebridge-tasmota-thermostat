import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMessage } from '../lib/parse.js';

// Recorded from tasmota_bedroom (Tasmota 11.0.0, custom build with the thermostat driver), 2026-12-14.
const SENSOR = '{"Time":"2026-12-14T10:33:34","BME280":{"Temperature":19.2,"Humidity":48.1,"DewPoint":7.9,"Pressure":1001.3},"Thermostat0":{"ThermostatModeSet":0,"TempTargetSet":20.00,"CtrDutyCycleRead":0},"PressureUnit":"hPa","TempUnit":"C"}';

test('telemetry with the thermostat off keeps mode 0 (the 1.x bug)', () => {
  assert.deepEqual(parseMessage('SENSOR', SENSOR), { mode: 0, target: 20, temperature: 19.2, humidity: 48.1 });
});

test('current Tasmota names the block Thermostat1 and adds EmergencyState', () => {
  const msg = '{"DS18B20":{"Temperature":21.5},"Thermostat1":{"ThermostatModeSet":1,"TempTargetSet":21.0,"CtrDutyCycleRead":40,"ControlMethod":0,"HybridControllerPhase":1,"EmergencyState":0},"TempUnit":"C"}';
  assert.deepEqual(parseMessage('SENSOR', msg), { mode: 1, target: 21, emergency: false, temperature: 21.5 });
});

test('Thermostat0 wins over Thermostat1 (old firmware with two outputs)', () => {
  const msg = '{"Thermostat0":{"ThermostatModeSet":1},"Thermostat1":{"ThermostatModeSet":0}}';
  assert.equal(parseMessage('SENSOR', msg).mode, 1);
});

test('command results', () => {
  assert.deepEqual(parseMessage('RESULT', '{"ThermostatModeSet1":0}'), { mode: 0 });
  assert.deepEqual(parseMessage('RESULT', '{"TempTargetSet1":21.5}'), { target: 21.5 });
  assert.deepEqual(parseMessage('RESULT', '{"POWER":"OFF"}'), { power: false });
  assert.deepEqual(parseMessage('THERMOSTATMODESET', '{"ThermostatModeSet1":1}'), { mode: 1 }); // SetOption4 1
});

test('STATE and STATUS replies', () => {
  assert.deepEqual(parseMessage('STATE', '{"Time":"x","POWER":"ON","Wifi":{"RSSI":80}}'), { power: true });
  assert.deepEqual(parseMessage('STATUS11', '{"StatusSTS":{"POWER":"ON"}}'), { power: true });
  assert.deepEqual(parseMessage('STATUS10', `{"StatusSNS":${SENSOR}}`), { mode: 0, target: 20, temperature: 19.2, humidity: 48.1 });
});

test('plain-text POWER and the relay setting', () => {
  assert.deepEqual(parseMessage('POWER', 'ON'), { power: true });
  assert.deepEqual(parseMessage('POWER2', 'ON'), {});
  assert.deepEqual(parseMessage('POWER2', 'OFF', { relay: 2 }), { power: false });
  assert.deepEqual(parseMessage('STATE', '{"POWER1":"ON","POWER2":"OFF"}', { relay: 2 }), { power: false });
});

test('LWT', () => {
  assert.deepEqual(parseMessage('LWT', 'Offline'), { online: false });
  assert.deepEqual(parseMessage('LWT', 'Online'), { online: true });
  assert.deepEqual(parseMessage('LWT', 'something'), {});
});

test('0 °C is a reading, Fahrenheit is converted, humidity clamped', () => {
  assert.deepEqual(parseMessage('SENSOR', '{"AM2301":{"Temperature":0,"Humidity":0}}'), { temperature: 0, humidity: 0 });
  assert.equal(parseMessage('SENSOR', '{"SI7021":{"Temperature":68.0},"TempUnit":"F"}').temperature, 20);
  assert.equal(parseMessage('SENSOR', '{"X":{"Temperature":1,"Humidity":100.4}}').humidity, 100);
});

test('named sensor', () => {
  const msg = '{"DS18B20":{"Temperature":30},"BME280":{"Temperature":19}}';
  assert.equal(parseMessage('SENSOR', msg).temperature, 30);
  assert.equal(parseMessage('SENSOR', msg, { sensor: 'BME280' }).temperature, 19);
  assert.deepEqual(parseMessage('SENSOR', msg, { sensor: 'SHT3X' }), {});
});

test('garbage does not throw', () => {
  for (const s of ['', '{', 'null', '[]', '42', '"x"', '{"BME280":null}', '{"Thermostat0":5}']) {
    assert.doesNotThrow(() => parseMessage('SENSOR', s));
  }
});
