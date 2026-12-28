import { ArrowRight, Plus, Trash2 } from 'lucide-react'
import { useState, type ClipboardEvent, type ReactNode, type RefObject } from 'react'
import {
  bracketHost,
  listenSide,
  MAX_TUNNELS,
  parseForwardSpec,
  PRIVILEGED_PORT_LIMIT,
  splitHostPort,
  TUNNEL_TYPES,
  unprivilegedPort,
  validateTunnelDrafts,
  type TunnelConfig,
  type TunnelDraft,
  type TunnelField,
  type TunnelIssues,
  type TunnelType
} from '@shared/tunnels'
import type { I18nKey } from '../../lib/i18n'
import { tunnelTypeName } from '../../lib/tunnelText'
import { useT } from '../../lib/useT'

/** A tunnel while it is being edited. */
export interface TunnelRow extends TunnelDraft {
  id: string
  enabled: boolean
  /** The destination port was typed by hand; until then it follows the listening port. */
  ownTargetPort: boolean
}

export function tunnelRows(tunnels: TunnelConfig[]): TunnelRow[] {
  return tunnels.map((t) => ({
    id: t.id,
    type: t.type,
    listenPort: String(t.listenPort),
    targetHost: t.type === 'dynamic' ? 'localhost' : t.targetHost,
    targetPort: t.type === 'dynamic' ? '' : String(t.targetPort),
    enabled: t.enabled,
    ownTargetPort: true
  }))
}

function newRow(): TunnelRow {
  return { id: crypto.randomUUID(), type: 'local', listenPort: '', targetHost: 'localhost', targetPort: '', enabled: true, ownTargetPort: false }
}

/** Added and left as it was: such a row is dropped on save instead of blocking it. */
function isUntouched(row: TunnelRow): boolean {
  return !row.listenPort.trim() && !row.targetPort.trim() && ['', 'localhost'].includes(row.targetHost.trim())
}

export interface TunnelCheck {
  /** One entry per row, in order; empty for rows that are fine or untouched. */
  issues: TunnelIssues[]
  valid: boolean
  /** What to save; meaningful when `valid`. */
  configs: TunnelConfig[]
}

export function checkTunnelRows(rows: TunnelRow[]): TunnelCheck {
  const filled = rows.filter((r) => !isUntouched(r))
  const found = validateTunnelDrafts(filled)
  const byId = new Map(filled.map((r, i) => [r.id, found[i]]))
  return {
    issues: rows.map((r) => byId.get(r.id) ?? {}),
    valid: found.every((i) => Object.keys(i).length === 0),
    configs: filled.map((r) => ({
      id: r.id,
      type: r.type,
      listenPort: Number(r.listenPort.trim()),
      targetHost: r.type === 'dynamic' ? '' : r.targetHost.trim(),
      targetPort: r.type === 'dynamic' ? 0 : Number(r.targetPort.trim()),
      enabled: r.enabled
    }))
  }
}

const TIP_KEYS: Record<TunnelType, I18nKey> = { local: 'tunnelLocalTip', remote: 'tunnelRemoteTip', dynamic: 'tunnelDynamicTip' }
const EXPLAIN_KEYS: Record<TunnelType, I18nKey> = { local: 'tunnelExplainLocal', remote: 'tunnelExplainRemote', dynamic: 'tunnelExplainDynamic' }
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1'])
const FIELDS: TunnelField[] = ['listenPort', 'targetHost', 'targetPort']

/** Puts the addresses of a sentence like "Open {from} … reach {to}" in bold monospace. */
function withAddresses(template: string, parts: Record<string, string>): ReactNode[] {
  return template.split(/(\{[a-z]+\})/).map((piece, i) => {
    const key = /^\{([a-z]+)\}$/.exec(piece)?.[1]
    return key && parts[key] !== undefined ? <b key={i}>{parts[key]}</b> : piece
  })
}

interface Props {
  rows: TunnelRow[]
  onChange: (rows: TunnelRow[]) => void
  /** Save was pressed: empty required fields are marked too. */
  showRequired: boolean
  /** Login of the connection; root may open low ports on the server. */
  username: string
  sectionRef?: RefObject<HTMLDivElement | null>
}

export function TunnelsField({ rows, onChange, showRequired, username, sectionRef }: Props) {
  const t = useT()
  // Problems appear once a field is left, not while it is still being typed.
  const [visited, setVisited] = useState<Set<string>>(new Set())
  const [focusId, setFocusId] = useState<string | null>(null)
  const { issues } = checkTunnelRows(rows)

  const update = (id: string, patch: Partial<TunnelRow>): void => onChange(rows.map((r) => (r.id === id ? { ...r, ...patch } : r)))
  const visit = (id: string, field: TunnelField): void => setVisited((prev) => new Set(prev).add(`${id}:${field}`))
  const add = (): void => {
    const row = newRow()
    setFocusId(row.id)
    onChange([...rows, row])
  }

  /** A whole forwarding pasted into any field (`8080:localhost:80`, `-L …`) fills the row. */
  const onPaste = (row: TunnelRow, e: ClipboardEvent<HTMLInputElement>): void => {
    const spec = parseForwardSpec(e.clipboardData.getData('text'))
    if (!spec) return
    e.preventDefault()
    const type = spec.type ?? (row.type === 'dynamic' ? 'local' : row.type)
    update(row.id, {
      type,
      listenPort: String(spec.listenPort),
      ...(type === 'dynamic' ? {} : { targetHost: spec.targetHost, targetPort: String(spec.targetPort), ownTargetPort: true })
    })
  }

  /** `db.internal:5432` or a whole URL typed as the host: the port moves to its own field. */
  const tidyHost = (row: TunnelRow): void => {
    visit(row.id, 'targetHost')
    const { host, port } = splitHostPort(row.targetHost)
    if (host === row.targetHost && port === null) return
    update(row.id, { targetHost: host, ...(port === null ? {} : { targetPort: String(port), ownTargetPort: true }) })
  }

  const freePortFor = (row: TunnelRow): number => {
    const taken = new Set(rows.filter((r) => r.id !== row.id && listenSide(r.type) === 'mac').map((r) => Number(r.listenPort)))
    let port = unprivilegedPort(Number(row.listenPort))
    while (taken.has(port)) port++
    return port
  }

  return (
    <div className="field tunnels-field" ref={sectionRef}>
      <div className="tunnels-head">
        <span className="field-label">{t('tunnels')}</span>
        <button className="btn sm" disabled={rows.length >= MAX_TUNNELS} onClick={add}>
          <Plus size={13} /> {t('addTunnel')}
        </button>
      </div>
      {rows.length === 0 && <span className="hint">{t('tunnelsHint')}</span>}

      {rows.map((row, index) => {
        const rowIssues = issues[index]
        const shown = (field: TunnelField): boolean => {
          const issue = rowIssues[field]
          if (!issue) return false
          return showRequired || (issue !== 'required' && visited.has(`${row.id}:${field}`))
        }
        const problemField = FIELDS.find(shown)
        const problem = problemField ? rowIssues[problemField] : undefined
        const dynamic = row.type === 'dynamic'
        const remote = row.type === 'remote'
        const complete = Object.keys(rowIssues).length === 0 && row.listenPort.trim() !== ''
        const from = `localhost:${row.listenPort.trim()}`
        const to = `${bracketHost(row.targetHost.trim())}:${row.targetPort.trim()}`
        const lowOnServer = remote && complete && Number(row.listenPort) < PRIVILEGED_PORT_LIMIT && username.trim() !== 'root'

        return (
          <div key={row.id} className={`tunnel-card ${row.enabled ? '' : 'is-off'}`}>
            <div className="tunnel-card-head">
              <div className="segmented sm">
                {TUNNEL_TYPES.map((type) => (
                  <button key={type} className={row.type === type ? 'on' : ''} title={t(TIP_KEYS[type])} onClick={() => update(row.id, { type })}>
                    {tunnelTypeName(t, type)}
                  </button>
                ))}
              </div>
              <label className="tunnel-auto" title={t('tunnelAutoStartTip')}>
                {t('tunnelAutoStart')}
                <button
                  className={`switch ${row.enabled ? 'on' : ''}`}
                  role="switch"
                  aria-checked={row.enabled}
                  aria-label={t('tunnelAutoStartTip')}
                  onClick={() => update(row.id, { enabled: !row.enabled })}
                />
              </label>
              <button className="icon-btn sm danger" title={t('removeTunnel')} onClick={() => onChange(rows.filter((r) => r.id !== row.id))}>
                <Trash2 size={13} />
              </button>
            </div>

            <div className={`tunnel-fields ${dynamic ? 'is-dynamic' : ''}`}>
              <div className="field">
                <label htmlFor={`tunnel-${row.id}-listen`}>{t(remote ? 'tunnelPortServer' : 'tunnelPortMac')}</label>
                <input
                  id={`tunnel-${row.id}-listen`}
                  className={`input mono ${shown('listenPort') ? 'invalid' : ''}`}
                  value={row.listenPort}
                  inputMode="numeric"
                  placeholder={dynamic ? '1080' : '8080'}
                  autoFocus={focusId === row.id}
                  onChange={(e) => {
                    const value = e.target.value.replace(/\D/g, '').slice(0, 5)
                    update(row.id, { listenPort: value, ...(row.ownTargetPort ? {} : { targetPort: value }) })
                  }}
                  onPaste={(e) => onPaste(row, e)}
                  onBlur={() => visit(row.id, 'listenPort')}
                />
              </div>
              {!dynamic && (
                <>
                  <ArrowRight size={15} className="tunnel-arrow" aria-hidden />
                  <div className="field">
                    <label htmlFor={`tunnel-${row.id}-host`}>{t('tunnelTargetHost')}</label>
                    <input
                      id={`tunnel-${row.id}-host`}
                      className={`input mono ${shown('targetHost') ? 'invalid' : ''}`}
                      value={row.targetHost}
                      spellCheck={false}
                      placeholder="localhost"
                      onChange={(e) => update(row.id, { targetHost: e.target.value })}
                      onPaste={(e) => onPaste(row, e)}
                      onBlur={() => tidyHost(row)}
                    />
                  </div>
                  <span className="tunnel-colon" aria-hidden>
                    :
                  </span>
                  <div className="field">
                    <label htmlFor={`tunnel-${row.id}-target`}>{t('tunnelTargetPort')}</label>
                    <input
                      id={`tunnel-${row.id}-target`}
                      className={`input mono ${shown('targetPort') ? 'invalid' : ''}`}
                      value={row.targetPort}
                      inputMode="numeric"
                      placeholder="80"
                      onChange={(e) => update(row.id, { targetPort: e.target.value.replace(/\D/g, '').slice(0, 5), ownTargetPort: true })}
                      onPaste={(e) => onPaste(row, e)}
                      onBlur={() => visit(row.id, 'targetPort')}
                    />
                  </div>
                </>
              )}
            </div>

            {problem ? (
              <div className="tunnel-note is-error">
                {problem === 'duplicate-port' && t('tunnelDuplicatePort', { port: row.listenPort.trim() })}
                {problem === 'privileged-port' && (
                  <>
                    {t('tunnelLowPort')}{' '}
                    <button className="tunnel-fix" onClick={() => update(row.id, { listenPort: String(freePortFor(row)), ownTargetPort: true })}>
                      {t('tunnelUsePort', { port: freePortFor(row) })}
                    </button>
                  </>
                )}
                {problem === 'invalid-host' && t('tunnelBadHost')}
                {problem === 'required' && t(problemField === 'targetHost' ? 'tunnelNeedHost' : 'tunnelNeedPort')}
                {problem === 'invalid-port' && t('tunnelNeedPort')}
              </div>
            ) : complete ? (
              <div className="tunnel-note">
                {withAddresses(t(EXPLAIN_KEYS[row.type]), { from, to })}
                {!dynamic && LOOPBACK.has(row.targetHost.trim()) && (
                  <> {t(remote ? 'tunnelLocalhostIsMac' : 'tunnelLocalhostIsServer', { host: row.targetHost.trim() })}</>
                )}
                {lowOnServer && <span className="tunnel-warn"> {t('tunnelLowPortServer')}</span>}
              </div>
            ) : (
              <div className="tunnel-note">{t(TIP_KEYS[row.type])}</div>
            )}
          </div>
        )
      })}
    </div>
  )
}
