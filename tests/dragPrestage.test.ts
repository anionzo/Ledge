/**
 * Drag prestage scheduling (port of Edge-Drop `cb350be`): hover prestaging
 * waits for the pointer to REST 150 ms on a card and never runs during the
 * panel's open/close motion; cards scrolled past cost nothing. The scheduler
 * is extracted pure, so the timing contract is tested with fake timers and a
 * spy — no Electron, no fs. The ghost-icon LRU contract is tested alongside.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cachedIconWith, createPrestageScheduler } from '../electron/features/clipboard/drag'
import type { DragRequest } from '../shared/types/clipboard'

const req = (id: string): DragRequest => ({ itemId: id, memberIndex: null })

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('prestage scheduler — pointer rest ≥150ms', () => {
  it('runs once the pointer has rested 150 ms on a card', () => {
    const run = vi.fn()
    const scheduler = createPrestageScheduler(run, { restMs: 150, motionLeftMs: () => 0 })
    const store = {} as never
    scheduler.request(store, req('a'))
    vi.advanceTimersByTime(149)
    expect(run).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(run).toHaveBeenCalledOnce()
    expect(run).toHaveBeenCalledWith(store, req('a'))
    scheduler.dispose()
  })

  it('a faster pointer replaces the candidate: cards scrolled past cost nothing', () => {
    const run = vi.fn()
    const scheduler = createPrestageScheduler(run, { restMs: 150, motionLeftMs: () => 0 })
    const store = {} as never
    scheduler.request(store, req('a'))
    vi.advanceTimersByTime(50)
    scheduler.request(store, req('b'))
    vi.advanceTimersByTime(50)
    scheduler.request(store, req('c'))
    vi.advanceTimersByTime(150)
    expect(run).toHaveBeenCalledOnce()
    expect(run).toHaveBeenCalledWith(store, req('c'))
    scheduler.dispose()
  })
})

describe('prestage scheduler — panel open/close motion', () => {
  it('defers while motion is pending, then runs — it does not drop the request', () => {
    let motion = 300
    const run = vi.fn()
    const scheduler = createPrestageScheduler(run, { restMs: 150, motionLeftMs: () => motion })
    const store = {} as never
    scheduler.request(store, req('a'))
    vi.advanceTimersByTime(150) // rest satisfied, but the panel is still moving
    expect(run).not.toHaveBeenCalled()
    motion = 0
    vi.advanceTimersByTime(300) // the deferral itself
    expect(run).toHaveBeenCalledOnce()
    expect(run).toHaveBeenCalledWith(store, req('a'))
    scheduler.dispose()
  })

  it('a hover landing during the motion hold updates the candidate', () => {
    let motion = 100
    const run = vi.fn()
    const scheduler = createPrestageScheduler(run, { restMs: 150, motionLeftMs: () => motion })
    const store = {} as never
    scheduler.request(store, req('a'))
    vi.advanceTimersByTime(150) // deferred by motion
    scheduler.request(store, req('b')) // pointer settled on a different card: fresh 150ms rest
    motion = 0 // the panel stops moving before b's rest does
    vi.advanceTimersByTime(150)
    expect(run).toHaveBeenCalledOnce()
    expect(run).toHaveBeenCalledWith(store, req('b'))
    scheduler.dispose()
  })
})

describe('cachedIconWith — ghost LRU', () => {
  it('renders once per key and reuses the result', () => {
    const cache = new Map<string, object>()
    const render = vi.fn(() => ({}))
    const first = cachedIconWith(cache, 'text|hello', 64, render)
    const second = cachedIconWith(cache, 'text|hello', 64, render)
    expect(second).toBe(first)
    expect(render).toHaveBeenCalledOnce()
  })

  it('evicts the oldest entry past the cap and re-renders it on demand', () => {
    const cache = new Map<string, number>()
    let n = 0
    const render = (): number => ++n
    cachedIconWith(cache, 'k1', 2, render)
    cachedIconWith(cache, 'k2', 2, render)
    cachedIconWith(cache, 'k3', 2, render)
    expect(cache.has('k1')).toBe(false)
    expect(cache.get('k2')).toBe(2)
    expect(cache.get('k3')).toBe(3)
    expect(cachedIconWith(cache, 'k1', 2, render)).toBe(4) // re-rendered after eviction
  })
})
