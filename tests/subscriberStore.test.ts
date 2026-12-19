import { afterEach, describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import {
  buildChangeNotificationTag,
  loadSubscribers,
  removeSubscriberByEndpoint,
  sendPushPayload,
} from '../server/services/notificationScheduler';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('server subscriber store', () => {
  it('reads subscribers from the private store with the shared secret', async () => {
    vi.stubEnv('SUBS_API_URL', 'https://subs.example/');
    vi.stubEnv('SUBS_SECRET', 's'.repeat(40));
    const seen: Array<{ url: string; auth: string }> = [];
    vi.stubGlobal('fetch', async (url: string, init: any) => {
      seen.push({ url, auth: init.headers.Authorization });
      return new Response(JSON.stringify({ subscribers: [{ id: 'x', addresses: [] }] }), { status: 200 });
    });
    const list = await loadSubscribers();
    expect(list).toHaveLength(1);
    expect(seen[0].url).toBe('https://subs.example/internal/subscribers');
    expect(seen[0].auth).toBe(`Bearer ${'s'.repeat(40)}`);
  });

  it('retries transient timeouts/5xx and succeeds if a subsequent attempt works', async () => {
    vi.useFakeTimers();
    vi.stubEnv('SUBS_API_URL', 'https://subs.example');
    vi.stubEnv('SUBS_SECRET', 's'.repeat(40));
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls++;
      if (calls === 1) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      if (calls === 2) return new Response('{}', { status: 503 });
      return new Response(JSON.stringify({ subscribers: [{ id: 'ok', addresses: [] }] }), { status: 200 });
    });
    const p = loadSubscribers();
    await vi.runAllTimersAsync();
    const list = await p;
    expect(calls).toBe(3);
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('ok');
  });

  it('fails fast on 4xx without retrying', async () => {
    vi.stubEnv('SUBS_API_URL', 'https://subs.example');
    vi.stubEnv('SUBS_SECRET', 's'.repeat(40));
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls++;
      return new Response('{}', { status: 401 });
    });
    await expect(loadSubscribers()).rejects.toThrow(/HTTP 401/);
    expect(calls).toBe(1);
  });

  it('fails loudly when the store is down (an outage must not look like "no subscribers")', async () => {
    vi.useFakeTimers();
    vi.stubEnv('SUBS_API_URL', 'https://subs.example');
    vi.stubEnv('SUBS_SECRET', 's'.repeat(40));
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 500 }));
    const assertion = expect(loadSubscribers()).rejects.toThrow(/HTTP 500/);
    await vi.runAllTimersAsync();
    await assertion;
  });

  it('refuses to run on GitHub Actions without the store configured', async () => {
    vi.stubEnv('GITHUB_ACTIONS', 'true');
    vi.stubEnv('SUBS_API_URL', '');
    vi.stubEnv('SUBS_SECRET', '');
    await expect(loadSubscribers()).rejects.toThrow(/not configured/);
  });

  it('asks the store to drop a dead endpoint', async () => {
    vi.stubEnv('SUBS_API_URL', 'https://subs.example');
    vi.stubEnv('SUBS_SECRET', 's'.repeat(40));
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (_u: string, init: any) => {
      bodies.push(String(init.body));
      return new Response('{}', { status: 200 });
    });
    await removeSubscriberByEndpoint('https://web.push.apple.com/dead');
    expect(JSON.parse(bodies[0])).toEqual({ endpoint: 'https://web.push.apple.com/dead' });
  });
});

describe('push notification tag and urgency', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('buildChangeNotificationTag is deterministic and unique per change hash', () => {
    const t1 = buildChangeNotificationTag('addr_1', 'hash-a');
    const t1Again = buildChangeNotificationTag('addr_1', 'hash-a');
    const t2 = buildChangeNotificationTag('addr_1', 'hash-b');

    expect(t1).toMatch(/^change-addr_1-[0-9a-f]{12}$/);
    expect(t1Again).toBe(t1);
    expect(t2).toMatch(/^change-addr_1-[0-9a-f]{12}$/);
    expect(t2).not.toBe(t1);
  });

  it('sendPushPayload sends notifications with urgency: high', async () => {
    vi.stubEnv('VAPID_PUBLIC_KEY', 'B'.repeat(87));
    vi.stubEnv('VAPID_PRIVATE_KEY', 'P'.repeat(43));
    vi.spyOn(webpush, 'setVapidDetails').mockImplementation(() => {});
    const sendSpy = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} } as any);

    const ok = await sendPushPayload(
      {
        endpoint: 'https://web.push.apple.com/test',
        keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) },
      },
      { title: 'Test', body: 'Body', tag: 'change-addr_1-0123456789ab' }
    );

    expect(ok).toBe(true);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0][2]).toEqual({ urgency: 'high' });
  });
});
