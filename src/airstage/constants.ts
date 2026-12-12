/**
 * @file src/airstage/constants.ts
 * @description Constants of the Fujitsu Airstage cloud API (apiv1), ported from homebridge-fujitsu-airstage 4.0.0.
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

/** The Airstage account regions and the API host of each (src/airstage/cloud/apiv1/constants.js). */
export const airstageHosts = {
  us: 'bke.us.airstagelight.com',
  eu: 'bke.euro.airstagelight.com',
} as const;

/** An Airstage account region. */
export type AirstageRegion = keyof typeof airstageHosts;

/** The API paths used by the cloud client. `%1` is the device ID, `%2` the request ID. */
export const airstagePaths = {
  signIn: '/apiv1/users/sign_in',
  refreshToken: '/apiv1/users/me/refresh_token',
  usersMe: '/apiv1/users/me',
  devicesAll: '/apiv1/devices/all',
  deviceOne: '/apiv1/devices/%1',
  setParametersRequest: '/apiv1/devices/%1/set_parameters_request',
  requestOne: '/apiv1/devices/%1/requests/%2',
} as const;

/** The default values the original plugin sends. */
export const airstageDefaults = {
  devicesAllLimit: 100,
  osVersion: 'iOS 17.4.1',
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  /** The deviceSubId the original plugin always writes with. */
  deviceSubId: '0',
  /** Request timeout in ms (the original uses 30 s). */
  requestTimeoutMs: 30_000,
} as const;

/** The headers the original plugin sends on GET requests (minus accept-encoding, which fetch negotiates itself). */
export const requestHeadersGet: Readonly<Record<string, string>> = {
  'accept': 'application/json, text/plain, */*',
  'sec-fetch-site': 'cross-site',
  'sec-fetch-dest': 'empty',
  'accept-language': 'en-US,en;q=0.9',
  'sec-fetch-mode': 'cors',
};

/** The headers the original plugin sends on POST and PUT requests (minus accept-encoding and content-length, which fetch sets itself). */
export const requestHeadersPost: Readonly<Record<string, string>> = {
  'content-type': 'application/json',
  'accept': 'application/json, text/plain, */*',
  'sec-fetch-site': 'cross-site',
  'accept-language': 'en-US,en;q=0.9',
  'sec-fetch-mode': 'cors',
  'origin': 'file://',
  'sec-fetch-dest': 'empty',
};

/** The message codes the API answers with on a rejected login or token. */
export const airstageMessageCodes = {
  invalidLogin: 'AIRSTAGE_POST_USERS_SIGNIN_EMAIL_PASSWORD_INVALID',
  invalidToken: 'AIRSTAGE_COMMON_TOKEN_INVALID',
} as const;

/** The status of a set-parameters request while the device has not answered yet. */
export const requestStatusWaiting = 'waiting';

/** The parameter names (src/airstage/constants.js). */
export const airstageParameters = {
  model: 'iu_model',
  fanSpeed: 'iu_fan_spd',
  onOff: 'iu_onoff',
  setTemperature: 'iu_set_tmp',
  indoorTemperature: 'iu_indoor_tmp',
  operationMode: 'iu_op_mode',
  airflowVerticalDirection: 'iu_af_dir_vrt',
  airflowVerticalSwing: 'iu_af_swg_vrt',
  powerful: 'iu_powerful',
  economy: 'iu_economy',
  energySavingFan: 'iu_fan_ctrl',
  minimumHeat: 'iu_min_heat',
} as const;

/** The value the API reports for a parameter the device does not have. */
export const parameterNotAvailable = '65535';

/** The values of iu_onoff. */
export const powerValues = { off: '0', on: '1' } as const;

/** The operation modes of the indoor unit. */
export type OperationMode = 'AUTO' | 'COOL' | 'DRY' | 'FAN' | 'HEAT';

/** The fan speeds of the indoor unit. */
export type FanSpeed = 'AUTO' | 'QUIET' | 'LOW' | 'MEDIUM' | 'HIGH';

/** iu_op_mode value by operation mode. */
export const operationModeValues: Readonly<Record<OperationMode, string>> = {
  AUTO: '0',
  COOL: '1',
  DRY: '2',
  FAN: '3',
  HEAT: '4',
};

/** iu_fan_spd value by fan speed. */
export const fanSpeedValues: Readonly<Record<FanSpeed, string>> = {
  AUTO: '0',
  QUIET: '2',
  LOW: '5',
  MEDIUM: '8',
  HIGH: '11',
};

/**
 * The set temperatures the indoor unit accepts, in °C: 10 (minimum heat) and 16 to 30 in 0.5 steps
 * (the keys of CELSIUS_TO_FAHRENHEIT_MAP in the original).
 */
export const validCelsiusSetpoints: readonly number[] = [10, ...Array.from({ length: 29 }, (_, index) => 16 + index * 0.5)];

/** The setpoint limits exposed to Matter, in °C. */
export const setpointLimits = { min: 16, max: 30 } as const;
