/**
 * @file src/airstage/state.ts
 * @description Decodes the parameters of an Airstage indoor unit, ported from homebridge-fujitsu-airstage 4.0.0.
 * @author Valentin Krastev
 * @created 2026-12-12
 * @version 0.1.0
 * @license Apache-2.0
 *
 * Copyright 2026 Valentin Krastev.
 *
 * Portions ported from homebridge-fujitsu-airstage (https://github.com/PatrickStankard/homebridge-fujitsu-airstage),
 * Copyright (c) 2024 Patrick Stankard, released under the MIT License. See NOTICE.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {
  airstageParameters,
  type FanSpeed,
  fanSpeedValues,
  type OperationMode,
  operationModeValues,
  parameterNotAvailable,
  powerValues,
  validCelsiusSetpoints,
} from './constants.js';

/** The parameters of a device, by name. A parameter the device reports as not available (65535) is null. */
export type AirstageParameters = Record<string, string | null>;

/** A device as the cloud lists it. */
export interface AirstageDevice {
  /** The device ID (the MAC address of the Wi-Fi adapter). */
  deviceId: string;
  /** The name given to the device in the Airstage app. */
  deviceName: string;
  /** The connection status the cloud reports, when it reports one. */
  connectionStatus?: string;
  /** The parameters of the device. */
  parameters: AirstageParameters;
}

/** The decoded state of an indoor unit. */
export interface AirstageState {
  /** Whether the unit is on, or undefined when unknown. */
  isOn?: boolean;
  /** The operation mode, or undefined when unknown. */
  operationMode?: OperationMode;
  /** The set temperature in °C, or undefined when unknown. */
  setTemperature?: number;
  /** The indoor temperature in °C, or null when the unit does not report one. */
  indoorTemperature: number | null;
  /** The fan speed, or undefined when unknown. */
  fanSpeed?: FanSpeed;
}

/**
 * Tell whether a value is a plain object
 *
 * @param {unknown} value The value.
 * @returns {boolean} True for a non-null object that is not an array.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Turn the raw parameter list of the API into a map by name
 *
 * Edge cases:
 *  - An entry without a string name is skipped.
 *  - The value 65535 (not available) and a non-string value become null, as in the original plugin.
 *
 * @param {unknown} parameters The `parameters` array of a device or a request, each `{ name, value }`.
 * @returns {AirstageParameters} The parameters by name (empty when the input is not an array).
 */
export function parseParameterList(parameters: unknown): AirstageParameters {
  const result: AirstageParameters = {};
  if (!Array.isArray(parameters)) return result;
  for (const entry of parameters as unknown[]) {
    if (!isRecord(entry)) continue;
    const { name, value } = entry;
    if (typeof name !== 'string' || name === '') continue;
    result[name] = typeof value === 'string' && value !== parameterNotAvailable ? value : null;
  }
  return result;
}

/**
 * Look up the key of a table by its value
 *
 * @param {Readonly<Record<K, string>>} table The table.
 * @param {string | null | undefined} value The value to look up.
 * @returns {K | undefined} The key, or undefined when no key has that value.
 */
function keyOf<K extends string>(table: Readonly<Record<K, string>>, value: string | null | undefined): K | undefined {
  if (value === null || value === undefined) return undefined;
  for (const key in table) if (table[key] === value) return key;
  return undefined;
}

/**
 * Decode the set temperature: the API reports °C * 10 (`_intValueToTemperature`)
 *
 * @param {string | null | undefined} value The raw value, such as "220".
 * @returns {number | undefined} The temperature in °C, or undefined when missing or not a number.
 */
export function decodeSetTemperature(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const raw = Number(value);
  return Number.isFinite(raw) ? raw / 10 : undefined;
}

/**
 * Decode the indoor temperature: the API reports (°C * 100) + 5000 (`_indoorIntValueToTemperature`)
 *
 * @param {string | null | undefined} value The raw value, such as "7250".
 * @returns {number | null} The temperature in °C, or null when missing or not a number.
 */
export function decodeIndoorTemperature(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const raw = Number(value);
  return Number.isFinite(raw) ? (raw - 5000) / 100 : null;
}

/**
 * Encode a set temperature the way the original plugin does: the closest valid °C value, times 10
 *
 * Edge cases:
 *  - A value between valid steps is rounded to the closest one (10, or 16 to 30 in 0.5 steps).
 *
 * @param {number} celsius The temperature in °C.
 * @returns {string} The raw value, such as "225".
 */
export function encodeSetTemperature(celsius: number): string {
  let closest = validCelsiusSetpoints[0];
  for (const candidate of validCelsiusSetpoints) if (Math.abs(candidate - celsius) < Math.abs(closest - celsius)) closest = candidate;
  return String(Math.round(closest * 10));
}

/**
 * Decode the state of an indoor unit from its parameters
 *
 * @param {AirstageParameters} parameters The parameters by name.
 * @returns {AirstageState} The decoded state; unknown values are left undefined.
 */
export function decodeState(parameters: AirstageParameters): AirstageState {
  const power = parameters[airstageParameters.onOff];
  return {
    isOn: power === powerValues.on ? true : power === powerValues.off ? false : undefined,
    operationMode: keyOf(operationModeValues, parameters[airstageParameters.operationMode]),
    setTemperature: decodeSetTemperature(parameters[airstageParameters.setTemperature]),
    indoorTemperature: decodeIndoorTemperature(parameters[airstageParameters.indoorTemperature]),
    fanSpeed: keyOf(fanSpeedValues, parameters[airstageParameters.fanSpeed]),
  };
}
