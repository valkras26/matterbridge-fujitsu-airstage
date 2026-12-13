# matterbridge-fujitsu-airstage

A [Matterbridge](https://github.com/Luligu/matterbridge) plugin for Fujitsu General air conditioners with an Airstage Wi-Fi adapter.

- **LAN first**: the plugin talks to the Wi-Fi adapter directly over the local network (`http://<adapter>/GetParam` and `/SetParam`). No Airstage account and no internet are needed for the units you list in `lanDevices`.
- **Cloud optional**: with `enableCloudControl`, the Airstage cloud (`bke.euro.airstagelight.com` / `bke.us.airstagelight.com`) is used for the units of your account that are not in `lanDevices`, and as a fallback when a LAN unit does not answer.

The Airstage protocol code (LAN and cloud) is ported to TypeScript from [homebridge-fujitsu-airstage](https://github.com/PatrickStankard/homebridge-fujitsu-airstage) 4.0.0 by Patrick Stankard (MIT): same endpoints, parameter codes and value encodings. See [NOTICE](NOTICE).

Requires Matterbridge 3.11.7 or later and Node.js 22.13, 24 or 26.

## What you get in Matter

One endpoint per indoor unit, chosen with `deviceType`:

| `deviceType`           | Matter device                                                    | Fan speed (`enableFan`)            |
| ---------------------- | ---------------------------------------------------------------- | ---------------------------------- |
| `thermostat` (default) | Thermostat (Apple Home renders it most reliably)                 | a separate Fan device "<name> Fan" |
| `airConditioner`       | Room Air Conditioner: OnOff (dead front), Thermostat, FanControl | on the same endpoint               |

The Matter Thermostat device type does not allow a FanControl server cluster, so with `thermostat` the fan speed is a second bridged Fan device, like the Fan accessory of the Homebridge plugin.

### State and command mapping

| Airstage parameter                  | Matter                                                                                                                                                                                                                                                                   |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `iu_onoff` 0 / 1                    | `systemMode` Off when 0; OnOff `onOff` (airConditioner). Writing any other system mode, OnOff true or a fan speed turns the unit on first.                                                                                                                               |
| `iu_op_mode` 0/1/2/3/4              | `systemMode` Auto / Cool / Dry / FanOnly / Heat. `thermostatRunningMode`: Cool for Cool and Dry, Heat for Heat, Off for Fan; in Auto, Cool when the room is warmer than the set temperature, Heat when colder (as the Homebridge plugin).                                |
| `iu_set_tmp` (°C × 10)              | `occupiedHeatingSetpoint` and `occupiedCoolingSetpoint` (both show the single set temperature, deadband 0, limits 16-30 °C). A written setpoint is rounded to the closest 0.5 °C step. In Auto, when a controller moves both setpoints at once, the midpoint is written. |
| `iu_indoor_tmp` ((°C × 100) + 5000) | `localTemperature` (null when the unit reports 65535)                                                                                                                                                                                                                    |
| `iu_fan_spd` 0/2/5/8/11             | FanControl: Auto / Quiet (10 %) / Low (25 %) / Medium (50 %) / High (100 %). Writes: Auto mode → Auto; percent 1-16 Quiet, 17-33 Low, 34-66 Medium, 67-100 High; FanMode Low/Medium/High → Low/Medium/High; FanMode Off turns the unit off.                              |

Apple Home has no fan Auto and locks the fan slider while the fan is on Auto (Matter shows Auto with no percentage). With `"fanAutoAsMedium": true`, a unit on Auto fan is shown as Medium at 50 % instead, so the slider keeps working; apps that show fan Auto then see Medium.

Apple Home also sends Cool when Auto is picked on a Room Air Conditioner (`airConditioner`); Auto works with `thermostat`.

The Homebridge extra switches (Economy, Powerful, Minimum heat, Energy saving fan, vertical airflow) are not exposed yet: the parameter codes are in `src/airstage/constants.ts`.

## Configuration

### LAN only (recommended)

```json
{
  "name": "matterbridge-fujitsu-airstage",
  "type": "DynamicPlatform",
  "enableLanControl": true,
  "lanDevices": [{ "displayName": "Living Room AC", "hostname": "192.168.1.50", "macAddress": "AA:BB:CC:DD:EE:FF" }],
  "lanTemperatureScale": "C",
  "lanPollingInterval": 30,
  "lanPollingIntervalUnits": "s",
  "enableCloudControl": false,
  "deviceType": "thermostat",
  "enableFan": true,
  "fanAutoAsMedium": false,
  "whiteList": [],
  "blackList": [],
  "debug": false,
  "unregisterOnShutdown": false
}
```

- `hostname`: the IP address (or host name) of the Wi-Fi adapter. Give it a fixed address with a DHCP reservation on your router.
- `macAddress`: the MAC address of the Wi-Fi adapter, with colons. The device ID sent to the adapter is this MAC without colons, in upper case (`AABBCCDDEEFF`).
- `displayName`: optional, defaults to `Airstage <MAC>`.

### Finding the MAC address and the IP address

1. If the unit is in Homebridge with homebridge-fujitsu-airstage: the Serial Number of its accessories (Apple Home → accessory → settings, or the Homebridge UI) is the Airstage device ID. The Homebridge plugin itself treats a LAN device and a cloud device as the same unit when the cloud device ID equals the MAC without colons, so a 12-character hex device ID gives you the MAC: put a colon after every two characters.
2. The MAC address is also printed on the label of the Wi-Fi adapter.
3. Find the IP address in your router's DHCP client list by that MAC, then reserve it.

### LAN with the cloud as a second mode

Add your Airstage account and `"enableCloudControl": true`. Units listed in `lanDevices` stay on the LAN; the cloud is only used for the other units of the account and when a LAN unit does not answer.

```json
{
  "enableCloudControl": true,
  "email": "you@example.com",
  "password": "your-airstage-password",
  "region": "eu",
  "country": "Bulgaria",
  "language": "en",
  "cloudPollingInterval": 60
}
```

`cloudPollingInterval` is in **seconds** here (minimum 30), while the Homebridge plugin used minutes. The Homebridge plugin warns that polling the cloud too often can get your IP blocked.

## Behaviour

- Controller changes are gathered for 0.5 s, then written one parameter at a time (power on, mode, temperature, fan speed, power off), as the Homebridge plugin does. After the writes, the state the unit reports is shown again, so a rejected write goes back to the real state.
- LAN units are read every `lanPollingInterval` (default 30 s). A unit that does not answer is marked unreachable (BridgedDeviceBasicInformation `reachable` false) and read again at the next poll; with the cloud configured, its state is read from the cloud instead, and writes go through the cloud.
- Cloud tokens are refreshed 5 minutes before they expire; a rejected token triggers a new sign-in.

## Install a local build in Matterbridge (Docker)

This package is not published to npm. Build it, pack it, and add the tarball to Matterbridge:

```sh
npm install
npm run build
npm pack            # matterbridge-fujitsu-airstage-0.1.0.tgz
```

Copy the `.tgz` into a folder the Matterbridge container can see (for example its mounted `~/Matterbridge`), then in the container: `npm install -g <path>/matterbridge-fujitsu-airstage-0.1.0.tgz --omit=dev` and `matterbridge -add matterbridge-fujitsu-airstage`, or add the folder from the Matterbridge frontend. Restart Matterbridge and configure the plugin in the frontend.

## Development

The project follows the Matterbridge plugin template: run everything through the package scripts.

```sh
npm run link        # node_modules/matterbridge -> the globally linked Matterbridge
npm run build
npm run typecheck
npm run lint
npm test
```

The tests mock the HTTP layer (a fake Airstage adapter and a fake Airstage cloud in `vitest/fakeAirstage.ts`); nothing talks to a real unit or to the real cloud.

## License

Apache-2.0, see [LICENSE](LICENSE). Airstage protocol code ported from homebridge-fujitsu-airstage, MIT, Copyright (c) 2024 Patrick Stankard, see [NOTICE](NOTICE).
