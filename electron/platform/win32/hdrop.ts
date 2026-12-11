/**
 * Read CF_HDROP in-process — the same data PowerShell's `GetFileDropList()`
 * returns, without spawning `powershell.exe` (measured upstream ~300 ms →
 * 0.2 ms per Explorer copy) and without its stdout-encoding trouble with
 * non-ASCII file names.
 *
 * Lives here, inside `platform/win32`, because it is raw Win32 API; nothing
 * outside this folder sees a handle or a format constant. The exported reader
 * takes and returns plain values and never throws: any failure — bindings not
 * bound, clipboard held open, empty list — returns `null` and the caller falls
 * back to the PowerShell path unchanged. macOS/Linux adapters report
 * unavailable (null) by contract, so their behaviour does not change.
 */
import type {
  CloseClipboardFn,
  DragQueryFileWFn,
  GetClipboardDataFn,
  IsClipboardFormatAvailableFn,
  OpenClipboardFn
} from './koffi'
import { loadWin32Natives } from './koffi'

/** Windows clipboard format id for a dropped file list. */
const CF_HDROP = 15
/** `(void *)0xFFFFFFFF` asks DragQueryFileW for the file COUNT. */
const DRAGQUERY_COUNT = 0xffffffff

/** The five functions CF_HDROP reading needs, in one bundle. */
export interface HdropBindings {
  openClipboard: OpenClipboardFn
  closeClipboard: CloseClipboardFn
  isClipboardFormatAvailable: IsClipboardFormatAvailableFn
  getClipboardData: GetClipboardDataFn
  dragQueryFileW: DragQueryFileWFn
}

/**
 * Read the file drop list through the given bindings. Returns null whenever
 * the native read cannot answer — the caller falls back — and `[]` only when
 * the clipboard genuinely holds an empty file list. Retries while another
 * process holds the clipboard open (often Explorer finishing a delayed
 * render), backing off briefly without blocking the event loop.
 *
 * Testable with fake bindings: no Windows, no koffi needed.
 */
export async function readFileDropListWith(bindings: HdropBindings | null): Promise<string[] | null> {
  if (!bindings) return null
  for (let attempt = 0; attempt < 3; attempt++) {
    if (bindings.openClipboard(0)) {
      try {
        if (!bindings.isClipboardFormatAvailable(CF_HDROP)) return null
        const hDrop = bindings.getClipboardData(CF_HDROP)
        if (!hDrop) return null

        const count = bindings.dragQueryFileW(hDrop, DRAGQUERY_COUNT, null, 0)
        const paths: string[] = []
        for (let i = 0; i < count; i++) {
          // A null buffer asks for the path's length in UTF-16 code units.
          const len = bindings.dragQueryFileW(hDrop, i, null, 0)
          if (!len) continue
          const out = Buffer.alloc((len + 1) * 2)
          if (!bindings.dragQueryFileW(hDrop, i, out, len + 1)) continue
          // Decode exactly `len` code units: file names keep their non-ASCII
          // characters (PowerShell's stdout path mangled them).
          paths.push(out.toString('utf16le', 0, len * 2))
        }
        return paths.length ? paths : null
      } catch {
        return null
      } finally {
        try {
          bindings.closeClipboard()
        } catch {
          /* the open/close contract is ours; a failed close must not fail the read */
        }
      }
    }
    // Clipboard held by another process: back off briefly and retry.
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return null
}

/**
 * The bound CF_HDROP functions of this machine, or null when any of the five
 * is missing (koffi unusable, DLL load failed). Memoised via
 * `loadWin32Natives`, so the per-copy hot path pays nothing.
 */
export function getHdropBindings(): HdropBindings | null {
  const n = loadWin32Natives()
  if (
    !n.openClipboard ||
    !n.closeClipboard ||
    !n.isClipboardFormatAvailable ||
    !n.getClipboardData ||
    !n.dragQueryFileW
  ) {
    return null
  }
  return {
    openClipboard: n.openClipboard,
    closeClipboard: n.closeClipboard,
    isClipboardFormatAvailable: n.isClipboardFormatAvailable,
    getClipboardData: n.getClipboardData,
    dragQueryFileW: n.dragQueryFileW
  }
}

/** The adapter-level entry point: null when this machine cannot read natively. */
export function readFileDropListNative(): Promise<string[] | null> {
  return readFileDropListWith(getHdropBindings())
}
