/**
 * One provider.
 *
 * The row has a fixed anatomy — ring on the screen-edge side, then the
 * provider's identity, then one line of status — and every `QuotaState` fills
 * it differently. What never changes is that the ring shows an em dash rather
 * than a number whenever there is no number, and the third line says why.
 *
 * The whole row is a button: it opens the detail sheet. A quota that is 94%
 * used prompts exactly one question — of what, and when does it reset — and
 * that answer is one press away rather than behind a hover-revealed chevron.
 */
import { memo } from 'react'
import type { QuotaReading } from '../../../shared/types/quota'
import type { PanelSide } from '../../../shared/types/settings'
import { useCoarseNow } from '../../lib/clock'
import { formatClock, humaniseDuration, msUntil } from '../../lib/format'
import { t } from '../../i18n'
import { Button, Chip, Icon, Ring } from '../../ui'
import { hasNumber, isBalance, presentState, ringLabel, ringWindow } from '../readings'
import { ProviderBrandIcon } from './ProviderBrandIcon'
import { BalanceMeter } from './BalanceMeter'
import '../styles/provider-row.css'

/**
 * The words for a throttled provider, or null when it is not throttled.
 *
 * Built here from the real `retryAt` rather than shown from the provider's own
 * message, which is English-only and carries no time. Rounded UP to the minute:
 * "retry in ~2m" at 90 s left is true; "~1m" would send the user back early to
 * hit the same wall.
 */
export function rateLimitText(reading: QuotaReading, now: number): string | null {
  if (!reading.rateLimit) return null
  const remaining = msUntil(reading.rateLimit.retryAt, now)
  if (remaining === null) return t('gauge.rate_limited.plain')
  if (remaining <= 0) return t('gauge.rate_limited.soon')
  return t('gauge.rate_limited', {
    duration: humaniseDuration(Math.ceil(remaining / 60_000) * 60_000)
  })
}

export interface ProviderRowProps {
  reading: QuotaReading
  side: PanelSide
  onOpenDetail: (id: string) => void
  /** Re-reads this one provider. Only offered where retrying can help. */
  onRetry: () => void
  retrying: boolean
}

function ProviderRowImpl({ reading, side, onOpenDetail, onRetry, retrying }: ProviderRowProps) {
  const numeric = hasNumber(reading)
  const balance = isBalance(reading)
  const status = reading.state === 'ok' ? null : presentState(reading.state)

  return (
    <div
      className="bz-provider"
      data-state={reading.state}
      data-stale={reading.stale || undefined}
      data-muted={status?.muted || undefined}
    >
      <button
        type="button"
        className="bz-provider-main bz-row"
        onClick={() => onOpenDetail(reading.providerId)}
        aria-label={reading.displayName}
      >
        {balance && reading.balance ? (
          <BalanceMeter balance={reading.balance} label={ringLabel(reading)} />
        ) : (
          <Ring
            percent={numeric ? reading.ringPercent : null}
            severity={reading.severity}
            stale={reading.stale}
            label={ringLabel(reading)}
          />
        )}

        <span className="bz-provider-body bz-row-fill">
          <span className="bz-provider-name bz-truncate">
            {/* Brand mark carried over from agent-notch, tinted by currentColor
                so it reads as identity, not as a coloured status signal. */}
            <ProviderBrandIcon id={reading.providerId} className="bz-provider-glyph" />
            {reading.displayName}
          </span>
          {/* Model is the second most useful fact on the row: a quota reading
              means something different on Opus than on Haiku. */}
          {reading.modelName && (
            <span className="bz-provider-model bz-truncate">{reading.modelName}</span>
          )}
          <StatusLine reading={reading} />
        </span>

        <Icon
          name={side === 'left' ? 'chevron-right' : 'chevron-left'}
          size={12}
          className="bz-provider-more"
        />
      </button>

      {/* Retry sits outside the row button so it is its own control rather
          than a nested one, which is invalid and unusable by keyboard. */}
      {status?.retryable && !reading.rateLimit && (
        <div className="bz-provider-recover bz-row">
          <Button size="sm" icon="refresh" onClick={onRetry} disabled={retrying}>
            {t('common.retry')}
          </Button>
        </div>
      )}
    </div>
  )
}

/**
 * The third line.
 *
 * Exactly one of three things: a countdown when there is a live reading, a
 * "last known" marker when the reading is retained, or the reason there is no
 * reading at all.
 */
function StatusLine({ reading }: { reading: QuotaReading }) {
  const now = useCoarseNow()

  const throttle = rateLimitText(reading, now)

  if (reading.state !== 'ok') {
    // A throttle is a wait, not a fault: say so, with the time, and skip the
    // provider's English-only message.
    if (throttle) {
      return (
        <span className="bz-provider-status bz-row">
          <Icon name="info" size={11} />
          <span className="bz-truncate">{throttle}</span>
        </span>
      )
    }
    const status = presentState(reading.state)
    return (
      <span className="bz-provider-status bz-row">
        <Icon name={status.icon} size={11} />
        <span className="bz-truncate">{status.title}</span>
        {/* The provider's own words, when it gave us any, are more useful than
            our generic sentence — an error message naming an expired token
            tells the user what to do. */}
        {reading.message && (
          <span className="bz-provider-message bz-truncate" title={reading.message}>
            {reading.message}
          </span>
        )}
      </span>
    )
  }

  // Balance-shaped readings have no reset countdown — money does not roll over
  // on a clock — so the third line speaks to whether there is enough to spend.
  if (isBalance(reading) && reading.balance) {
    const available = reading.balance.isAvailable
    return (
      <span
        className="bz-provider-status bz-row"
        data-balance={available ? undefined : 'critical'}
      >
        {/* A balance can be retained too — the last known amount survives a
            failed refresh exactly like a window reading does — so it needs
            the same "this is not live" marker the window branch below shows. */}
        {reading.stale && (
          <Chip icon="info" tone="warn">
            {t('gauge.stale')}
          </Chip>
        )}
        <Icon name={available ? 'check' : 'alert'} size={11} />
        <span className="bz-truncate">
          {available ? t('gauge.balance.available') : t('gauge.balance.unavailable')}
        </span>
        {/* The provider's own words, when it gave us any — a stale balance
            carries the failing refresh's cause (see `keepLastKnown` in
            `cache.ts`), so "offline" and "rate limited" stay distinguishable
            instead of collapsing into one generic marker. */}
        {(throttle ?? reading.message) && (
          <span className="bz-provider-message bz-truncate" title={throttle ?? reading.message ?? ''}>
            {throttle ?? reading.message}
          </span>
        )}
        {reading.stale && (
          <span className="bz-sr">
            {t('gauge.stale.explain', { time: formatClock(reading.observedAt) })}
          </span>
        )}
      </span>
    )
  }

  const active = ringWindow(reading)
  const remaining = msUntil(active?.resetsAt ?? null, now)

  return (
    <span className="bz-provider-status bz-row">
      {reading.stale && (
        <Chip icon="info" tone="warn">
          {t('gauge.stale')}
        </Chip>
      )}
      {active && <span className="bz-provider-window">{active.label}</span>}
      {/* Burn-rate warning: usage is running ahead of the window clock, so this
          quota is on pace to run out before it resets. Only shown for a live
          numeric reading; a warn-toned datum, never the accent. */}
      {hasNumber(reading) && reading.pace === 'hot' && (
        <span className="bz-pace" title={t('gauge.pace.hot')}>
          <span className="bz-pace-glyph" aria-hidden="true">
            ▲
          </span>
          <span className="bz-pace-text">{t('gauge.pace.hot')}</span>
        </span>
      )}
      <span className="bz-provider-reset bz-truncate">
        {remaining === null
          ? t('gauge.reset_unknown')
          : remaining <= 0
            ? t('gauge.resets_now')
            : t('gauge.resets_in', { duration: humaniseDuration(remaining) })}
      </span>
      {/* The provider's own words, kept subordinate to the reset countdown.
          Two real cases land here: an `ok` reading that has no percentage but
          does have something to say (Grok's unified-billing subscription —
          "Subscription — weekly period"), and a stale reading, whose message
          is the failing refresh's cause rather than a generic one (see
          `keepLastKnown` in `cache.ts`). Either way, an `ok` reading with a
          message was previously shown as a bare dash and no explanation. */}
      {(throttle ?? reading.message) && (
        <span className="bz-provider-message bz-truncate" title={throttle ?? reading.message ?? ''}>
          {throttle ?? reading.message}
        </span>
      )}
      {reading.stale && (
        <span className="bz-sr">
          {t('gauge.stale.explain', { time: formatClock(reading.observedAt) })}
        </span>
      )}
    </span>
  )
}

export const ProviderRow = memo(ProviderRowImpl)
