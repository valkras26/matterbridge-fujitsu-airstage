/**
 * @file vitest/module.test.ts
 * @description This file contains the tests for the Airstage platform with a LAN-only thermostat (no cloud credentials).
 * @author Valentin Krastev
 */

/**
 * WARNING!!!
 * The tests in this unit are supposed to run sequentially because they depend on the Matterbridge/Matter state.
 * Is not possible for timing reasons to create and destroy a Matter node each test to keep isolation.
 */

import type { PlatformMatterbridge } from 'matterbridge';
import { LogLevel } from 'matterbridge/logger';
import { BridgedDeviceBasicInformation, FanControl, Thermostat, ThermostatUserInterfaceConfiguration } from 'matterbridge/matter/clusters';
import {
  addMatterbridge,
  createServerNode,
  createTestEnvironment,
  destroyTestEnvironment,
  getMatterbridge,
  log,
  loggerLogSpy,
  setDebug,
  setupTest,
  startServerNode,
  stopServerNode,
} from 'matterbridge/test-utils/vitest';

import type { AirstageAccessory } from '../src/airstageAccessory.js';
import initializePlugin, { AirstagePlatform, type AirstagePlatformConfig } from '../src/module.js';
import { createFakeLan, type FakeLan, lanDeviceId, lanHost, lanMac, lanWritesOf, writeAsController } from './fakeAirstage.js';

const NAME = 'AirstagePlatformLan';
const MATTER_PORT = 6000;

const mockConfig: AirstagePlatformConfig = {
  name: 'matterbridge-fujitsu-airstage',
  type: 'DynamicPlatform',
  version: '0.1.0',
  enableLanControl: true,
  lanDevices: [{ displayName: 'Living Room', hostname: lanHost, macAddress: lanMac }],
  lanTemperatureScale: 'C',
  lanPollingInterval: 30,
  lanPollingIntervalUnits: 's',
  enableCloudControl: false,
  deviceType: 'thermostat',
  enableFan: true,
  whiteList: [],
  blackList: [],
  debug: false,
  unregisterOnShutdown: false,
};

await setupTest(NAME, false);

describe('Airstage platform over the LAN', () => {
  let instance: AirstagePlatform;
  let matterbridge: PlatformMatterbridge;
  let lan: FakeLan;

  /**
   * The accessory of the LAN device
   *
   * @returns {AirstageAccessory} The accessory.
   */
  const accessory = (): AirstageAccessory => {
    const entry = instance.accessories.get(lanDeviceId);
    if (entry === undefined) throw new Error('The accessory is missing');
    return entry.accessory;
  };

  beforeAll(async () => {
    await createTestEnvironment();
    await createServerNode(MATTER_PORT);
    await startServerNode();
    matterbridge = getMatterbridge('bridge');
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await setDebug(false);
  });

  afterAll(async () => {
    await stopServerNode();
    await destroyTestEnvironment();
    vi.restoreAllMocks();
  });

  it('should throw an error if matterbridge is not the required version', () => {
    expect(() => new AirstagePlatform({ ...matterbridge, matterbridgeVersion: '2.0.0' }, log, mockConfig)).toThrow(
      'This plugin requires Matterbridge version >= "3.11.7". Please update Matterbridge from 2.0.0 to the latest version in the frontend.',
    );
  });

  it('should not start without LAN devices nor cloud', async () => {
    const empty = new AirstagePlatform(matterbridge, log, { ...mockConfig, lanDevices: [{ hostname: '', macAddress: 'nope' }] });
    addMatterbridge(empty);
    await empty.onStart('Vitest');
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.ERROR, expect.stringContaining('Skipping the LAN device'));
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.ERROR, expect.stringContaining('add your units to lanDevices'));
    expect(empty.getDevices()).toHaveLength(0);
    const cloudOnly = new AirstagePlatform(matterbridge, log, { ...mockConfig, lanDevices: [], enableCloudControl: true });
    addMatterbridge(cloudOnly);
    await cloudOnly.onStart('Vitest');
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.ERROR, 'Cloud control is enabled but the Airstage email is not set: the cloud is not used');
  });

  it('should register a thermostat and a fan read over the LAN, with no cloud credentials', async () => {
    lan = createFakeLan();
    instance = initializePlugin(matterbridge, log, mockConfig);
    instance.fetchFunction = lan.fetch;
    instance.writeDelayMs = 0;
    addMatterbridge(instance);
    await instance.onStart('Vitest');
    expect(instance.cloudClient).toBeUndefined();
    expect(instance.getDevices()).toHaveLength(2);
    expect(lan.calls.map((call) => call.path)).toEqual(['/GetParam', '/GetParam']);
    const thermostat = instance.getDeviceById(`airstage-${lanDeviceId}`);
    const fan = instance.getDeviceById(`airstage-${lanDeviceId}-fan`);
    expect(thermostat?.deviceName).toBe('Living Room');
    expect(thermostat?.serialNumber).toBe(lanDeviceId);
    expect(fan?.deviceName).toBe('Living Room Fan');
    expect(thermostat?.hasClusterServer(FanControl)).toBe(false);
    expect(thermostat?.getAttribute(ThermostatUserInterfaceConfiguration, 'temperatureDisplayMode')).toBe(ThermostatUserInterfaceConfiguration.TemperatureDisplayMode.Celsius);
  });

  it('should show the state of the unit on configure', async () => {
    await instance.onConfigure();
    const thermostat = accessory().endpoint;
    expect(thermostat.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Heat);
    expect(thermostat.getAttribute(Thermostat, 'localTemperature')).toBe(2050);
    expect(thermostat.getAttribute(Thermostat, 'occupiedHeatingSetpoint')).toBe(2200);
    expect(thermostat.getAttribute(Thermostat, 'occupiedCoolingSetpoint')).toBe(2200);
    expect(thermostat.getAttribute(Thermostat, 'thermostatRunningMode')).toBe(Thermostat.ThermostatRunningMode.Heat);
    const fan = accessory().fanEndpoint;
    expect(fan?.getAttribute(FanControl, 'percentSetting')).toBe(50);
    expect(fan?.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Medium);
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.INFO, 'Polling the LAN devices every 30 s');
    expect(loggerLogSpy).not.toHaveBeenCalledWith(LogLevel.WARN, expect.stringContaining('could not update the Matter state'));
  });

  it('should write the system mode and the setpoint a controller sets', async () => {
    lan.calls.length = 0;
    const thermostat = accessory().endpoint;
    await writeAsController(thermostat, 'Thermostat', 'systemMode', Thermostat.SystemMode.Cool);
    await writeAsController(thermostat, 'Thermostat', 'occupiedCoolingSetpoint', 2450);
    await accessory().flush();
    expect(lanWritesOf(lan)).toEqual([
      { name: 'iu_op_mode', value: '1' },
      { name: 'iu_set_tmp', value: '245' },
    ]);
    expect(thermostat.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Cool);
    expect(thermostat.getAttribute(Thermostat, 'occupiedHeatingSetpoint')).toBe(2450);
    expect(thermostat.getAttribute(Thermostat, 'thermostatRunningMode')).toBe(Thermostat.ThermostatRunningMode.Cool);
  });

  it('should turn the unit off for system mode Off, and on again from the fan', async () => {
    lan.calls.length = 0;
    await writeAsController(accessory().endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Off);
    await accessory().flush();
    expect(lanWritesOf(lan)).toEqual([{ name: 'iu_onoff', value: '0' }]);
    expect(accessory().fanEndpoint?.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Off);

    lan.calls.length = 0;
    await writeAsController(accessory().fanEndpoint, 'FanControl', 'percentSetting', 100);
    await accessory().flush();
    expect(lanWritesOf(lan)).toEqual([
      { name: 'iu_onoff', value: '1' },
      { name: 'iu_fan_spd', value: '11' },
    ]);
    expect(accessory().endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Cool);
    expect(accessory().fanEndpoint?.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.High);
  });

  it('should ignore the changes the plugin makes itself', async () => {
    lan.calls.length = 0;
    await accessory().endpoint.setAttribute(Thermostat, 'systemMode', Thermostat.SystemMode.Heat);
    await accessory().flush();
    expect(lanWritesOf(lan)).toEqual([]);
  });

  it('should show the changes the poll reads, such as Auto from the remote', async () => {
    const adapter = lan.adapters.get(lanHost);
    if (adapter === undefined) throw new Error('The adapter is missing');
    Object.assign(adapter.parameters, { iu_op_mode: '0', iu_set_tmp: '210', iu_indoor_tmp: '7300', iu_fan_spd: '0' });
    lan.calls.length = 0;
    await instance.pollLan();
    expect(lan.calls).toHaveLength(1); // no model read on a poll
    const thermostat = accessory().endpoint;
    expect(thermostat.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Auto);
    expect(thermostat.getAttribute(Thermostat, 'occupiedHeatingSetpoint')).toBe(2100);
    expect(thermostat.getAttribute(Thermostat, 'occupiedCoolingSetpoint')).toBe(2100);
    expect(thermostat.getAttribute(Thermostat, 'localTemperature')).toBe(2300);
    // Auto: 23 °C indoor above 21 °C set runs as cool
    expect(thermostat.getAttribute(Thermostat, 'thermostatRunningMode')).toBe(Thermostat.ThermostatRunningMode.Cool);
    expect(accessory().fanEndpoint?.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Auto);
    expect(loggerLogSpy).not.toHaveBeenCalledWith(LogLevel.WARN, expect.stringContaining('could not update the Matter state'));
  });

  it('should neither write nor log anything when a poll reads the same state', async () => {
    loggerLogSpy.mockClear();
    await instance.pollLan();
    const lines = loggerLogSpy.mock.calls.filter(([, message]) => typeof message === 'string' && /(Set|Update) endpoint/.test(message));
    expect(lines).toEqual([]);
  });

  it('should mark the unit unreachable when the adapter does not answer, and reachable again when it does', async () => {
    const adapter = lan.adapters.get(lanHost);
    if (adapter === undefined) throw new Error('The adapter is missing');
    adapter.isDown = true;
    await instance.pollLan();
    expect(accessory().reachable).toBe(false);
    expect(accessory().endpoint.getAttribute(BridgedDeviceBasicInformation, 'reachable')).toBe(false);
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.WARN, expect.stringContaining('did not answer on the LAN at 192.168.30.50'));

    await writeAsController(accessory().endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2300);
    await accessory().flush();
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.ERROR, expect.stringContaining('could not set iu_set_tmp = 230'));
    // The Matter state goes back to what the unit last reported
    expect(accessory().endpoint.getAttribute(Thermostat, 'occupiedHeatingSetpoint')).toBe(2100);

    adapter.isDown = false;
    await instance.pollLan();
    expect(accessory().reachable).toBe(true);
    expect(accessory().endpoint.getAttribute(BridgedDeviceBasicInformation, 'reachable')).toBe(true);
  });

  it('should change logger level', async () => {
    await instance.onChangeLoggerLevel(LogLevel.DEBUG);
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.INFO, 'onChangeLoggerLevel called with: debug');
  });

  it('should shutdown', async () => {
    await instance.onShutdown('Vitest');
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.INFO, 'Shutting down platform matterbridge-fujitsu-airstage with reason: Vitest...');
    mockConfig.unregisterOnShutdown = true;
    await instance.onShutdown();
    expect(instance.getDevices()).toHaveLength(0);
    mockConfig.unregisterOnShutdown = false;
  });
});
