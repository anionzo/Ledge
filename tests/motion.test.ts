/**
 * The JS half of the motion system.
 *
 * CSS motion is cut under reduced motion by zeroing the duration tokens; the
 * script-driven motion (the sliding indicator's spring, the odometer's roll,
 * presence exits, the drop zone) has to honour the same setting on its own.
 * These tests pin that it does — jumping straight to the destination without
 * scheduling a single frame — and pin the physics and state machines that
 * decide what moves when it is allowed to.
 */
import { describe, expect, it } from 'vitest'
import {
  SPRING,
  indicatorStretch,
  parseCssTime,
  presenceReducer,
  readDurationMs,
  runSpring,
  springSettled,
  stepSpring,
  type SpringState
} from '../src/design/motion'
import { planOdometer, staticPlan } from '../src/design/odometer'
import { DROP_IDLE, dropZoneReducer, type DropZoneEvent, type DropZoneState } from '../src/shelf/dropZone'
import { mergePresence } from '../src/ui/usePresence'

/** A fake frame clock: frames run only when the test advances it. */
function fakeRaf(frameMs = 1000 / 60) {
  let now = 0
  let next = 1
  const queue = new Map<number, (t: number) => void>()
  return {
    raf: (cb: (t: number) => void) => {
      const id = next++
      queue.set(id, cb)
      return id
    },
    caf: (id: number) => void queue.delete(id),
    get pending() {
      return queue.size
    },
    tick(frames = 1) {
      for (let i = 0; i < frames; i++) {
        const callbacks = [...queue.values()]
        queue.clear()
        now += frameMs
        for (const cb of callbacks) cb(now)
      }
    }
  }
}

describe('reduced motion: JS motion jumps straight to its destination', () => {
  it('runSpring writes the target synchronously and schedules no frames', () => {
    const clock = fakeRaf()
    const updates: number[][] = []
    let settled = false
    runSpring({
      from: [0, 0, 30],
      to: [120, 0, 64],
      velocity: [900, 0, 0],
      reduced: true,
      onUpdate: (values) => updates.push(values),
      onSettle: () => {
        settled = true
      },
      raf: clock.raf,
      caf: clock.caf
    })
    expect(updates).toEqual([[120, 0, 64]])
    expect(settled).toBe(true)
    expect(clock.pending).toBe(0)
  })

  it('the odometer plan is static under reduced motion even when the figure changes', () => {
    const plan = planOdometer('42%', '57%', true)
    expect(plan.every((glyph) => glyph.dir === undefined && glyph.prev === undefined)).toBe(true)
    expect(plan.map((glyph) => glyph.char).join('')).toBe('57%')
  })

  it('readDurationMs is zero without a stylesheet unless a fallback is given', () => {
    // Node has no document: the reduced-motion probe is false and there are no
    // computed styles, so only the explicit fallback can make script wait.
    expect(readDurationMs('--bz-dur-fast')).toBe(0)
    expect(readDurationMs('--bz-dur-fast', 120)).toBe(120)
  })
})

describe('spring physics', () => {
  const settle = (state: SpringState, target: number, hz: number, maxSeconds = 3) => {
    let s = state
    const dt = 1 / hz
    let t = 0
    let peak = s.x
    while (t < maxSeconds && !springSettled(s, target)) {
      s = stepSpring(s, target, dt, SPRING.glide)
      peak = Math.max(peak, s.x)
      t += dt
    }
    return { s, t, peak }
  }

  it('glide settles on target without a visible overshoot', () => {
    const { s, t, peak } = settle({ x: 0, v: 0 }, 100, 60)
    expect(Math.abs(s.x - 100)).toBeLessThan(0.25)
    expect(t).toBeLessThan(0.6)
    // Peak ~1.004 of travel: under half a pixel on a 100px move.
    expect(peak).toBeLessThan(100.6)
  })

  it('reaches ~90% of the way in roughly 170ms', () => {
    const s = stepSpring({ x: 0, v: 0 }, 100, 0.17, SPRING.glide)
    expect(s.x).toBeGreaterThan(85)
    expect(s.x).toBeLessThan(95)
  })

  it('is frame-rate independent: 60 Hz and 120 Hz land on the same coordinate', () => {
    let a: SpringState = { x: 0, v: 0 }
    let b: SpringState = { x: 0, v: 0 }
    for (let i = 0; i < 12; i++) a = stepSpring(a, 80, 1 / 60, SPRING.glide)
    for (let i = 0; i < 24; i++) b = stepSpring(b, 80, 1 / 120, SPRING.glide)
    expect(a.x).toBeCloseTo(b.x, 6)
    expect(a.v).toBeCloseTo(b.v, 4)
  })

  it('handles critical and over-damped configs without blowing up', () => {
    const critical = { stiffness: 100, damping: 20, mass: 1 }
    const over = { stiffness: 100, damping: 60, mass: 1 }
    for (const config of [critical, over]) {
      let s: SpringState = { x: 0, v: 0 }
      for (let i = 0; i < 600; i++) s = stepSpring(s, 10, 1 / 60, config)
      expect(s.x).toBeCloseTo(10, 3)
      expect(Number.isFinite(s.v)).toBe(true)
    }
  })

  it('runSpring keeps momentum through a retarget and settles exactly on the target', () => {
    const clock = fakeRaf()
    let last: number[] = []
    let settled = false
    runSpring({
      from: [0],
      to: [200],
      velocity: [1500],
      reduced: false,
      onUpdate: (values) => {
        last = values
      },
      onSettle: () => {
        settled = true
      },
      raf: clock.raf,
      caf: clock.caf
    })
    clock.tick(3)
    expect(last[0]).toBeGreaterThan(0)
    expect(last[0]).toBeLessThan(200)
    clock.tick(120)
    expect(settled).toBe(true)
    expect(last).toEqual([200])
    expect(clock.pending).toBe(0)
  })

  it('cancel stops further frames', () => {
    const clock = fakeRaf()
    let calls = 0
    const cancel = runSpring({
      from: [0],
      to: [50],
      reduced: false,
      onUpdate: () => calls++,
      raf: clock.raf,
      caf: clock.caf
    })
    clock.tick(2)
    cancel()
    const after = calls
    clock.tick(10)
    expect(calls).toBe(after)
  })
})

describe('sliding indicator stretch', () => {
  it('is capped at 15% of the pill size', () => {
    expect(indicatorStretch(30, 100_000)).toBeCloseTo(4.5)
    expect(indicatorStretch(80, -100_000)).toBeCloseTo(12)
  })

  it('is zero at rest and proportional to speed below the cap', () => {
    expect(indicatorStretch(30, 0)).toBe(0)
    expect(indicatorStretch(100, 500)).toBeCloseTo(3)
  })
})

describe('parseCssTime', () => {
  it('reads ms and s, rejects junk', () => {
    expect(parseCssTime('120ms')).toBe(120)
    expect(parseCssTime(' 0.41s ')).toBeCloseTo(410)
    expect(parseCssTime('0ms')).toBe(0)
    expect(parseCssTime('')).toBeNull()
    expect(parseCssTime('var(--x)')).toBeNull()
  })
})

describe('odometer plan', () => {
  it('first render is static', () => {
    expect(planOdometer(null, '42%', false)).toEqual(staticPlan('42%'))
  })

  it('an unchanged figure (a poll with the same number) does not roll', () => {
    const plan = planOdometer('42%', '42%', false)
    expect(plan.some((glyph) => glyph.dir)).toBe(false)
  })

  it('keys digits from the units end so slots survive a new leading digit', () => {
    expect(staticPlan('9%').map((g) => g.key)).toEqual(['d0', 'c0'])
    expect(staticPlan('10%').map((g) => g.key)).toEqual(['d1', 'd0', 'c0'])
  })

  it('a rise rolls up, only changed digits move, carry steps run right to left', () => {
    const plan = planOdometer('19%', '21%', false)
    const [tens, units, pct] = plan
    expect(units).toMatchObject({ key: 'd0', char: '1', prev: '9', dir: 'up', step: 0 })
    expect(tens).toMatchObject({ key: 'd1', char: '2', prev: '1', dir: 'up', step: 1 })
    expect(pct?.dir).toBeUndefined()
  })

  it('a fall rolls down', () => {
    const plan = planOdometer('57%', '52%', false)
    expect(plan[1]).toMatchObject({ char: '2', prev: '7', dir: 'down', step: 0 })
    expect(plan[0]?.dir).toBeUndefined()
  })

  it('a brand-new leading digit appears without rolling', () => {
    const plan = planOdometer('9%', '10%', false)
    expect(plan[0]).toEqual({ key: 'd1', char: '1' })
    expect(plan[1]).toMatchObject({ key: 'd0', char: '0', prev: '9', dir: 'up' })
  })

  it('ignores locale furniture around the digits', () => {
    const plan = planOdometer('$109.50', '$110.00', false)
    expect(plan.map((g) => g.char).join('')).toBe('$110.00')
    expect(plan.filter((g) => g.dir).every((g) => g.dir === 'up')).toBe(true)
  })
})

describe('presence', () => {
  it('open -> leaving -> closed; hiding a closed thing is a no-op', () => {
    expect(presenceReducer('closed', { type: 'hide' })).toBe('closed')
    expect(presenceReducer('closed', { type: 'show' })).toBe('open')
    expect(presenceReducer('open', { type: 'hide' })).toBe('leaving')
    expect(presenceReducer('leaving', { type: 'exited' })).toBe('closed')
  })

  it('a re-open during the exit wins over the late exit timer', () => {
    const reopened = presenceReducer('leaving', { type: 'show' })
    expect(reopened).toBe('open')
    expect(presenceReducer(reopened, { type: 'exited' })).toBe('open')
  })

  it('mergePresence keeps a removed item in place, flagged leaving', () => {
    const a = { id: 'a' }
    const b = { id: 'b' }
    const c = { id: 'c' }
    const rendered = [a, b, c].map((item) => ({ item, leaving: false }))
    const merged = mergePresence(rendered, [a, c])
    expect(merged.map((e) => [e.item.id, e.leaving])).toEqual([
      ['a', false],
      ['b', true],
      ['c', false]
    ])
  })

  it('mergePresence appends new items and revives one that came back', () => {
    const merged = mergePresence([{ item: { id: 'a' }, leaving: true }], [{ id: 'a' }, { id: 'd' }])
    expect(merged.map((e) => [e.item.id, e.leaving])).toEqual([
      ['a', false],
      ['d', false]
    ])
  })
})

describe('drop zone depth counter', () => {
  const run = (events: DropZoneEvent['type'][], from: DropZoneState = DROP_IDLE) =>
    events.reduce((state, type) => dropZoneReducer(state, { type } as DropZoneEvent), from)

  it('crossing into a child and back never leaves the zone (no flicker)', () => {
    // enter frame, enter child (child's enter fires before frame's leave),
    // leave frame, leave child back to frame, enter frame again...
    const phases: string[] = []
    let state = DROP_IDLE
    for (const type of ['enter', 'enter', 'leave', 'over', 'enter', 'leave'] as const) {
      state = dropZoneReducer(state, { type })
      phases.push(state.phase)
    }
    expect(phases.every((phase) => phase === 'over')).toBe(true)
    expect(state.depth).toBe(1)
  })

  it('leaving the last element starts the fade-out, then settles to idle', () => {
    const left = run(['enter', 'enter', 'leave', 'leave'])
    expect(left).toEqual({ phase: 'leaving', depth: 0 })
    expect(dropZoneReducer(left, { type: 'settled' })).toEqual(DROP_IDLE)
  })

  it('a drop is accepted (fades as accepted), whatever the depth', () => {
    expect(run(['enter', 'enter', 'enter', 'drop'])).toEqual({ phase: 'accepted', depth: 0 })
  })

  it('stray leaves cannot push the count negative or wake an idle zone', () => {
    expect(run(['leave', 'leave'])).toEqual(DROP_IDLE)
    expect(run(['drop', 'leave'])).toEqual({ phase: 'accepted', depth: 0 })
  })

  it('a dragover re-arms a zone whose enter was missed', () => {
    expect(run(['over'])).toEqual({ phase: 'over', depth: 1 })
  })

  it('a late settle does not tear down a zone a new drag re-armed', () => {
    const rearmed = run(['enter', 'leave', 'enter'])
    expect(rearmed.phase).toBe('over')
    expect(dropZoneReducer(rearmed, { type: 'settled' })).toBe(rearmed)
  })
})
