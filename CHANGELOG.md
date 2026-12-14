# matterbridge-fujitsu-airstage changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.4] - 2026-12-14

### Changed

- The author is now valkras26 in package.json, NOTICE and the file headers.

## [0.1.3] - 2026-12-14

### Fixed

- Every poll (every 30 s by default) wrote and logged all the Matter attributes at info level, even when nothing had changed: about 20 log lines a minute per unit. A poll now writes and logs only the attributes that changed, and the running state carries every field the Thermostat cluster stores, so an unchanged state compares equal.

### Changed

- The log name, which Matterbridge takes from the package description, is now the short "Matterbridge Fujitsu Airstage".

## [0.1.2] - 2026-12-13

### Removed

- The unused `node-ansi-logger` and `node-persist-manager` dependencies inherited from the plugin template: the plugin now has no runtime dependencies (it only uses Matterbridge and Node.js built-in modules).

## [0.1.1] - 2026-12-13

### Changed

- Releases are published to npm from GitHub Actions with npm trusted publishing (provenance). No code changes.

## [0.1.0] - 2026-12-13

### Added

- First version, built from the Matterbridge plugin template 3.0.0 for Matterbridge 3.11.7.
- LAN control of the Airstage Wi-Fi adapter (`/GetParam`, `/SetParam`), ported from homebridge-fujitsu-airstage 4.0.0: no Airstage account needed.
- Optional Airstage cloud control (apiv1 sign-in, token refresh, device list, set_parameters_request), ported from homebridge-fujitsu-airstage 4.0.0, for units without a LAN address and as a fallback when a LAN unit does not answer.
- One Matter endpoint per unit: Thermostat (default, plus a separate Fan device for the fan speed) or Room Air Conditioner (OnOff, Thermostat and FanControl on one endpoint).
- System modes Off, Heat, Cool, Auto, Dry and Fan only; one set temperature shown on both setpoints; indoor temperature; fan speed Auto, Quiet, Low, Medium and High.
- Polling of the LAN and of the cloud, with the unit marked unreachable when it does not answer.
- Option `fanAutoAsMedium`: show the Auto fan speed as Medium, because Apple Home locks the fan slider while the fan is on Auto.

### Fixed

- LAN requests are sent to the adapter in one write: the adapter rejects a request whose body arrives in a separate write.
