import { useCallback, useState } from 'react'
import { parseCollapsed, pruneCollapsed, rebaseCollapsed, serializeCollapsed, toggleCollapsed } from '../lib/sessionTree'

const KEY = 'xmt.sidebar.collapsed'

function read(): Set<string> {
  try {
    return parseCollapsed(localStorage.getItem(KEY))
  } catch {
    return new Set()
  }
}

function write(collapsed: ReadonlySet<string>): void {
  try {
    if (collapsed.size === 0) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, serializeCollapsed(collapsed))
  } catch {
    /* storage unavailable — the folders just open again next time */
  }
}

/**
 * Which session folders are collapsed, remembered per folder across restarts. Every folder starts
 * out open. `existing` are the folders there are now: on a change, the ones that are gone are forgotten.
 */
export function useCollapsedFolders(existing: readonly string[]) {
  const [collapsed, setCollapsed] = useState(read)

  const update = useCallback(
    (change: (current: ReadonlySet<string>) => Set<string>): void => {
      setCollapsed((current) => {
        const next = pruneCollapsed(change(current), existing)
        write(next)
        return next
      })
    },
    [existing]
  )

  const toggle = useCallback((path: string): void => update((current) => toggleCollapsed(current, path)), [update])

  /** Collapses every folder, or opens them all. */
  const setAll = useCallback((closed: boolean): void => update(() => new Set(closed ? existing : [])), [update, existing])

  /**
   * Carries the state over when a folder is renamed or moved. Nothing is forgotten here: the list
   * of folders may not have caught up with the move yet.
   */
  const rebase = useCallback((from: string, to: string): void => {
    setCollapsed((current) => {
      const next = rebaseCollapsed(current, from, to)
      write(next)
      return next
    })
  }, [])

  return { collapsed, toggle, setAll, rebase }
}
