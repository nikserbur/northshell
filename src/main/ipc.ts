import { readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { app, dialog, ipcMain, shell, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import { parseCollectionFile, toPostmanCollection } from '@shared/httpImport'
import type { SavedRequest } from '@shared/httpWorkspace'
import { IPC } from '@shared/ipc'
import { MAX_SIGNAL_TARGETS, PROCESS_SIGNALS } from '@shared/signals'
import { LOCAL_MONITOR_ID, type PromptResponse } from '@shared/types'
import { cookieJarPath, listCookies, removeCookies } from './http/cookieJar'
import type { HttpRequests } from './http/httpRunner'
import { IMPORTERS, previewImport } from './import'
import { scanDiskOwners } from './monitor/diskOwners'
import { signalLocal, signalRemote } from './monitor/signals'
import type { PromptBroker } from './prompts'
import type { SftpService } from './sftp/sftpService'
import { parseSshConfig } from './ssh/sshConfig'
import type { CommandStore } from './store/commandStore'
import type { HttpStore } from './store/httpStore'
import {
  httpHistoryItemSchema,
  httpRequestSpecSchema,
  httpVarsSchema,
  importSourceSchema,
  importedCollectionSchema,
  importedSessionsSchema,
  savedRequestInputSchema
} from './store/schemas'
import type { SessionStore } from './store/sessionStore'
import type { SettingsStore } from './store/settingsStore'
import type { TerminalService } from './terminals'
import type { Updater } from './updater'

interface IpcDeps {
  window: () => BrowserWindow | null
  sessions: SessionStore
  commands: CommandStore
  settings: SettingsStore
  terminals: TerminalService
  sftp: SftpService
  prompts: PromptBroker
  http: HttpRequests
  httpStore: HttpStore
  cookiesDir: string
  updater: Updater
  setLocalMonitor: (on: boolean) => void
  setLocalMonitorDetail: (on: boolean) => void
  onSettingsChanged: () => void
}

const id = z.string().min(1).max(128)
const remotePath = z.string().min(1).max(4096)
const absolutePath = remotePath.refine((p) => p.startsWith('/'), 'Path must be absolute')
const quickTarget = z.object({
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  username: z.string().min(1).max(64)
})
const openTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local') }),
  z.object({ kind: z.literal('session'), sessionId: id }),
  z.object({ kind: z.literal('quick'), target: quickTarget })
])
const MAX_IMPORT_BYTES = 4 * 1024 * 1024
const MAX_COLLECTION_BYTES = 64 * 1024 * 1024
const cookieRef = z.object({ domain: z.string().max(512), path: z.string().max(4096), name: z.string().max(4096) })
const promptResponse = z.object({
  id,
  accepted: z.boolean(),
  values: z.array(z.string().max(4096)).max(16).optional(),
  remember: z.boolean().optional()
})

function downloadDir(deps: IpcDeps): string {
  return deps.settings.get().downloadDir || app.getPath('downloads')
}

export function registerIpc(deps: IpcDeps): void {
  const trusted = (e: IpcMainEvent | IpcMainInvokeEvent): boolean => e.sender === deps.window()?.webContents
  const handle = (channel: string, fn: (...args: unknown[]) => unknown): void => {
    ipcMain.handle(channel, (e, ...args) => {
      if (!trusted(e)) throw new Error('Untrusted sender')
      return fn(...args)
    })
  }

  handle(IPC.sessionsList, () => deps.sessions.list())
  handle(IPC.sessionsSave, (input) => deps.sessions.save(input))
  handle(IPC.sessionsRemove, (sid) => {
    const sessionId = id.parse(sid)
    // Before the session goes: entries linked only by connection name still resolve to it.
    try {
      deps.commands.removeForSession(sessionId)
    } catch (err) {
      console.error('[commands] could not remove commands of a deleted session', err)
    }
    deps.httpStore.removeSession(sessionId)
    void removeCookies(cookieJarPath(deps.cookiesDir, sessionId))
    deps.sessions.remove(sessionId)
  })
  handle(IPC.sessionsDuplicate, (sid) => {
    const copy = deps.sessions.duplicate(id.parse(sid))
    if (copy) {
      deps.commands.copySession(id.parse(sid), copy.id)
      deps.httpStore.copySession(id.parse(sid), copy.id)
    }
    return copy
  })
  handle(IPC.sessionsImport, async () => {
    const path = join(homedir(), '.ssh', 'config')
    const text = await readFile(path, 'utf8').catch(() => '')
    return deps.sessions.importHosts(parseSshConfig(text, homedir()), deps.settings.get().defaultUsername)
  })
  handle(IPC.sessionsImportFile, async (source) => {
    const importer = IMPORTERS[importSourceSchema.parse(source)]
    const win = deps.window()
    if (!win) return null
    const res = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: [{ name: importer.fileTypeName, extensions: [...importer.extensions] }]
    })
    const path = res.canceled ? undefined : res.filePaths[0]
    if (!path) return null
    return previewImport(importer, path, deps.sessions.list(), deps.settings.get().defaultUsername)
  })
  handle(IPC.sessionsImportApply, (sessions) => deps.sessions.importSessions(importedSessionsSchema.parse(sessions)))

  handle(IPC.commandsList, () => deps.commands.library())
  handle(IPC.commandsSave, (input) => deps.commands.save(input))
  handle(IPC.commandsRemove, (cid) => deps.commands.remove(id.parse(cid)))
  handle(IPC.commandsOpenFile, async () => {
    deps.commands.ensureFile()
    const err = await shell.openPath(deps.commands.path)
    if (err) throw new Error(err)
  })
  handle(IPC.commandsImport, async () => {
    const win = deps.window()
    if (!win) return null
    const res = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] })
    const path = res.canceled ? undefined : res.filePaths[0]
    if (!path) return null
    if ((await stat(path)).size > MAX_IMPORT_BYTES) throw new Error('File is too large for a command library')
    return deps.commands.importText(await readFile(path, 'utf8'))
  })
  handle(IPC.commandsExport, async () => {
    const win = deps.window()
    if (!win) return null
    const text = deps.commands.exportText()
    const res = await dialog.showSaveDialog(win, {
      defaultPath: join(app.getPath('documents'), 'northshell-commands.json'),
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (res.canceled || !res.filePath) return null
    await writeFile(res.filePath, text, { encoding: 'utf8', mode: 0o600 })
    return res.filePath
  })

  handle(IPC.settingsGet, () => deps.settings.get())
  handle(IPC.settingsSet, (patch) => {
    const next = deps.settings.set(patch)
    deps.onSettingsChanged()
    return next
  })

  handle(IPC.termOpen, (tabId, target, cols, rows) =>
    deps.terminals.open(id.parse(tabId), openTarget.parse(target), Number(cols), Number(rows))
  )
  ipcMain.on(IPC.termWrite, (e, tabId: unknown, data: unknown) => {
    if (trusted(e) && typeof tabId === 'string' && typeof data === 'string') deps.terminals.write(tabId, data)
  })
  ipcMain.on(IPC.termResize, (e, tabId: unknown, cols: unknown, rows: unknown) => {
    if (trusted(e) && typeof tabId === 'string') deps.terminals.resize(tabId, Number(cols), Number(rows))
  })
  handle(IPC.termClose, (tabId) => {
    const t = id.parse(tabId)
    deps.sftp.dispose(t)
    deps.http.dispose(t)
    deps.terminals.close(t)
  })

  handle(IPC.httpSend, (tabId, spec) => deps.http.send(id.parse(tabId), httpRequestSpecSchema.parse(spec)))
  handle(IPC.httpCancel, (tabId) => deps.http.cancel(id.parse(tabId)))
  handle(IPC.httpWorkspace, () => deps.httpStore.workspace())
  handle(IPC.httpSaveRequest, (input) => deps.httpStore.saveRequest(savedRequestInputSchema.parse(input)))
  handle(IPC.httpRemoveRequest, (rid) => deps.httpStore.removeRequest(id.parse(rid)))
  handle(IPC.httpSetVars, (sid, vars) => deps.httpStore.setVars(id.parse(sid), httpVarsSchema.parse(vars)))
  handle(IPC.httpAddHistory, (sid, item) => deps.httpStore.addHistory(id.parse(sid), httpHistoryItemSchema.parse(item)))
  handle(IPC.httpClearHistory, (sid) => deps.httpStore.clearHistory(id.parse(sid)))
  handle(IPC.httpImport, async (sid) => {
    const win = deps.window()
    if (!win) return null
    const res = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Postman / Insomnia', extensions: ['json'] }] })
    const path = res.canceled ? undefined : res.filePaths[0]
    if (!path) return null
    if ((await stat(path)).size > MAX_COLLECTION_BYTES) throw new Error('This file is too large')
    const parsed = parseCollectionFile(await readFile(path, 'utf8'))
    const collection = importedCollectionSchema.parse({
      ...parsed,
      requests: parsed.requests.map((r) => ({ ...r, name: r.name.slice(0, 200) || 'Request', folder: r.folder.slice(0, 400) }))
    })
    return { workspace: deps.httpStore.addImported(id.parse(sid), collection), count: collection.requests.length }
  })
  handle(IPC.httpExport, async (sid, name) => {
    const win = deps.window()
    if (!win) return null
    const sessionId = id.parse(sid)
    const title = z.string().min(1).max(200).parse(name)
    const workspace = deps.httpStore.workspace()
    const requests: SavedRequest[] = workspace.requests.filter((r) => !r.sessionId || r.sessionId === sessionId)
    const baseUrl = deps.sessions.list().find((s) => s.id === sessionId)?.baseUrl ?? ''
    const res = await dialog.showSaveDialog(win, {
      defaultPath: join(app.getPath('documents'), `${title.replace(/[^\p{L}\p{N}_-]+/gu, '-')}.postman_collection.json`),
      filters: [{ name: 'Postman collection', extensions: ['json'] }]
    })
    if (res.canceled || !res.filePath) return null
    await writeFile(res.filePath, toPostmanCollection(title, requests, workspace.vars[sessionId] ?? {}, baseUrl), { encoding: 'utf8', mode: 0o600 })
    return res.filePath
  })
  handle(IPC.httpPickFile, async () => {
    const win = deps.window()
    if (!win) return null
    const res = await dialog.showOpenDialog(win, { properties: ['openFile', 'showHiddenFiles'] })
    return res.canceled ? null : (res.filePaths[0] ?? null)
  })
  handle(IPC.httpSaveResponse, async (tabId, name) => {
    const win = deps.window()
    if (!win) return null
    const res = await dialog.showSaveDialog(win, { defaultPath: join(downloadDir(deps), z.string().min(1).max(255).parse(name).replace(/[/\\]/g, '_')) })
    if (res.canceled || !res.filePath) return null
    await deps.http.saveResponse(id.parse(tabId), res.filePath)
    return res.filePath
  })
  handle(IPC.httpCookies, (sid) => listCookies(cookieJarPath(deps.cookiesDir, id.parse(sid))))
  handle(IPC.httpRemoveCookies, (sid, cookie) =>
    removeCookies(cookieJarPath(deps.cookiesDir, id.parse(sid)), cookie === undefined ? undefined : cookieRef.parse(cookie))
  )

  handle(IPC.sftpHome, (tabId) => deps.sftp.home(id.parse(tabId)))
  handle(IPC.sftpList, (tabId, path) => deps.sftp.list(id.parse(tabId), remotePath.parse(path)))
  handle(IPC.sftpMkdir, (tabId, path) => deps.sftp.mkdir(id.parse(tabId), remotePath.parse(path)))
  handle(IPC.sftpRename, (tabId, from, to) =>
    deps.sftp.rename(id.parse(tabId), remotePath.parse(from), remotePath.parse(to))
  )
  handle(IPC.sftpRemove, (tabId, path) => deps.sftp.remove(id.parse(tabId), remotePath.parse(path)))
  handle(IPC.sftpUpload, (tabId, dir, paths) =>
    deps.sftp.upload(id.parse(tabId), remotePath.parse(dir), z.array(z.string().min(1).max(4096)).max(1000).parse(paths))
  )
  handle(IPC.sftpUploadDialog, async (tabId, dir) => {
    const win = deps.window()
    if (!win) return
    const res = await dialog.showOpenDialog(win, { properties: ['openFile', 'openDirectory', 'multiSelections'] })
    if (!res.canceled && res.filePaths.length > 0) await deps.sftp.upload(id.parse(tabId), remotePath.parse(dir), res.filePaths)
  })
  handle(IPC.sftpReadFile, (tabId, path) => deps.sftp.readFile(id.parse(tabId), remotePath.parse(path)))
  handle(IPC.sftpWriteFile, (tabId, path, content, encoding, expectedMtime) =>
    deps.sftp.writeFile(
      id.parse(tabId),
      remotePath.parse(path),
      z.string().max(12 * 1024 * 1024).parse(content),
      z.enum(['utf8', 'latin1']).parse(encoding),
      z.number().nullable().parse(expectedMtime)
    )
  )
  handle(IPC.sftpCreateFile, (tabId, path) => deps.sftp.createFile(id.parse(tabId), remotePath.parse(path)))
  handle(IPC.sftpChmod, (tabId, path, mode) =>
    deps.sftp.chmod(id.parse(tabId), remotePath.parse(path), z.number().int().min(0).max(0o7777).parse(mode))
  )
  handle(IPC.sftpSearch, (tabId, dir, query) =>
    deps.sftp.search(id.parse(tabId), absolutePath.parse(dir), z.string().min(1).max(200).parse(query))
  )
  handle(IPC.sftpDownload, async (tabId, paths, ask) => {
    let target = downloadDir(deps)
    const win = deps.window()
    if (ask === true && win) {
      const res = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: target })
      if (res.canceled || res.filePaths.length === 0) return null
      target = res.filePaths[0]
    }
    await deps.sftp.download(id.parse(tabId), z.array(remotePath).max(1000).parse(paths), target)
    return target
  })

  handle(IPC.updateGet, () => deps.updater.current())
  handle(IPC.updateInstall, () => deps.updater.install())

  handle(IPC.monitorLocal, (on) => deps.setLocalMonitor(on === true))
  handle(IPC.monitorDetail, (monitorId, on) => {
    const target = id.parse(monitorId)
    if (target === LOCAL_MONITOR_ID) deps.setLocalMonitorDetail(on === true)
    else deps.terminals.setMonitorDetail(target, on === true)
  })
  handle(IPC.monitorSignal, (monitorId, pids, signal, sudo) => {
    const target = id.parse(monitorId)
    const list = z.array(z.number().int()).min(1).max(MAX_SIGNAL_TARGETS).parse(pids)
    const sig = z.enum(PROCESS_SIGNALS).parse(signal)
    if (target === LOCAL_MONITOR_ID) return signalLocal(list, sig)
    const client = deps.terminals.clientFor(target)
    if (!client) throw new Error('The connection is closed')
    return signalRemote(client, list, sig, sudo === true)
  })
  handle(IPC.monitorDiskOwners, (tabId, mount) => {
    const client = deps.terminals.clientFor(id.parse(tabId))
    if (!client) throw new Error('The connection is closed')
    return scanDiskOwners(client, absolutePath.parse(mount))
  })
  handle(IPC.promptRespond, (res) => deps.prompts.respond(promptResponse.parse(res) as PromptResponse))

  handle(IPC.appOpenExternal, (url) => {
    const parsed = new URL(z.string().max(4096).parse(url))
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') void shell.openExternal(parsed.toString())
  })
  handle(IPC.appShowInFolder, (path) => shell.showItemInFolder(z.string().max(4096).parse(path)))
  handle(IPC.appPickFile, async (title) => {
    const win = deps.window()
    if (!win) return null
    const res = await dialog.showOpenDialog(win, {
      title: typeof title === 'string' ? title : undefined,
      defaultPath: join(homedir(), '.ssh'),
      properties: ['openFile', 'showHiddenFiles']
    })
    return res.canceled ? null : (res.filePaths[0] ?? null)
  })
  handle(IPC.appPickDir, async () => {
    const win = deps.window()
    if (!win) return null
    const res = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] })
    return res.canceled ? null : (res.filePaths[0] ?? null)
  })
  handle(IPC.appInfo, () => ({
    version: app.getVersion(),
    downloads: downloadDir(deps),
    home: homedir(),
    shell: process.env.SHELL ?? '/bin/zsh'
  }))
}
