/**
 * @file vitest/cloudClient.test.ts
 * @description This file contains the tests for the Airstage cloud client, against a mocked HTTP layer.
 * @author Valentin Krastev
 */

import { AirstageCloudClient, AirstageError } from '../src/airstage/cloudClient.js';
import { createFakeCloud, deviceId, type FakeCloud, writesOf } from './fakeAirstage.js';

/**
 * Create a client of the fake cloud
 *
 * @param {FakeCloud} cloud The fake cloud.
 * @param {Partial<ConstructorParameters<typeof AirstageCloudClient>[0]>} [overrides] Options to override.
 * @returns {AirstageCloudClient} The client.
 */
function createClient(cloud: FakeCloud, overrides: Partial<ConstructorParameters<typeof AirstageCloudClient>[0]> = {}): AirstageCloudClient {
  return new AirstageCloudClient({
    region: 'eu',
    country: 'Bulgaria',
    language: 'en',
    email: cloud.email,
    password: cloud.password,
    fetch: cloud.fetch,
    requestPollDelayMs: 0,
    ...overrides,
  });
}

describe('AirstageCloudClient', () => {
  let cloud: FakeCloud;

  beforeEach(() => {
    cloud = createFakeCloud();
  });

  test('should sign in on the EU host with the body the original plugin sends', async () => {
    const client = createClient(cloud);
    await client.signIn();
    expect(client.isSignedIn).toBe(true);
    const call = cloud.calls[0];
    expect(call.method).toBe('POST');
    expect(call.host).toBe('bke.euro.airstagelight.com');
    expect(call.path).toBe('/apiv1/users/sign_in');
    expect(call.headers.authorization).toBeUndefined();
    expect(call.headers['user-agent']).toContain('iPhone');
    expect(call.headers['content-type']).toBe('application/json');
    const user = (call.body as { user: Record<string, string> }).user;
    expect(user).toMatchObject({ country: 'Bulgaria', email: 'user@example.com', language: 'en', osVersion: 'iOS 17.4.1', password: 'secret' });
    expect(user.deviceToken).toMatch(/^[0-9a-f]{22}:[0-9a-f]{140}$/);
    expect(user.ssid).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('should use the US host when the region is us', async () => {
    await createClient(cloud, { region: 'us' }).signIn();
    expect(cloud.calls[0].host).toBe('bke.us.airstagelight.com');
  });

  test('should reject an unknown region', () => {
    expect(() => createClient(cloud, { region: 'asia' as never })).toThrow('Unknown Airstage region "asia"');
  });

  test('should throw INVALID_LOGIN when the password is wrong', async () => {
    const client = createClient(cloud, { password: 'wrong' });
    await expect(client.signIn()).rejects.toMatchObject({ code: 'INVALID_LOGIN', statusCode: 401 });
    expect(client.isSignedIn).toBe(false);
  });

  test('should list the devices with their parameters and the bearer token', async () => {
    const client = createClient(cloud);
    const devices = await client.listDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ deviceId, deviceName: 'Living Room', connectionStatus: 'Online' });
    expect(devices[0].parameters.iu_set_tmp).toBe('220');
    // 65535 means not available
    expect(devices[0].parameters.iu_fan_ctrl).toBeNull();
    const list = cloud.calls.find((call) => call.path === '/apiv1/devices/all');
    expect(list?.query).toEqual({ limit: '100' });
    expect(list?.headers.authorization).toBe('Bearer access-1');
  });

  test('should sign in again and retry once when the token is rejected', async () => {
    const client = createClient(cloud);
    await client.signIn();
    cloud.rejectNextToken = true;
    const devices = await client.listDevices();
    expect(devices).toHaveLength(1);
    expect(cloud.calls.filter((call) => call.path === '/apiv1/users/sign_in')).toHaveLength(2);
  });

  test('should refresh the token when it is about to expire', async () => {
    cloud.expiresIn = 60; // within the 5 minute margin
    const client = createClient(cloud);
    await client.signIn();
    await client.listDevices();
    const refresh = cloud.calls.find((call) => call.path === '/apiv1/users/me/refresh_token');
    expect(refresh?.body).toEqual({ user: { refreshToken: 'refresh-1' } });
    expect(refresh?.headers.authorization).toBe('Bearer access-1');
    expect(cloud.calls.at(-1)?.headers.authorization).toBe('Bearer access-2');
  });

  test('should fall back to a sign-in when the refresh is rejected', async () => {
    cloud.expiresIn = 60;
    const client = createClient(cloud);
    await client.signIn();
    cloud.rejectNextToken = true; // the refresh call
    await client.listDevices();
    expect(cloud.calls.map((call) => call.path)).toEqual(['/apiv1/users/sign_in', '/apiv1/users/me/refresh_token', '/apiv1/users/sign_in', '/apiv1/devices/all']);
  });

  test('should write a parameter and wait while the request is waiting', async () => {
    cloud.waitingReads = 2;
    const client = createClient(cloud);
    const reported = await client.setParameter(deviceId, 'iu_set_tmp', '235');
    expect(writesOf(cloud)).toEqual([{ name: 'iu_set_tmp', value: '235' }]);
    const post = cloud.calls.find((call) => call.path.endsWith('/set_parameters_request'));
    expect(post?.path).toBe(`/apiv1/devices/${deviceId}/set_parameters_request`);
    expect(post?.body).toEqual({ deviceSubId: '0', parameters: [{ desiredValue: '235', name: 'iu_set_tmp' }] });
    expect(cloud.calls.filter((call) => call.path === `/apiv1/devices/${deviceId}/requests/req-1`)).toHaveLength(3);
    expect(reported.iu_set_tmp).toBe('235');
  });

  test('should give up when the request keeps waiting', async () => {
    cloud.waitingReads = 10;
    const client = createClient(cloud, { requestPollMaxAttempts: 3 });
    await expect(client.setParameter(deviceId, 'iu_onoff', '0')).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
  });

  test('should report a network failure as NETWORK', async () => {
    cloud.fetch.mockRejectedValueOnce(new TypeError('fetch failed'));
    const client = createClient(cloud);
    const error: unknown = await client.signIn().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AirstageError);
    expect(error).toMatchObject({ code: 'NETWORK' });
  });

  test('should report a body that is not JSON as RESPONSE, and an HTTP error as HTTP', async () => {
    const client = createClient(cloud);
    cloud.fetch.mockResolvedValueOnce(new Response('<html>', { status: 502 }));
    await expect(client.signIn()).rejects.toMatchObject({ code: 'RESPONSE', statusCode: 502 });
    cloud.fetch.mockResolvedValueOnce(new Response('', { status: 500 }));
    await expect(client.signIn()).rejects.toMatchObject({ code: 'HTTP', statusCode: 500 });
  });

  test('should skip listed devices without a device ID', () => {
    expect(AirstageCloudClient.parseDevice({ deviceName: 'x' })).toBeUndefined();
    expect(AirstageCloudClient.parseDevice(null)).toBeUndefined();
    expect(AirstageCloudClient.parseDevice({ deviceId: 'ID1', parameters: [{ name: 'iu_onoff', value: '1' }, { value: '2' }] })).toEqual({
      deviceId: 'ID1',
      deviceName: 'ID1',
      parameters: { iu_onoff: '1' },
    });
  });
});
