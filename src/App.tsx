import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, BellOff, BellRing, ChevronDown, Sparkles } from 'lucide-react';
import {
  GroupSchedule,
  SavedAddress,
  getKyivTimeContext,
  rolloverGroupSchedule,
} from './services/scheduleNormalizer';
import {
  RegionSchedulesBundle,
  fetchAllSchedules,
  loadCachedSchedules,
} from './services/clientScheduleApi';
import {
  QuietHoursSettings,
  ensurePushSubscription,
  isPushDesired,
  loadInviteCode,
  purgeLegacyGitHubToken,
  syncSubscriberState,
} from './services/pushSyncService';
import {
  AddressOutageInfo,
  AddressOutageRecord,
  OblastFailureReason,
  checkAddressOutage,
  clearOutageRecord,
  isOutageRecordFresh,
  loadOutageRecords,
  makeOutageAddressKey,
  oblastFailureText,
  saveOutageRecord,
} from './services/oblastLookup';
import { AddressSheet, addressTitle, regionName } from './components/AddressSheet';
import { DayOverview } from './components/DayOverview';
import { PullToRefresh } from './components/PullToRefresh';
import { EmptyState } from './components/EmptyState';
import { AddressPage } from './components/AddressPage';
import { NotificationsPage, ThemePreference } from './components/NotificationsPage';

const STORAGE_KEY_ADDRESSES = 'svitlo_saved_addresses_v1';
const STORAGE_KEY_SELECTED = 'svitlo_selected_address_id_v1';
const STORAGE_KEY_QUIET = 'svitlo_quiet_hours_v1';
// v2: the old key stored 'dark' for everyone (it was the default); the new default follows the system
const STORAGE_KEY_THEME = 'svitlo_theme_v2';
const SUBS_REFRESH_KEY = 'svitlo_subs_refreshed_at';
const CURRENT_BUILD_TIMESTAMP = '2026-12-19T19:08:45.623Z';

export const App: React.FC = () => {
  const [addresses, setAddresses] = useState<SavedAddress[]>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_ADDRESSES);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed as SavedAddress[];
      }
    } catch {
      // ignore corrupted storage
    }
    return [];
  });

  const [selectedId, setSelectedId] = useState<string>(() => {
    return localStorage.getItem(STORAGE_KEY_SELECTED) || '';
  });

  const [quietHours, setQuietHours] = useState<QuietHoursSettings>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_QUIET);
      if (raw) return JSON.parse(raw);
    } catch {
      // ignore
    }
    return { enabled: true, start: '23:00', end: '07:00' };
  });

  const [bundle, setBundle] = useState<RegionSchedulesBundle | null>(() =>
    loadCachedSchedules()
  );
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [kyivClock, setKyivClock] = useState(() => getKyivTimeContext());
  const [hasUpdateAvailable, setHasUpdateAvailable] = useState<boolean>(false);

  // Modals state
  const [isAddressModalOpen, setIsAddressModalOpen] = useState(() => addresses.length === 0);
  const [editingAddress, setEditingAddress] = useState<SavedAddress | null>(null);
  const [isNotificationsModalOpen, setIsNotificationsModalOpen] = useState(false);
  const [isSheetOpen, setIsSheetOpen] = useState(false);
  // «On» means: the OS permission is granted AND this device holds a push subscription.
  // (Turning notifications off keeps the OS permission granted, so permission alone is not enough.)
  const [pushEnabled, setPushEnabled] = useState<boolean>(false);
  const [pushChecked, setPushChecked] = useState<boolean>(false);
  const [outageByAddressId, setOutageByAddressId] = useState<Record<string, AddressOutageRecord>>(
    () => loadOutageRecords()
  );
  const [outageCheckStatus, setOutageCheckStatus] = useState<Record<string, 'idle' | 'running'>>({});
  const [outageCheckError, setOutageCheckError] = useState<
    Record<string, { reason: OblastFailureReason; text: string } | null>
  >({});
  const [dismissedOutageAt, setDismissedOutageAt] = useState<Record<string, string>>({});
  const outageAbortRef = useRef<Map<string, AbortController>>(new Map());
  const [themePref, setThemePref] = useState<ThemePreference>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_THEME);
      return saved === 'light' || saved === 'dark' ? saved : 'system';
    } catch {
      return 'system';
    }
  });

  // Theme follows the system (prefers-color-scheme); an explicit 'light' | 'dark' override is optional
  useEffect(() => {
    try {
      if (themePref === 'system') {
        localStorage.removeItem(STORAGE_KEY_THEME);
      } else {
        localStorage.setItem(STORAGE_KEY_THEME, themePref);
      }
    } catch {
      // storage unavailable: the attribute below still applies for this session
    }
    if (themePref === 'system') {
      document.documentElement.removeAttribute('data-theme');
    } else {
      document.documentElement.setAttribute('data-theme', themePref);
    }
  }, [themePref]);

  const addressesRef = useRef(addresses);
  const quietHoursRef = useRef(quietHours);
  addressesRef.current = addresses;
  quietHoursRef.current = quietHours;

  const checkPushState = useCallback(() => {
    ensurePushSubscription(addressesRef.current, quietHoursRef.current)
      .then((enabled) => {
        setPushEnabled(enabled);
        setPushChecked(true);
      })
      .catch(() => {
        setPushChecked(true);
      });
  }, []);

  // Reflect and recover the real push state (permission + subscription) on mount
  useEffect(() => {
    checkPushState();
  }, [checkPushState]);

  // Re-check when the Service Worker reports a subscription change
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === 'PUSH_SUBSCRIPTION_CHANGED') {
        checkPushState();
      }
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => {
      navigator.serviceWorker.removeEventListener('message', onMessage);
    };
  }, [checkPushState]);

  // Older builds kept a repo-write GitHub token on the phone; it is unused now, so drop it
  useEffect(() => {
    purgeLegacyGitHubToken();
    loadInviteCode(); // also picks up a #invite=… link
  }, []);

  // Persist addresses
  useEffect(() => {
    localStorage.setItem(STORAGE_KEY_ADDRESSES, JSON.stringify(addresses));
    syncSubscriberState(addresses, quietHours).catch(() => {});
  }, [addresses, quietHours]);

  // Persist selected address
  useEffect(() => {
    localStorage.setItem(STORAGE_KEY_SELECTED, selectedId);
  }, [selectedId]);

  // Persist quiet hours
  useEffect(() => {
    localStorage.setItem(STORAGE_KEY_QUIET, JSON.stringify(quietHours));
  }, [quietHours]);

  // Update Kyiv clock every 30 seconds
  useEffect(() => {
    const interval = setInterval(() => {
      setKyivClock(getKyivTimeContext());
    }, 30_000);
    return () => clearInterval(interval);
  }, []);

  const inFlightRefreshRef = useRef<Promise<void> | null>(null);

  const refreshSchedules = useCallback(
    (force = false): Promise<void> => {
      if (inFlightRefreshRef.current) {
        return inFlightRefreshRef.current;
      }
      const p = (async () => {
        setIsRefreshing(true);
        try {
          const nextBundle = await fetchAllSchedules(force);
          setBundle(nextBundle);
        } catch {
          // ignore network/parse failures, keep previous bundle
        } finally {
          inFlightRefreshRef.current = null;
          setIsRefreshing(false);
        }
      })();
      inFlightRefreshRef.current = p;
      return p;
    },
    []
  );

  // Auto-refresh when user opens, resumes, or returns to the app (e.g. iPhone PWA waking up from sleep)
  useEffect(() => {
    const handleResume = () => {
      setKyivClock(getKyivTimeContext());
      refreshSchedules(true);
      checkPushState();

      // Keep the server-side subscription fresh (it is purged after 30 days without updates);
      // at most once per 12 h, so a long-lived PWA that is never cold-started is not dropped.
      try {
        const last = Number(localStorage.getItem(SUBS_REFRESH_KEY) || 0);
        if (Date.now() - last > 12 * 3600_000) {
          localStorage.setItem(SUBS_REFRESH_KEY, String(Date.now()));
          syncSubscriberState(addressesRef.current, quietHoursRef.current).catch(() => {});
        }
      } catch {
        // storage unavailable: skip
      }

      // Check Service Worker registration for app update
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.getRegistration().then((reg) => {
          if (reg) reg.update().catch(() => {});
        });
      }

      // Check version.json for new deployment
      fetch(`./version.json?t=${Date.now()}`, { cache: 'no-store' })
        .then((res) => res.json())
        .then((data) => {
          if (data?.buildTime && data.buildTime > CURRENT_BUILD_TIMESTAMP) {
            setHasUpdateAvailable(true);
          }
        })
        .catch(() => {});
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        handleResume();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pageshow', handleResume);
    window.addEventListener('focus', handleResume);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pageshow', handleResume);
      window.removeEventListener('focus', handleResume);
    };
  }, [refreshSchedules, checkPushState]);

  // Initial load + 10-minute background polling
  useEffect(() => {
    refreshSchedules(true);
    const pollInterval = setInterval(() => {
      refreshSchedules(true);
    }, 10 * 60_000);
    return () => clearInterval(pollInterval);
  }, [refreshSchedules]);

  // Ensure selected address exists
  const activeAddress = useMemo<SavedAddress | null>(() => {
    return addresses.find((a) => a.id === selectedId) || addresses[0] || null;
  }, [addresses, selectedId]);

  // Map schedules for all saved addresses
  const schedulesByAddressId = useMemo(() => {
    const map: Record<string, GroupSchedule | undefined> = {};
    if (!bundle) return map;
    for (const addr of addresses) {
      const regionDict = addr.region === 'kem' ? bundle.kem : bundle.krem;
      // Never substitute another group's schedule for a missing one (it would show wrong data as fact).
      const sched = regionDict[addr.group];
      map[addr.id] = sched
        ? rolloverGroupSchedule(sched, kyivClock.todayDateKey, kyivClock.tomorrowDateKey)
        : undefined;
    }
    return map;
  }, [bundle, addresses, kyivClock.todayDateKey, kyivClock.tomorrowDateKey]);

  const activeSchedule = activeAddress ? schedulesByAddressId[activeAddress.id] : undefined;
  const activeOutageRecord = useMemo(() => {
    if (!activeAddress) return undefined;
    const rec = outageByAddressId[activeAddress.id];
    return isOutageRecordFresh(rec, activeAddress) ? rec : undefined;
  }, [activeAddress, outageByAddressId, kyivClock.nowMinutes]);

  const cancelOutageCheck = useCallback((addressId: string) => {
    const ctl = outageAbortRef.current.get(addressId);
    if (ctl) {
      ctl.abort();
      outageAbortRef.current.delete(addressId);
    }
    setOutageCheckStatus((prev) => ({ ...prev, [addressId]: 'idle' }));
  }, []);

  const handleCheckOutage = useCallback(async (addr: SavedAddress) => {
    if (outageAbortRef.current.has(addr.id)) return;
    const invite = loadInviteCode().trim();
    if (!invite) {
      setOutageCheckError((prev) => ({
        ...prev,
        [addr.id]: {
          reason: 'invite',
          text: 'Для перевірки потрібен код-запрошення у «Сповіщення → Додатково».',
        },
      }));
      return;
    }

    const ctl = new AbortController();
    outageAbortRef.current.set(addr.id, ctl);
    setOutageCheckError((prev) => ({ ...prev, [addr.id]: null }));
    setOutageCheckStatus((prev) => ({ ...prev, [addr.id]: 'running' }));

    const result = await checkAddressOutage(
      {
        region: addr.region,
        city: addr.city,
        street: addr.street,
        house: addr.house,
      },
      { invite, signal: ctl.signal }
    );

    if (outageAbortRef.current.get(addr.id) === ctl) {
      outageAbortRef.current.delete(addr.id);
    }
    if (ctl.signal.aborted) return;

    setOutageCheckStatus((prev) => ({ ...prev, [addr.id]: 'idle' }));
    if (result.ok) {
      const record: AddressOutageRecord = {
        checkedAt: new Date().toISOString(),
        addressKey: makeOutageAddressKey(addr),
        outage: result.outage,
      };
      saveOutageRecord(addr.id, record);
      setOutageByAddressId((prev) => ({ ...prev, [addr.id]: record }));
      setDismissedOutageAt((prev) => {
        if (!(addr.id in prev)) return prev;
        const next = { ...prev };
        delete next[addr.id];
        return next;
      });
      setOutageCheckError((prev) => ({ ...prev, [addr.id]: null }));
    } else if (result.reason !== 'cancelled') {
      const isAddressMismatch =
        result.reason === 'city_not_found' ||
        result.reason === 'city_ambiguous' ||
        result.reason === 'street_not_found' ||
        result.reason === 'street_ambiguous' ||
        result.reason === 'house_not_found';
      const baseText = oblastFailureText(result.reason);
      const text = isAddressMismatch
        ? `${baseText} Перевірте написання адреси в її налаштуваннях.`
        : baseText;
      setOutageCheckError((prev) => ({
        ...prev,
        [addr.id]: { reason: result.reason, text },
      }));
    }
  }, []);

  const handleSaveAddress = (saved: SavedAddress, detectedOutage?: AddressOutageInfo) => {
    const nextKey = makeOutageAddressKey(saved);
    const prevRec = outageByAddressId[saved.id];
    if (prevRec && prevRec.addressKey !== nextKey) {
      cancelOutageCheck(saved.id);
      clearOutageRecord(saved.id);
      setOutageByAddressId((prev) => {
        const next = { ...prev };
        delete next[saved.id];
        return next;
      });
      setOutageCheckError((prev) => ({ ...prev, [saved.id]: null }));
    }
    if (detectedOutage) {
      const record: AddressOutageRecord = {
        checkedAt: new Date().toISOString(),
        addressKey: nextKey,
        outage: detectedOutage,
      };
      saveOutageRecord(saved.id, record);
      setOutageByAddressId((prev) => ({ ...prev, [saved.id]: record }));
    }
    setAddresses((prev) => {
      const exists = prev.some((a) => a.id === saved.id);
      if (exists) {
        return prev.map((a) => (a.id === saved.id ? saved : a));
      }
      return [...prev, saved];
    });
    setSelectedId(saved.id);
    setIsAddressModalOpen(false);
    setEditingAddress(null);
  };

  const handleUpdateAddress = (id: string, patch: Partial<SavedAddress>) => {
    setAddresses((prev) => prev.map((a) => (a.id === id ? { ...a, ...patch } : a)));
  };

  const handleDeleteAddress = (id: string) => {
    cancelOutageCheck(id);
    clearOutageRecord(id);
    setOutageByAddressId((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setOutageCheckError((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setAddresses((prev) => {
      const next = prev.filter((a) => a.id !== id);
      if (selectedId === id) {
        setSelectedId(next[0]?.id || '');
      }
      return next;
    });
    setIsAddressModalOpen(false);
    setEditingAddress(null);
  };

  const kemGroups = useMemo(
    () =>
      bundle?.kemGroups || [
        '1.1',
        '1.2',
        '2.1',
        '2.2',
        '3.1',
        '3.2',
        '4.1',
        '4.2',
        '5.1',
        '5.2',
        '6.1',
        '6.2',
        '20.1',
      ],
    [bundle]
  );

  const kremGroups = useMemo(
    () =>
      bundle?.kremGroups || [
        '1.1',
        '1.2',
        '2.1',
        '2.2',
        '3.1',
        '3.2',
        '4.1',
        '4.2',
        '5.1',
        '5.2',
        '6.1',
        '6.2',
      ],
    [bundle]
  );

  const openAddAddress = () => {
    setIsSheetOpen(false);
    setEditingAddress(null);
    setIsAddressModalOpen(true);
  };

  const openEditAddress = (addr: SavedAddress) => {
    setIsSheetOpen(false);
    setEditingAddress(addr);
    setIsAddressModalOpen(true);
  };

  const pushNeedsAttention = pushChecked && !pushEnabled && isPushDesired();
  const bellStateClass = pushChecked
    ? pushEnabled
      ? ' round-btn-on'
      : pushNeedsAttention
      ? ' round-btn-warn'
      : ' round-btn-off'
    : '';

  return (
    <div className="app-shell">
      <PullToRefresh
        enabled={!isSheetOpen && !isAddressModalOpen && !isNotificationsModalOpen}
        onRefresh={() => refreshSchedules(true)}
      >
      {activeAddress && (
        <header className="top-header">
          <button
            type="button"
            className="address-trigger"
            aria-haspopup="dialog"
            onClick={() => setIsSheetOpen(true)}
          >
            <span className="address-trigger-text">
              <span className="address-trigger-name">{addressTitle(activeAddress)}</span>
              <span className="address-trigger-meta">
                ДТЕК {regionName(activeAddress)} · Група {activeAddress.group}
              </span>
            </span>
            <ChevronDown size={18} strokeWidth={2.2} aria-hidden="true" />
          </button>
          <div className="top-header-side">
            {/* Kyiv time (the schedule's clock), not the phone's: they differ abroad */}
            <time className="top-header-time" aria-label={`Київський час ${kyivClock.currentTimeStr}`}>
              {kyivClock.currentTimeStr}
            </time>
            <button
              type="button"
              className={`round-btn${bellStateClass}`}
              aria-label={
                pushNeedsAttention
                  ? 'Сповіщення вимкнені — потрібна увага'
                  : pushChecked && !pushEnabled
                  ? 'Сповіщення вимкнені'
                  : 'Сповіщення'
              }
              onClick={() => setIsNotificationsModalOpen(true)}
            >
              {pushChecked ? (
                pushEnabled ? (
                  <BellRing size={20} aria-hidden="true" />
                ) : (
                  <BellOff size={20} aria-hidden="true" />
                )
              ) : (
                <Bell size={20} aria-hidden="true" />
              )}
              {pushNeedsAttention && <span className="round-btn-dot" aria-hidden="true" />}
            </button>
          </div>
        </header>
      )}

      {hasUpdateAvailable && (
        <div className="note-banner note-banner-action" role="status">
          <Sparkles size={18} aria-hidden="true" />
          <span>Доступне оновлення застосунку</span>
          <button
            type="button"
            className="note-banner-btn"
            onClick={() => {
              if ('caches' in window) {
                caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))));
              }
              window.location.href = window.location.pathname + '?v=' + Date.now();
            }}
          >
            Оновити
          </button>
        </div>
      )}

      {activeAddress ? (
        <DayOverview
          key={activeAddress.id}
          address={activeAddress}
          schedule={activeSchedule}
          nowMinutes={kyivClock.nowMinutes}
          isRefreshing={isRefreshing}
          fromCache={bundle?.fromCache ?? false}
          fetchedAt={bundle?.fetchedAt}
          todayDateKey={kyivClock.todayDateKey}
          onRefresh={() => refreshSchedules(true)}
          outageRecord={activeOutageRecord}
          outageDismissed={Boolean(
            activeOutageRecord && dismissedOutageAt[activeAddress.id] === activeOutageRecord.checkedAt
          )}
          isCheckingOutage={outageCheckStatus[activeAddress.id] === 'running'}
          outageError={outageCheckError[activeAddress.id] ?? null}
          onCheckOutage={() => handleCheckOutage(activeAddress)}
          onCancelOutageCheck={() => cancelOutageCheck(activeAddress.id)}
          onDismissOutage={() => {
            if (!activeOutageRecord) return;
            setDismissedOutageAt((prev) => ({
              ...prev,
              [activeAddress.id]: activeOutageRecord.checkedAt,
            }));
          }}
          onOpenSettings={() => setIsNotificationsModalOpen(true)}
        />
      ) : (
        <EmptyState onAdd={openAddAddress} />
      )}
      </PullToRefresh>

      {isSheetOpen && (
        <AddressSheet
          addresses={addresses}
          selectedId={activeAddress?.id ?? ''}
          schedulesByAddressId={schedulesByAddressId}
          nowMinutes={kyivClock.nowMinutes}
          onSelect={(id) => {
            setSelectedId(id);
            setIsSheetOpen(false);
          }}
          onEdit={openEditAddress}
          onAdd={openAddAddress}
          onClose={() => setIsSheetOpen(false)}
        />
      )}

      {isAddressModalOpen && (
        <AddressPage
          initialAddress={editingAddress}
          kemGroups={kemGroups}
          kremGroups={kremGroups}
          onSave={handleSaveAddress}
          onDelete={handleDeleteAddress}
          onClose={() => {
            setIsAddressModalOpen(false);
            setEditingAddress(null);
          }}
        />
      )}

      {isNotificationsModalOpen && (
        <NotificationsPage
          address={activeAddress ?? undefined}
          addresses={addresses}
          quietHours={quietHours}
          pushEnabled={pushEnabled}
          themePref={themePref}
          onUpdateAddress={handleUpdateAddress}
          onThemeChange={setThemePref}
          onUpdateQuietHours={setQuietHours}
          onPushStatusChange={setPushEnabled}
          onClose={() => setIsNotificationsModalOpen(false)}
        />
      )}
    </div>
  );
};
