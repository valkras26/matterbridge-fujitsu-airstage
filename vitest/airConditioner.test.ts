/**
 * @file vitest/airConditioner.test.ts
 * @description This file contains the tests for the Room Air Conditioner device type, with the cloud as a second mode and as a fallback for the LAN.
 * @author Valentin Krastev
 */

/**
 * WARNING!!!
 * The tests in this unit are supposed to run sequentially because they depend on the Matterbridge/Matter state.
 */

import type { PlatformMatterbridge } from 'matterbridge';
import { LogLevel } from 'matterbridge/logger';
import { FanControl, OnOff, Thermostat, ThermostatUserInterfaceConfiguration } from 'matterbridge/matter/clusters';
import {
  addMatterbridge,
  createServerNode,
  createTestEnvironment,
  destroyTestEnvironment,
  getMatterbridge,
  log,
  loggerLogSpy,
  setupTest,
  startServerNode,
  stopServerNode,
} from 'matterbridge/test-utils/vitest';

import type { FetchFunction } from '../src/airstage/cloudClient.js';
import type { AirstageAccessory } from '../src/airstageAccessory.js';
import { AirstagePlatform, type AirstagePlatformConfig } from '../src/module.js';
import {
  createFakeCloud,
  createFakeLan,
  deviceId as cloudDeviceId,
  type FakeCloud,
  type FakeLan,
  fixtureParameters,
  lanDeviceId,
  lanHost,
  lanMac,
  lanWritesOf,
  writeAsController,
  writesOf,
} from './fakeAirstage.js';

const NAME = 'AirstagePlatformAirConditioner';
const MATTER_PORT = 6001;

const config: AirstagePlatformConfig = {
  name: 'matterbridge-fujitsu-airstage',
  type: 'DynamicPlatform',
  version: '0.1.0',
  enableLanControl: true,
  lanDevices: [{ displayName: 'Bedroom', hostname: lanHost, macAddress: lanMac }],
  lanTemperatureScale: 'F',
  enableCloudControl: true,
  email: 'user@example.com',
  password: 'secret',
  region: 'eu',
  country: 'Bulgaria',
  language: 'en',
  cloudPollingInterval: 60,
  deviceType: 'airConditioner',
  enableFan: true,
  whiteList: [],
  blackList: [],
  debug: false,
  unregisterOnShutdown: true,
};

await setupTest(NAME, false);

describe('Airstage platform as a Room Air Conditioner, LAN first and cloud second', () => {
  let instance: AirstagePlatform;
  let matterbridge: PlatformMatterbridge;
  let lan: FakeLan;
  let cloud: FakeCloud;

  /**
   * The accessory of a device
   *
   * @param {string} id The device ID.
   * @returns {AirstageAccessory} The accessory.
   */
  const accessoryOf = (id: string): AirstageAccessory => {
    const entry = instance.accessories.get(id);
    if (entry === undefined) throw new Error(`The accessory ${id} is missing`);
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

  afterAll(async () => {
    await stopServerNode();
    await destroyTestEnvironment();
    vi.restoreAllMocks();
  });

  it('should register the LAN device from the LAN and the other device from the cloud', async () => {
    lan = createFakeLan();
    cloud = createFakeCloud();
    // The cloud lists the LAN unit too, under the same device ID
    cloud.devices.set(lanDeviceId, { deviceName: 'Bedroom (cloud)', parameters: fixtureParameters() });
    const fetchBoth: FetchFunction = async (url, init) => (url.startsWith('http://') ? lan.fetch(url, init) : cloud.fetch(url, init));
    instance = new AirstagePlatform(matterbridge, log, config);
    instance.fetchFunction = fetchBoth;
    instance.writeDelayMs = 0;
    instance.requestPollDelayMs = 0;
    addMatterbridge(instance);
    await instance.onStart('Vitest');
    expect(instance.getDevices()).toHaveLength(2);
    expect(instance.accessories.get(lanDeviceId)?.hostname).toBe(lanHost);
    expect(instance.accessories.get(cloudDeviceId)?.hostname).toBeUndefined();
    expect(accessoryOf(lanDeviceId).name).toBe('Bedroom');
    expect(accessoryOf(cloudDeviceId).name).toBe('Living Room');
    const endpoint = accessoryOf(lanDeviceId).endpoint;
    expect(accessoryOf(lanDeviceId).fanEndpoint).toBeUndefined();
    expect(endpoint.hasClusterServer(OnOff)).toBe(true);
    expect(endpoint.hasClusterServer(FanControl)).toBe(true);
    expect(endpoint.getAttribute(ThermostatUserInterfaceConfiguration, 'temperatureDisplayMode')).toBe(ThermostatUserInterfaceConfiguration.TemperatureDisplayMode.Fahrenheit);
    await instance.onConfigure();
    expect(endpoint.getAttribute(OnOff, 'onOff')).toBe(true);
    expect(endpoint.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Medium);
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.INFO, 'Polling the Airstage cloud every 60 s');
  });

  it('should turn the unit off from OnOff over the LAN', async () => {
    lan.calls.length = 0;
    await writeAsController(accessoryOf(lanDeviceId).endpoint, 'OnOff', 'onOff', false);
    await accessoryOf(lanDeviceId).flush();
    expect(lanWritesOf(lan)).toEqual([{ name: 'iu_onoff', value: '0' }]);
    expect(writesOf(cloud)).toEqual([]);
    expect(accessoryOf(lanDeviceId).endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Off);
  });

  it('should write a cloud device through the cloud', async () => {
    await writeAsController(accessoryOf(cloudDeviceId).endpoint, 'FanControl', 'fanMode', FanControl.FanMode.Auto);
    await accessoryOf(cloudDeviceId).flush();
    expect(writesOf(cloud)).toEqual([{ name: 'iu_fan_spd', value: '0' }]);
    expect(accessoryOf(cloudDeviceId).endpoint.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Auto);
  });

  it('should fall back to the cloud when the LAN adapter does not answer', async () => {
    const adapter = lan.adapters.get(lanHost);
    if (adapter === undefined) throw new Error('The adapter is missing');
    adapter.isDown = true;
    cloud.calls.length = 0;
    await writeAsController(accessoryOf(lanDeviceId).endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Heat);
    await accessoryOf(lanDeviceId).flush();
    expect(writesOf(cloud)).toEqual([{ name: 'iu_onoff', value: '1' }]);
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.WARN, expect.stringContaining('writing iu_onoff through the cloud'));

    const cloudDevice = cloud.devices.get(lanDeviceId);
    if (cloudDevice) cloudDevice.parameters.iu_set_tmp = '260';
    await instance.pollLan();
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.INFO, '"Bedroom" state read from the cloud');
    expect(accessoryOf(lanDeviceId).reachable).toBe(true);
    expect(accessoryOf(lanDeviceId).endpoint.getAttribute(Thermostat, 'occupiedHeatingSetpoint')).toBe(2600);
    adapter.isDown = false;
  });

  it('should poll the cloud devices only', async () => {
    const cloudDevice = cloud.devices.get(cloudDeviceId);
    if (cloudDevice) cloudDevice.parameters.iu_onoff = '0';
    await instance.pollCloud();
    expect(accessoryOf(cloudDeviceId).endpoint.getAttribute(OnOff, 'onOff')).toBe(false);
    // The LAN device keeps what the LAN reported
    expect(accessoryOf(lanDeviceId).endpoint.getAttribute(OnOff, 'onOff')).toBe(true);
  });

  it('should shut down and unregister the devices', async () => {
    await instance.onShutdown('Vitest');
    expect(instance.getDevices()).toHaveLength(0);
    expect(instance.accessories.size).toBe(0);
  });
});
