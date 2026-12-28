import { ArrowLeftRight, ArrowRight, Copy, Settings2 } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { listenSide, tunnelAddress, tunnelTarget, type TunnelStatus } from '@shared/tunnels'
import { tunnelEntry, tunnelErrorText, tunnelFailureText, tunnelTypeName } from '../lib/tunnelText'
import { useT } from '../lib/useT'
import { errorMessage } from '../lib/util'
import { useApp, type Tab } from '../store/appStore'

const DOT: Record<TunnelStatus['state'], string> = { active: 'connected', starting: 'connecting', error: 'error', stopped: '' }
/** Open, but the latest connection through it went nowhere. */
const struggles = (x: TunnelStatus): boolean => x.state === 'active' && Boolean(x.lastFailure)

/** Status bar segment of an SSH tab with tunnels: how many are open, and a list to check and switch them. */
export function TunnelsChip({ tab, tunnels }: { tab: Tab; tunnels: TunnelStatus[] }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const active = tunnels.filter((x) => x.state === 'active').length
  const failed = tunnels.some((x) => x.state === 'error')
  const level = failed ? 'error' : active === 0 ? '' : tunnels.some(struggles) ? 'warn' : 'connected'

  return (
    <>
      <button
        ref={button}
        className={`sb-seg sb-click sb-tunnels ${open ? 'is-open' : ''}`}
        data-priority="1"
        title={t('tunnelsOpen', { n: active, total: tunnels.length })}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <ArrowLeftRight size={13} />
        <span className={`value ${failed ? 'crit' : ''}`}>
          {active}/{tunnels.length}
        </span>
        <span className={`dot ${level}`} />
      </button>
      {open && createPortal(<TunnelsPopover tab={tab} tunnels={tunnels} anchor={button} onClose={() => setOpen(false)} />, document.body)}
    </>
  )
}

interface PopoverProps {
  tab: Tab
  tunnels: TunnelStatus[]
  anchor: React.RefObject<HTMLButtonElement | null>
  onClose: () => void
}

function TunnelsPopover({ tab, tunnels, anchor, onClose }: PopoverProps) {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  const toast = useApp((s) => s.toast)
  const session = useApp((s) => s.sessions.find((x) => x.id === tab.sessionId))
  const openDialog = useApp((s) => s.openDialog)
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null)

  useLayoutEffect(() => {
    const place = (): void => {
      const rect = anchor.current?.getBoundingClientRect()
      const width = ref.current?.offsetWidth ?? 0
      if (!rect) return
      setPos({ left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)), bottom: window.innerHeight - rect.top + 6 })
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [anchor, tunnels.length])

  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      if (!(e.target instanceof Node)) return
      if (ref.current?.contains(e.target) || anchor.current?.contains(e.target)) return
      onClose()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      onClose()
    }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', onClose)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('blur', onClose)
    }
  }, [anchor, onClose])

  const copy = (text: string): void => {
    void navigator.clipboard.writeText(text).then(() => toast({ kind: 'success', text: t('copied') }))
  }
  const setOn = (id: string, on: boolean): void => {
    window.xmt.tunnels.set(tab.id, id, on).catch((err: unknown) => toast({ kind: 'error', text: errorMessage(err) }))
  }

  return (
    <div className="tunnel-pop" ref={ref} role="dialog" aria-label={t('tunnels')} style={pos ?? { left: 0, bottom: 0, visibility: 'hidden' }}>
      <div className="tunnel-pop-head">
        <span>{t('tunnels')}</span>
        {session && (
          <button
            className="btn sm ghost"
            onClick={() => {
              onClose()
              openDialog({ kind: 'session-editor', session, focus: 'tunnels' })
            }}
          >
            <Settings2 size={13} /> {t('tunnelEdit')}
          </button>
        )}
      </div>
      <div className="tunnel-pop-list">
        {tunnels.map((tunnel) => {
          const { config, state, error, lastFailure, connections } = tunnel
          const on = state === 'active' || state === 'starting'
          const detail = error
            ? tunnelErrorText(t, config, error)
            : state === 'active' && lastFailure
              ? tunnelFailureText(t, config, lastFailure)
              : state === 'starting'
                ? t('tunnelStarting')
                : state === 'stopped'
                  ? t('tunnelOff')
                  : connections > 0
                    ? t('tunnelConnections', { n: connections })
                    : null
          return (
            <div key={config.id} className={`tunnel-row is-${state}`}>
              <span className={`dot ${struggles(tunnel) ? 'warn' : DOT[state]}`} />
              <div className="tunnel-row-main">
                <div className="tunnel-row-title">
                  <span>{tunnelEntry(t, config)}</span>
                  {config.type !== 'dynamic' && (
                    <>
                      <ArrowRight size={12} aria-hidden />
                      <span className="truncate">{tunnelTarget(config)}</span>
                    </>
                  )}
                </div>
                <div className={`tunnel-row-sub ${error ? 'is-error' : struggles(tunnel) ? 'is-warn' : ''}`}>
                  <span className="tunnel-row-type">{tunnelTypeName(t, config.type)}</span>
                  {detail && <span> · {detail}</span>}
                </div>
              </div>
              {listenSide(config.type) === 'mac' && state === 'active' && (
                <button className="icon-btn sm" title={`${t('tunnelCopyAddress')} — ${tunnelAddress(config)}`} onClick={() => copy(tunnelAddress(config))}>
                  <Copy size={13} />
                </button>
              )}
              {state === 'error' ? (
                <button className="btn sm" onClick={() => setOn(config.id, true)}>
                  {t('tunnelRetry')}
                </button>
              ) : (
                <button
                  className={`switch ${on ? 'on' : ''}`}
                  role="switch"
                  aria-checked={on}
                  aria-label={t(on ? 'tunnelTurnOff' : 'tunnelTurnOn')}
                  title={t(on ? 'tunnelTurnOff' : 'tunnelTurnOn')}
                  onClick={() => setOn(config.id, !on)}
                />
              )}
            </div>
          )
        })}
      </div>
      <div className="tunnel-pop-foot">{t('tunnelSwitchNote')}</div>
    </div>
  )
}
