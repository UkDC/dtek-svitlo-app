import React, { useState } from 'react';
import { AlertTriangle, Check, Loader2, RefreshCw, ShieldAlert, X } from 'lucide-react';
import {
  DaySchedule,
  GroupSchedule,
  SavedAddress,
  formatDurationHours,
  formatShortKyivMoment,
  getCurrentAddressStatus,
  parseUpdatedAtToMs,
} from '../services/scheduleNormalizer';
import {
  AddressOutageRecord,
  OblastFailureReason,
  canCheckAddressOutage,
  formatOutageMoment,
} from '../services/oblastLookup';
import { DayRing } from './DayRing';
import { LightBulb } from './LightBulb';
import { ScheduleList } from './ScheduleList';

interface OutageErrorInfo {
  reason: OblastFailureReason;
  text: string;
}

interface DayOverviewProps {
  address: SavedAddress;
  schedule: GroupSchedule | undefined;
  nowMinutes: number;
  isRefreshing: boolean;
  fromCache?: boolean;
  fetchedAt?: string;
  todayDateKey?: string;
  onRefresh: () => void;
  outageRecord?: AddressOutageRecord;
  outageDismissed?: boolean;
  isCheckingOutage?: boolean;
  outageError?: OutageErrorInfo | null;
  onCheckOutage?: () => void;
  onCancelOutageCheck?: () => void;
  onDismissOutage?: () => void;
  onOpenSettings?: () => void;
}

type DayKey = 'today' | 'tomorrow';

// Short weekday: the full «пʼятниця, 04.12» was wide enough to block the transition times inside the ring
const WEEKDAYS = ['нд', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

const hoursText = (h: number) => formatDurationHours(h).replace('.', ',');

function dayLabel(dateKey: string): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  if (!y || !m || !d) return '';
  const weekday = WEEKDAYS[new Date(y, m - 1, d).getDay()];
  return `${weekday}, ${String(d).padStart(2, '0')}.${String(m).padStart(2, '0')}`;
}

function sumHours(day: DaySchedule, status: 'on' | 'off' | 'maybe'): number {
  return day.slots.filter((s) => s === status).length / 2;
}

export const DayOverview: React.FC<DayOverviewProps> = ({
  address,
  schedule,
  nowMinutes,
  isRefreshing,
  fromCache = false,
  fetchedAt,
  todayDateKey,
  onRefresh,
  outageRecord,
  outageDismissed = false,
  isCheckingOutage = false,
  outageError = null,
  onCheckOutage,
  onCancelOutageCheck,
  onDismissOutage,
  onOpenSettings,
}) => {
  const [selectedDay, setSelectedDay] = useState<DayKey>('today');
  const isToday = selectedDay === 'today';
  const day: DaySchedule | undefined = schedule
    ? isToday
      ? schedule.today
      : schedule.tomorrow
    : undefined;
  const status = getCurrentAddressStatus(schedule, nowMinutes);

  const hasData = day?.status === 'ScheduleApplies';
  const onHours = hasData ? sumHours(day, 'on') : 0;
  const checkedMs = parseUpdatedAtToMs(fetchedAt);
  const checkIsOld = checkedMs !== null && Date.now() - checkedMs > 2 * 60 * 60 * 1000;
  const isWarning = !isRefreshing && Boolean(fromCache || schedule?.sourceStale || checkIsOld);
  const sourceShort = schedule?.source?.includes('YASNO') ? 'YASNO' : 'ДТЕК';
  const checkedLabel = fetchedAt ? formatShortKyivMoment(fetchedAt, todayDateKey) : '';
  const updatedLabel = schedule?.updatedAt
    ? formatShortKyivMoment(schedule.updatedAt, todayDateKey)
    : '';
  const kindWord = day?.status === 'EmergencyShutdowns' ? 'статус' : 'графік';

  let updatedMain = 'Оновлюємо…';
  let updatedSub = '';
  if (!isRefreshing && schedule) {
    if (fromCache) {
      updatedMain = `Офлайн · ${sourceShort}`;
      updatedSub = updatedLabel ? `збережені дані від ${updatedLabel}` : '';
    } else if (schedule.sourceStale) {
      updatedMain = `Джерело ${sourceShort} не оновлюється`;
      updatedSub = updatedLabel
        ? `дані від ${updatedLabel}${checkedLabel ? ` · перевірено ${checkedLabel}` : ''}`
        : '';
    } else if (checkIsOld) {
      updatedMain = `Перевірено о ${checkedLabel} · ${sourceShort}`;
      updatedSub = 'натисніть, щоб оновити';
    } else {
      updatedMain = checkedLabel
        ? `Перевірено о ${checkedLabel} · ${sourceShort}`
        : `Дані ${sourceShort}`;
      updatedSub = updatedLabel ? `${kindWord} від ${updatedLabel}` : '';
    }
  }

  const renderCenter = () => {
    if (!schedule || !day) {
      return <span className="ring-center-note">Завантажуємо графік…</span>;
    }
    if (!isToday) {
      if (day.status === 'WaitingForSchedule') {
        return <span className="ring-center-note">Графік на завтра ще не опубліковано</span>;
      }
      if (day.status === 'EmergencyShutdowns') {
        return <span className="ring-center-title ring-center-title-small">Екстрені відключення</span>;
      }
      return (
        <>
          {/* No «Завтра» title (the tab already says it); date above and hours below the middle,
              so the 3 and 9 o'clock transition times of the thick morning ring have room */}
          <span className="ring-center-time">{dayLabel(day.dateKey)}</span>
          <span className="ring-center-target ring-center-target-split">зі світлом {hoursText(onHours)}</span>
        </>
      );
    }
    if (status.state === 'emergency') {
      return <span className="ring-center-title ring-center-title-small">Екстрені відключення</span>;
    }
    if (status.state === 'waiting') {
      return <span className="ring-center-note">Графік ще не опубліковано</span>;
    }
    const isOn = status.state === 'on';
    // «(завтра)» only where «до 05:00» could be read as today (target clock time still ahead)
    const targetMin = status.targetTime
      ? Number(status.targetTime.slice(0, 2)) * 60 + Number(status.targetTime.slice(3, 5))
      : 0;
    const needsTomorrow = status.targetIsTomorrow && targetMin >= nowMinutes;
    const tail = status.targetTime
      ? `до ${status.targetTime}${needsTomorrow ? ' (завтра)' : ''}`
      : 'більше без відключень';
    return (
      <>
        <LightBulb isOn={isOn} />
        <span className="ring-center-target">{tail}</span>
      </>
    );
  };

  const canCheckOutage = canCheckAddressOutage(address);
  const activeOutage = outageRecord?.outage.active ? outageRecord.outage : null;
  const showOutageBanner = isToday && Boolean(activeOutage) && !outageDismissed;
  const outageCheckedLabel = outageRecord?.checkedAt
    ? formatShortKyivMoment(outageRecord.checkedAt, todayDateKey)
    : '';
  const outageSourceLabel = activeOutage?.updatedAt
    ? formatOutageMoment(activeOutage.updatedAt, todayDateKey)
    : '';
  const outageStartLabel = activeOutage?.startDate
    ? formatOutageMoment(activeOutage.startDate, todayDateKey)
    : '';
  const outageEndLabel = activeOutage?.endDate
    ? formatOutageMoment(activeOutage.endDate, todayDateKey)
    : '';
  const checkBtnLabel =
    address.region === 'kem' ? 'Перевірити аварії в ДТЕК' : 'Перевірити аварії за адресою';
  const checkLoadingSub =
    address.region === 'kem'
      ? 'сайт ДТЕК Київські електромережі · 20–60 с'
      : 'сайт ДТЕК Київська обл. · 20–60 с';

  return (
    <section className="day-overview">
      <DayRing
        slots={hasData ? day.slots : undefined}
        nextDaySlots={
          isToday && schedule?.tomorrow.status === 'ScheduleApplies' ? schedule.tomorrow.slots : undefined
        }
        nowMinutes={hasData && isToday ? nowMinutes : null}
        ariaLabel={
          !schedule
            ? 'Графік завантажується'
            : hasData
            ? undefined
            : day?.status === 'EmergencyShutdowns'
            ? 'Діють екстрені відключення'
            : 'Графік ще не опубліковано'
        }
      >
        {renderCenter()}
      </DayRing>

      <div className="day-tabs" role="tablist" aria-label="День">
        <button
          type="button"
          role="tab"
          aria-selected={isToday}
          className={`day-tab${isToday ? ' is-active' : ''}`}
          onClick={() => setSelectedDay('today')}
        >
          Сьогодні
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={!isToday}
          className={`day-tab${!isToday ? ' is-active' : ''}`}
          onClick={() => setSelectedDay('tomorrow')}
        >
          Завтра
        </button>
      </div>

      {showOutageBanner && activeOutage && (
        <div className="outage-banner" role="status">
          <div className="outage-banner-top">
            <div className="outage-banner-main">
              <AlertTriangle size={18} strokeWidth={2.2} className="outage-banner-icon" aria-hidden="true" />
              <div className="outage-banner-body">
                <div className="outage-banner-title">
                  {activeOutage.reason || 'Аварійні ремонтні роботи'}
                </div>
                {(outageStartLabel || outageEndLabel) && (
                  <div className="outage-banner-window">
                    {outageStartLabel && <span>Початок: {outageStartLabel}</span>}
                    {outageStartLabel && outageEndLabel && <span aria-hidden="true"> · </span>}
                    {outageEndLabel && (
                      <span>
                        Орієнтовно <strong>до {outageEndLabel}</strong>
                      </span>
                    )}
                  </div>
                )}
              </div>
            </div>
            <div className="outage-banner-actions">
              {onCheckOutage && (
                <button
                  type="button"
                  className="outage-banner-icon-btn"
                  onClick={onCheckOutage}
                  disabled={isCheckingOutage}
                  aria-label="Перевірити аварії знову"
                >
                  <RefreshCw size={14} className={isCheckingOutage ? 'spin' : ''} aria-hidden="true" />
                </button>
              )}
              {onDismissOutage && (
                <button
                  type="button"
                  className="outage-banner-icon-btn"
                  onClick={onDismissOutage}
                  aria-label="Приховати повідомлення про аварію"
                >
                  <X size={16} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
          {(outageSourceLabel || outageCheckedLabel) && (
            <div className="outage-banner-meta">
              {outageSourceLabel && `ДТЕК оновив о ${outageSourceLabel}`}
              {outageSourceLabel && outageCheckedLabel && ' · '}
              {outageCheckedLabel && `Перевірено о ${outageCheckedLabel}`}
            </div>
          )}
        </div>
      )}

      {hasData ? (
        <ScheduleList intervals={day.intervals} nowMinutes={isToday ? nowMinutes : null} />
      ) : (
        schedule && (
          <p className="schedule-empty">
            {day?.status === 'EmergencyShutdowns'
              ? schedule.emergencyNote ||
                'Діють екстрені відключення поза графіком. Погодинні графіки тимчасово не діють.'
              : isToday
              ? 'ДТЕК ще не опублікував графік на сьогодні.'
              : 'Зазвичай ДТЕК публікує графік на наступний день увечері.'}
          </p>
        )
      )}

      {schedule && (
        <button
          type="button"
          className={`updated-line${isWarning ? ' is-stale' : ''}`}
          onClick={onRefresh}
          disabled={isRefreshing}
          aria-label="Оновити графік"
        >
          <RefreshCw size={14} className={isRefreshing ? 'spin' : ''} aria-hidden="true" />
          <span className="updated-line-text">
            <span className="updated-line-main">{updatedMain}</span>
            {updatedSub && <span className="updated-line-sub">{updatedSub}</span>}
          </span>
        </button>
      )}

      {canCheckOutage && onCheckOutage && (
        <div className="outage-check-wrap">
          {isCheckingOutage ? (
            <div className="outage-check-progress" role="status">
              <div className="outage-check-progress-main">
                <Loader2 size={15} className="spin outage-check-spinner" aria-hidden="true" />
                <div className="outage-check-progress-text">
                  <span className="outage-check-progress-title">Перевіряємо на сайті ДТЕК…</span>
                  <span className="outage-check-progress-sub">{checkLoadingSub}</span>
                </div>
              </div>
              {onCancelOutageCheck && (
                <button
                  type="button"
                  className="outage-check-cancel"
                  onClick={onCancelOutageCheck}
                >
                  Скасувати
                </button>
              )}
            </div>
          ) : !showOutageBanner ? (
            outageRecord && !outageRecord.outage.active ? (
              <div className="outage-ok-pill" role="status">
                <Check size={15} strokeWidth={2.4} aria-hidden="true" />
                <span>
                  Аварій за адресою не зафіксовано{outageCheckedLabel ? ` · ${outageCheckedLabel}` : ''}
                </span>
                <button type="button" className="outage-ok-refresh" onClick={onCheckOutage}>
                  Оновити
                </button>
              </div>
            ) : (
              <button type="button" className="outage-check-btn" onClick={onCheckOutage}>
                <ShieldAlert size={15} strokeWidth={2.1} aria-hidden="true" />
                <span>{checkBtnLabel}</span>
              </button>
            )
          ) : null}

          {outageError && (
            <div className="outage-error" role="alert">
              <span>{outageError.text}</span>
              {outageError.reason === 'invite' && onOpenSettings && (
                <button type="button" className="outage-error-action" onClick={onOpenSettings}>
                  Ввести код
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {schedule?.emergencyNote && day?.status !== 'EmergencyShutdowns' && (
        <p className="region-notice">{schedule.emergencyNote}</p>
      )}
    </section>
  );
};
