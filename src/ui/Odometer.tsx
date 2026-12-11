/**
 * Odometer — a figure whose changed digits roll instead of snapping.
 *
 * Used where a number updates in place and the change itself is the news: a
 * quota chip's used-%, the shelf's clip count. Tabular figures keep every
 * digit the same width, so the figure never jitters sideways; only the digits
 * that changed move, rising for an increase and falling for a decrease, with
 * the carry rippling right-to-left. No overshoot — a digit that bounces past
 * its baseline is, for a few frames, a different number.
 *
 * Silent on first render, when a poll returns the same text, and under
 * reduced motion (both signals): `planOdometer` returns a static plan.
 *
 * The visible glyphs are `aria-hidden`; assistive tech reads one clean copy
 * of the value instead of a column of half-rolled digits.
 */
import { useState, type CSSProperties } from 'react'
import { prefersReducedMotion } from '../design/motion'
import { planOdometer, staticPlan, type OdometerGlyph } from '../design/odometer'
import './styles/motion.css'

export interface OdometerProps {
  value: string
  className?: string
}

interface OdometerState {
  value: string
  plan: OdometerGlyph[]
  /** Bumped on every real change, so a rolling slot remounts and restarts. */
  seq: number
}

export function Odometer({ value, className }: OdometerProps) {
  const [state, setState] = useState<OdometerState>(() => ({
    value,
    plan: staticPlan(value),
    seq: 0
  }))

  let view = state
  if (state.value !== value) {
    view = {
      value,
      plan: planOdometer(state.value, value, prefersReducedMotion()),
      seq: state.seq + 1
    }
    setState(view)
  }

  return (
    <span className={['bz-odo', className].filter(Boolean).join(' ')}>
      <span className="bz-odo-sr">{value}</span>
      <span className="bz-odo-glyphs" aria-hidden="true">
        {view.plan.map((glyph) =>
          glyph.dir && glyph.prev !== undefined ? (
            <span
              key={`${glyph.key}-${view.seq}`}
              className="bz-odo-slot"
              data-dir={glyph.dir}
              style={{ '--bz-odo-i': glyph.step ?? 0 } as CSSProperties}
            >
              <span className="bz-odo-prev">{glyph.prev}</span>
              <span className="bz-odo-next">{glyph.char}</span>
            </span>
          ) : (
            <span key={glyph.key} className="bz-odo-char">
              {glyph.char}
            </span>
          )
        )}
      </span>
    </span>
  )
}
