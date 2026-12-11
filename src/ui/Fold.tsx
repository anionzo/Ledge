/**
 * Fold — an expandable region that opens and closes without animating height.
 *
 * The track is a one-row grid whose row goes `0fr -> 1fr`, which the browser
 * interpolates without the layout thrash (and the guessed `max-height`) of
 * animating `height`. Opening rides the glide spring; closing is a short flat
 * ease-out — leaving is always quicker than arriving, and never bounces.
 *
 * The wrapper is always rendered, so nothing animates on first mount; only the
 * content mounts and unmounts, and it stays for the length of the close so the
 * fold has something to close over. While closed or closing the region is
 * inert and hidden from assistive tech, at frame 0.
 */
import type { ReactNode } from 'react'
import { usePresence } from './usePresence'
import './styles/motion.css'

export interface FoldProps {
  open: boolean
  children: ReactNode
  className?: string
}

export function Fold({ open, children, className }: FoldProps) {
  const { mounted } = usePresence(open, '--bz-dur-fast')
  return (
    <div
      className={['bz-fold', className].filter(Boolean).join(' ')}
      data-open={open || undefined}
      aria-hidden={open ? undefined : true}
      inert={!open}
    >
      <div className="bz-fold-inner">{mounted ? children : null}</div>
    </div>
  )
}
