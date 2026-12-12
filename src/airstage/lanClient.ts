/**
 * @file src/airstage/lanClient.ts
 * @description Fujitsu Airstage LAN client (the local HTTP API of the Wi-Fi adapter), ported to TypeScript from homebridge-fujitsu-airstage 4.0.0.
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

import http from 'node:http';

import { AirstageError, type FetchFunction } from './cloudClient.js';
import { airstageDefaults, airstageParameters } from './constants.js';
import { type AirstageParameters, isRecord } from './state.js';

/** A device configured for LAN control (the `lanDevices` entries of the original plugin). */
export interface AirstageLanDeviceConfig {
  /** The name shown in Matter (optional: defaults to "Airstage <MAC>"). */
  displayName?: string;
  /** The IP address or host name of the Wi-Fi adapter. */
  hostname: string;
  /** The MAC address of the Wi-Fi adapter, such as "1C:CE:51:2C:A9:C9". */
  macAddress: string;
}

/** The LAN API paths and constants (src/airstage/lan/api/constants.js). */
export const lanApi = {
  getParamPath: '/GetParam',
  setParamPath: '/SetParam',
  /** set_level of a read. */
  setLevelGet: '03',
  /** set_level of a write. */
  setLevelSet: '02',
  /** The result of a successful call. */
  resultOk: 'OK',
  deviceSubId: '0',
} as const;

/**
 * The parameters the original plugin reads on the LAN besides the model (PARAMETER_NAMES_BESIDES_MODEL).
 * The model is read in a second request: the adapter truncates the answer when iu_model is in the same list.
 */
export const lanParameterNamesBesidesModel: readonly string[] = [
  airstageParameters.onOff,
  airstageParameters.setTemperature,
  airstageParameters.indoorTemperature,
  airstageParameters.operationMode,
  airstageParameters.fanSpeed,
  airstageParameters.airflowVerticalDirection,
  airstageParameters.airflowVerticalSwing,
  airstageParameters.powerful,
  airstageParameters.economy,
  airstageParameters.energySavingFan,
  airstageParameters.minimumHeat,
];

/** The options of the LAN client. */
export interface AirstageLanOptions {
  /** The fetch function. Defaults to `postInOneWrite`: the adapter refuses a request sent with the global fetch. */
  fetch?: FetchFunction;
  /** The request timeout in ms. Defaults to 10 s. */
  timeoutMs?: number;
}

/**
 * Turn a MAC address into the device ID the adapter expects: no colons, upper case (`_getDeviceIdFromLocalDevice`)
 *
 * @param {string} macAddress The MAC address, such as "1c:ce:51:2c:a9:c9".
 * @returns {string} The device ID, such as "1CCE512CA9C9".
 */
export function lanDeviceIdOf(macAddress: string): string {
  return macAddress.replaceAll(':', '').trim().toUpperCase();
}

/**
 * Tell whether a string is a MAC address (the pattern of the original config schema)
 *
 * @param {unknown} value The value.
 * @returns {boolean} True for six hex pairs separated by colons, such as "1C:CE:51:2C:A9:C9".
 */
export function isValidMacAddress(value: unknown): value is string {
  return typeof value === 'string' && /^([A-Fa-f0-9]{2}:){5}[A-Fa-f0-9]{2}$/.test(value.trim());
}

/**
 * Send a request to an adapter with its headers and its body in one write
 *
 * The adapter reads a request from the first packet it receives: the global fetch (undici) sends the headers and the
 * body in separate writes, and the adapter answers `{"result":"NG","error":"0002"}` to every such request. Node's
 * `http.request` ended with the body writes them together, as the original plugin did.
 *
 * @param {string} url The URL, such as `http://192.168.1.10/GetParam`.
 * @param {RequestInit} init The method, the headers, the body as a string and the abort signal.
 * @returns {Promise<Response>} The answer, read whole.
 */
export async function postInOneWrite(url: string, init: RequestInit): Promise<Response> {
  const body = typeof init.body === 'string' ? init.body : '';
  const headers: Record<string, string | number> = { ...Object.fromEntries(new Headers(init.headers).entries()), 'Content-Length': Buffer.byteLength(body) };
  return new Promise<Response>((resolve, reject) => {
    const request = http.request(url, { method: init.method ?? 'POST', headers, signal: init.signal ?? undefined }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve(new Response(Buffer.concat(chunks).toString('utf8'), { status: response.statusCode ?? 0 })));
    });
    request.on('error', reject);
    request.end(body);
  });
}

/** The LAN client: reads and writes the parameters of the adapters over plain HTTP. Calls run one at a time. */
export class AirstageLanClient {
  private readonly fetchFunction: FetchFunction;
  private readonly timeoutMs: number;
  private queue: Promise<unknown> = Promise.resolve();

  /**
   * Create a LAN client
   *
   * @param {AirstageLanOptions} [options] The fetch function and the timeout.
   */
  constructor(options: AirstageLanOptions = {}) {
    this.fetchFunction = options.fetch ?? postInOneWrite;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  /**
   * Read the parameters of a device (POST http://{hostname}/GetParam, twice: without and then only iu_model)
   *
   * @param {string} hostname The IP address or host name of the adapter.
   * @param {string} deviceId The device ID (MAC address without colons, upper case).
   * @param {boolean} [withModel] Also read iu_model, in a second request. Defaults to true.
   * @returns {Promise<AirstageParameters>} The parameters by name; 65535 (not available) is null.
   * @throws {AirstageError} NETWORK when the adapter cannot be reached, HTTP or RESPONSE on a bad answer.
   */
  async readParameters(hostname: string, deviceId: string, withModel: boolean = true): Promise<AirstageParameters> {
    return this.enqueue(async () => {
      const parameters = await this.post(hostname, lanApi.getParamPath, this.body(deviceId, lanApi.setLevelGet, { list: lanParameterNamesBesidesModel }));
      if (!withModel) return parameters;
      const model = await this.post(hostname, lanApi.getParamPath, this.body(deviceId, lanApi.setLevelGet, { list: [airstageParameters.model] }));
      return { ...parameters, ...model };
    });
  }

  /**
   * Write one parameter (POST http://{hostname}/SetParam)
   *
   * @param {string} hostname The IP address or host name of the adapter.
   * @param {string} deviceId The device ID (MAC address without colons, upper case).
   * @param {string} name The parameter name, such as `iu_onoff`.
   * @param {string} value The raw value, such as "1".
   * @returns {Promise<AirstageParameters>} The parameters the adapter echoes back.
   * @throws {AirstageError} NETWORK when the adapter cannot be reached, HTTP or RESPONSE on a bad answer.
   */
  async setParameter(hostname: string, deviceId: string, name: string, value: string): Promise<AirstageParameters> {
    return this.enqueue(async () => this.post(hostname, lanApi.setParamPath, this.body(deviceId, lanApi.setLevelSet, { value: { [name]: value } })));
  }

  /**
   * Build the request body (`postGetParam` / `postSetParam`)
   *
   * @param {string} deviceId The device ID.
   * @param {string} setLevel "03" to read, "02" to write.
   * @param {Record<string, unknown>} payload `{ list }` or `{ value }`.
   * @returns {Record<string, unknown>} The body.
   */
  private body(deviceId: string, setLevel: string, payload: Record<string, unknown>): Record<string, unknown> {
    return { device_id: deviceId, device_sub_id: lanApi.deviceSubId, req_id: '', modified_by: '', set_level: setLevel, ...payload };
  }

  /**
   * Run calls one at a time
   *
   * @param {() => Promise<T>} task The call.
   * @returns {Promise<T>} The result of the call.
   */
  private async enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => null);
    return run;
  }

  /**
   * POST a JSON body to the adapter and return the `value` object of the answer
   *
   * Edge cases:
   *  - An answer without `value` gives no parameters.
   *  - A `result` other than "OK" (when present) is an error.
   *
   * @param {string} hostname The IP address or host name.
   * @param {string} path The path.
   * @param {Record<string, unknown>} body The body.
   * @returns {Promise<AirstageParameters>} The `value` entries as strings (65535 and non-strings become null).
   * @throws {AirstageError} NETWORK, HTTP or RESPONSE.
   */
  private async post(hostname: string, path: string, body: Record<string, unknown>): Promise<AirstageParameters> {
    const host = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
    let response: Response;
    try {
      response = await this.fetchFunction(`http://${host}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': airstageDefaults.userAgent },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new AirstageError('NETWORK', `Cannot reach the Airstage adapter at ${hostname} (${path}): ${error instanceof Error ? error.message : String(error)}`);
    }
    const text = await response.text();
    if (response.status < 200 || response.status >= 300)
      throw new AirstageError('HTTP', `The Airstage adapter at ${hostname} answered ${path} with HTTP ${response.status}`, response.status);
    let parsed: unknown;
    try {
      parsed = text === '' ? {} : JSON.parse(text);
    } catch {
      throw new AirstageError('RESPONSE', `The Airstage adapter at ${hostname} answered ${path} with a body that is not JSON`, response.status);
    }
    if (!isRecord(parsed)) return {};
    const { result, value, error } = parsed;
    if (typeof result === 'string' && result !== lanApi.resultOk) {
      throw new AirstageError(
        'RESPONSE',
        `The Airstage adapter at ${hostname} answered ${path} with result "${result}"${typeof error === 'string' && error !== '' ? ` (${error})` : ''}`,
        response.status,
      );
    }
    const parameters: AirstageParameters = {};
    if (!isRecord(value)) return parameters;
    for (const [name, raw] of Object.entries(value)) parameters[name] = typeof raw === 'string' && raw !== '65535' ? raw : null;
    return parameters;
  }
}
