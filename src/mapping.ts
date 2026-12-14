/**
 * @file src/mapping.ts
 * @description Maps the state of an Airstage indoor unit to Matter attributes, and Matter changes to Airstage parameter writes.
 * @author Valentin Krastev
 * @created 2026-12-12
 * @version 0.1.0
 * @license Apache-2.0
 *
 * Copyright 2026 Valentin Krastev.
 *
 * Parts of the mode mapping follow homebridge-fujitsu-airstage (https://github.com/PatrickStankard/homebridge-fujitsu-airstage),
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

import { FanControl, Thermostat } from 'matterbridge/matter/clusters';

import { airstageParameters, type FanSpeed, fanSpeedValues, type OperationMode, operationModeValues, powerValues, setpointLimits } from './airstage/constants.js';
import { type AirstageState, encodeSetTemperature } from './airstage/state.js';

/** One parameter to write to the cloud. */
export interface ParameterWrite {
  /** The parameter name, such as `iu_onoff`. */
  name: string;
  /** The raw value, such as "1". */
  value: string;
}

/** The Thermostat attributes derived from the state of a unit. Undefined fields are left as they are. */
export interface ThermostatValues {
  systemMode?: Thermostat.SystemMode;
  /** °C * 100, or null when the unit reports no indoor temperature. */
  localTemperature: number | null;
  /** °C * 100, the set temperature clamped to the setpoint limits; used for both setpoints. */
  setpoint?: number;
  thermostatRunningMode?: Thermostat.ThermostatRunningMode;
  thermostatRunningState?: { heat: boolean; cool: boolean; fan: boolean; heatStage2: boolean; coolStage2: boolean; fanStage2: boolean; fanStage3: boolean };
}

/** The FanControl attributes derived from the state of a unit. */
export interface FanValues {
  fanMode: FanControl.FanMode;
  /** 0 to 100, null in Auto. */
  percentSetting: number | null;
  percentCurrent: number;
}

/** The changes a controller made, gathered before they are written to the cloud. */
export interface PendingChanges {
  systemMode?: Thermostat.SystemMode;
  /** °C * 100. */
  heatingSetpoint?: number;
  /** °C * 100. */
  coolingSetpoint?: number;
  onOff?: boolean;
  fanMode?: FanControl.FanMode;
  percentSetting?: number | null;
}

/** The Matter system mode of each operation mode of a unit that is on. */
const systemModeByOperationMode: Readonly<Record<OperationMode, Thermostat.SystemMode>> = {
  AUTO: Thermostat.SystemMode.Auto,
  COOL: Thermostat.SystemMode.Cool,
  DRY: Thermostat.SystemMode.Dry,
  FAN: Thermostat.SystemMode.FanOnly,
  HEAT: Thermostat.SystemMode.Heat,
};

/**
 * The fan percentage shown for each fan speed.
 *
 * Chosen so that each speed falls into the FanMode range Matter derives from it (Low 1-33, Medium 34-66, High 67-100)
 * and the midpoints Matter picks for a FanMode write (17, 50, 84) map back to Low, Medium and High.
 */
const percentByFanSpeed: Readonly<Record<Exclude<FanSpeed, 'AUTO'>, number>> = {
  QUIET: 10,
  LOW: 25,
  MEDIUM: 50,
  HIGH: 100,
};

/**
 * Turn a temperature in °C into the Matter unit (°C * 100), clamped to the setpoint limits
 *
 * @param {number} celsius The temperature in °C.
 * @returns {number} °C * 100 between the limits (16 °C and 30 °C).
 */
export function toMatterSetpoint(celsius: number): number {
  return Math.round(Math.min(setpointLimits.max, Math.max(setpointLimits.min, celsius)) * 100);
}

/**
 * Build the ThermostatRunningState bitmap with every field the cluster stores, so it compares equal to the stored value when nothing changed
 *
 * @param {boolean} heat Whether the unit heats.
 * @param {boolean} cool Whether the unit cools.
 * @param {boolean} fan Whether the fan runs.
 * @returns {NonNullable<ThermostatValues['thermostatRunningState']>} The running state, with the stage 2 and 3 fields false.
 */
function runningState(heat: boolean, cool: boolean, fan: boolean): NonNullable<ThermostatValues['thermostatRunningState']> {
  return { heat, cool, fan, heatStage2: false, coolStage2: false, fanStage2: false, fanStage3: false };
}

/**
 * Derive the Thermostat attributes from the state of a unit
 *
 * Off when the unit is off; otherwise the operation mode (Auto, Cool, Heat, Dry, FanOnly). The running mode follows
 * the original plugin: Dry runs as Cool, Fan as Off, and Auto as Cool or Heat by the sign of indoor minus set temperature.
 *
 * @param {AirstageState} state The state of the unit.
 * @returns {ThermostatValues} The attributes; the ones the state does not tell are undefined.
 */
export function stateToThermostat(state: AirstageState): ThermostatValues {
  const values: ThermostatValues = {
    localTemperature: state.indoorTemperature === null ? null : Math.round(state.indoorTemperature * 100),
    ...(state.setTemperature === undefined ? {} : { setpoint: toMatterSetpoint(state.setTemperature) }),
  };
  if (state.isOn === false) {
    values.systemMode = Thermostat.SystemMode.Off;
    values.thermostatRunningMode = Thermostat.ThermostatRunningMode.Off;
    values.thermostatRunningState = runningState(false, false, false);
    return values;
  }
  if (state.isOn !== true || state.operationMode === undefined) return values;
  values.systemMode = systemModeByOperationMode[state.operationMode];
  let running = Thermostat.ThermostatRunningMode.Off;
  if (state.operationMode === 'COOL' || state.operationMode === 'DRY') running = Thermostat.ThermostatRunningMode.Cool;
  else if (state.operationMode === 'HEAT') running = Thermostat.ThermostatRunningMode.Heat;
  else if (state.operationMode === 'AUTO' && state.indoorTemperature !== null && state.setTemperature !== undefined) {
    const delta = state.indoorTemperature - state.setTemperature;
    if (delta > 0) running = Thermostat.ThermostatRunningMode.Cool;
    else if (delta < 0) running = Thermostat.ThermostatRunningMode.Heat;
  }
  values.thermostatRunningMode = running;
  values.thermostatRunningState = runningState(running === Thermostat.ThermostatRunningMode.Heat, running === Thermostat.ThermostatRunningMode.Cool, true);
  return values;
}

/**
 * Derive the FanControl attributes from the state of a unit
 *
 * Edge case: Matter shows the Auto speed with a null PercentSetting, and Apple Home then locks the fan slider. With
 * `autoAsMedium` the Auto speed is shown as Medium at 50 % instead, so the slider stays usable.
 *
 * @param {AirstageState} state The state of the unit.
 * @param {boolean} [autoAsMedium] Show the Auto speed as Medium at 50 % (option fanAutoAsMedium).
 * @returns {FanValues | undefined} Off when the unit is off, Auto for the Auto speed, else the percentage of the speed; undefined when unknown.
 */
export function stateToFan(state: AirstageState, autoAsMedium = false): FanValues | undefined {
  if (state.isOn === false) return { fanMode: FanControl.FanMode.Off, percentSetting: 0, percentCurrent: 0 };
  if (state.isOn !== true || state.fanSpeed === undefined) return undefined;
  if (state.fanSpeed === 'AUTO') {
    if (autoAsMedium) return { fanMode: FanControl.FanMode.Medium, percentSetting: percentByFanSpeed.MEDIUM, percentCurrent: percentByFanSpeed.MEDIUM };
    return { fanMode: FanControl.FanMode.Auto, percentSetting: null, percentCurrent: 0 };
  }
  const percent = percentByFanSpeed[state.fanSpeed];
  const fanMode = percent <= 33 ? FanControl.FanMode.Low : percent <= 66 ? FanControl.FanMode.Medium : FanControl.FanMode.High;
  return { fanMode, percentSetting: percent, percentCurrent: percent };
}

/**
 * Map a fan percentage to a fan speed
 *
 * Edge cases:
 *  - 1-16 Quiet, 17-33 Low, 34-66 Medium, 67-100 High (values outside are clamped).
 *
 * @param {number} percent The percentage, 1 to 100.
 * @returns {FanSpeed} The fan speed (never AUTO).
 */
export function percentToFanSpeed(percent: number): FanSpeed {
  if (percent <= 16) return 'QUIET';
  if (percent <= 33) return 'LOW';
  if (percent <= 66) return 'MEDIUM';
  return 'HIGH';
}

/**
 * Map a Matter system mode to an operation mode
 *
 * @param {Thermostat.SystemMode} systemMode The system mode.
 * @returns {OperationMode | undefined} The operation mode, or undefined for Off and for the modes a unit has no match for (Sleep).
 */
export function systemModeToOperationMode(systemMode: Thermostat.SystemMode): OperationMode | undefined {
  switch (systemMode) {
    case Thermostat.SystemMode.Auto:
      return 'AUTO';
    case Thermostat.SystemMode.Cool:
    case Thermostat.SystemMode.Precooling:
      return 'COOL';
    case Thermostat.SystemMode.Heat:
    case Thermostat.SystemMode.EmergencyHeat:
      return 'HEAT';
    case Thermostat.SystemMode.Dry:
      return 'DRY';
    case Thermostat.SystemMode.FanOnly:
      return 'FAN';
    default:
      return undefined;
  }
}

/**
 * Pick the temperature to set from the setpoints a controller changed
 *
 * The unit has a single set temperature, so:
 *  - one setpoint changed: that one;
 *  - both changed: the heating one in Heat, the cooling one in Cool and Dry, otherwise their midpoint.
 *
 * @param {PendingChanges} changes The gathered changes (setpoints in °C * 100).
 * @param {OperationMode | undefined} operationMode The operation mode the unit will be in.
 * @returns {number | undefined} The temperature in °C, or undefined when no setpoint changed.
 */
export function pickSetTemperature(changes: PendingChanges, operationMode: OperationMode | undefined): number | undefined {
  const { heatingSetpoint: heat, coolingSetpoint: cool } = changes;
  if (heat === undefined && cool === undefined) return undefined;
  if (heat !== undefined && cool !== undefined) {
    if (operationMode === 'HEAT') return heat / 100;
    if (operationMode === 'COOL' || operationMode === 'DRY') return cool / 100;
    return (heat + cool) / 200;
  }
  return (heat ?? cool ?? 0) / 100;
}

/**
 * Turn the changes a controller made into the parameter writes, in the order the original plugin uses
 *
 * Order: power on, operation mode, set temperature, fan speed, power off.
 *
 * Edge cases:
 *  - Power: the system mode wins over OnOff, which wins over the fan mode (Off turns the unit off, any other value on).
 *  - A value equal to the current state of the unit is not written.
 *  - A fan change with FanMode Auto writes the Auto speed; otherwise the speed follows PercentSetting when it changed, else FanMode.
 *
 * @param {PendingChanges} changes The gathered changes.
 * @param {AirstageState} state The current state of the unit.
 * @returns {ParameterWrite[]} The writes, possibly none.
 */
export function changesToWrites(changes: PendingChanges, state: AirstageState): ParameterWrite[] {
  const fanPower = changes.fanMode === undefined && changes.percentSetting === undefined ? undefined : changes.fanMode !== FanControl.FanMode.Off && changes.percentSetting !== 0;
  const systemPower = changes.systemMode === undefined ? undefined : changes.systemMode !== Thermostat.SystemMode.Off;
  const power = systemPower ?? changes.onOff ?? fanPower;
  const writes: ParameterWrite[] = [];
  if (power === true && state.isOn !== true) writes.push({ name: airstageParameters.onOff, value: powerValues.on });

  const operationMode = changes.systemMode === undefined ? undefined : systemModeToOperationMode(changes.systemMode);
  if (operationMode !== undefined && operationMode !== state.operationMode) writes.push({ name: airstageParameters.operationMode, value: operationModeValues[operationMode] });

  const temperature = pickSetTemperature(changes, operationMode ?? state.operationMode);
  if (temperature !== undefined) {
    const value = encodeSetTemperature(temperature);
    if (state.setTemperature === undefined || value !== encodeSetTemperature(state.setTemperature)) writes.push({ name: airstageParameters.setTemperature, value });
  }

  if (fanPower === true) {
    const speed = fanSpeedForChanges(changes);
    if (speed !== undefined && speed !== state.fanSpeed) writes.push({ name: airstageParameters.fanSpeed, value: fanSpeedValues[speed] });
  }

  if (power === false && state.isOn !== false) writes.push({ name: airstageParameters.onOff, value: powerValues.off });
  return writes;
}

/**
 * Pick the fan speed from the fan changes a controller made
 *
 * @param {PendingChanges} changes The gathered changes.
 * @returns {FanSpeed | undefined} The fan speed, or undefined when none can be derived.
 */
function fanSpeedForChanges(changes: PendingChanges): FanSpeed | undefined {
  // FanMode On and Smart never reach here: the FanControl server turns them into High and Auto.
  if (changes.fanMode === FanControl.FanMode.Auto) return 'AUTO';
  if (typeof changes.percentSetting === 'number' && changes.percentSetting > 0) return percentToFanSpeed(changes.percentSetting);
  switch (changes.fanMode) {
    case FanControl.FanMode.Low:
      return 'LOW';
    case FanControl.FanMode.Medium:
      return 'MEDIUM';
    case FanControl.FanMode.High:
      return 'HIGH';
    default:
      return undefined;
  }
}
