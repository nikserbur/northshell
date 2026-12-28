import { Folder, FolderInput, FolderMinus, FolderPlus } from 'lucide-react'
import { useMemo, useState } from 'react'
import { folderName, listFolders, MAX_FOLDER_LENGTH, normalizeFolder, splitFolder } from '@shared/sessionFolders'
import type { SessionConfig } from '@shared/types'
import { useT } from '../../lib/useT'
import { moveSessionsToFolder } from '../../store/actions'
import { useApp } from '../../store/appStore'
import { Modal } from '../Modal'

/** Puts a session into a folder: one click on an existing folder, or a typed name for a new one. */
export function MoveToFolderDialog({ session }: { session: SessionConfig }) {
  const t = useT()
  const sessions = useApp((s) => s.sessions)
  const openDialog = useApp((s) => s.openDialog)
  const [text, setText] = useState('')
  const folders = useMemo(() => listFolders(sessions), [sessions])

  const typed = normalizeFolder(text)
  const needle = typed.toLowerCase()
  const shown = needle ? folders.filter((path) => path.toLowerCase().includes(needle)) : folders
  const tooLong = typed.length > MAX_FOLDER_LENGTH
  const isNew = typed !== '' && !tooLong && !folders.includes(typed)
  const canMove = typed !== '' && !tooLong && typed !== session.folder
  const close = (): void => openDialog(null)

  const move = (folder: string): void => {
    close()
    if (folder !== session.folder) void moveSessionsToFolder([session.id], folder)
  }

  return (
    <Modal
      size="narrow"
      title={t('moveToFolderTitle', { name: session.name })}
      icon={<FolderInput size={17} style={{ color: 'var(--accent)' }} />}
      onClose={close}
      footer={
        <>
          <button className="btn ghost" onClick={close}>
            {t('cancel')}
          </button>
          <button className="btn primary" disabled={!canMove} onClick={() => move(typed)}>
            {t('moveAction')}
          </button>
        </>
      }
    >
      <div className="field">
        <input
          className="input"
          autoFocus
          value={text}
          placeholder={t('folderPickPlaceholder')}
          spellCheck={false}
          maxLength={400}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && canMove && move(typed)}
        />
        {tooLong ? <span className="err">{t('folderTooLong', { n: MAX_FOLDER_LENGTH })}</span> : <span className="hint">{t('folderPathHint')}</span>}
      </div>
      {(isNew || shown.length > 0 || session.folder !== '') && (
        <div className="folder-pick">
          {isNew && (
            <button className="folder-pick-row is-new" onClick={() => move(typed)}>
              <FolderPlus size={14} />
              <span className="truncate">{t('folderCreate', { name: typed })}</span>
            </button>
          )}
          {!needle && session.folder !== '' && (
            <button className="folder-pick-row" onClick={() => move('')}>
              <FolderMinus size={14} />
              <span className="truncate">{t('ungrouped')}</span>
            </button>
          )}
          {shown.map((path) => (
            <button
              key={path}
              className="folder-pick-row"
              disabled={path === session.folder}
              // The whole list is a tree; what a search leaves of it is not, so that shows full paths.
              style={needle ? undefined : { paddingLeft: 8 + 16 * (splitFolder(path).length - 1) }}
              title={path}
              onClick={() => move(path)}
            >
              <Folder size={14} />
              <span className="truncate">{needle ? path : folderName(path)}</span>
              {path === session.folder && <span className="folder-pick-note">{t('folderCurrent')}</span>}
            </button>
          ))}
        </div>
      )}
    </Modal>
  )
}
