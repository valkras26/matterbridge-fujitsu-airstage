/**
 * @file src/airstage/cloudClient.ts
 * @description Fujitsu Airstage cloud client (apiv1), ported to TypeScript from homebridge-fujitsu-airstage 4.0.0.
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

import { randomBytes, randomUUID } from 'node:crypto';

import {
  airstageDefaults,
  airstageHosts,
  airstageMessageCodes,
  airstagePaths,
  type AirstageRegion,
  requestHeadersGet,
  requestHeadersPost,
  requestStatusWaiting,
} from './constants.js';
import { type AirstageDevice, type AirstageParameters, isRecord, parseParameterList } from './state.js';

/** The fetch function the client calls: the global fetch, or a mock in the tests. */
export type FetchFunction = (url: string, init: RequestInit) => Promise<Response>;

/** The kinds of error the client throws. */
export type AirstageErrorCode = 'CONFIG' | 'INVALID_LOGIN' | 'INVALID_TOKEN' | 'HTTP' | 'NETWORK' | 'RESPONSE' | 'REQUEST_TIMEOUT';

/** An error of the Airstage cloud client. */
export class AirstageError extends Error {
  /**
   * Create an error of the Airstage cloud client
   *
   * @param {AirstageErrorCode} code What went wrong.
   * @param {string} message The description.
   * @param {number} [statusCode] The HTTP status, when the API answered.
   */
  constructor(
    readonly code: AirstageErrorCode,
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = 'AirstageError';
  }
}

/** The options of the cloud client. */
export interface AirstageCloudOptions {
  /** The account region: `us` or `eu`. */
  region: AirstageRegion;
  /** The country of the account, such as "Bulgaria". */
  country: string;
  /** The language code of the account, such as "en". */
  language: string;
  /** The account email. */
  email: string;
  /** The account password. */
  password: string;
  /** The fetch function. Defaults to the global fetch. */
  fetch?: FetchFunction;
  /** The wait between two reads of a pending set-parameters request, in ms. Defaults to 1000. */
  requestPollDelayMs?: number;
  /** How many times a pending set-parameters request is read before giving up. Defaults to 20. */
  requestPollMaxAttempts?: number;
  /** Refresh the access token when it expires within this many ms. Defaults to 5 minutes. */
  tokenRefreshMarginMs?: number;
}

/** An answer of the API. */
interface ApiResult {
  statusCode: number;
  body: Record<string, unknown> | null;
}

/**
 * Wait for a while
 *
 * @param {number} ms The time to wait in ms.
 * @returns {Promise<void>} Resolves after the wait.
 */
async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * The Airstage cloud client: sign-in, token refresh, device listing and parameter writes.
 *
 * Every call is serialized: the API is called one request at a time, as the Airstage app does.
 */
export class AirstageCloudClient {
  private readonly fetchFunction: FetchFunction;
  private readonly requestPollDelayMs: number;
  private readonly requestPollMaxAttempts: number;
  private readonly tokenRefreshMarginMs: number;
  private accessToken: string | undefined;
  private accessTokenExpiry: number | undefined;
  private refreshToken: string | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  /**
   * Create a cloud client
   *
   * @param {AirstageCloudOptions} options The account and the timings.
   * @throws {AirstageError} CONFIG when the region is not `us` or `eu`.
   */
  constructor(private readonly options: AirstageCloudOptions) {
    if (!Object.hasOwn(airstageHosts, options.region)) throw new AirstageError('CONFIG', `Unknown Airstage region "${options.region}": use "us" or "eu"`);
    this.fetchFunction = options.fetch ?? (async (url: string, init: RequestInit): Promise<Response> => fetch(url, init));
    this.requestPollDelayMs = options.requestPollDelayMs ?? 1000;
    this.requestPollMaxAttempts = options.requestPollMaxAttempts ?? 20;
    this.tokenRefreshMarginMs = options.tokenRefreshMarginMs ?? 5 * 60 * 1000;
  }

  /**
   * Tell whether the client holds an access token
   *
   * @returns {boolean} True after a successful sign-in or refresh.
   */
  get isSignedIn(): boolean {
    return this.accessToken !== undefined;
  }

  /**
   * Sign in with the email and the password (POST /apiv1/users/sign_in)
   *
   * @returns {Promise<void>} Resolves when the tokens are stored.
   * @throws {AirstageError} INVALID_LOGIN when the API rejects the credentials, or another code on failure.
   */
  async signIn(): Promise<void> {
    await this.enqueue(async () => this.signInNow());
  }

  /**
   * List the devices of the account (GET /apiv1/devices/all?limit=100)
   *
   * @returns {Promise<AirstageDevice[]>} The devices with their parameters.
   * @throws {AirstageError} When the API cannot be reached or rejects the call.
   */
  async listDevices(): Promise<AirstageDevice[]> {
    return this.enqueue(async () => {
      const result = await this.authorized(async () => this.request('GET', airstagePaths.devicesAll, undefined, { limit: String(airstageDefaults.devicesAllLimit) }));
      const devices = result.body?.devices;
      if (!Array.isArray(devices)) throw new AirstageError('RESPONSE', 'The device list has no "devices" array');
      return (devices as unknown[]).flatMap((device) => {
        const parsed = AirstageCloudClient.parseDevice(device);
        return parsed === undefined ? [] : [parsed];
      });
    });
  }

  /**
   * Write one parameter and wait until the device applied it
   *
   * POST /apiv1/devices/{deviceId}/set_parameters_request, then GET /apiv1/devices/{deviceId}/requests/{reqId}
   * until its status is no longer "waiting", as the original plugin does.
   *
   * @param {string} deviceId The device ID.
   * @param {string} name The parameter name, such as `iu_onoff`.
   * @param {string} value The raw value, such as "1".
   * @returns {Promise<AirstageParameters>} The parameters the completed request reports (may be empty).
   * @throws {AirstageError} REQUEST_TIMEOUT when the device does not answer in time, or another code on failure.
   */
  async setParameter(deviceId: string, name: string, value: string): Promise<AirstageParameters> {
    return this.enqueue(async () => {
      const path = airstagePaths.setParametersRequest.replace('%1', encodeURIComponent(deviceId));
      const body = { deviceSubId: airstageDefaults.deviceSubId, parameters: [{ desiredValue: value, name }] };
      const posted = await this.authorized(async () => this.request('POST', path, body));
      const requestId = posted.body?.reqId;
      if (typeof requestId !== 'string' && typeof requestId !== 'number') throw new AirstageError('RESPONSE', `The set_parameters_request for ${name} returned no reqId`);
      return this.waitForRequest(deviceId, String(requestId), name);
    });
  }

  /**
   * Read a set-parameters request until it is no longer waiting
   *
   * @param {string} deviceId The device ID.
   * @param {string} requestId The request ID.
   * @param {string} name The parameter name, for the error message.
   * @returns {Promise<AirstageParameters>} The parameters of the completed request.
   * @throws {AirstageError} REQUEST_TIMEOUT after `requestPollMaxAttempts` reads.
   */
  private async waitForRequest(deviceId: string, requestId: string, name: string): Promise<AirstageParameters> {
    const path = airstagePaths.requestOne.replace('%1', encodeURIComponent(deviceId)).replace('%2', encodeURIComponent(requestId));
    for (let attempt = 1; attempt <= this.requestPollMaxAttempts; attempt++) {
      await sleep(this.requestPollDelayMs);
      const result = await this.authorized(async () => this.request('GET', path));
      if (result.body?.status !== requestStatusWaiting) return parseParameterList(result.body?.parameters);
    }
    throw new AirstageError('REQUEST_TIMEOUT', `The device did not apply ${name} after ${this.requestPollMaxAttempts} reads`);
  }

  /**
   * Parse a device of the device list
   *
   * @param {unknown} device The device as the API lists it.
   * @returns {AirstageDevice | undefined} The device, or undefined when it has no device ID.
   */
  static parseDevice(device: unknown): AirstageDevice | undefined {
    if (!isRecord(device)) return undefined;
    const { deviceId, deviceName, connectionStatus, parameters } = device;
    if (typeof deviceId !== 'string' || deviceId === '') return undefined;
    return {
      deviceId,
      deviceName: typeof deviceName === 'string' && deviceName !== '' ? deviceName : deviceId,
      ...(typeof connectionStatus === 'string' ? { connectionStatus } : {}),
      parameters: parseParameterList(parameters),
    };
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
   * Make an authorized call: sign in or refresh the token first when needed, and sign in again once when the token is rejected
   *
   * @param {() => Promise<ApiResult>} call The call.
   * @returns {Promise<ApiResult>} The answer.
   * @throws {AirstageError} INVALID_TOKEN when the token is still rejected after a new sign-in.
   */
  private async authorized(call: () => Promise<ApiResult>): Promise<ApiResult> {
    await this.ensureToken();
    let result = await call();
    if (AirstageCloudClient.isInvalidToken(result)) {
      this.clearTokens();
      await this.signInNow();
      result = await call();
      if (AirstageCloudClient.isInvalidToken(result)) throw new AirstageError('INVALID_TOKEN', 'The Airstage API rejected the access token', result.statusCode);
    }
    AirstageCloudClient.assertOk(result);
    return result;
  }

  /**
   * Make sure an access token is held and not about to expire
   *
   * Edge cases:
   *  - No token: sign in.
   *  - Token expiring within the margin: refresh it, and sign in when the refresh fails.
   *
   * @returns {Promise<void>} Resolves when a valid token is held.
   */
  private async ensureToken(): Promise<void> {
    if (this.accessToken === undefined) {
      await this.signInNow();
      return;
    }
    if (this.accessTokenExpiry === undefined || this.accessTokenExpiry - Date.now() > this.tokenRefreshMarginMs) return;
    try {
      await this.refreshNow();
    } catch {
      this.clearTokens();
      await this.signInNow();
    }
  }

  /**
   * Sign in now (POST /apiv1/users/sign_in), outside the queue
   *
   * @returns {Promise<void>} Resolves when the tokens are stored.
   * @throws {AirstageError} INVALID_LOGIN when the credentials are rejected.
   */
  private async signInNow(): Promise<void> {
    const body = {
      user: {
        country: this.options.country,
        deviceToken: `${randomBytes(11).toString('hex')}:${randomBytes(70).toString('hex')}`,
        email: this.options.email,
        language: this.options.language,
        osVersion: airstageDefaults.osVersion,
        password: this.options.password,
        ssid: randomUUID(),
      },
    };
    const result = await this.request('POST', airstagePaths.signIn, body, undefined, false);
    if (result.statusCode === 401 || result.body?.messageCode === airstageMessageCodes.invalidLogin) {
      throw new AirstageError('INVALID_LOGIN', 'Invalid Airstage email or password', result.statusCode);
    }
    AirstageCloudClient.assertOk(result);
    this.storeTokens(result);
  }

  /**
   * Refresh the access token now (POST /apiv1/users/me/refresh_token), outside the queue
   *
   * @returns {Promise<void>} Resolves when the new tokens are stored.
   * @throws {AirstageError} When there is no refresh token or the API rejects it.
   */
  private async refreshNow(): Promise<void> {
    if (this.refreshToken === undefined) throw new AirstageError('INVALID_TOKEN', 'No refresh token');
    const result = await this.request('POST', airstagePaths.refreshToken, { user: { refreshToken: this.refreshToken } });
    if (AirstageCloudClient.isInvalidToken(result)) throw new AirstageError('INVALID_TOKEN', 'The Airstage API rejected the refresh token', result.statusCode);
    AirstageCloudClient.assertOk(result);
    this.storeTokens(result);
  }

  /**
   * Store the tokens of a sign-in or refresh answer (`_storeAccessToken`)
   *
   * @param {ApiResult} result The answer: `{ accessToken, expiresIn (s), refreshToken }`.
   * @returns {void}
   * @throws {AirstageError} RESPONSE when the answer has no access token.
   */
  private storeTokens(result: ApiResult): void {
    const { accessToken, expiresIn, refreshToken } = result.body ?? {};
    if (typeof accessToken !== 'string' || accessToken === '') throw new AirstageError('RESPONSE', 'The Airstage API returned no access token', result.statusCode);
    this.accessToken = accessToken;
    this.accessTokenExpiry = typeof expiresIn === 'number' && Number.isFinite(expiresIn) ? Date.now() + expiresIn * 1000 : undefined;
    this.refreshToken = typeof refreshToken === 'string' && refreshToken !== '' ? refreshToken : undefined;
  }

  /**
   * Forget the tokens
   *
   * @returns {void}
   */
  private clearTokens(): void {
    this.accessToken = undefined;
    this.accessTokenExpiry = undefined;
    this.refreshToken = undefined;
  }

  /**
   * Tell whether the API rejected the token (`_isInvalidTokenResult`)
   *
   * @param {ApiResult} result The answer.
   * @returns {boolean} True on HTTP 403 or the AIRSTAGE_COMMON_TOKEN_INVALID message code.
   */
  private static isInvalidToken(result: ApiResult): boolean {
    return result.statusCode === 403 || result.body?.messageCode === airstageMessageCodes.invalidToken;
  }

  /**
   * Throw when the API did not answer with a 2xx status
   *
   * @param {ApiResult} result The answer.
   * @returns {void}
   * @throws {AirstageError} HTTP when the status is not 2xx.
   */
  private static assertOk(result: ApiResult): void {
    if (result.statusCode < 200 || result.statusCode >= 300) {
      const messageCode = typeof result.body?.messageCode === 'string' ? ` (${result.body.messageCode})` : '';
      throw new AirstageError('HTTP', `The Airstage API answered HTTP ${result.statusCode}${messageCode}`, result.statusCode);
    }
  }

  /**
   * Send one HTTPS request to the API host of the region
   *
   * @param {'GET' | 'POST' | 'PUT'} method The method.
   * @param {string} path The path.
   * @param {unknown} [body] The JSON body of a POST or PUT.
   * @param {Record<string, string>} [query] The query string parameters.
   * @param {boolean} [withToken] Whether to send the access token. Defaults to true.
   * @returns {Promise<ApiResult>} The status and the parsed JSON body (null when empty).
   * @throws {AirstageError} NETWORK when the API cannot be reached, RESPONSE when the body is not JSON.
   */
  private async request(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, query?: Record<string, string>, withToken: boolean = true): Promise<ApiResult> {
    const url = `https://${airstageHosts[this.options.region]}${path}${query === undefined ? '' : `?${new URLSearchParams(query).toString()}`}`;
    const headers: Record<string, string> = { ...(method === 'GET' ? requestHeadersGet : requestHeadersPost), 'user-agent': airstageDefaults.userAgent };
    if (withToken && this.accessToken !== undefined) headers.authorization = `Bearer ${this.accessToken}`;
    let response: Response;
    try {
      response = await this.fetchFunction(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(airstageDefaults.requestTimeoutMs),
      });
    } catch (error) {
      throw new AirstageError('NETWORK', `Cannot reach the Airstage API (${method} ${path}): ${error instanceof Error ? error.message : String(error)}`);
    }
    const text = await response.text();
    if (text === '') return { statusCode: response.status, body: null };
    try {
      const parsed: unknown = JSON.parse(text);
      return { statusCode: response.status, body: isRecord(parsed) ? parsed : null };
    } catch {
      throw new AirstageError('RESPONSE', `The Airstage API answered ${method} ${path} with HTTP ${response.status} and a body that is not JSON`, response.status);
    }
  }
}
