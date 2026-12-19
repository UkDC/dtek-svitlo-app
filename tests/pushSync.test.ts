import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  disablePush,
  ensurePushSubscription,
  getDeviceSubscriberId,
  isPushDesired,
  purgeLegacyGitHubToken,
  saveInviteCode,
  syncSubscriberState,
} from '../src/services/pushSyncService';

const quiet = { enabled: false, start: '23:00', end: '07:00' };
const addresses: any[] = [
  {
    id: 'a1', label: 'Дім', icon: '🏠', region: 'kem', city: 'м. Київ', street: 'вул. Таємна',
    house: '7', group: '13.1', notifyBeforeOff: true, notifyBeforeOn: true, notifyOnChange: true,
    createdAt: '2026-01-01T00:00:00Z',
  },
];
const sub: any = {
  toJSON: () => ({
    endpoint: 'https://web.push.apple.com/abc',
    keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) },
  }),
};

let store: Map<string, string>;
let calls: Array<{ url: string; init: any }>;

beforeEach(() => {
  store = new Map();
  calls = [];
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal('window', {
    location: { hash: '', pathname: '/', search: '' },
    history: { replaceState: () => {} },
  });
});
afterEach(() => vi.unstubAllGlobals());

function stubFetch(handler: (url: string, init: any) => Response) {
  vi.stubGlobal('fetch', async (url: string, init: any) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  });
}
const subsCalls = () => calls.filter((c) => c.url.endsWith('/subscribe') && c.url.startsWith('https://'));

describe('push subscription sync (private store)', () => {
  it('does nothing in the cloud without an invite code', async () => {
    stubFetch(() => new Response('{}', { status: 404 }));
    const r = await syncSubscriberState(addresses, quiet, sub);
    expect(r.syncedCloud).toBe(false);
    expect(r.cloudError).toBe('no-invite');
    expect(subsCalls()).toHaveLength(0);
  });

  it('sends only the whitelisted address fields, never street/house', async () => {
    saveInviteCode('AAAA-BBBB-CCCC-DDDD');
    stubFetch(() => new Response(JSON.stringify({ ok: true, token: 't'.repeat(32) }), { status: 200 }));
    const r = await syncSubscriberState(addresses, quiet, sub);
    expect(r.syncedCloud).toBe(true);
    const body = String(subsCalls()[0].init.body);
    expect(body).not.toContain('Таємна');
    expect(body).not.toContain('"house":"7"');
    expect(subsCalls()[0].init.headers['X-Invite']).toBe('AAAA-BBBB-CCCC-DDDD');
    expect(store.get('svitlo_device_write_token')).toBe('t'.repeat(32));
  });

  it('reports a wrong invite code', async () => {
    saveInviteCode('WRONG');
    stubFetch(() => new Response('{}', { status: 401 }));
    const r = await syncSubscriberState(addresses, quiet, sub);
    expect(r.cloudError).toBe('invite');
  });

  it('starts over with a fresh device id when the write token is rejected', async () => {
    saveInviteCode('AAAA-BBBB-CCCC-DDDD');
    store.set('svitlo_device_subscriber_id', 'ios_old_device_1');
    store.set('svitlo_device_write_token', 'stale');
    let n = 0;
    stubFetch(() =>
      ++n === 1
        ? new Response('{}', { status: 403 })
        : new Response(JSON.stringify({ ok: true, token: 'n'.repeat(32) }), { status: 200 })
    );
    const r = await syncSubscriberState(addresses, quiet, sub);
    expect(r.syncedCloud).toBe(true);
    const ids = subsCalls().map((c) => JSON.parse(c.init.body).id);
    expect(ids[0]).toBe('ios_old_device_1');
    expect(ids[1]).not.toBe('ios_old_device_1');
  });

  it('removes a leftover GitHub token from older builds', () => {
    store.set('svitlo_gh_cloud_config_v1', '{"token":"github_pat_x"}');
    expect(purgeLegacyGitHubToken()).toBe(true);
    expect(store.has('svitlo_gh_cloud_config_v1')).toBe(false);
  });
});


describe('disablePush', () => {
  const unsub = vi.fn(async () => true);
  beforeEach(() => {
    unsub.mockClear();
    vi.stubGlobal('navigator', {
      serviceWorker: {
        getRegistration: async () => ({ pushManager: { getSubscription: async () => ({ unsubscribe: unsub }) } }),
      },
    });
  });

  it('removes the cloud record with the device token, then the local subscription', async () => {
    saveInviteCode('AAAA-BBBB-CCCC-DDDD');
    store.set('svitlo_device_write_token', 'tok');
    const id = getDeviceSubscriberId();
    stubFetch(() => new Response('{"ok":true}', { status: 200 }));
    const r = await disablePush();
    expect(r).toEqual({ ok: true, cloudRemoved: true });
    const call = calls.find((c) => c.url.endsWith('/unsubscribe'))!;
    expect(call.init.headers['X-Device-Token']).toBe('tok');
    expect(JSON.parse(call.init.body)).toEqual({ id });
    expect(unsub).toHaveBeenCalledTimes(1);
    expect(store.has('svitlo_device_write_token')).toBe(false);
  });

  it('still drops the local subscription when the cloud is unreachable, keeping the token', async () => {
    saveInviteCode('AAAA-BBBB-CCCC-DDDD');
    store.set('svitlo_device_write_token', 'tok');
    vi.stubGlobal('fetch', async () => {
      throw new Error('offline');
    });
    const r = await disablePush();
    expect(r).toEqual({ ok: true, cloudRemoved: false });
    expect(unsub).toHaveBeenCalledTimes(1);
    expect(store.get('svitlo_device_write_token')).toBe('tok');
  });

  it('skips the cloud call for a device that never registered', async () => {
    stubFetch(() => new Response('{}', { status: 200 }));
    const r = await disablePush();
    expect(r.cloudRemoved).toBe(false);
    expect(calls).toHaveLength(0);
    expect(unsub).toHaveBeenCalledTimes(1);
  });
});

describe('disabled push stays disabled', () => {
  // Stateful stand-in for the browser: once unsubscribe() ran, getSubscription() returns null.
  function stubBrowserWithLiveSubscription() {
    let live: any = { ...sub, unsubscribe: async () => ((live = null), true) };
    vi.stubGlobal('navigator', {
      serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription: async () => live } }) },
    });
  }

  it.each([
    ['cloud removed', () => stubFetch(() => new Response('{"ok":true}', { status: 200 }))],
    [
      'cloud unreachable',
      () =>
        vi.stubGlobal('fetch', async (url: string, init: any) => {
          calls.push({ url: String(url), init });
          throw new Error('offline');
        }),
    ],
  ])('syncSubscriberState makes no /subscribe call after disablePush (%s)', async (_n, stub) => {
    saveInviteCode('AAAA-BBBB-CCCC-DDDD');
    store.set('svitlo_device_write_token', 'tok');
    stubBrowserWithLiveSubscription();
    stub();
    await disablePush();
    calls.length = 0;
    const r = await syncSubscriberState(addresses, quiet);
    expect(r.syncedCloud).toBe(false);
    expect(subsCalls()).toHaveLength(0);
  });
});

describe('isPushDesired and ensurePushSubscription', () => {
  const validPublicKey = Buffer.alloc(65, 1).toString('base64url');

  function makeSub(endpoint: string) {
    return {
      endpoint,
      toJSON: () => ({
        endpoint,
        keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) },
      }),
      unsubscribe: vi.fn(async () => true),
    };
  }

  function stubBrowser(opts: {
    permission: string;
    existing: ReturnType<typeof makeSub> | null;
    fresh?: ReturnType<typeof makeSub>;
  }) {
    const subscribe = vi.fn(async () => opts.fresh ?? makeSub('https://web.push.apple.com/fresh'));
    vi.stubGlobal('Notification', { permission: opts.permission });
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/', search: '' },
      history: { replaceState: () => {} },
      atob: (s: string) => Buffer.from(s, 'base64').toString('binary'),
    });
    vi.stubGlobal('navigator', {
      serviceWorker: {
        getRegistration: async () => ({
          pushManager: {
            getSubscription: async () => opts.existing,
            subscribe,
          },
        }),
      },
    });
    return { subscribe };
  }

  function stubVapidAndSubs() {
    stubFetch((url) => {
      if (url.includes('vapid-public.json')) {
        return new Response(JSON.stringify({ publicKey: validPublicKey }), { status: 200 });
      }
      if (url.endsWith('/subscribe') && url.startsWith('https://')) {
        return new Response(JSON.stringify({ ok: true, token: 't'.repeat(32) }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });
  }

  it('fresh device does not auto-subscribe when getSubscription() returns null', async () => {
    const { subscribe } = stubBrowser({ permission: 'granted', existing: null });
    stubVapidAndSubs();
    expect(isPushDesired()).toBe(false);
    expect(await ensurePushSubscription(addresses, quiet)).toBe(false);
    expect(subscribe).not.toHaveBeenCalled();
    expect(subsCalls()).toHaveLength(0);
  });

  it('legacy device (invite + write token, no flag) auto-resubscribes and syncs', async () => {
    saveInviteCode('AAAA-BBBB-CCCC-DDDD');
    store.set('svitlo_device_write_token', 'tok');
    const fresh = makeSub('https://web.push.apple.com/recovered-legacy');
    const { subscribe } = stubBrowser({ permission: 'granted', existing: null, fresh });
    stubVapidAndSubs();

    expect(isPushDesired()).toBe(true);
    expect(await ensurePushSubscription(addresses, quiet)).toBe(true);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(subsCalls()).toHaveLength(1);
    expect(JSON.parse(subsCalls()[0].init.body).subscription.endpoint).toBe(
      'https://web.push.apple.com/recovered-legacy'
    );
    expect(store.get('svitlo_last_synced_endpoint')).toBe(
      'https://web.push.apple.com/recovered-legacy'
    );
  });

  it('explicitly opted-in device auto-resubscribes and syncs', async () => {
    saveInviteCode('AAAA-BBBB-CCCC-DDDD');
    store.set('svitlo_push_desired', '1');
    const fresh = makeSub('https://web.push.apple.com/recovered-explicit');
    const { subscribe } = stubBrowser({ permission: 'granted', existing: null, fresh });
    stubVapidAndSubs();

    expect(isPushDesired()).toBe(true);
    expect(await ensurePushSubscription(addresses, quiet)).toBe(true);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(subsCalls()).toHaveLength(1);
    expect(JSON.parse(subsCalls()[0].init.body).subscription.endpoint).toBe(
      'https://web.push.apple.com/recovered-explicit'
    );
  });

  it.each([
    ['cloud removed', () => new Response('{"ok":true}', { status: 200 })],
    ['cloud unreachable', () => { throw new Error('offline'); }],
  ])('stays disabled after disablePush (%s) even when permission is granted', async (_label, handler) => {
    saveInviteCode('AAAA-BBBB-CCCC-DDDD');
    store.set('svitlo_device_write_token', 'tok');
    store.set('svitlo_push_desired', '1');
    let live: ReturnType<typeof makeSub> | null = makeSub('https://web.push.apple.com/live');
    live.unsubscribe = vi.fn(async () => {
      live = null;
      return true;
    });
    const subscribe = vi.fn(async () => makeSub('https://web.push.apple.com/nope'));
    vi.stubGlobal('Notification', { permission: 'granted' });
    vi.stubGlobal('navigator', {
      serviceWorker: {
        getRegistration: async () => ({
          pushManager: { getSubscription: async () => live, subscribe },
        }),
      },
    });
    vi.stubGlobal('fetch', async (url: string, init: any) => {
      calls.push({ url: String(url), init });
      return handler();
    });

    await disablePush();
    calls.length = 0;
    expect(isPushDesired()).toBe(false);
    expect(await ensurePushSubscription(addresses, quiet)).toBe(false);
    expect(subscribe).not.toHaveBeenCalled();
    expect(subsCalls()).toHaveLength(0);
  });

  it('re-syncs live subscription immediately when endpoint changed', async () => {
    saveInviteCode('AAAA-BBBB-CCCC-DDDD');
    store.set('svitlo_last_synced_endpoint', 'https://web.push.apple.com/old');
    const existing = makeSub('https://web.push.apple.com/new');
    const { subscribe } = stubBrowser({ permission: 'granted', existing });
    stubVapidAndSubs();

    expect(await ensurePushSubscription(addresses, quiet)).toBe(true);
    expect(subscribe).not.toHaveBeenCalled();
    expect(subsCalls()).toHaveLength(1);
    expect(JSON.parse(subsCalls()[0].init.body).subscription.endpoint).toBe(
      'https://web.push.apple.com/new'
    );
    expect(store.get('svitlo_last_synced_endpoint')).toBe('https://web.push.apple.com/new');
  });

  it('returns false when Notification.permission is not granted', async () => {
    saveInviteCode('AAAA-BBBB-CCCC-DDDD');
    store.set('svitlo_push_desired', '1');
    const { subscribe } = stubBrowser({ permission: 'default', existing: null });
    stubVapidAndSubs();

    expect(await ensurePushSubscription(addresses, quiet)).toBe(false);
    expect(subscribe).not.toHaveBeenCalled();
    expect(subsCalls()).toHaveLength(0);
  });
});
