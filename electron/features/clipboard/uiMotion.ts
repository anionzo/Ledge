/**
 * Main-process knowledge that UI motion is in progress.
 *
 * The panel is a transparent window on software compositing: every presented
 * frame passes through the main thread, so any main-thread stall during the
 * open/close animation freezes that animation for its whole duration. Work
 * that can wait (drag prestaging) asks here before running.
 *
 * `electron/main/panels/PanelHost` calls `noteUiMotion()` on every real
 * open/close transition — the renderer animates the panel on the same
 * transition, with `--bz-open-ms` (280 ms) as its budget, so the hold is the
 * upstream-measured 450 ms: the animation plus a frame or two of margin.
 */

/** How long a motion notice holds deferred work (open/close run ≤ 280 ms). */
export const MOTION_QUIET_MS = 450

let motionQuietUntil = 0

/** Main process signals that a panel/flyout transition is starting now. */
export function noteUiMotion(durationMs = MOTION_QUIET_MS): void {
  motionQuietUntil = Math.max(motionQuietUntil, Date.now() + durationMs)
}

/** ms of motion quiet-time still owed, 0 when work may run. */
export function uiMotionLeftMs(): number {
  return Math.max(0, motionQuietUntil - Date.now())
}

/** Test hook. */
export function resetUiMotionForTests(): void {
  motionQuietUntil = 0
}
