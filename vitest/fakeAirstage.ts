/**
 * @file vitest/fakeAirstage.ts
 * @description A fake Airstage cloud for the tests: a fetch function answering the apiv1 calls the way the original plugin expects.
 * @author Valentin Krastev
 */

/* oxlint-disable typescript/no-unsafe-type-assertion */
/* oxlint-disable typescript/require-await */

import type { MatterbridgeEndpoint } from 'matterbridge';
import type { ActionContext } from 'matterbridge/matter';
import type { Mock } from 'vitest';

import type { FetchFunction } from '../src/airstage/cloudClient.js';

/** One call the fake cloud received. */
export interface FakeCall {
  method: string;
  host: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
}

/** The fake cloud. */
export interface FakeCloud {
  fetch: Mock<FetchFunction>;
  calls: FakeCall[];
  /** The parameters of each device, by device ID. */
  devices: Map<string, { deviceName: string; parameters: Record<string, string> }>;
  email: string;
  password: string;
  /** The expiresIn (s) of the tokens issued. */
  expiresIn: number;
  /** How many reads of a request answer "waiting" before "complete". */
  waitingReads: number;
  /** When true, the next authorized call answers 403 AIRSTAGE_COMMON_TOKEN_INVALID. */
  rejectNextToken: boolean;
  /** When true, a completed request reports no parameters. */
  emptyRequestParameters: boolean;
  /** The access token currently valid. */
  validToken: string | undefined;
}

export const deviceId = 'A0B1C2D3E4F5';

/**
 * The parameters of the fixture device: on, Heat, 22.0 °C set, 20.5 °C indoor, Medium fan
 *
 * @returns {Record<string, string>} The parameters by name.
 */
export function fixtureParameters(): Record<string, string> {
  return {
    iu_model: 'ASYG09KMTE',
    iu_onoff: '1',
    iu_op_mode: '4',
    iu_set_tmp: '220',
    iu_indoor_tmp: '7050',
    iu_fan_spd: '8',
    iu_af_dir_vrt: '2',
    iu_af_swg_vrt: '0',
    iu_powerful: '0',
    iu_economy: '0',
    iu_fan_ctrl: '65535',
    iu_min_heat: '0',
  };
}

/**
 * Turn parameters into the list the API answers with
 *
 * @param {Record<string, string>} parameters The parameters by name.
 * @returns {Array<{ name: string; value: string }>} The list.
 */
function toList(parameters: Record<string, string>): Array<{ name: string; value: string }> {
  return Object.entries(parameters).map(([name, value]) => ({ name, value }));
}

/**
 * Make a JSON response
 *
 * @param {number} status The HTTP status.
 * @param {unknown} body The body.
 * @returns {Response} The response.
 */
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/**
 * Create a fake Airstage cloud with one device
 *
 * @returns {FakeCloud} The fake cloud.
 */
export function createFakeCloud(): FakeCloud {
  let tokenCount = 0;
  let requestCount = 0;
  const requests = new Map<string, { deviceId: string; reads: number }>();
  const cloud: FakeCloud = {
    fetch: vi.fn<FetchFunction>(),
    calls: [],
    devices: new Map([[deviceId, { deviceName: 'Living Room', parameters: fixtureParameters() }]]),
    email: 'user@example.com',
    password: 'secret',
    expiresIn: 3600,
    waitingReads: 1,
    rejectNextToken: false,
    emptyRequestParameters: false,
    validToken: undefined,
  };
  const issueTokens = (): Response => {
    tokenCount++;
    cloud.validToken = `access-${tokenCount}`;
    return json(200, { accessToken: cloud.validToken, refreshToken: `refresh-${tokenCount}`, expiresIn: cloud.expiresIn });
  };
  cloud.fetch.mockImplementation(async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    const headers = { ...(init.headers as Record<string, string>) };
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const method = init.method ?? 'GET';
    cloud.calls.push({ method, host: parsed.host, path: parsed.pathname, query: Object.fromEntries(parsed.searchParams), headers, body });
    const path = parsed.pathname;

    if (method === 'POST' && path === '/apiv1/users/sign_in') {
      const user = (body as { user: { email: string; password: string } }).user;
      if (user.email !== cloud.email || user.password !== cloud.password) return json(401, { messageCode: 'AIRSTAGE_POST_USERS_SIGNIN_EMAIL_PASSWORD_INVALID' });
      return issueTokens();
    }
    if (cloud.rejectNextToken || headers.authorization !== `Bearer ${cloud.validToken}`) {
      cloud.rejectNextToken = false;
      return json(403, { messageCode: 'AIRSTAGE_COMMON_TOKEN_INVALID' });
    }
    if (method === 'POST' && path === '/apiv1/users/me/refresh_token') return issueTokens();
    if (method === 'GET' && path === '/apiv1/devices/all') {
      return json(200, {
        devices: [...cloud.devices.entries()].map(([id, device]) => ({
          deviceId: id,
          deviceName: device.deviceName,
          connectionStatus: 'Online',
          parameters: toList(device.parameters),
        })),
      });
    }
    const setMatch = /^\/apiv1\/devices\/([^/]+)\/set_parameters_request$/.exec(path);
    if (method === 'POST' && setMatch !== null) {
      const device = cloud.devices.get(setMatch[1]);
      if (device === undefined) return json(404, { messageCode: 'NOT_FOUND' });
      const { parameters } = body as { deviceSubId: string; parameters: Array<{ name: string; desiredValue: string }> };
      for (const parameter of parameters) device.parameters[parameter.name] = parameter.desiredValue;
      requestCount++;
      requests.set(`req-${requestCount}`, { deviceId: setMatch[1], reads: 0 });
      return json(200, { reqId: `req-${requestCount}` });
    }
    const requestMatch = /^\/apiv1\/devices\/([^/]+)\/requests\/([^/]+)$/.exec(path);
    if (method === 'GET' && requestMatch !== null) {
      const request = requests.get(requestMatch[2]);
      if (request === undefined) return json(404, {});
      request.reads++;
      if (request.reads <= cloud.waitingReads) return json(200, { status: 'waiting' });
      const device = cloud.devices.get(request.deviceId);
      return json(200, { status: 'complete', result: 'success', parameters: cloud.emptyRequestParameters || device === undefined ? [] : toList(device.parameters) });
    }
    return json(404, { messageCode: 'NOT_FOUND' });
  });
  return cloud;
}

/**
 * The parameter writes the fake cloud received, in order
 *
 * @param {FakeCloud} cloud The fake cloud.
 * @returns {Array<{ name: string; value: string }>} The writes.
 */
export function writesOf(cloud: FakeCloud): Array<{ name: string; value: string }> {
  return cloud.calls
    .filter((call) => call.method === 'POST' && call.path.endsWith('/set_parameters_request'))
    .map((call) => {
      const parameter = (call.body as { parameters: Array<{ name: string; desiredValue: string }> }).parameters[0];
      return { name: parameter.name, value: parameter.desiredValue };
    });
}

const online = { fabric: 1 } as unknown as ActionContext;

/**
 * Write an attribute the way a controller does: the value lands, then the change is announced with a fabric
 *
 * @param {MatterbridgeEndpoint | undefined} endpoint The endpoint.
 * @param {string} cluster The cluster name.
 * @param {string} attribute The attribute name.
 * @param {unknown} value The value to write.
 * @returns {Promise<void>} Resolves when the change is announced.
 */
export async function writeAsController(endpoint: MatterbridgeEndpoint | undefined, cluster: string, attribute: string, value: unknown): Promise<void> {
  if (endpoint === undefined) throw new Error('The endpoint is missing');
  const previous: unknown = endpoint.getAttribute(cluster, attribute);
  await endpoint.setAttribute(cluster, attribute, value as never);
  const events = endpoint.eventsOf(cluster.charAt(0).toLowerCase() + cluster.slice(1)) as Record<string, { emit: (...parameters: unknown[]) => void } | undefined>;
  events[`${attribute}$Changed`]?.emit(value, previous, online);
}

/** One call a fake LAN adapter received. */
export interface FakeLanCall {
  host: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** Fake Airstage Wi-Fi adapters on the LAN, by host. */
export interface FakeLan {
  fetch: Mock<FetchFunction>;
  calls: FakeLanCall[];
  adapters: Map<string, { deviceId: string; parameters: Record<string, string>; isDown: boolean }>;
}

export const lanHost = '192.168.30.50';
export const lanMac = '1c:ce:51:2c:a9:c9';
export const lanDeviceId = '1CCE512CA9C9';

/**
 * Create a fake LAN with one adapter at lanHost, answering GetParam and SetParam like the fixtures of the original plugin
 *
 * @returns {FakeLan} The fake LAN.
 */
export function createFakeLan(): FakeLan {
  const lan: FakeLan = {
    fetch: vi.fn<FetchFunction>(),
    calls: [],
    adapters: new Map([[lanHost, { deviceId: lanDeviceId, parameters: fixtureParameters(), isDown: false }]]),
  };
  lan.fetch.mockImplementation(async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>;
    lan.calls.push({ host: parsed.hostname, path: parsed.pathname, headers: { ...(init.headers as Record<string, string>) }, body });
    const adapter = lan.adapters.get(parsed.hostname);
    if (adapter === undefined || adapter.isDown) throw new TypeError('fetch failed');
    const envelope = { device_id: adapter.deviceId, device_sub_id: 0, req_id: '', modified_by: '', set_level: body.set_level, cause: '', result: 'OK', error: '' };
    if (body.device_id !== adapter.deviceId) return json(200, { ...envelope, result: 'NG', error: 'device_id mismatch' });
    if (parsed.pathname === '/GetParam') {
      const value = Object.fromEntries((body.list as string[]).map((name) => [name, adapter.parameters[name] ?? '65535']));
      return json(200, { value, read_res: 'ack', ...envelope });
    }
    if (parsed.pathname === '/SetParam') {
      const value = body.value as Record<string, string>;
      Object.assign(adapter.parameters, value);
      return json(200, { value, write_res: 'ack', read_res: 'ack', ...envelope });
    }
    return json(404, {});
  });
  return lan;
}

/**
 * The parameter writes a fake LAN received, in order
 *
 * @param {FakeLan} lan The fake LAN.
 * @returns {Array<{ name: string; value: string }>} The writes.
 */
export function lanWritesOf(lan: FakeLan): Array<{ name: string; value: string }> {
  return lan.calls
    .filter((call) => call.path === '/SetParam')
    .flatMap((call) => Object.entries(call.body.value as Record<string, string>).map(([name, value]) => ({ name, value })));
}
