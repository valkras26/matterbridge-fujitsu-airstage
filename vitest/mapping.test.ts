/**
 * @file vitest/mapping.test.ts
 * @description This file contains the tests for the decoding of the Airstage state and its mapping to and from Matter.
 * @author Valentin Krastev
 */

import { FanControl, Thermostat } from 'matterbridge/matter/clusters';

import { decodeIndoorTemperature, decodeState, encodeSetTemperature, parseParameterList } from '../src/airstage/state.js';
import { changesToWrites, percentToFanSpeed, pickSetTemperature, stateToFan, stateToThermostat, toMatterSetpoint } from '../src/mapping.js';
import { fixtureParameters } from './fakeAirstage.js';

describe('Airstage state decoding', () => {
  test('should decode the fixture: on, Heat, 22 °C set, 20.5 °C indoor, Medium fan', () => {
    expect(decodeState(fixtureParameters())).toEqual({ isOn: true, operationMode: 'HEAT', setTemperature: 22, indoorTemperature: 20.5, fanSpeed: 'MEDIUM' });
  });

  test('should leave unknown values undefined and a missing indoor temperature null', () => {
    expect(
      decodeState(
        parseParameterList([
          { name: 'iu_onoff', value: '7' },
          { name: 'iu_indoor_tmp', value: '65535' },
        ]),
      ),
    ).toEqual({
      isOn: undefined,
      operationMode: undefined,
      setTemperature: undefined,
      indoorTemperature: null,
      fanSpeed: undefined,
    });
    expect(decodeIndoorTemperature('abc')).toBeNull();
    expect(parseParameterList('nope')).toEqual({});
  });

  test('should encode a set temperature to the closest valid step', () => {
    expect(encodeSetTemperature(22.5)).toBe('225');
    expect(encodeSetTemperature(22.3)).toBe('225');
    expect(encodeSetTemperature(35)).toBe('300');
    expect(encodeSetTemperature(12)).toBe('100');
  });
});

describe('state to Matter', () => {
  test('should map each operation mode of a unit that is on', () => {
    const base = decodeState(fixtureParameters());
    expect(stateToThermostat({ ...base, operationMode: 'HEAT' })).toMatchObject({
      systemMode: Thermostat.SystemMode.Heat,
      thermostatRunningMode: Thermostat.ThermostatRunningMode.Heat,
      localTemperature: 2050,
      setpoint: 2200,
    });
    expect(stateToThermostat({ ...base, operationMode: 'COOL' }).systemMode).toBe(Thermostat.SystemMode.Cool);
    expect(stateToThermostat({ ...base, operationMode: 'DRY' })).toMatchObject({
      systemMode: Thermostat.SystemMode.Dry,
      thermostatRunningMode: Thermostat.ThermostatRunningMode.Cool,
    });
    expect(stateToThermostat({ ...base, operationMode: 'FAN' })).toMatchObject({
      systemMode: Thermostat.SystemMode.FanOnly,
      thermostatRunningMode: Thermostat.ThermostatRunningMode.Off,
      thermostatRunningState: { heat: false, cool: false, fan: true, heatStage2: false, coolStage2: false, fanStage2: false, fanStage3: false },
    });
    // Auto: indoor 20.5 below set 22 runs as heat, above as cool
    expect(stateToThermostat({ ...base, operationMode: 'AUTO' })).toMatchObject({
      systemMode: Thermostat.SystemMode.Auto,
      thermostatRunningMode: Thermostat.ThermostatRunningMode.Heat,
    });
    expect(stateToThermostat({ ...base, operationMode: 'AUTO', indoorTemperature: 25 }).thermostatRunningMode).toBe(Thermostat.ThermostatRunningMode.Cool);
    expect(stateToThermostat({ ...base, operationMode: 'AUTO', indoorTemperature: 22 }).thermostatRunningMode).toBe(Thermostat.ThermostatRunningMode.Off);
  });

  test('should map a unit that is off to Off and leave an unknown power alone', () => {
    const base = decodeState(fixtureParameters());
    expect(stateToThermostat({ ...base, isOn: false })).toMatchObject({ systemMode: Thermostat.SystemMode.Off, thermostatRunningMode: Thermostat.ThermostatRunningMode.Off });
    expect(stateToThermostat({ ...base, isOn: undefined }).systemMode).toBeUndefined();
    expect(stateToThermostat({ ...base, indoorTemperature: null }).localTemperature).toBeNull();
  });

  test('should clamp the setpoint to 16-30 °C', () => {
    expect(toMatterSetpoint(10)).toBe(1600);
    expect(toMatterSetpoint(31)).toBe(3000);
    expect(toMatterSetpoint(22.5)).toBe(2250);
  });

  test('should map the fan speed to FanControl', () => {
    const base = decodeState(fixtureParameters());
    expect(stateToFan({ ...base, isOn: false })).toEqual({ fanMode: FanControl.FanMode.Off, percentSetting: 0, percentCurrent: 0 });
    expect(stateToFan({ ...base, fanSpeed: 'AUTO' })).toEqual({ fanMode: FanControl.FanMode.Auto, percentSetting: null, percentCurrent: 0 });
    expect(stateToFan({ ...base, fanSpeed: 'AUTO' }, true)).toEqual({ fanMode: FanControl.FanMode.Medium, percentSetting: 50, percentCurrent: 50 });
    expect(stateToFan({ ...base, fanSpeed: 'HIGH' }, true)?.percentSetting).toBe(100);
    expect(stateToFan({ ...base, fanSpeed: 'QUIET' })).toEqual({ fanMode: FanControl.FanMode.Low, percentSetting: 10, percentCurrent: 10 });
    expect(stateToFan({ ...base, fanSpeed: 'LOW' })?.fanMode).toBe(FanControl.FanMode.Low);
    expect(stateToFan({ ...base, fanSpeed: 'MEDIUM' })?.fanMode).toBe(FanControl.FanMode.Medium);
    expect(stateToFan({ ...base, fanSpeed: 'HIGH' })).toEqual({ fanMode: FanControl.FanMode.High, percentSetting: 100, percentCurrent: 100 });
    expect(stateToFan({ ...base, fanSpeed: undefined })).toBeUndefined();
  });

  test('should map percentages back to the same fan speed', () => {
    expect([10, 16, 17, 25, 33, 34, 50, 66, 67, 84, 100].map((percent) => percentToFanSpeed(percent))).toEqual([
      'QUIET',
      'QUIET',
      'LOW',
      'LOW',
      'LOW',
      'MEDIUM',
      'MEDIUM',
      'MEDIUM',
      'HIGH',
      'HIGH',
      'HIGH',
    ]);
  });
});

describe('Matter changes to cloud writes', () => {
  const state = decodeState(fixtureParameters()); // on, HEAT, 22 °C, MEDIUM
  const off = { ...state, isOn: false };

  test('should turn the unit off for system mode Off, and on before the mode otherwise', () => {
    expect(changesToWrites({ systemMode: Thermostat.SystemMode.Off }, state)).toEqual([{ name: 'iu_onoff', value: '0' }]);
    expect(changesToWrites({ systemMode: Thermostat.SystemMode.Cool }, off)).toEqual([
      { name: 'iu_onoff', value: '1' },
      { name: 'iu_op_mode', value: '1' },
    ]);
    expect(changesToWrites({ systemMode: Thermostat.SystemMode.Auto }, state)).toEqual([{ name: 'iu_op_mode', value: '0' }]);
    expect(changesToWrites({ systemMode: Thermostat.SystemMode.Dry }, state)).toEqual([{ name: 'iu_op_mode', value: '2' }]);
    expect(changesToWrites({ systemMode: Thermostat.SystemMode.FanOnly }, state)).toEqual([{ name: 'iu_op_mode', value: '3' }]);
    expect(changesToWrites({ systemMode: Thermostat.SystemMode.Heat }, state)).toEqual([]);
  });

  test('should write the set temperature from the setpoint that changed', () => {
    expect(changesToWrites({ heatingSetpoint: 2350 }, state)).toEqual([{ name: 'iu_set_tmp', value: '235' }]);
    expect(changesToWrites({ coolingSetpoint: 2410 }, state)).toEqual([{ name: 'iu_set_tmp', value: '240' }]);
    expect(changesToWrites({ heatingSetpoint: 2200 }, state)).toEqual([]);
  });

  test('should pick the setpoint of the mode when both changed, else the midpoint', () => {
    const both = { heatingSetpoint: 2000, coolingSetpoint: 2400 };
    expect(pickSetTemperature(both, 'HEAT')).toBe(20);
    expect(pickSetTemperature(both, 'COOL')).toBe(24);
    expect(pickSetTemperature(both, 'DRY')).toBe(24);
    expect(pickSetTemperature(both, 'AUTO')).toBe(22);
    expect(pickSetTemperature({}, 'AUTO')).toBeUndefined();
  });

  test('should map OnOff of the air conditioner', () => {
    expect(changesToWrites({ onOff: false }, state)).toEqual([{ name: 'iu_onoff', value: '0' }]);
    expect(changesToWrites({ onOff: true }, off)).toEqual([{ name: 'iu_onoff', value: '1' }]);
    // The system mode wins over OnOff
    expect(changesToWrites({ onOff: false, systemMode: Thermostat.SystemMode.Cool }, state)).toEqual([{ name: 'iu_op_mode', value: '1' }]);
  });

  test('should map the fan changes', () => {
    expect(changesToWrites({ fanMode: FanControl.FanMode.Auto, percentSetting: null }, state)).toEqual([{ name: 'iu_fan_spd', value: '0' }]);
    expect(changesToWrites({ percentSetting: 10 }, state)).toEqual([{ name: 'iu_fan_spd', value: '2' }]);
    expect(changesToWrites({ fanMode: FanControl.FanMode.Low, percentSetting: 17 }, state)).toEqual([{ name: 'iu_fan_spd', value: '5' }]);
    expect(changesToWrites({ fanMode: FanControl.FanMode.High }, state)).toEqual([{ name: 'iu_fan_spd', value: '11' }]);
    expect(changesToWrites({ fanMode: FanControl.FanMode.Medium }, state)).toEqual([]);
    expect(changesToWrites({ fanMode: FanControl.FanMode.Off, percentSetting: 0 }, state)).toEqual([{ name: 'iu_onoff', value: '0' }]);
    // A fan speed on a unit that is off turns it on first
    expect(changesToWrites({ percentSetting: 100 }, off)).toEqual([
      { name: 'iu_onoff', value: '1' },
      { name: 'iu_fan_spd', value: '11' },
    ]);
  });
});
