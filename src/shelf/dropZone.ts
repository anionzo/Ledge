/**
 * The OS drop zone — when the "drop to add" wash shows, and how it leaves.
 *
 * Two fixes ported in spirit from Edge-Drop (4569919), without its motion
 * library:
 *
 *  1. A depth counter instead of `relatedTarget`. `dragleave` fires every time
 *     the pointer crosses into a child element, and on Electron the drag
 *     event's `relatedTarget` is not reliable enough to tell "moved onto a
 *     child" from "left the frame" — the wash flickered as a file was dragged
 *     across the cards. Counting enters against leaves needs no
 *     `relatedTarget` at all: the zone is only left when the count is back to
 *     zero.
 *  2. The wash fades out when the drop lands instead of vanishing on the same
 *     frame, so the drop reads as accepted rather than as the overlay
 *     breaking. A cancelled drag (pointer left, Esc) fades faster.
 *
 * The reducer is pure and tested; the hook wires it to React and to the token
 * clock, so reduced motion makes both fades instant.
 */
import { useCallback, useEffect, useReducer, type DragEvent } from 'react'
import { readDurationMs } from '../design/motion'

/**
 * `idle` renders nothing. `over` is the live wash. `leaving` (the drag went
 * away) and `accepted` (it dropped) are both still rendered, fading out.
 */
export type DropPhase = 'idle' | 'over' | 'leaving' | 'accepted'

export interface DropZoneState {
  phase: DropPhase
  /** Unmatched dragenter count — how many nested elements the pointer is in. */
  depth: number
}

export type DropZoneEvent =
  | { type: 'enter' }
  | { type: 'over' }
  | { type: 'leave' }
  | { type: 'drop' }
  | { type: 'settled' }

export const DROP_IDLE: DropZoneState = { phase: 'idle', depth: 0 }

export function dropZoneReducer(state: DropZoneState, event: DropZoneEvent): DropZoneState {
  switch (event.type) {
    case 'enter':
      return { phase: 'over', depth: state.depth + 1 }
    case 'over':
      // `dragover` repeats while the pointer is inside. If an enter was ever
      // missed (a drag that started inside the window), it re-arms the zone
      // rather than leaving the user dragging over a dead frame.
      if (state.phase === 'over' && state.depth > 0) return state
      return { phase: 'over', depth: Math.max(1, state.depth) }
    case 'leave': {
      const depth = Math.max(0, state.depth - 1)
      if (state.phase !== 'over') return depth === state.depth ? state : { ...state, depth }
      return depth === 0 ? { phase: 'leaving', depth: 0 } : { phase: 'over', depth }
    }
    case 'drop':
      return { phase: 'accepted', depth: 0 }
    case 'settled':
      // Only a fade that is still running can finish; a late timer must not
      // tear down a zone a new drag has since re-armed.
      return state.phase === 'leaving' || state.phase === 'accepted' ? DROP_IDLE : state
  }
}

export interface DropZone {
  phase: DropPhase
  onDragEnter: (event: DragEvent<HTMLElement>) => void
  onDragOver: (event: DragEvent<HTMLElement>) => void
  onDragLeave: (event: DragEvent<HTMLElement>) => void
  /** Call from the drop handler once the drop is accepted. */
  accept: () => void
}

/**
 * Wire the reducer to DOM drag events.
 *
 * `accepts` decides whether this drag is one the zone cares about (an OS file
 * drag, not a card being moved inside the shelf). Enters that are refused are
 * not counted, and leaves can never push the count below zero, so the two
 * kinds of drag cannot unbalance each other.
 */
export function useDropZone(accepts: (event: DragEvent<HTMLElement>) => boolean): DropZone {
  const [state, dispatch] = useReducer(dropZoneReducer, DROP_IDLE)

  const onDragEnter = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (!accepts(event)) return
      event.preventDefault()
      dispatch({ type: 'enter' })
    },
    [accepts]
  )

  const onDragOver = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (!accepts(event)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
      dispatch({ type: 'over' })
    },
    [accepts]
  )

  const onDragLeave = useCallback(() => {
    dispatch({ type: 'leave' })
  }, [])

  const accept = useCallback(() => dispatch({ type: 'drop' }), [])

  // The fade-outs end on the token clock, not on `animationend`: under reduced
  // motion the duration is zero and the overlay has to go immediately.
  useEffect(() => {
    if (state.phase !== 'leaving' && state.phase !== 'accepted') return
    const ms = readDurationMs(state.phase === 'accepted' ? '--bz-dur-base' : '--bz-dur-fast')
    const timer = setTimeout(() => dispatch({ type: 'settled' }), ms)
    return () => clearTimeout(timer)
  }, [state.phase])

  return { phase: state.phase, onDragEnter, onDragOver, onDragLeave, accept }
}
