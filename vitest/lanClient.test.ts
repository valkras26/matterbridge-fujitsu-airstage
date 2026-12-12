/**
 * @file vitest/lanClient.test.ts
 * @description This file contains the tests for the Airstage LAN client, against a mocked HTTP layer.
 * @author Valentin Krastev
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { AirstageLanClient, isValidMacAddress, lanDeviceIdOf, lanParameterNamesBesidesModel, postInOneWrite } from '../src/airstage/lanClient.js';
import { createFakeLan, type FakeLan, lanDeviceId, lanHost, lanMac, lanWritesOf } from './fakeAirstage.js';

describe('AirstageLanClient', () => {
  let lan: FakeLan;
  let client: AirstageLanClient;

  beforeEach(() => {
    lan = createFakeLan();
    client = new AirstageLanClient({ fetch: lan.fetch });
  });

  test('should derive the device ID from the MAC address like the original plugin', () => {
    expect(lanDeviceIdOf(lanMac)).toBe(lanDeviceId);
    expect(isValidMacAddress('1C:CE:51:2C:A9:C9')).toBe(true);
    expect(isValidMacAddress('1C-CE-51-2C-A9-C9')).toBe(false);
    expect(isValidMacAddress('1CCE512CA9C9')).toBe(false);
    expect(isValidMacAddress(null)).toBe(false);
  });

  test('should read the parameters with two GetParam requests, the model last', async () => {
    const parameters = await client.readParameters(lanHost, lanDeviceId);
    expect(lan.calls).toHaveLength(2);
    const [first, second] = lan.calls;
    expect(first.host).toBe(lanHost);
    expect(first.path).toBe('/GetParam');
    expect(first.headers['Content-Type']).toBe('application/json');
    expect(first.headers['User-Agent']).toContain('iPhone');
    expect(first.body).toEqual({ device_id: lanDeviceId, device_sub_id: '0', req_id: '', modified_by: '', set_level: '03', list: lanParameterNamesBesidesModel });
    expect(second.body.list).toEqual(['iu_model']);
    expect(parameters).toMatchObject({ iu_onoff: '1', iu_op_mode: '4', iu_set_tmp: '220', iu_indoor_tmp: '7050', iu_fan_spd: '8', iu_model: 'ASYG09KMTE' });
    // 65535 means not available
    expect(parameters.iu_fan_ctrl).toBeNull();
  });

  test('should skip the model request when asked', async () => {
    const parameters = await client.readParameters(lanHost, lanDeviceId, false);
    expect(lan.calls).toHaveLength(1);
    expect(parameters.iu_model).toBeUndefined();
  });

  test('should write a parameter with SetParam and return the echoed value', async () => {
    const reported = await client.setParameter(lanHost, lanDeviceId, 'iu_set_tmp', '235');
    expect(lan.calls[0].path).toBe('/SetParam');
    expect(lan.calls[0].body).toEqual({ device_id: lanDeviceId, device_sub_id: '0', req_id: '', modified_by: '', set_level: '02', value: { iu_set_tmp: '235' } });
    expect(lanWritesOf(lan)).toEqual([{ name: 'iu_set_tmp', value: '235' }]);
    expect(reported).toEqual({ iu_set_tmp: '235' });
    expect(lan.adapters.get(lanHost)?.parameters.iu_set_tmp).toBe('235');
  });

  test('should throw NETWORK when the adapter is unreachable', async () => {
    const adapter = lan.adapters.get(lanHost);
    if (adapter) adapter.isDown = true;
    await expect(client.readParameters(lanHost, lanDeviceId)).rejects.toMatchObject({ name: 'AirstageError', code: 'NETWORK' });
    await expect(client.setParameter(lanHost, lanDeviceId, 'iu_onoff', '0')).rejects.toMatchObject({ code: 'NETWORK' });
  });

  test('should throw RESPONSE when the adapter answers a result other than OK', async () => {
    await expect(client.readParameters(lanHost, '000000000000')).rejects.toMatchObject({ code: 'RESPONSE', message: expect.stringContaining('device_id mismatch') });
  });

  test('should throw HTTP on an error status and RESPONSE on a body that is not JSON', async () => {
    lan.fetch.mockResolvedValueOnce(new Response('', { status: 500 }));
    await expect(client.setParameter(lanHost, lanDeviceId, 'iu_onoff', '0')).rejects.toMatchObject({ code: 'HTTP', statusCode: 500 });
    lan.fetch.mockResolvedValueOnce(new Response('garbage', { status: 200 }));
    await expect(client.setParameter(lanHost, lanDeviceId, 'iu_onoff', '0')).rejects.toMatchObject({ code: 'RESPONSE' });
    lan.fetch.mockResolvedValueOnce(new Response('{"result":"OK"}', { status: 200 }));
    await expect(client.setParameter(lanHost, lanDeviceId, 'iu_onoff', '0')).resolves.toEqual({});
  });

  test('should put an IPv6 address in brackets', async () => {
    lan.fetch.mockResolvedValueOnce(new Response('{"result":"OK","value":{"iu_onoff":"1"}}', { status: 200 }));
    await client.setParameter('fe80::1', lanDeviceId, 'iu_onoff', '1');
    expect(lan.fetch.mock.calls.at(-1)?.[0]).toBe('http://[fe80::1]/SetParam');
  });
});

describe('postInOneWrite', () => {
  test('should send the body and its length, and give the answer as a Response', async () => {
    let received = '';
    let length: string | undefined;
    const server = http.createServer((request, response) => {
      length = request.headers['content-length'];
      request.on('data', (chunk: Buffer) => (received += chunk.toString('utf8')));
      request.on('end', () => response.end('{"result":"OK"}'));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const body = JSON.stringify({ device_id: 'A0B1C2D3E4F5', list: ['iu_onoff'] });
    const response = await postInOneWrite(`http://127.0.0.1:${port}/GetParam`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"result":"OK"}');
    expect(received).toBe(body);
    expect(length).toBe(String(Buffer.byteLength(body)));
  });

  test('should reject when the adapter cannot be reached', async () => {
    await expect(postInOneWrite('http://127.0.0.1:1/GetParam', { method: 'POST', body: '{}' })).rejects.toThrow();
  });
});
