# homebridge-tasmota-thermostat

Homebridge 2 plugin for Tasmota devices over MQTT. Each device shows in Apple Home as:

- **sensor**: a Temperature Sensor and a Humidity Sensor (default),
- **thermostat**: a Thermostat driven by Tasmota's
  [thermostat driver](https://tasmota.github.io/docs/Thermostat) (Off / Heat, target temperature,
  current temperature and humidity).

Switching a device between the two replaces its tiles; automations on the old ones stop working.

One MQTT connection for all devices, with username and password. Local only.

## Behaviour

- **State comes from Tasmota's own messages**: telemetry (`tele/<topic>/SENSOR`, `STATE`), command
  results (`stat/<topic>/RESULT`) and the last will (`tele/<topic>/LWT`). At connect the plugin
  asks once for the full state (`STATUS 10`, `STATUS 11`). Reads from the Home app send nothing.
- **Off / Heat**: `ThermostatModeSet1 0` / `1`. Tasmota's manual mode (2, input switch bypass) shows
  as Heat. When Tasmota switches itself off (sensor lost), Home shows Off; in *sensor* mode
  the temperature sensor shows a fault where the firmware reports `EmergencyState`.
- **Heating / Idle** follows the thermostat relay (`POWER`, relay 1 unless set).
- **No Response** while the device's LWT says Offline, and until its first reading.
- After a change from the Home app, telemetry that still carries the old value is ignored for
  5 seconds; Tasmota's command result always counts (it may refuse a target below its frost
  protection temperature, and Home then shows the real value).
- Humidity shows in whole percent (HomeKit's step).
- Thermostat mode assumes the thermostat works in Celsius (`TempFormatSet 0`, Tasmota's default).
  Sensor readings in Fahrenheit (`SetOption8 1`) are converted.
- Works with Tasmota 11 (`Thermostat0` in telemetry) and current Tasmota (`Thermostat1`). The
  thermostat driver is not in the precompiled builds; *sensor* mode needs only a sensor.

## Config

```json
{
  "platform": "TasmotaThermostat",
  "mqtt": { "url": "mqtt://127.0.0.1:1883", "username": "homebridge", "password": "..." },
  "devices": [
    { "name": "Bedroom Thermostat", "topic": "tasmota_bedroom", "mode": "sensor" },
    { "name": "Office Thermostat", "topic": "tasmota_office", "mode": "thermostat" }
  ]
}
```

Per device: `name` and `topic` (the Tasmota Topic, not the full topic), `mode`
(`sensor` | `thermostat`, default `sensor`). Optional: `humidity` (default true), `sensor`
(telemetry name such as `BME280`; default: the first sensor with a temperature), `relay` (default 1),
`minTemp` / `maxTemp` / `step` for the target (default 10 / 30 / 0.5 °C).

The accessory ID comes from the name. Renaming a device in the config makes a new accessory in
Home; rename it in the Home app instead.

## Moving from 1.x

2.0 is a platform plugin; the 1.x `accessories` entries no longer load. Accessory IDs are the same
as in 1.x, so Home keeps each accessory with its room and name if:

1. the device keeps the same `name`, and
2. you install 2.x **and** replace the config before restarting Homebridge. Homebridge forgets
   the IDs of accessories that are missing for one run.

1.x config → 2.x config:

| 1.x (`accessories[]`)              | 2.x (`platforms[]`, `TasmotaThermostat`) |
| ---------------------------------- | ---------------------------------------- |
| `name`                             | `devices[].name`                         |
| `mqtt.thermostat_topic_name`       | `devices[].topic`                        |
| `mqtt.url` (login inside the URL)  | `mqtt.url` + `mqtt.username` / `mqtt.password` (a login in the URL still works) |
| relay Switch                       | removed (it bypassed the thermostat)     |

In *thermostat* mode the existing Thermostat tile stays as it is. *sensor* mode replaces it with
the two sensor tiles on the same accessory.

## Development

```sh
npm install
npm test     # parser, accessory and platform tests on recorded Tasmota messages
```
