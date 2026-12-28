import { tunnelAddress, tunnelTarget, type TunnelConfig, type TunnelProblem, type TunnelType } from '@shared/tunnels'
import type { I18nKey, Translate } from './i18n'

const TYPE_KEYS: Record<TunnelType, I18nKey> = { local: 'tunnelLocal', remote: 'tunnelRemote', dynamic: 'tunnelDynamic' }

export function tunnelTypeName(t: Translate, type: TunnelType): string {
  return t(TYPE_KEYS[type])
}

/** Where the tunnel is entered: `localhost:8080`, or `server:9000` for a remote one. */
export function tunnelEntry(t: Translate, config: TunnelConfig): string {
  return config.type === 'remote' ? `${t('tunnelServerWord')}:${config.listenPort}` : tunnelAddress(config)
}

/** One line that names a tunnel: `localhost:8080 → db:5432`, `SOCKS localhost:1080`. */
export function tunnelLabel(t: Translate, config: TunnelConfig): string {
  if (config.type === 'dynamic') return `SOCKS ${tunnelAddress(config)}`
  return `${tunnelEntry(t, config)} → ${tunnelTarget(config)}`
}

/** Why a tunnel is not open, in words that say what to do about it. */
export function tunnelErrorText(t: Translate, config: TunnelConfig, error: TunnelProblem): string {
  const port = config.listenPort
  switch (error.code) {
    case 'port-in-use':
      return t('tunnelErrPortInUse', { port })
    case 'permission':
      return t('tunnelErrPermission', { port })
    case 'server-refused':
      return t('tunnelErrServerRefused', { port })
    default:
      return t('tunnelErrOther', { message: error.message })
  }
}

/** The tunnel is open, but its latest connection went nowhere. */
export function tunnelFailureText(t: Translate, config: TunnelConfig, failure: TunnelProblem): string {
  if (config.type === 'dynamic') return t('tunnelFailDynamic', { message: failure.message })
  return t(config.type === 'remote' ? 'tunnelFailRemote' : 'tunnelFailLocal', { target: tunnelTarget(config) })
}
