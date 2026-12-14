/**
 * @file src/airstageAccessory.ts
 * @description The Matter endpoints of one Airstage indoor unit, kept in sync with the unit (LAN or cloud) both ways.
 * @author Valentin Krastev
 * @created 2026-12-12
 * @version 0.1.0
 * @license Apache-2.0
 *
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

import { fan, MatterbridgeEndpoint, roomAirConditioner, thermostat } from 'matterbridge';
import type { AnsiLogger } from 'matterbridge/logger';
import type { ActionContext } from 'matterbridge/matter';
import { BridgedDeviceBasicInformation, FanControl, OnOff, Thermostat, ThermostatUserInterfaceConfiguration } from 'matterbridge/matter/clusters';

import { airstageParameters, setpointLimits } from './airstage/constants.js';
import { type AirstageDevice, type AirstageParameters, type AirstageState, decodeState } from './airstage/state.js';
import { changesToWrites, type PendingChanges, stateToFan, stateToThermostat } from './mapping.js';

/** How a unit is exposed to Matter. */
export type AirstageDeviceType = 'thermostat' | 'airConditioner';

/** How the parameters of a unit are written: over the LAN, or through the cloud. */
export interface AirstageConnection {
  /** A short description for the logs, such as "LAN 192.168.1.50" or "cloud". */
  readonly description: string;
  /**
   * Write one parameter
   *
   * @param {string} name The parameter name, such as `iu_onoff`.
   * @param {string} value The raw value, such as "1".
   * @returns {Promise<AirstageParameters>} The parameters the unit reports back (may be empty).
   */
  setParameter(name: string, value: string): Promise<AirstageParameters>;
}

/** The options of an accessory. */
export interface AirstageAccessoryOptions {
  /** `thermostat` (Thermostat device type, plus a separate Fan endpoint when enableFan) or `airConditioner` (Room Air Conditioner with FanControl). */
  deviceType: AirstageDeviceType;
  /** Expose the fan speed. */
  enableFan: boolean;
  /** Show the Auto fan speed as Medium at 50 %, for Apple Home, which locks the fan slider in Auto. */
  fanAutoAsMedium?: boolean;
  /** The vendor ID of the bridged endpoints. */
  vendorId: number;
  /** How long controller changes are gathered before they are written, in ms. */
  writeDelayMs: number;
  /** The temperature display mode (lanTemperatureScale): Celsius unless set to Fahrenheit. */
  temperatureScale?: 'C' | 'F';
}

/**
 * Tell whether an attribute change came from a Matter controller
 *
 * @param {ActionContext} context The context of the change.
 * @returns {boolean} False for a change this plugin made itself.
 */
function isControllerWrite(context: ActionContext): boolean {
  return context.fabric !== undefined;
}

/** One Airstage indoor unit and its Matter endpoints. */
export class AirstageAccessory {
  /** The main endpoint: a Thermostat or a Room Air Conditioner. */
  readonly endpoint: MatterbridgeEndpoint;
  /** The separate Fan endpoint, for the thermostat device type with the fan enabled. */
  readonly fanEndpoint: MatterbridgeEndpoint | undefined;
  /** The device ID. */
  readonly deviceId: string;
  /** The device name. */
  readonly name: string;
  private parameters: AirstageParameters;
  private pending: PendingChanges = {};
  private writeTimer: NodeJS.Timeout | undefined;
  private writing: Promise<void> = Promise.resolve();
  private isReachable = true;

  /**
   * Create the endpoints of a unit
   *
   * @param {AirstageDevice} device The unit: its ID, name and the parameters read so far (may be empty).
   * @param {AirstageConnection} connection How its parameters are written.
   * @param {AnsiLogger} log The logger of the platform.
   * @param {AirstageAccessoryOptions} options The options.
   */
  constructor(
    device: AirstageDevice,
    private readonly connection: AirstageConnection,
    private readonly log: AnsiLogger,
    private readonly options: AirstageAccessoryOptions,
  ) {
    this.deviceId = device.deviceId;
    this.name = device.deviceName;
    this.parameters = { ...device.parameters };
    const model = device.parameters[airstageParameters.model] ?? 'Airstage';
    const state = this.state;
    const setpoint = Math.min(setpointLimits.max, Math.max(setpointLimits.min, state.setTemperature ?? 22));
    const isAirConditioner = options.deviceType === 'airConditioner';

    this.endpoint = new MatterbridgeEndpoint(isAirConditioner ? roomAirConditioner : thermostat, { id: `airstage-${this.deviceId}` })
      .createDefaultIdentifyClusterServer()
      .createDefaultBridgedDeviceBasicInformationClusterServer(this.name, this.deviceId, options.vendorId, 'Fujitsu', model, 1, '0.1.0');
    if (isAirConditioner) this.endpoint.createDeadFrontOnOffClusterServer(state.isOn ?? false);
    // Deadband 0: the unit has a single set temperature, shown on both setpoints.
    this.endpoint
      .createDefaultThermostatClusterServer(
        state.indoorTemperature ?? setpoint,
        setpoint,
        setpoint,
        0,
        setpointLimits.min,
        setpointLimits.max,
        setpointLimits.min,
        setpointLimits.max,
      )
      .createDefaultThermostatUserInterfaceConfigurationClusterServer(
        options.temperatureScale === 'F'
          ? ThermostatUserInterfaceConfiguration.TemperatureDisplayMode.Fahrenheit
          : ThermostatUserInterfaceConfiguration.TemperatureDisplayMode.Celsius,
      );
    if (isAirConditioner && options.enableFan) this.endpoint.createDefaultFanControlClusterServer();
    this.endpoint.addRequiredClusters();

    this.fanEndpoint =
      !isAirConditioner && options.enableFan
        ? new MatterbridgeEndpoint(fan, { id: `airstage-${this.deviceId}-fan` })
            .createDefaultIdentifyClusterServer()
            .createDefaultBridgedDeviceBasicInformationClusterServer(`${this.name} Fan`, `${this.deviceId}-fan`, options.vendorId, 'Fujitsu', model, 1, '0.1.0')
            .createDefaultFanControlClusterServer()
            .addRequiredClusters()
        : undefined;
  }

  /**
   * The decoded state of the unit, from the last parameters the cloud reported
   *
   * @returns {AirstageState} The state.
   */
  get state(): AirstageState {
    return decodeState(this.parameters);
  }

  /**
   * The endpoints to register
   *
   * @returns {MatterbridgeEndpoint[]} The main endpoint, and the fan endpoint when there is one.
   */
  get endpoints(): MatterbridgeEndpoint[] {
    return this.fanEndpoint === undefined ? [this.endpoint] : [this.endpoint, this.fanEndpoint];
  }

  /**
   * The endpoint that has the FanControl cluster
   *
   * @returns {MatterbridgeEndpoint | undefined} The endpoint, or undefined when the fan is not exposed.
   */
  private get fanControlEndpoint(): MatterbridgeEndpoint | undefined {
    if (this.fanEndpoint !== undefined) return this.fanEndpoint;
    return this.endpoint.hasClusterServer(FanControl) ? this.endpoint : undefined;
  }

  /**
   * Subscribe to the attributes a controller writes, now and again after each factory reset of the Matter node
   *
   * Call it once the endpoints are registered.
   *
   * @returns {void}
   */
  subscribe(): void {
    this.listen(this.endpoint, () => {
      this.endpoint.subscribeAttribute(Thermostat, 'systemMode', (value: Thermostat.SystemMode, _old: Thermostat.SystemMode, context: ActionContext) => {
        if (isControllerWrite(context)) this.gather({ systemMode: value });
      });
      this.endpoint.subscribeAttribute(Thermostat, 'occupiedHeatingSetpoint', (value: number, _old: number, context: ActionContext) => {
        if (isControllerWrite(context)) this.gather({ heatingSetpoint: value });
      });
      this.endpoint.subscribeAttribute(Thermostat, 'occupiedCoolingSetpoint', (value: number, _old: number, context: ActionContext) => {
        if (isControllerWrite(context)) this.gather({ coolingSetpoint: value });
      });
      if (this.endpoint.hasClusterServer(OnOff)) {
        this.endpoint.subscribeAttribute(OnOff, 'onOff', (value: boolean, _old: boolean, context: ActionContext) => {
          if (isControllerWrite(context)) this.gather({ onOff: value });
        });
      }
    });
    const fanEndpoint = this.fanControlEndpoint;
    if (fanEndpoint === undefined) return;
    this.listen(fanEndpoint, () => {
      fanEndpoint.subscribeAttribute(FanControl, 'fanMode', (value: FanControl.FanMode, _old: FanControl.FanMode, context: ActionContext) => {
        if (isControllerWrite(context)) this.gather({ fanMode: value });
      });
      fanEndpoint.subscribeAttribute(FanControl, 'percentSetting', (value: number | null, _old: number | null, context: ActionContext) => {
        if (isControllerWrite(context)) this.gather({ percentSetting: value });
      });
    });
  }

  /**
   * Subscribe on an endpoint, and again whenever the endpoint comes back from a factory reset (which drops the subscriptions)
   *
   * @param {MatterbridgeEndpoint} endpoint The endpoint.
   * @param {() => void} subscribe Subscribes, now and after each reset.
   * @returns {void}
   */
  private listen(endpoint: MatterbridgeEndpoint, subscribe: () => void): void {
    subscribe();
    let wasReset = false;
    endpoint.lifecycle.reset.on(() => {
      wasReset = true;
    });
    endpoint.lifecycle.ready.on(() => {
      if (!wasReset) return;
      wasReset = false;
      subscribe();
      void this.pushState();
    });
  }

  /**
   * Gather a controller change, and write the gathered changes once `writeDelayMs` has passed
   *
   * @param {PendingChanges} change The change.
   * @returns {void}
   */
  private gather(change: PendingChanges): void {
    this.log.debug(`"${this.name}" controller change ${JSON.stringify(change)}`);
    this.pending = { ...this.pending, ...change };
    if (this.writeTimer !== undefined) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined;
      void this.flush();
    }, this.options.writeDelayMs);
  }

  /**
   * Write the gathered changes to the cloud now
   *
   * @returns {Promise<void>} Resolves when the writes are done (or failed and the Matter state was restored).
   */
  async flush(): Promise<void> {
    if (this.writeTimer !== undefined) {
      clearTimeout(this.writeTimer);
      this.writeTimer = undefined;
    }
    const changes = this.pending;
    this.pending = {};
    this.writing = this.writing.then(async () => this.write(changes));
    await this.writing;
  }

  /**
   * Write changes to the cloud, one parameter at a time, then show the resulting state
   *
   * @param {PendingChanges} changes The changes.
   * @returns {Promise<void>} Resolves when done; errors are logged, not thrown.
   */
  private async write(changes: PendingChanges): Promise<void> {
    const writes = changesToWrites(changes, this.state);
    for (const write of writes) {
      this.log.info(`"${this.name}" set ${write.name} = ${write.value} (${this.connection.description})`);
      try {
        const reported = await this.connection.setParameter(write.name, write.value);
        this.parameters = { ...this.parameters, [write.name]: write.value, ...reported };
        await this.setReachable(true);
      } catch (error) {
        this.log.error(`"${this.name}" could not set ${write.name} = ${write.value}: ${error instanceof Error ? error.message : String(error)}`);
        await this.setReachable(false);
        break;
      }
    }
    // Show what the unit reports, which also restores the Matter state after a failed or partial write.
    await this.pushState();
  }

  /**
   * Take the parameters the cloud reports (from a poll) and show them on the endpoints
   *
   * @param {AirstageParameters} parameters The parameters by name.
   * @returns {Promise<void>} Resolves when the attributes are updated.
   */
  async update(parameters: AirstageParameters): Promise<void> {
    this.parameters = { ...this.parameters, ...parameters };
    await this.setReachable(true);
    // A controller change is waiting to be written: showing the cloud state now would flicker it back.
    if (this.writeTimer !== undefined) return;
    await this.pushState();
  }

  /**
   * Mark the unit reachable or not on its endpoints (BridgedDeviceBasicInformation.reachable)
   *
   * @param {boolean} isReachable Whether the unit answered.
   * @returns {Promise<void>} Resolves when the attribute is updated.
   */
  async setReachable(isReachable: boolean): Promise<void> {
    if (isReachable === this.isReachable) return;
    this.isReachable = isReachable;
    if (isReachable) this.log.info(`"${this.name}" is reachable again (${this.connection.description})`);
    else this.log.warn(`"${this.name}" is unreachable (${this.connection.description})`);
    for (const endpoint of this.endpoints) {
      try {
        if (endpoint.hasClusterServer(BridgedDeviceBasicInformation)) await endpoint.setAttribute(BridgedDeviceBasicInformation, 'reachable', isReachable, this.log);
      } catch (error) {
        this.log.debug(`"${this.name}" could not set reachable: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /**
   * Tell whether the unit answered the last read or write
   *
   * @returns {boolean} False after a failed read or write.
   */
  get reachable(): boolean {
    return this.isReachable;
  }

  /**
   * Show the current state on the endpoints. Only the attributes that changed are written and logged, so a poll that reads the same state is silent.
   *
   * @returns {Promise<void>} Resolves when the attributes are updated.
   */
  async pushState(): Promise<void> {
    const state = this.state;
    try {
      await this.pushThermostat(state);
      const fanValues = stateToFan(state, this.options.fanAutoAsMedium === true);
      const fanEndpoint = this.fanControlEndpoint;
      if (fanValues !== undefined && fanEndpoint !== undefined) {
        // PercentSetting first: Matter derives FanMode from it. Auto is set last, which clears PercentSetting.
        if (fanValues.percentSetting !== null) await fanEndpoint.updateAttribute(FanControl, 'percentSetting', fanValues.percentSetting, this.log);
        await fanEndpoint.updateAttribute(FanControl, 'fanMode', fanValues.fanMode, this.log);
        await fanEndpoint.updateAttribute(FanControl, 'percentCurrent', fanValues.percentCurrent, this.log);
      }
    } catch (error) {
      this.log.warn(`"${this.name}" could not update the Matter state: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Show the state on the Thermostat (and OnOff) clusters
   *
   * @param {AirstageState} state The state of the unit.
   * @returns {Promise<void>} Resolves when the attributes are updated.
   */
  private async pushThermostat(state: AirstageState): Promise<void> {
    const endpoint = this.endpoint;
    const values = stateToThermostat(state);
    if (endpoint.hasClusterServer(OnOff) && state.isOn !== undefined) await endpoint.updateAttribute(OnOff, 'onOff', state.isOn, this.log);
    await endpoint.updateAttribute(Thermostat, 'localTemperature', values.localTemperature, this.log);
    if (values.setpoint !== undefined) {
      // Keep heating <= cooling at every step: raise the cooling setpoint first, lower the heating one first.
      const heating: unknown = endpoint.getAttribute(Thermostat, 'occupiedHeatingSetpoint');
      const order: Array<'occupiedCoolingSetpoint' | 'occupiedHeatingSetpoint'> =
        typeof heating === 'number' && values.setpoint > heating ? ['occupiedCoolingSetpoint', 'occupiedHeatingSetpoint'] : ['occupiedHeatingSetpoint', 'occupiedCoolingSetpoint'];
      for (const attribute of order) await endpoint.updateAttribute(Thermostat, attribute, values.setpoint, this.log);
    }
    if (values.systemMode !== undefined) await endpoint.updateAttribute(Thermostat, 'systemMode', values.systemMode, this.log);
    if (values.thermostatRunningMode !== undefined) await endpoint.updateAttribute(Thermostat, 'thermostatRunningMode', values.thermostatRunningMode, this.log);
    if (values.thermostatRunningState !== undefined) await endpoint.updateAttribute(Thermostat, 'thermostatRunningState', values.thermostatRunningState, this.log);
  }

  /**
   * Stop the pending write timer
   *
   * @returns {void}
   */
  dispose(): void {
    if (this.writeTimer !== undefined) clearTimeout(this.writeTimer);
    this.writeTimer = undefined;
    this.pending = {};
  }
}
