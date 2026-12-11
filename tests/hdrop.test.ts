/**
 * CF_HDROP in-process reader (port of Edge-Drop `636f776`, Windows-side).
 * The real bindings only exist on Windows, so the reader's CONTRACT is tested
 * with fake bindings implementing DragQueryFileW's semantics: a count query
 * (iFile = 0xFFFFFFFF), a length query (null buffer), and a copy-into-buffer
 * query. Non-ASCII names ride through UTF-16 unharmed — the bug the PowerShell
 * path had.
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileDropListWith, type HdropBindings } from '../electron/platform/win32/hdrop'

function fakeBindings(
  files: string[],
  opts: { openFailsFirst?: number; formatAvailable?: boolean; hDropMissing?: boolean } = {}
): HdropBindings & { closeCalls: number } {
  const hDrop = { fake: true }
  let open = 0
  let closeCalls = 0
  return {
    closeCalls: 0,
    get closeCalls() {
      return closeCalls
    },
    openClipboard: vi.fn(() => {
      open++
      return !(opts.openFailsFirst && open <= opts.openFailsFirst)
    }),
    closeClipboard: vi.fn(() => {
      closeCalls++
      return true
    }),
    isClipboardFormatAvailable: vi.fn(() => opts.formatAvailable ?? true),
    getClipboardData: vi.fn(() => (opts.hDropMissing ? null : hDrop)),
    dragQueryFileW: vi.fn((hd: unknown, iFile: number, buf: Buffer | null, cch: number) => {
      if (hd !== hDrop) return 0
      if (iFile === 0xffffffff) return files.length
      const file = files[iFile]
      if (file === undefined) return 0
      if (!buf) return file.length
      if (cch < file.length + 1) return 0
      let o = 0
      for (const ch of file) {
        buf.writeUInt16LE(ch.codePointAt(0)!, o)
        o += 2
      }
      buf.writeUInt16LE(0, o)
      return file.length
    })
  }
}

describe('readFileDropListWith — CF_HDROP in-process', () => {
  it('decodes every path, keeping non-ASCII file names intact', async () => {
    const files = ['C:\\Users\\a\\báo cáo.txt', 'C:\\Users\\a\\café ☕.png', 'C:\\plain.txt']
    const bindings = fakeBindings(files)
    await expect(readFileDropListWith(bindings)).resolves.toEqual(files)
    expect(bindings.closeClipboard).toHaveBeenCalledOnce() // open → read → close
  })

  it('falls back (null) when the clipboard format is not CF_HDROP', async () => {
    await expect(readFileDropListWith(fakeBindings([], { formatAvailable: false }))).resolves.toBeNull()
  })

  it('falls back (null) when the handle cannot be obtained or the list is empty', async () => {
    await expect(readFileDropListWith(fakeBindings([], { hDropMissing: true }))).resolves.toBeNull()
    await expect(readFileDropListWith(fakeBindings([]))).resolves.toBeNull()
  })

  it('retries while another process holds the clipboard open, then succeeds', async () => {
    const bindings = fakeBindings(['C:\\a.txt'], { openFailsFirst: 2 })
    await expect(readFileDropListWith(bindings)).resolves.toEqual(['C:\\a.txt'])
    expect(bindings.openClipboard).toHaveBeenCalledTimes(3)
  })

  it('gives up after the retry budget and falls back (null)', async () => {
    const bindings = fakeBindings(['C:\\a.txt'], { openFailsFirst: 99 })
    await expect(readFileDropListWith(bindings)).resolves.toBeNull()
  })

  it('returns null without bindings — the degraded machine contract', async () => {
    await expect(readFileDropListWith(null)).resolves.toBeNull()
  })
})
