import { AlertTriangle, ChevronDown, ChevronRight, Download, Folder, KeyRound } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  IMPORT_SOURCE_NAMES,
  groupSkipped,
  type ImportCandidate,
  type ImportErrorCode,
  type ImportFileResult,
  type SkipReason,
  type SkippedItem
} from '@shared/sessionImport'
import type { I18nKey, Translate } from '../../lib/i18n'
import {
  buildImportTree,
  defaultSelection,
  groupState,
  indicesUnder,
  toggleGroup,
  toggleOne,
  type GroupState,
  type ImportTreeFolder
} from '../../lib/importTree'
import { useT } from '../../lib/useT'
import { errorMessage } from '../../lib/util'
import { pickImportFile, reloadSessions } from '../../store/actions'
import { useApp } from '../../store/appStore'
import { Modal } from '../Modal'

const ERROR_TEXT: Record<ImportErrorCode, I18nKey> = {
  encrypted: 'importErrEncrypted',
  unrecognized: 'importErrUnrecognized',
  malformed: 'importErrMalformed',
  archive: 'importErrArchive',
  'too-large': 'importErrTooLarge',
  unreadable: 'importErrUnreadable'
}

const SKIP_TEXT: Record<Exclude<SkipReason, 'unsupported'>, I18nKey> = {
  deleted: 'importSkipDeleted',
  template: 'importSkipTemplate',
  'no-host': 'importSkipNoHost',
  invalid: 'importSkipInvalid'
}

/** A document can hold thousands of things that are not SSH; the preview names the most frequent and lists the first. */
const MAX_SKIPPED_TYPES = 8
const MAX_SKIPPED_LISTED = 200

/** "3 RDP, 1 VNC" for what Northshell has no session type for, then the SSH connections left out and why. */
function skippedSummary(skipped: readonly SkippedItem[], t: Translate): string {
  const groups = groupSkipped(skipped)
  const unsupported = groups.filter((g) => g.reason === 'unsupported')
  const types = unsupported.slice(0, MAX_SKIPPED_TYPES).map((g) => `${g.count} ${g.type}`)
  const others = unsupported.slice(MAX_SKIPPED_TYPES).reduce((sum, g) => sum + g.count, 0)
  if (others > 0) types.push(`${others} ${t('importSkipOther')}`)
  const reasons = (Object.keys(SKIP_TEXT) as (keyof typeof SKIP_TEXT)[]).flatMap((reason) => {
    const count = groups.filter((g) => g.reason === reason).reduce((sum, g) => sum + g.count, 0)
    return count > 0 ? [`${t(SKIP_TEXT[reason])}: ${count}`] : []
  })
  return [types.join(', '), ...reasons].filter(Boolean).join(' · ')
}

function GroupCheckbox({ state, onChange, label }: { state: GroupState; onChange: () => void; label: string }) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === 'some'
  }, [state])
  return <input ref={ref} type="checkbox" aria-label={label} checked={state === 'all'} disabled={state === 'empty'} onChange={onChange} />
}

interface TreeProps {
  folder: ImportTreeFolder
  depth: number
  sessions: ImportCandidate[]
  selected: ReadonlySet<number>
  collapsed: ReadonlySet<string>
  onSelect: (next: Set<number>) => void
  onCollapse: (key: string) => void
  t: Translate
}

function TreeLevel({ folder, depth, sessions, selected, collapsed, onSelect, onCollapse, t }: TreeProps) {
  const indent = { paddingLeft: 8 + depth * 18 }
  return (
    <>
      {folder.folders.map((sub) => {
        const inside = indicesUnder(sub)
        const closed = collapsed.has(sub.key)
        return (
          <div key={sub.key}>
            <div className="import-row import-folder" style={indent}>
              <GroupCheckbox state={groupState(inside, selected, sessions)} label={sub.name} onChange={() => onSelect(toggleGroup(inside, selected, sessions))} />
              <button className="import-folder-name" onClick={() => onCollapse(sub.key)} aria-expanded={!closed}>
                {closed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                <Folder size={13} />
                <span className="truncate">{sub.name}</span>
              </button>
              <span className="import-count">{inside.length}</span>
            </div>
            {!closed && (
              <TreeLevel
                folder={sub}
                depth={depth + 1}
                sessions={sessions}
                selected={selected}
                collapsed={collapsed}
                onSelect={onSelect}
                onCollapse={onCollapse}
                t={t}
              />
            )}
          </div>
        )
      })}
      {folder.items.map((index) => {
        const s = sessions[index]
        return (
          <label key={index} className={`import-row ${s.duplicate ? 'is-duplicate' : ''}`} style={indent}>
            <input type="checkbox" checked={selected.has(index)} onChange={() => onSelect(toggleOne(index, selected))} />
            <span className="import-name truncate">{s.name}</span>
            <span className="import-host mono truncate">
              {s.username ? `${s.username}@` : ''}
              {s.host}
              {s.port !== 22 ? `:${s.port}` : ''}
            </span>
            {s.keyPath && (
              <span className="import-tag" title={s.keyPath}>
                <KeyRound size={11} /> {t('authKey')}
              </span>
            )}
            {s.needsPassword && (
              <span className="import-tag warn" title={t('importPasswordNote')}>
                {t('importNeedsPassword')}
              </span>
            )}
            {s.embeddedKey && (
              <span className="import-tag warn" title={t('importEmbeddedKeyHint')}>
                {t('importEmbeddedKey')}
              </span>
            )}
            {s.duplicate && (
              <span className="import-tag" title={t('importDuplicateHint')}>
                {t('importDuplicate')}
              </span>
            )}
          </label>
        )
      })}
    </>
  )
}

/** Preview of a document from another program: what would be imported, what is already here, what was left out. */
export function ImportDialog({ result }: { result: ImportFileResult }) {
  const t = useT()
  const openDialog = useApp((s) => s.openDialog)
  const toast = useApp((s) => s.toast)
  const app = IMPORT_SOURCE_NAMES[result.source]
  const sessions = useMemo(() => (result.ok ? result.sessions : []), [result])
  const skipped = result.ok ? result.skipped : []
  const tree = useMemo(() => buildImportTree(sessions), [sessions])
  const everything = useMemo(() => sessions.map((_, i) => i), [sessions])
  const [selected, setSelected] = useState(() => defaultSelection(sessions))
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const close = (): void => openDialog(null)

  // "Choose another file" replaces the result under the same dialog.
  useEffect(() => {
    setSelected(defaultSelection(sessions))
    setCollapsed(new Set())
  }, [sessions])

  const chosen = sessions.filter((_, i) => selected.has(i))
  const passwords = chosen.filter((s) => s.needsPassword).length

  const run = async (): Promise<void> => {
    if (chosen.length === 0 || busy) return
    setBusy(true)
    try {
      const n = await window.xmt.sessions.importSessions(chosen.map(({ duplicate: _duplicate, ...session }) => session))
      await reloadSessions()
      close()
      toast({ kind: 'success', text: [t('imported', { n }), passwords > 0 ? t('importPasswordsLater', { n: passwords }) : ''].filter(Boolean).join('. ') })
    } catch (err) {
      setBusy(false)
      toast({ kind: 'error', text: errorMessage(err) })
    }
  }

  const another = (
    <button className="btn ghost left" onClick={() => void pickImportFile(result.source)}>
      {t('importChooseAnother')}
    </button>
  )

  if (!result.ok) {
    return (
      <Modal
        title={t('importFrom', { app })}
        icon={<Download size={17} style={{ color: 'var(--accent)' }} />}
        onClose={close}
        footer={
          <>
            {another}
            <button className="btn primary" autoFocus onClick={close}>
              {t('close')}
            </button>
          </>
        }
      >
        <span className="import-file mono truncate">{result.fileName}</span>
        <div className="callout danger">
          <AlertTriangle size={16} />
          <span>{t(ERROR_TEXT[result.error], { app })}</span>
        </div>
      </Modal>
    )
  }

  const state = groupState(everything, selected, sessions)
  return (
    <Modal
      size="wide"
      title={t('importFrom', { app })}
      icon={<Download size={17} style={{ color: 'var(--accent)' }} />}
      onClose={close}
      footer={
        <>
          {another}
          <button className="btn ghost" onClick={close}>
            {t('cancel')}
          </button>
          <button className="btn primary" disabled={chosen.length === 0 || busy} onClick={() => void run()}>
            {t('importSessionsAction')} ({chosen.length})
          </button>
        </>
      }
    >
      <span className="import-file mono truncate">{result.fileName}</span>

      {sessions.length === 0 ? (
        <div className="callout">{t('importNone')}</div>
      ) : (
        <div className="import-box">
          <div className="import-row import-head">
            <GroupCheckbox state={state} label={t('importSelectAll')} onChange={() => setSelected(toggleGroup(everything, selected, sessions))} />
            <span>{t('importSelected', { n: chosen.length, total: sessions.length })}</span>
          </div>
          <div className="import-tree">
            <TreeLevel
              folder={tree}
              depth={0}
              sessions={sessions}
              selected={selected}
              collapsed={collapsed}
              onSelect={setSelected}
              onCollapse={(key) =>
                setCollapsed((prev) => {
                  const next = new Set(prev)
                  if (!next.delete(key)) next.add(key)
                  return next
                })
              }
              t={t}
            />
          </div>
        </div>
      )}

      {passwords > 0 && <div className="callout">{t('importPasswordNote')}</div>}

      {skipped.length > 0 && (
        <details className="import-skipped">
          <summary>
            <span className="import-skipped-title">{t('importSkipped')}:</span> {skippedSummary(skipped, t)}
          </summary>
          <ul>
            {skipped.slice(0, MAX_SKIPPED_LISTED).map((item, i) => (
              <li key={i}>
                <span className="truncate">{item.name}</span>
                <span className="muted">{item.reason === 'unsupported' ? item.type : `${item.type} · ${t(SKIP_TEXT[item.reason])}`}</span>
              </li>
            ))}
            {skipped.length > MAX_SKIPPED_LISTED && <li className="muted">… +{skipped.length - MAX_SKIPPED_LISTED}</li>}
          </ul>
        </details>
      )}
    </Modal>
  )
}
