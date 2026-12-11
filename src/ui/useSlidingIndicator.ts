/**
 * useSlidingIndicator — one pill that glides between the options of a group.
 *
 * Instead of every option painting its own "selected" background (which
 * snaps), the group owns a single absolutely-positioned pill and moves it
 * under whichever option is checked. It is driven by the `glide` spring in
 * script, not by a CSS transition, so that a second click while the pill is
 * still travelling redirects it with its momentum intact instead of
 * restarting from rest; at speed its leading edge stretches (at most 15%).
 *
 * Only `transform` is animated. The pill's box is set to the destination size
 * once per move, and the size difference during travel is a `scaleX` that
 * lands on exactly 1 at rest, so a resting pill is never distorted.
 *
 * Never animates on first render, on resize (a locale with longer labels, a
 * font that finished loading), or under reduced motion — those all place the
 * pill directly.
 */
import { useLayoutEffect, useRef, type RefObject } from 'react'
import { indicatorStretch, prefersReducedMotion, runSpring } from '../design/motion'
import './styles/motion.css'

interface Box {
  x: number
  y: number
  w: number
  h: number
}

interface IndicatorState {
  box: Box | null
  /** Live values while travelling: x, y, w. */
  live: [number, number, number]
  velocity: [number, number, number]
  cancel: (() => void) | null
}

export function useSlidingIndicator(
  groupRef: RefObject<HTMLElement | null>,
  /** Changes whenever the checked option changes. */
  activeKey: string,
  selector = '[aria-checked="true"]'
): RefObject<HTMLSpanElement | null> {
  const pillRef = useRef<HTMLSpanElement>(null)
  const state = useRef<IndicatorState>({
    box: null,
    live: [0, 0, 0],
    velocity: [0, 0, 0],
    cancel: null
  })

  const measure = (): Box | null => {
    const group = groupRef.current
    const active = group?.querySelector<HTMLElement>(selector)
    if (!group || !active || active.offsetWidth === 0) return null
    return { x: active.offsetLeft, y: active.offsetTop, w: active.offsetWidth, h: active.offsetHeight }
  }

  const write = (x: number, y: number, w: number, vx: number, base: Box): void => {
    const pill = pillRef.current
    if (!pill) return
    const extra = indicatorStretch(base.w, vx)
    // Stretch the leading edge: moving left, the left edge leads, so the pill
    // shifts left by the stretch; moving right, the right edge leads.
    const left = vx < 0 ? x - extra : x
    const scale = (w + extra) / base.w
    pill.style.transform = `translate3d(${left}px, ${y}px, 0) scaleX(${scale})`
  }

  const place = (box: Box): void => {
    const pill = pillRef.current
    const s = state.current
    s.cancel?.()
    s.cancel = null
    s.box = box
    s.live = [box.x, box.y, box.w]
    s.velocity = [0, 0, 0]
    if (!pill) return
    pill.style.width = `${box.w}px`
    pill.style.height = `${box.h}px`
    pill.style.transform = `translate3d(${box.x}px, ${box.y}px, 0)`
    pill.dataset.ready = ''
  }

  useLayoutEffect(() => {
    const target = measure()
    const s = state.current
    if (!target) return
    if (!s.box || prefersReducedMotion()) {
      place(target)
      return
    }
    const pill = pillRef.current
    if (!pill) return
    s.cancel?.()
    // The box takes the destination size now; travel is drawn as a scale.
    pill.style.width = `${target.w}px`
    pill.style.height = `${target.h}px`
    s.box = target
    s.cancel = runSpring({
      from: s.live,
      to: [target.x, target.y, target.w],
      velocity: s.velocity,
      reduced: false,
      onUpdate: ([x = 0, y = 0, w = 0], [vx = 0, vy = 0, vw = 0]) => {
        s.live = [x, y, w]
        s.velocity = [vx, vy, vw]
        write(x, y, w, vx, target)
      },
      onSettle: () => {
        s.cancel = null
        s.velocity = [0, 0, 0]
        write(target.x, target.y, target.w, 0, target)
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey])

  // Layout changes are not moves: re-place without animating.
  useLayoutEffect(() => {
    const group = groupRef.current
    if (!group || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      const box = measure()
      if (box) place(box)
    })
    observer.observe(group)
    return () => {
      observer.disconnect()
      state.current.cancel?.()
      state.current.cancel = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return pillRef
}
