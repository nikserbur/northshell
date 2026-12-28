import {
  ArrowDownAZ,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Download,
  FolderInput,
  FolderMinus,
  Globe,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Play,
  Plus,
  ScrollText,
  Search,
  Server,
  SquareTerminal,
  Trash2
} from 'lucide-react'
import { useMemo, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from 'react'
import { useCollapsedFolders } from '../hooks/useCollapsedFolders'
import { usePanelWidth } from '../hooks/usePanelWidth'
import type { SessionConfig } from '@shared/types'
import { BRAND_HEAD, BRAND_TAIL } from '@shared/brand'
import { listFolders, normalizeFolder, parentFolder } from '@shared/sessionFolders'
import iconMark from '../assets/icon-32.png'
import { buildSessionTree, dropResult, LOOSE, placeSession, toggleCollapsed, type DragItem, type SessionFolder } from '../lib/sessionTree'
import { useT } from '../lib/useT'
import { errorMessage, monogram, sessionSubtitle } from '../lib/util'
import {
  arrangeSessions,
  moveSessionFolder,
  moveSessionsToFolder,
  openLocal,
  openSession,
  reloadCommands,
  reloadSessions
} from '../store/actions'
import { useApp } from '../store/appStore'
import { ContextMenu, type MenuEntry } from './ContextMenu'

interface MenuState {
  x: number
  y: number
  items: MenuEntry[]
}

type Placed = ReturnType<typeof placeSession>

/** Marks a drag as one of the sidebar's own rows; it carries nothing a text field could take. */
const DRAG_TYPE = 'application/x-northshell-row'

export function Sidebar({ onCollapse }: { onCollapse: () => void }) {
  const t = useT()
  const sessions = useApp((s) => s.sessions)
  const tabs = useApp((s) => s.tabs)
  const openDialog = useApp((s) => s.openDialog)
  const toast = useApp((s) => s.toast)
  const commands = useApp((s) => s.library.commands)
  const [query, setQuery] = useState('')
  const [menu, setMenu] = useState<MenuState | null>(null)
  const panel = usePanelWidth('xmt.sidebar.width', 264, 200, 460)

  const openIds = useMemo(() => new Set(tabs.map((tab) => tab.sessionId).filter(Boolean)), [tabs])

  const existingFolders = useMemo(() => listFolders(sessions), [sessions])
  const folders = useCollapsedFolders(existingFolders)
  // A search shows every match: what is collapsed while searching is not remembered.
  const [searchCollapsed, setSearchCollapsed] = useState<ReadonlySet<string>>(new Set())
  const searching = query.trim() !== ''
  const collapsed = searching ? searchCollapsed : folders.collapsed
  const toggleFolder = (path: string): void => {
    if (searching) setSearchCollapsed((prev) => toggleCollapsed(prev, path))
    else folders.toggle(path)
  }

  const tree = useMemo(() => {
    const q = query.trim().toLowerCase()
    return buildSessionTree(
      sessions.filter((s) => !q || `${s.name} ${s.host} ${s.username} ${s.folder} ${s.baseUrl}`.toLowerCase().includes(q))
    )
  }, [sessions, query])

  // The dragged row is kept here as well: the browser hides what a drag carries until it is dropped.
  const dragged = useRef<DragItem | null>(null)
  const [drag, setDrag] = useState<DragItem | null>(null)
  const [dropPath, setDropPath] = useState<string | null>(null)
  // The session row a dragged session is over, and the side of it the drop goes to.
  const [dropRow, setDropRow] = useState<{ id: string; after: boolean } | null>(null)
  // The event repeats while the pointer rests on a row: the place is worked out once for each half of it.
  const lastPlacing = useRef<{ sessions: SessionConfig[]; id: string; targetId: string; after: boolean; placed: Placed } | null>(null)

  const startDrag = (e: DragEvent, item: DragItem): void => {
    e.stopPropagation()
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData(DRAG_TYPE, item.kind)
    dragged.current = item
    // Not at once: Chromium cancels a drag when the page changes while it starts.
    setTimeout(() => dragged.current === item && setDrag(item), 0)
  }

  const endDrag = (): void => {
    dragged.current = null
    setDrag(null)
    setDropPath(null)
    setDropRow(null)
    lastPlacing.current = null
  }

  const placing = (id: string, targetId: string, after: boolean): Placed => {
    const last = lastPlacing.current
    if (last && last.sessions === sessions && last.id === id && last.targetId === targetId && last.after === after) return last.placed
    const placed = placeSession(sessions, id, targetId, after)
    lastPlacing.current = { sessions, id, targetId, after, placed }
    return placed
  }

  /** For a row that enters a folder and for one that moves over it: both have to accept the drop. */
  const dragOver = (e: DragEvent, target: string): void => {
    const item = dragged.current
    // Files from Finder and text from elsewhere are not the sidebar's to take.
    if (!item || !e.dataTransfer.types.includes(DRAG_TYPE)) return
    e.stopPropagation()
    const allowed = dropResult(item, target) !== null
    if (allowed) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
    }
    setDropPath(allowed ? target : null)
    setDropRow(null)
  }

  /**
   * A session dragged over a session row takes the place before or after it, by the half of the
   * row the pointer is in. A dragged folder is left to the folder the row is in.
   */
  const rowDrop = (e: DragEvent, row: SessionConfig): { after: boolean; placed: Placed } | null => {
    const item = dragged.current
    if (!item || item.kind !== 'session' || !e.dataTransfer.types.includes(DRAG_TYPE)) return null
    const box = e.currentTarget.getBoundingClientRect()
    const after = e.clientY > box.top + box.height / 2
    return { after, placed: placing(item.id, row.id, after) }
  }

  const dragOverRow = (e: DragEvent, row: SessionConfig): void => {
    const over = rowDrop(e, row)
    if (!over) return
    e.stopPropagation()
    if (over.placed) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
    }
    const next = over.placed ? { id: row.id, after: over.after } : null
    setDropPath(null)
    // The event repeats while the pointer rests: the same answer must not draw the list again.
    setDropRow((prev) => (prev?.id === next?.id && prev?.after === next?.after ? prev : next))
  }

  const dropOnRow = (e: DragEvent, row: SessionConfig): void => {
    const over = rowDrop(e, row)
    if (!over) return
    e.preventDefault()
    e.stopPropagation()
    endDrag()
    if (over.placed) void arrangeSessions(over.placed.folder, over.placed.ids)
  }

  const drop = (e: DragEvent, target: string): void => {
    const item = dragged.current
    if (!item || !e.dataTransfer.types.includes(DRAG_TYPE)) return
    e.preventDefault()
    e.stopPropagation()
    const result = dropResult(item, target)
    endDrag()
    if (result === null) return
    if (item.kind === 'session') void moveSessionsToFolder([item.id], result)
    else moveSessionFolder(item.path, result, { confirmMerge: true, onMoved: () => folders.rebase(item.path, result) })
  }

  const renameFolder = (path: string): void => {
    openDialog({
      kind: 'input',
      title: t('renameFolder'),
      value: path,
      hint: t('folderPathHint'),
      confirmLabel: t('rename'),
      onSubmit: (value) => {
        const next = normalizeFolder(value)
        if (next) moveSessionFolder(path, next, { confirmMerge: true, onMoved: () => folders.rebase(path, next) })
      }
    })
  }

  const removeFolder = (path: string): void => {
    const parent = parentFolder(path)
    openDialog({
      kind: 'confirm',
      text: t('removeFolderConfirm', { name: path }),
      confirmLabel: t('removeFolder'),
      onConfirm: () => moveSessionFolder(path, parent, { onMoved: () => folders.rebase(path, parent) })
    })
  }

  const remove = (s: SessionConfig): void => {
    const own = commands.filter((c) => c.sessionId === s.id).length
    openDialog({
      kind: 'confirm',
      text: own > 0 ? t('deleteSessionWithCommands', { name: s.name, n: own }) : t('deleteSessionConfirm', { name: s.name }),
      confirmLabel: t('delete'),
      danger: true,
      onConfirm: () => {
        void window.xmt.sessions
          .remove(s.id)
          .then(reloadSessions)
          .then(reloadCommands)
          .catch((err: unknown) => toast({ kind: 'error', text: errorMessage(err) }))
      }
    })
  }

  const duplicate = (s: SessionConfig): void => {
    void window.xmt.sessions.duplicate(s.id).then(() => Promise.all([reloadSessions(), reloadCommands()]))
  }

  const importConfig = async (): Promise<void> => {
    try {
      const n = await window.xmt.sessions.importSshConfig()
      await reloadSessions()
      toast(n > 0 ? { kind: 'success', text: t('imported', { n }) } : { kind: 'info', text: t('nothingToImport') })
    } catch (err) {
      toast({ kind: 'error', text: errorMessage(err) })
    }
  }

  const sessionMenu = (s: SessionConfig): MenuEntry[] => [
    { label: s.kind === 'http' ? t('open') : t('connect'), icon: <Play size={14} />, onClick: () => openSession(s) },
    { label: t('edit'), icon: <Pencil size={14} />, onClick: () => openDialog({ kind: 'session-editor', session: s }) },
    { label: t('duplicate'), icon: <Copy size={14} />, onClick: () => duplicate(s) },
    { label: t('moveToFolder'), icon: <FolderInput size={14} />, onClick: () => openDialog({ kind: 'session-folder', session: s }) },
    { label: t('addCommand'), icon: <ScrollText size={14} />, onClick: () => openDialog({ kind: 'command-editor', sessionId: s.id }) },
    'separator',
    { label: t('delete'), icon: <Trash2 size={14} />, danger: true, onClick: () => remove(s) }
  ]

  const isArranged = (path: string): boolean => sessions.some((s) => s.folder === path && s.order !== undefined)

  /** Offered only where some session was put in place by hand: elsewhere the names already decide. */
  const sortMenu = (path: string): MenuEntry[] =>
    isArranged(path)
      ? [{ label: t('sortSessionsByName'), icon: <ArrowDownAZ size={14} />, onClick: () => void arrangeSessions(path, []) }]
      : []

  const folderMenu = (path: string): MenuEntry[] => [
    { label: t('newSessionHere'), icon: <Plus size={14} />, onClick: () => openDialog({ kind: 'session-editor', folder: path }) },
    { label: t('renameFolder'), icon: <Pencil size={14} />, onClick: () => renameFolder(path) },
    ...sortMenu(path),
    'separator',
    { label: t('collapseAllFolders'), icon: <ChevronsDownUp size={14} />, onClick: () => folders.setAll(true) },
    { label: t('expandAllFolders'), icon: <ChevronsUpDown size={14} />, onClick: () => folders.setAll(false) },
    'separator',
    { label: t('removeFolder'), icon: <FolderMinus size={14} />, onClick: () => removeFolder(path) }
  ]

  const showMenu = (e: MouseEvent, items: MenuEntry[]): void => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: e.clientX, y: e.clientY, items })
  }

  const renderSession = (s: SessionConfig): ReactNode => (
    <div
      key={s.id}
      className={[
        'session-row',
        openIds.has(s.id) ? 'is-open' : '',
        drag?.kind === 'session' && drag.id === s.id ? 'is-dragging' : '',
        dropRow?.id === s.id ? (dropRow.after ? 'drop-after' : 'drop-before') : ''
      ].join(' ')}
      style={{ ['--row-color' as string]: s.color }}
      draggable
      onDragStart={(e) => startDrag(e, { kind: 'session', id: s.id, folder: s.folder })}
      onDragEnd={endDrag}
      onDragEnter={(e) => dragOverRow(e, s)}
      onDragOver={(e) => dragOverRow(e, s)}
      onDrop={(e) => dropOnRow(e, s)}
      onDoubleClick={() => openSession(s)}
      onContextMenu={(e) => showMenu(e, sessionMenu(s))}
      title={s.kind === 'http' ? s.baseUrl : `${s.username}@${s.host}:${s.port}`}
    >
      <div className="monogram" style={{ ['--mono-color' as string]: s.color }}>
        {monogram(s.name)}
      </div>
      <div className="session-meta">
        <span className="session-name truncate">
          {s.name}
          {s.kind === 'http' && <Globe size={11} className="kind-badge" aria-label="HTTP" />}
        </span>
        <span className="session-host truncate">{sessionSubtitle(s)}</span>
      </div>
      <div className="session-actions">
        <button className="icon-btn sm" onClick={() => openSession(s)} title={s.kind === 'http' ? t('open') : t('connect')}>
          <Play size={13} />
        </button>
        <button className="icon-btn sm" onClick={(e) => showMenu(e, sessionMenu(s))} title={t('more')}>
          <MoreHorizontal size={14} />
        </button>
      </div>
    </div>
  )

  /** A folder with what is in it. `folder` is missing for the group of sessions that have no folder. */
  const renderGroup = (path: string, name: string, total: number, content: () => ReactNode, folder?: SessionFolder<SessionConfig>): ReactNode => {
    const isCollapsed = collapsed.has(path)
    const isDragging = drag?.kind === 'folder' && drag.path === path
    // The group of sessions without a folder has no menu of its own, except to put it back in name order.
    // The menu is made when it is opened: the sidebar draws again often while something is dragged.
    const menuItems = (): MenuEntry[] => (folder ? folderMenu(path) : sortMenu(path))
    const hasMenu = Boolean(folder) || isArranged(path)
    return (
      <div
        key={folder ? path : '__loose'}
        className={`session-folder ${dropPath === path ? 'is-drop' : ''}`}
        data-folder={path}
        onDragEnter={(e) => dragOver(e, path)}
        onDragOver={(e) => dragOver(e, path)}
        onDrop={(e) => drop(e, path)}
      >
        <div
          className={`sidebar-section ${isDragging ? 'is-dragging' : ''}`}
          draggable={Boolean(folder)}
          onDragStart={folder && ((e) => startDrag(e, { kind: 'folder', path }))}
          onDragEnd={folder && endDrag}
          onContextMenu={hasMenu ? (e) => showMenu(e, menuItems()) : undefined}
        >
          <button onClick={() => toggleFolder(path)} aria-expanded={!isCollapsed} title={path || undefined}>
            {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
            <span className="truncate">{name}</span>
          </button>
          <span className="count">{total}</span>
          {folder && (
            <button className="icon-btn sm folder-more" onClick={(e) => showMenu(e, menuItems())} title={t('more')}>
              <MoreHorizontal size={13} />
            </button>
          )}
        </div>
        {!isCollapsed && content()}
      </div>
    )
  }

  const renderFolder = (folder: SessionFolder<SessionConfig>): ReactNode =>
    renderGroup(
      folder.path,
      folder.name,
      folder.total,
      () => (
        <>
          {folder.folders.map(renderFolder)}
          {folder.sessions.map(renderSession)}
        </>
      ),
      folder
    )

  // While a row is dragged the place for "no folder" is there to drop on, even when it is empty.
  const showLoose = tree.loose.length > 0 || (drag !== null && dropResult(drag, LOOSE) !== null)

  return (
    <aside className="sidebar" style={{ width: panel.width }}>
      <div className="sidebar-top drag">
        <button className="icon-btn no-drag" onClick={onCollapse} title={t('toggleSidebar')}>
          <PanelLeftClose size={16} />
        </button>
        <button className="icon-btn no-drag" onClick={() => openDialog({ kind: 'session-editor' })} title={t('newSession')}>
          <Plus size={17} />
        </button>
      </div>

      <div className="brand">
        <img className="brand-mark" src={iconMark} width={32} height={32} alt="" />
        <div className="brand-name">
          {BRAND_HEAD}
          <em>{BRAND_TAIL}</em>
        </div>
      </div>

      <div className="sidebar-search">
        <div className="input-group">
          <Search size={14} />
          <input
            className="input"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setSearchCollapsed(new Set())
            }}
            placeholder={t('searchSessions')}
            spellCheck={false}
          />
        </div>
      </div>

      <div
        className="sidebar-list"
        onDragEnter={(e) => dragOver(e, LOOSE)}
        onDragOver={(e) => dragOver(e, LOOSE)}
        onDrop={(e) => drop(e, LOOSE)}
        onDragLeave={(e) => {
          // By position: the event also fires on the way from one row to the next, and names no target then.
          const box = e.currentTarget.getBoundingClientRect()
          const inside = e.clientX > box.left && e.clientX < box.right && e.clientY > box.top && e.clientY < box.bottom
          if (!inside) {
            setDropPath(null)
            setDropRow(null)
          }
        }}
      >
        {sessions.length === 0 && (
          <div className="sftp-empty">
            <Server size={28} />
            <div>
              <div style={{ color: 'var(--text-1)', fontWeight: 550 }}>{t('noSessions')}</div>
              <div>{t('noSessionsHint')}</div>
            </div>
          </div>
        )}
        {tree.folders.map(renderFolder)}
        {showLoose && renderGroup(LOOSE, t('ungrouped'), tree.loose.length, () => tree.loose.map(renderSession))}
      </div>

      <div className="sidebar-footer">
        <button className="btn sm" onClick={() => openLocal()} title={`${t('localTerminal')} ⌘T`}>
          <SquareTerminal size={14} /> <span className="btn-label">{t('localTerminal').split(' ')[0]}</span>
        </button>
        <button className="btn sm" onClick={() => openDialog({ kind: 'session-editor', sessionKind: 'http' })} title={`${t('newHttpEnv')} ⌥⌘N`}>
          <Globe size={14} /> <span className="btn-label">HTTP</span>
        </button>
        <button className="btn sm" onClick={() => void importConfig()} title={t('importSshConfig')}>
          <Download size={14} /> <span className="btn-label">ssh config</span>
        </button>
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
      <div className="resize-handle" onMouseDown={panel.startResize} onDoubleClick={panel.reset} title={t('resizeHint')} />
    </aside>
  )
}
