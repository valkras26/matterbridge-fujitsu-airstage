/**
 * @file src/module.ts
 * @description Matterbridge plugin for Fujitsu General air conditioners through the Airstage Wi-Fi adapter: LAN first, cloud optional.
 * @author Valentin Krastev
 * @created 2026-12-12
 * @version 0.1.0
 * @license Apache-2.0
 *
 * Copyright 2025, 2026, 2027 Luca Liguori (plugin template).
 * Copyright 2026 Valentin Krastev.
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

import { type BasePlatformConfig, MatterbridgeDynamicPlatform, type PlatformMatterbridge } from 'matterbridge';
import type { AnsiLogger, LogLevel } from 'matterbridge/logger';

import { AirstageCloudClient, type FetchFunction } from './airstage/cloudClient.js';
import { airstageHosts, type AirstageRegion } from './airstage/constants.js';
import { AirstageLanClient, type AirstageLanDeviceConfig, isValidMacAddress, lanDeviceIdOf } from './airstage/lanClient.js';
import type { AirstageDevice, AirstageParameters } from './airstage/state.js';
import { AirstageAccessory, type AirstageConnection, type AirstageDeviceType } from './airstageAccessory.js';

/** The plugin configuration. Field names follow homebridge-fujitsu-airstage where they exist there. */
export type AirstagePlatformConfig = BasePlatformConfig & {
  /** Control the devices listed in lanDevices over the LAN (default true). */
  enableLanControl?: boolean;
  /** The devices to control over the LAN: IP address or host name, and MAC address of the Wi-Fi adapter. */
  lanDevices?: AirstageLanDeviceConfig[];
  /** The temperature display unit of the devices: "C" (default) or "F". */
  lanTemperatureScale?: 'C' | 'F';
  /** The LAN polling interval value (default 30; 0 disables LAN polling). */
  lanPollingInterval?: number;
  /** The unit of lanPollingInterval: "s" (default) or "m". */
  lanPollingIntervalUnits?: 's' | 'm';
  /** Use the Airstage cloud, for the devices without a LAN address and as a fallback when the LAN fails (default false). */
  enableCloudControl?: boolean;
  /** Airstage account email (cloud only). */
  email?: string;
  /** Airstage account password (cloud only). */
  password?: string;
  /** Airstage account region: `us` or `eu` (cloud only). */
  region?: AirstageRegion;
  /** Country of the Airstage account, such as "Bulgaria" (cloud only). */
  country?: string;
  /** Language code of the Airstage account, such as "en" (cloud only). */
  language?: string;
  /** Cloud polling interval in seconds (default 60, minimum 30; 0 disables cloud polling). */
  cloudPollingInterval?: number;
  /** `thermostat` (default) or `airConditioner`. */
  deviceType?: AirstageDeviceType;
  /** Expose the fan speed (default true). */
  enableFan?: boolean;
  /** Show the Auto fan speed as Medium at 50 % (default false), for Apple Home, which locks the fan slider in Auto. */
  fanAutoAsMedium?: boolean;
  whiteList?: string[];
  blackList?: string[];
};

/** The smallest cloud polling interval accepted, in seconds. */
export const minimumCloudPollingSeconds = 30;
/** The cloud polling interval used when the configuration has none, in seconds. */
export const defaultCloudPollingSeconds = 60;
/** The smallest LAN polling interval accepted, in seconds. */
export const minimumLanPollingSeconds = 5;
/** The LAN polling interval used when the configuration has none, in seconds. */
export const defaultLanPollingSeconds = 30;

/** An accessory with how it is reached. */
interface AccessoryEntry {
  accessory: AirstageAccessory;
  /** The host name of the adapter, for a LAN device. */
  hostname?: string;
}

/**
 * This is the standard interface for Matterbridge plugins.
 *
 * @param {PlatformMatterbridge} matterbridge - An instance of MatterBridge.
 * @param {AnsiLogger} log - The logger.
 * @param {AirstagePlatformConfig} config - The platform configuration.
 * @returns {AirstagePlatform} - The platform.
 */
export default function initializePlugin(matterbridge: PlatformMatterbridge, log: AnsiLogger, config: AirstagePlatformConfig): AirstagePlatform {
  return new AirstagePlatform(matterbridge, log, config);
}

/**
 * Describe an error for the logs
 *
 * @param {unknown} error The error.
 * @returns {string} Its message.
 */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The Fujitsu Airstage platform: one endpoint per indoor unit, controlled over the LAN or through the cloud. */
export class AirstagePlatform extends MatterbridgeDynamicPlatform {
  /** The fetch function of the clients; the tests replace it. */
  fetchFunction: FetchFunction | undefined;
  /** How long controller changes are gathered before they are written, in ms; the tests shorten it. */
  writeDelayMs = 500;
  /** The wait between two reads of a pending cloud set-parameters request, in ms; the tests shorten it. */
  requestPollDelayMs = 1000;
  /** The LAN client, when LAN control is on. */
  lanClient: AirstageLanClient | undefined;
  /** The cloud client, when cloud control is on and configured. */
  cloudClient: AirstageCloudClient | undefined;
  /** The accessories by device ID. */
  readonly accessories = new Map<string, AccessoryEntry>();
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly unreachableAtStart = new Set<string>();
  private isPollingLan = false;
  private isPollingCloud = false;

  /**
   * Create the platform
   *
   * @param {PlatformMatterbridge} matterbridge - An instance of MatterBridge.
   * @param {AnsiLogger} log - The logger.
   * @param {AirstagePlatformConfig} config - The platform configuration.
   * @throws {Error} When Matterbridge is older than 3.11.7.
   */
  constructor(
    matterbridge: PlatformMatterbridge,
    log: AnsiLogger,
    override config: AirstagePlatformConfig,
  ) {
    super(matterbridge, log, config);

    if (typeof this.verifyMatterbridgeVersion !== 'function' || !this.verifyMatterbridgeVersion('3.11.7')) {
      throw new Error(
        `This plugin requires Matterbridge version >= "3.11.7". Please update Matterbridge from ${this.matterbridge.matterbridgeVersion} to the latest version in the frontend.`,
      );
    }

    this.log.info(`Initializing platform ${this.config.name}...`);
  }

  /**
   * The LAN polling interval of the configuration, in ms
   *
   * @returns {number} 0 when disabled, otherwise at least 5 s.
   */
  get lanPollingIntervalMs(): number {
    const value = this.config.lanPollingInterval ?? defaultLanPollingSeconds;
    if (!Number.isFinite(value) || value <= 0) return 0;
    const seconds = this.config.lanPollingIntervalUnits === 'm' ? value * 60 : value;
    return Math.max(minimumLanPollingSeconds, seconds) * 1000;
  }

  /**
   * The cloud polling interval of the configuration, in ms
   *
   * @returns {number} 0 when disabled, otherwise at least 30 s.
   */
  get cloudPollingIntervalMs(): number {
    const seconds = this.config.cloudPollingInterval ?? defaultCloudPollingSeconds;
    if (!Number.isFinite(seconds) || seconds <= 0) return 0;
    return Math.max(minimumCloudPollingSeconds, seconds) * 1000;
  }

  /**
   * The valid LAN devices of the configuration
   *
   * @returns {AirstageLanDeviceConfig[]} The entries with a host name and a valid MAC address (the others are logged and skipped).
   */
  private get lanDevices(): AirstageLanDeviceConfig[] {
    if (this.config.enableLanControl === false || !Array.isArray(this.config.lanDevices)) return [];
    return this.config.lanDevices.filter((device) => {
      const isValid = typeof device.hostname === 'string' && device.hostname.trim() !== '' && isValidMacAddress(device.macAddress);
      if (!isValid) this.log.error(`Skipping the LAN device ${JSON.stringify(device)}: it needs a hostname and a macAddress such as "1C:CE:51:2C:A9:C9"`);
      return isValid;
    });
  }

  /**
   * Check the cloud settings
   *
   * @returns {string | undefined} What is wrong, or undefined when the cloud can be used.
   */
  private checkCloudConfig(): string | undefined {
    if (typeof this.config.email !== 'string' || this.config.email.trim() === '') return 'the Airstage email is not set';
    if (typeof this.config.password !== 'string' || this.config.password === '') return 'the Airstage password is not set';
    if (typeof this.config.region !== 'string' || !Object.hasOwn(airstageHosts, this.config.region)) return 'the region must be "us" or "eu"';
    if (typeof this.config.country !== 'string' || this.config.country.trim() === '') return 'the country is not set';
    return undefined;
  }

  override async onStart(reason?: string): Promise<void> {
    this.log.info(`Starting platform ${this.config.name} with reason: ${reason ?? 'no reason provided'}...`);
    await this.ready;
    await this.clearSelect();

    if (this.config.deviceType !== undefined && this.config.deviceType !== 'thermostat' && this.config.deviceType !== 'airConditioner') {
      this.log.error(`Platform ${this.config.name} not started: the device type must be "thermostat" or "airConditioner"`);
      return;
    }
    const lanDevices = this.lanDevices;
    if (lanDevices.length > 0) this.lanClient = new AirstageLanClient(this.fetchFunction === undefined ? {} : { fetch: this.fetchFunction });
    if (this.config.enableCloudControl === true) {
      const problem = this.checkCloudConfig();
      if (problem === undefined) this.cloudClient = this.createCloudClient();
      else this.log.error(`Cloud control is enabled but ${problem}: the cloud is not used`);
    }
    if (this.lanClient === undefined && this.cloudClient === undefined) {
      this.log.error(`Platform ${this.config.name} not started: add your units to lanDevices (hostname and macAddress), or enable cloud control with your Airstage account`);
      return;
    }

    for (const lanDevice of lanDevices) await this.addLanDevice(lanDevice);
    await this.addCloudDevices();
    this.log.info(`Platform ${this.config.name} started with ${this.accessories.size} device(s)`);
  }

  /**
   * Create the cloud client from the configuration
   *
   * @returns {AirstageCloudClient} The client.
   */
  private createCloudClient(): AirstageCloudClient {
    return new AirstageCloudClient({
      region: this.config.region === 'us' ? 'us' : 'eu',
      country: this.config.country ?? '',
      language: this.config.language ?? 'en',
      email: this.config.email ?? '',
      password: this.config.password ?? '',
      requestPollDelayMs: this.requestPollDelayMs,
      ...(this.fetchFunction === undefined ? {} : { fetch: this.fetchFunction }),
    });
  }

  /**
   * Read a LAN device and register it, reachable or not
   *
   * @param {AirstageLanDeviceConfig} lanDevice The LAN device of the configuration.
   * @returns {Promise<void>} Resolves when the device is registered.
   */
  private async addLanDevice(lanDevice: AirstageLanDeviceConfig): Promise<void> {
    const lanClient = this.lanClient;
    if (lanClient === undefined) return;
    const deviceId = lanDeviceIdOf(lanDevice.macAddress);
    const hostname = lanDevice.hostname.trim();
    const deviceName = typeof lanDevice.displayName === 'string' && lanDevice.displayName.trim() !== '' ? lanDevice.displayName.trim() : `Airstage ${lanDevice.macAddress.trim()}`;
    let parameters: AirstageParameters = {};
    try {
      parameters = await lanClient.readParameters(hostname, deviceId);
    } catch (error) {
      this.log.warn(`"${deviceName}" did not answer on the LAN at ${hostname}: ${describe(error)}. It is registered as unreachable and read again at each poll.`);
      this.unreachableAtStart.add(deviceId);
    }
    await this.register({ deviceId, deviceName, parameters }, this.createLanConnection(hostname, deviceId), hostname);
  }

  /**
   * Sign in to the cloud, register the cloud devices that are not LAN devices, and fill in the LAN devices that did not answer
   *
   * @returns {Promise<void>} Resolves when done; errors are logged.
   */
  private async addCloudDevices(): Promise<void> {
    const cloudClient = this.cloudClient;
    if (cloudClient === undefined) return;
    let devices: AirstageDevice[];
    try {
      await cloudClient.signIn();
      devices = await cloudClient.listDevices();
    } catch (error) {
      this.log.error(`Cannot list the Airstage cloud devices: ${describe(error)}`);
      return;
    }
    for (const device of devices) {
      const entry = this.accessories.get(device.deviceId);
      if (entry === undefined) {
        await this.register(device, this.createCloudConnection(device.deviceId));
      } else if (this.unreachableAtStart.delete(device.deviceId)) {
        // A LAN device that did not answer: start from the state the cloud reports.
        this.log.info(`"${entry.accessory.name}" state taken from the cloud until the LAN answers`);
        await entry.accessory.update(device.parameters);
      }
    }
  }

  /**
   * Register the endpoints of a device
   *
   * @param {AirstageDevice} device The device.
   * @param {AirstageConnection} connection How its parameters are written.
   * @param {string} [hostname] The host name of the adapter, for a LAN device.
   * @returns {Promise<void>} Resolves when the endpoints are registered.
   */
  private async register(device: AirstageDevice, connection: AirstageConnection, hostname?: string): Promise<void> {
    if (this.accessories.has(device.deviceId)) {
      this.log.warn(`"${device.deviceName}" (${device.deviceId}) is configured twice: the second one is skipped`);
      return;
    }
    this.setSelectDevice(device.deviceId, device.deviceName);
    if (!this.validateDevice([device.deviceName, device.deviceId])) return;
    const deviceType = this.config.deviceType ?? 'thermostat';
    const accessory = new AirstageAccessory(device, connection, this.log, {
      deviceType,
      enableFan: this.config.enableFan ?? true,
      fanAutoAsMedium: this.config.fanAutoAsMedium === true,
      vendorId: this.matterbridge.aggregatorVendorId,
      writeDelayMs: this.writeDelayMs,
      temperatureScale: this.config.lanTemperatureScale === 'F' ? 'F' : 'C',
    });
    for (const endpoint of accessory.endpoints) await this.registerDevice(endpoint);
    accessory.subscribe();
    this.accessories.set(device.deviceId, hostname === undefined ? { accessory } : { accessory, hostname });
    this.log.info(`Registered "${device.deviceName}" (${device.deviceId}) as ${deviceType} over ${connection.description}`);
  }

  /**
   * The connection of a LAN device: writes go to the adapter, and to the cloud when the adapter fails and the cloud is configured
   *
   * @param {string} hostname The host name of the adapter.
   * @param {string} deviceId The device ID.
   * @returns {AirstageConnection} The connection.
   */
  private createLanConnection(hostname: string, deviceId: string): AirstageConnection {
    return {
      description: `LAN ${hostname}`,
      setParameter: async (name: string, value: string): Promise<AirstageParameters> => {
        const lanClient = this.lanClient;
        if (lanClient === undefined) throw new Error('LAN control is not started');
        try {
          return await lanClient.setParameter(hostname, deviceId, name, value);
        } catch (error) {
          if (this.cloudClient === undefined) throw error;
          this.log.warn(`LAN write to ${hostname} failed (${describe(error)}): writing ${name} through the cloud`);
          return this.cloudClient.setParameter(deviceId, name, value);
        }
      },
    };
  }

  /**
   * The connection of a cloud device
   *
   * @param {string} deviceId The device ID.
   * @returns {AirstageConnection} The connection.
   */
  private createCloudConnection(deviceId: string): AirstageConnection {
    return {
      description: 'cloud',
      setParameter: async (name: string, value: string): Promise<AirstageParameters> => {
        if (this.cloudClient === undefined) throw new Error('Cloud control is not started');
        return this.cloudClient.setParameter(deviceId, name, value);
      },
    };
  }

  override async onConfigure(): Promise<void> {
    await super.onConfigure();
    this.log.info(`Configuring platform ${this.config.name}...`);
    for (const [deviceId, entry] of this.accessories) {
      await entry.accessory.pushState();
      if (this.unreachableAtStart.has(deviceId)) await entry.accessory.setReachable(false);
    }
    const hasLanDevices = [...this.accessories.values()].some((entry) => entry.hostname !== undefined);
    const hasCloudDevices = [...this.accessories.values()].some((entry) => entry.hostname === undefined);
    if (hasLanDevices && this.lanPollingIntervalMs > 0) {
      this.timers.push(setInterval(() => void this.pollLan(), this.lanPollingIntervalMs));
      this.log.info(`Polling the LAN devices every ${this.lanPollingIntervalMs / 1000} s`);
    }
    if (hasCloudDevices && this.cloudPollingIntervalMs > 0) {
      this.timers.push(setInterval(() => void this.pollCloud(), this.cloudPollingIntervalMs));
      this.log.info(`Polling the Airstage cloud every ${this.cloudPollingIntervalMs / 1000} s`);
    }
  }

  /**
   * Read every LAN device; a device that does not answer is read from the cloud when the cloud is configured, else marked unreachable
   *
   * @returns {Promise<void>} Resolves when done; errors are logged.
   */
  async pollLan(): Promise<void> {
    const lanClient = this.lanClient;
    if (lanClient === undefined || this.isPollingLan) return;
    this.isPollingLan = true;
    try {
      const failed: AccessoryEntry[] = [];
      for (const entry of this.accessories.values()) {
        if (entry.hostname === undefined) continue;
        try {
          await entry.accessory.update(await lanClient.readParameters(entry.hostname, entry.accessory.deviceId, false));
        } catch (error) {
          this.log.warn(`"${entry.accessory.name}" did not answer on the LAN at ${entry.hostname}: ${describe(error)}`);
          failed.push(entry);
        }
      }
      if (failed.length > 0) await this.readFromCloud(failed);
    } finally {
      this.isPollingLan = false;
    }
  }

  /**
   * Read devices from the cloud, as a fallback for LAN devices that did not answer
   *
   * @param {AccessoryEntry[]} entries The devices.
   * @returns {Promise<void>} Resolves when done; a device the cloud cannot tell is marked unreachable.
   */
  private async readFromCloud(entries: AccessoryEntry[]): Promise<void> {
    let devices: AirstageDevice[] = [];
    if (this.cloudClient !== undefined) {
      try {
        devices = await this.cloudClient.listDevices();
      } catch (error) {
        this.log.error(`Cannot read the Airstage cloud as a fallback: ${describe(error)}`);
      }
    }
    for (const entry of entries) {
      const device = devices.find((candidate) => candidate.deviceId === entry.accessory.deviceId);
      if (device === undefined) {
        await entry.accessory.setReachable(false);
      } else {
        this.log.info(`"${entry.accessory.name}" state read from the cloud`);
        await entry.accessory.update(device.parameters);
      }
    }
  }

  /**
   * Read the cloud devices (the devices without a LAN address)
   *
   * @returns {Promise<void>} Resolves when done; errors are logged.
   */
  async pollCloud(): Promise<void> {
    if (this.cloudClient === undefined || this.isPollingCloud) return;
    this.isPollingCloud = true;
    try {
      const devices = await this.cloudClient.listDevices();
      for (const device of devices) {
        const entry = this.accessories.get(device.deviceId);
        if (entry !== undefined && entry.hostname === undefined) await entry.accessory.update(device.parameters);
      }
      this.log.debug(`Polled ${devices.length} Airstage cloud device(s)`);
    } catch (error) {
      this.log.error(`Cannot poll the Airstage cloud: ${describe(error)}`);
      for (const entry of this.accessories.values()) if (entry.hostname === undefined) await entry.accessory.setReachable(false);
    } finally {
      this.isPollingCloud = false;
    }
  }

  // oxlint-disable-next-line typescript/require-await
  override async onChangeLoggerLevel(logLevel: LogLevel): Promise<void> {
    this.log.info(`onChangeLoggerLevel called with: ${logLevel}`);
  }

  override async onShutdown(reason?: string): Promise<void> {
    await super.onShutdown(reason);
    this.log.info(`Shutting down platform ${this.config.name} with reason: ${reason ?? 'no reason provided'}...`);
    for (const timer of this.timers.splice(0)) clearInterval(timer);
    for (const entry of this.accessories.values()) entry.accessory.dispose();
    if (this.config.unregisterOnShutdown) {
      await this.unregisterAllDevices();
      this.accessories.clear();
    }
    this.log.info(`Platform ${this.config.name} shut down successfully`);
  }
}
