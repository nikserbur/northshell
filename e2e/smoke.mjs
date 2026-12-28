// End-to-end smoke test against the built app (run `npm run build` first).
// Optional SSH flow: set XMT_E2E_SSH_HOST, XMT_E2E_SSH_PORT, XMT_E2E_SSH_USER, XMT_E2E_SSH_KEY.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright-core'

const root = resolve(import.meta.dirname, '..')
const shots = join(root, 'e2e', 'screenshots')
mkdirSync(shots, { recursive: true })
const dataDir = mkdtempSync(join(tmpdir(), 'xmt-e2e-'))
const ssh = {
  host: process.env.XMT_E2E_SSH_HOST,
  port: process.env.XMT_E2E_SSH_PORT ?? '22',
  user: process.env.XMT_E2E_SSH_USER,
  key: process.env.XMT_E2E_SSH_KEY
}

// Local API for the HTTP request panel: echoes what it receives.
const api = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    if (req.url === '/api/page') {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end('<h1 id="hi">Hello</h1><script>document.getElementById("hi").textContent = "script ran"</script>')
      return
    }
    if (req.url === '/api/pixel') {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'))
      return
    }
    res.writeHead(201, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body }))
  })
})
await new Promise((r) => api.listen(0, '127.0.0.1', r))
const apiBase = `http://127.0.0.1:${api.address().port}/api`

let failures = 0
let page = null
async function step(name, fn) {
  const started = Date.now()
  try {
    await fn()
    console.log(`  ✓ ${name} (${Date.now() - started}ms)`)
  } catch (err) {
    failures++
    await page?.screenshot({ path: join(shots, `fail-${name.replace(/[^a-z0-9]+/gi, '-')}.png`) }).catch(() => undefined)
    console.log(`  ✗ ${name}\n    ${err instanceof Error ? err.message.split('\n')[0] : err}`)
  }
}

const app = await electron.launch({
  args: [join(root, 'e2e', 'launch-main.cjs')],
  env: { ...process.env, XMT_E2E_DATA: dataDir }
})
page = await app.firstWindow()
if (process.env.XMT_E2E_DEBUG) {
  app.process().stdout?.on('data', (d) => process.stdout.write(`[main] ${d}`))
  app.process().stderr?.on('data', (d) => process.stdout.write(`[main:err] ${d}`))
  page.on('console', (m) => console.log(`[renderer:${m.type()}] ${m.text()}`))
  page.on('crash', () => console.log('[renderer] CRASHED'))
}
const shot = (name) => page.screenshot({ path: join(shots, `${name}.png`) })
/** Waits for a file, then requires its exact content (a partial match hides half-deleted commands). */
async function waitForExact(path, expected, timeout = 10000) {
  await waitForFile(path, expected.trim(), timeout)
  const text = readFileSync(path, 'utf8')
  if (text !== expected) throw new Error(`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(text)}`)
}
async function waitForFile(path, expected, timeout = 10000) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    if (existsSync(path) && readFileSync(path, 'utf8').includes(expected)) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`${path} did not contain ${expected}`)
}

console.log('Northshell E2E')

await step('welcome screen renders', async () => {
  await page.waitForSelector('.welcome h1', { timeout: 15000 })
  await page.waitForTimeout(600)
  await shot('01-welcome')
})

await step('local terminal runs a command (UTF-8 round trip)', async () => {
  await page.click('.welcome-actions .btn:nth-child(2)')
  await page.waitForSelector('.term-host.active .xterm-screen', { timeout: 10000 })
  await page.waitForSelector('.tab.active', { timeout: 5000 })
  await page.waitForTimeout(1500)
  const marker = join(dataDir, 'local-marker.txt')
  await page.keyboard.type(`echo "hello-$((40+2)) Привет" > '${marker}'; echo "Привет, мир ✓"\n`)
  await waitForFile(marker, 'hello-42 Привет')
})

/** ⌘A as the window receives it (through Electron's input pipeline, like a real key press). */
async function pressCmdA() {
  await app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: ['meta'] })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: ['meta'] })
  })
  await page.waitForTimeout(150)
}

await step('⌘A selects the typed command: ⌫ deletes it, typing replaces it; Ctrl+A stays line start', async () => {
  const [deleted, replaced, lineStart] = ['cmd-a-1.txt', 'cmd-a-2.txt', 'cmd-a-3.txt'].map((f) => join(dataDir, f))
  await page.keyboard.type('seq 1 80\n')
  await page.waitForTimeout(500)
  await page.keyboard.type('echo WRONG-1')
  await pressCmdA()
  await shot('02b-cmd-a-selected')
  await page.keyboard.press('Backspace')
  await page.keyboard.type(`echo deleted > '${deleted}'\n`)
  await waitForExact(deleted, 'deleted\n')
  await page.keyboard.type('echo WRONG-2')
  await pressCmdA()
  await page.keyboard.type(`echo replaced > '${replaced}'\n`)
  await waitForExact(replaced, 'replaced\n')
  await page.keyboard.type('echo second')
  await page.keyboard.press('Control+A')
  await page.keyboard.type(`echo first > '${lineStart}'; `)
  await page.keyboard.press('Enter')
  await waitForExact(lineStart, 'first\n')
})

await step('a word selected with the mouse inside the command is deleted by ⌫', async () => {
  const size = join(dataDir, 'size.txt')
  const marker = join(dataDir, 'mouse-delete.txt')
  await page.keyboard.type(`echo "$COLUMNS $LINES" > '${size}'; PROMPT='$ '; clear\n`)
  await waitForFile(size, ' ')
  const [cols, rows] = readFileSync(size, 'utf8').trim().split(' ').map(Number)
  await page.waitForTimeout(400)
  await page.keyboard.type(`echo keep DROPME > '${marker}'`)
  await page.waitForTimeout(500)
  const box = await page.locator('.term-host.active .xterm-screen').boundingBox()
  const cell = { w: box.width / cols, h: box.height / rows }
  // "$ echo keep DROPME …": DROPME starts at column 12 of the first row.
  await page.mouse.dblclick(box.x + cell.w * 14.5, box.y + cell.h / 2)
  await page.waitForTimeout(200)
  await shot('02c-mouse-selected')
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Enter')
  await waitForExact(marker, 'keep\n')
})

await step('status bar shows local stats', async () => {
  await page.waitForFunction(() => document.querySelector('.statusbar')?.textContent?.includes('%'), null, { timeout: 15000 })
  await shot('02-local-terminal')
})

await step('monitor panel opens', async () => {
  await page.click('.sb-toggle')
  await page.waitForSelector('.monitor .mon-card', { timeout: 5000 })
  await page.waitForTimeout(3500)
  // Apple Silicon always has a GPU: its share of unified memory shows in the bar and the monitor.
  if (process.arch === 'arm64') {
    await page.waitForSelector('.monitor.has-gpu .mon-gpu .bar-line', { timeout: 5000 })
    await page.waitForSelector('.statusbar .sb-gpu', { state: 'attached', timeout: 3000 })
  }
  await shot('03-monitor-local')
})

await step('monitor: disk speed and who is loading the host, enlarged', async () => {
  await page.waitForSelector('.mon-diskio .net-legend', { timeout: 3000 })
  await page.waitForSelector('.mon-top .top-row', { timeout: 8000 })
  await page.selectOption('.mon-top .mon-user-select', { index: 1 })
  await page.selectOption('.mon-top .mon-user-select', '')
  await page.click('.mon-top .mon-expand')
  await page.waitForSelector('.modal.full .sort-table tbody tr', { timeout: 5000 })
  await page.click('.mon-toolbar [role=tab]:nth-child(1)')
  await page.waitForSelector('.modal.full .sort-table tbody tr', { timeout: 5000 })
  // The first column holds the checkboxes, so PID is the second.
  const byCpu = await page.textContent('.modal.full .sort-table tbody tr td:nth-child(2)')
  await page.click('.modal.full .sort-table th:nth-child(2) button')
  await page.waitForFunction((was) => document.querySelector('.modal.full .sort-table tbody tr td:nth-child(2)')?.textContent !== was, byCpu, { timeout: 3000 })
  await page.fill('.mon-search input', 'launchd')
  await page.waitForFunction(() => document.querySelector('.modal.full .mon-foot')?.textContent?.match(/\d+/)?.[0] !== '500', null, { timeout: 3000 })
  await page.click('.modal.full .sort-table tbody tr')
  await page.waitForSelector('.proc-more code', { timeout: 3000 })
  await page.click('.mon-toolbar [role=tab]:nth-child(3)')
  await page.waitForSelector('.disks-view .disk-section', { timeout: 3000 })
  await shot('03b-monitor-expanded')
  await page.keyboard.press('Escape')
  await page.waitForSelector('.modal.full', { state: 'detached', timeout: 3000 })
})

await step('monitor: select processes and end them in bulk', async () => {
  // Processes of our own with an argument nothing else has, so nothing else can be hit.
  // (A copy of /bin/sleep won't do: macOS kills a system binary copied out of /bin on start.)
  const name = `northshell-victim-${process.pid}`
  const victims = [0, 1, 2].map(() => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)', name], { stdio: 'ignore' }))
  const ended = victims.map((v) => new Promise((resolve) => v.on('exit', (_code, signal) => resolve(signal))))
  try {
    await page.click('.mon-top .mon-expand')
    await page.waitForSelector('.modal.full', { timeout: 3000 })
    await page.click('.mon-toolbar [role=tab]:nth-child(1)')
    await page.fill('.mon-search input', name)
    await page.waitForFunction((n) => document.querySelectorAll('.modal.full .sort-table tbody tr:not(.sort-expansion)').length === n, 3, { timeout: 15000 })

    // One by context menu: KILL for a single row, then the others in one go with TERM.
    const first = await page.textContent('.modal.full .sort-table tbody tr:nth-child(1) td:nth-child(2)')
    await page.click('.modal.full .sort-table tbody tr:nth-child(1)', { button: 'right' })
    await page.click('.ctx-menu button:has-text("Kill"), .ctx-menu button:has-text("Убить")')
    await page.waitForSelector('.kill-bar.confirm', { timeout: 3000 })
    const asked = await page.textContent('.kill-bar.confirm .kill-names')
    if (!asked?.includes(`(${first?.trim()},`) || asked.includes(',  ')) throw new Error(`confirmation names the wrong process: ${asked}`)
    await page.click('.kill-bar.confirm .btn.danger')
    const signals = await Promise.race([Promise.any(ended), new Promise((r) => setTimeout(() => r('timeout'), 10000))])
    if (signals !== 'SIGKILL') throw new Error(`the single process got ${signals}`)

    await page.waitForFunction(() => document.querySelectorAll('.modal.full .sort-table tbody tr:not(.sort-expansion)').length === 2, null, { timeout: 15000 })
    await page.click('.modal.full .sort-table thead .proc-check')
    await page.waitForSelector('.kill-bar:not(.confirm) .kill-count', { timeout: 3000 })
    const count = await page.textContent('.kill-bar .kill-count b')
    if (!count?.includes('2')) throw new Error(`selection shows ${count}`)
    await shot('03c-monitor-kill-selected')
    await page.click('.kill-bar .btn:has-text("Terminate"), .kill-bar .btn:has-text("Завершить")')
    await page.waitForSelector('.kill-bar.confirm', { timeout: 3000 })
    await shot('03d-monitor-kill-confirm')
    await page.click('.kill-bar.confirm .btn.danger')
    const all = await Promise.race([Promise.all(ended), new Promise((r) => setTimeout(() => r('timeout'), 10000))])
    if (!Array.isArray(all) || all.filter((s) => s === 'SIGTERM').length !== 2) throw new Error(`bulk TERM gave ${JSON.stringify(all)}`)
    await page.waitForSelector('.mon-foot .kill-result.ok:has-text("2")', { timeout: 5000 })
    await shot('03e-monitor-kill-done')
    await page.keyboard.press('Escape')
    await page.waitForSelector('.modal.full', { state: 'detached', timeout: 3000 })
  } finally {
    for (const v of victims) v.kill('SIGKILL')
    // A failure above must not leave the enlarged view over the next steps.
    if (await page.$('.modal.full')) await page.keyboard.press('Escape')
  }
  await page.click('.sb-toggle')
})

await step('command palette filters actions', async () => {
  await page.click('.titlebar-actions .icon-btn:nth-child(4)')
  await page.waitForSelector('.palette input')
  await page.keyboard.type('set')
  await page.waitForSelector('.palette-item:has-text("Настройки")', { timeout: 3000 })
  await page.waitForTimeout(250)
  await shot('04-palette')
  await page.keyboard.press('Escape')
})

async function addCommand(name, command) {
  await page.click('.cmd-panel .sftp-head .icon-btn:nth-child(2)')
  await page.fill('#cmd-name', name)
  await page.fill('#cmd-text', command)
  await page.click('.modal-foot .btn.primary')
  await page.waitForSelector(`.cmd-row:has-text("${name}")`, { timeout: 5000 })
}

await step('command library: a shared command runs in the terminal', async () => {
  await page.click('.titlebar-actions .icon-btn:nth-child(3)')
  await page.waitForSelector('.cmd-panel', { timeout: 3000 })
  const marker = join(dataDir, 'cmd-marker.txt')
  await addCommand('E2E marker', `echo "cmd-$((6*7))" > '${marker}'`)
  await page.hover('.cmd-row:has-text("E2E marker")')
  await page.click('.cmd-row:has-text("E2E marker") .cmd-actions .icon-btn:nth-child(1)')
  await waitForFile(marker, 'cmd-42')
  await waitForFile(join(dataDir, 'commands.json'), '"name": "E2E marker"')
})

await step('command library: {{placeholders}} are asked for before running', async () => {
  const marker = join(dataDir, 'cmd-param.txt')
  await addCommand('E2E param', `echo "{{word:hi}}-ok" > '${marker}'`)
  await page.dblclick('.cmd-row:has-text("E2E param")')
  await page.waitForSelector('.modal .cmd-preview', { timeout: 3000 })
  await page.fill('.modal input.mono', 'param')
  await page.waitForTimeout(300)
  await shot('14-command-params')
  await page.keyboard.press('Enter')
  await waitForFile(marker, 'param-ok')
})

await step('command library: edits to commands.json show up in the app', async () => {
  const file = join(dataDir, 'commands.json')
  const data = JSON.parse(readFileSync(file, 'utf8'))
  data.commands.push({ name: 'From file', command: 'echo edited-by-hand' })
  writeFileSync(file, JSON.stringify(data, null, 2))
  await page.waitForSelector('.cmd-row:has-text("From file")', { timeout: 5000 })
})

await step('HTTP environment: shell gets $BASE_URL and curl headers', async () => {
  await page.click('.sidebar-footer .btn:nth-child(2)')
  await page.waitForSelector('#http-base-url', { timeout: 3000 })
  await page.fill('#http-base-url', 'https://api.example.test/v1/')
  await page.fill('#http-name', 'E2E API')
  await page.fill('#http-headers', 'Accept: application/json\nX-E2E: yes')
  await page.waitForTimeout(300)
  await shot('15-http-editor')
  await page.click('.modal-foot .btn.primary')
  await page.waitForSelector('.tab.active:has-text("E2E API")', { timeout: 5000 })
  // The request workspace covers the terminal until it is told to sit beside it.
  await page.waitForSelector('.http-panel.expanded', { timeout: 3000 })
  await page.click('.http-top .icon-btn >> nth=-2')
  await page.waitForSelector('.http-panel.side', { timeout: 3000 })
  await page.waitForSelector('.cmd-panel .sidebar-section:has-text("E2E API")', { timeout: 3000 })
  await page.waitForTimeout(1500)
  await page.click('.term-host.active')
  const marker = join(dataDir, 'http-marker.txt')
  await page.keyboard.type(`echo "$BASE_URL|$(grep X-E2E "$CURL_HOME/.curlrc")" > '${marker}'\n`)
  await waitForFile(marker, 'https://api.example.test/v1|header = "X-E2E: yes"')
  await addCommand('API health', 'curl -s $BASE_URL/health')
  await page.waitForSelector('.cmd-panel .cmd-section:first-child .cmd-row:has-text("API health")', { timeout: 3000 })
  await shot('16-http-environment')
  await page.click('.http-top .icon-btn >> nth=-2')
})

await step('HTTP request panel: sends a request without typing curl', async () => {
  await page.click('.sidebar-footer .btn:nth-child(2)')
  await page.waitForSelector('#http-base-url', { timeout: 3000 })
  await page.fill('#http-base-url', apiBase)
  await page.fill('#http-name', 'Local API')
  await page.fill('#http-headers', 'X-E2E: yes')
  await page.click('.modal-foot .btn.primary')
  await page.waitForSelector('.tab.active:has-text("Local API")', { timeout: 5000 })
  await page.waitForSelector('.http-panel.expanded', { timeout: 3000 })
  await page.selectOption('.http-panel .http-method', 'POST')
  await page.fill('.http-panel .http-line input', '/echo?x={{x:1}}')
  await page.fill('.http-panel .http-param input', '42')
  await page.click('.http-panel .http-tabs button:has-text("Body"), .http-panel .http-tabs button:has-text("Тело")')
  await page.selectOption('.http-panel .http-body-kind', 'json')
  await page.click('.http-panel .http-code .cm-content')
  await page.keyboard.type('{"a": 1')
  await page.keyboard.press('Meta+Enter')
  await page.waitForSelector('.http-status:has-text("201")', { timeout: 10000 })
  const text = await page.textContent('.http-body')
  for (const expected of ['"/api/echo?x=42"', '"x-e2e": "yes"', '"content-type": "application/json"', '"body": "{\\"a\\": 1}"']) {
    if (!text?.includes(expected)) throw new Error(`response lacks ${expected}: ${text}`)
  }
  await page.waitForTimeout(300)
  await shot('17-http-request-panel')
})

await step('HTTP request panel: a pasted curl command fills the form', async () => {
  await app.evaluate(({ clipboard }, cmd) => clipboard.writeText(cmd), `curl -X DELETE '${apiBase}/items/7' -H 'X-Trace: 9'`)
  await page.fill('.http-panel .http-line input', '')
  await page.focus('.http-panel .http-line input')
  await page.keyboard.press('Meta+V')
  await page.waitForFunction(() => document.querySelector('.http-panel .http-line input')?.value === '/items/7', null, { timeout: 3000 })
  const method = await page.inputValue('.http-panel .http-method')
  if (method !== 'DELETE') throw new Error(`method ${method}`)
  await page.click('.http-panel .http-send')
  await page.waitForFunction(() => document.querySelector('.http-body')?.textContent?.includes('"DELETE"'), null, { timeout: 10000 })
})

await step('HTTP workspace: auth, tests, variables and timing', async () => {
  await page.selectOption('.http-panel .http-method', 'GET')
  await page.fill('.http-panel .http-line input', '/echo?id=7')
  await page.click('.http-panel .http-tabs button:nth-child(2)')
  await page.selectOption('.http-section select', 'bearer')
  await page.fill('.http-section .http-field:nth-child(2) input', 'tok-e2e')
  await page.click('.http-panel .http-tabs button:nth-child(5)')
  await page.click('.http-tests .http-add >> nth=0')
  await page.fill('.http-tests .test-row input.input >> nth=0', '201')
  await page.click('.http-tests .http-add >> nth=1')
  await page.fill('.http-tests .test-row:has(span.test-arrow) input.input >> nth=0', '$.method')
  await page.fill('.http-tests .test-row:has(span.test-arrow) input.input >> nth=1', 'seen')
  await page.click('.http-panel .http-send')
  await page.waitForSelector('.http-tests-badge.pass', { timeout: 10000 })
  const text = await page.textContent('.http-body')
  if (!text?.includes('"authorization": "Bearer tok-e2e"')) throw new Error(`auth header missing: ${text}`)
  await page.click('.http-resp-tabs button:nth-child(4)')
  await page.waitForSelector('.timing-row.t-wait', { timeout: 3000 })
  await page.click('.http-resp-tabs button:nth-child(5)')
  const timeline = await page.textContent('.http-timeline')
  if (!timeline?.includes('> Authorization: ••••') || timeline.includes('tok-e2e')) throw new Error('timeline must show the request with credentials masked')
  await page.click('.http-resp-tabs button:nth-child(1)')
  await page.click('.http-side-tabs button:nth-child(3)')
  await page.waitForFunction(() => [...document.querySelectorAll('.http-side input')].some((i) => i.value === 'GET'), null, { timeout: 3000 })
  await shot('18-http-workspace')
})

await step('HTTP workspace: save, reopen and run a folder', async () => {
  await page.click('.http-side-tabs button:nth-child(1)')
  await page.click('.http-panel .http-save')
  await page.waitForSelector('#http-save-name', { timeout: 3000 })
  await page.fill('#http-save-name', 'Echo')
  await page.fill('#http-save-folder', 'E2E')
  await page.click('.modal-foot .btn.primary')
  await page.waitForSelector('.http-request-row:has-text("Echo")', { timeout: 3000 })
  await page.fill('.http-panel .http-line input', '/other')
  await page.waitForSelector('.http-dirty', { timeout: 3000 })
  await page.click('.http-request-row:has-text("Echo")')
  await page.waitForFunction(() => document.querySelector('.http-panel .http-line input')?.value === '/echo?id=7', null, { timeout: 3000 })
  await page.hover('.http-folder-head')
  await page.click('.http-folder-head .icon-btn')
  await page.waitForSelector('.http-run-list li.pass', { timeout: 10000 })
  await page.click('.http-run .icon-btn')
})

await step('HTTP workspace: previews pages without their scripts, and images', async () => {
  await page.selectOption('.http-panel .http-method', 'GET')
  await page.click('.http-panel .http-tabs button:nth-child(2)')
  await page.selectOption('.http-section select', 'none')
  await page.fill('.http-panel .http-line input', '/page')
  await page.click('.http-panel .http-send')
  await page.waitForSelector('.http-status:has-text("200")', { timeout: 10000 })
  await page.click('.http-resp-modes button:has-text("Просмотр"), .http-resp-modes button:has-text("Preview")')
  const hello = await page.frameLocator('.http-preview').locator('#hi').textContent({ timeout: 3000 })
  if (hello !== 'Hello') throw new Error(`preview shows "${hello}"`)
  await page.fill('.http-panel .http-line input', '/pixel')
  await page.click('.http-panel .http-send')
  await page.waitForSelector('.http-preview-image img', { timeout: 10000 })
  const width = await page.evaluate(() => document.querySelector('.http-preview-image img')?.naturalWidth)
  if (width !== 1) throw new Error('the image preview did not load')
})

await step('HTTP workspace: ⌘F searches the response, not the hidden terminal', async () => {
  await page.fill('.http-panel .http-line input', '/echo')
  await page.click('.http-panel .http-send')
  await page.waitForSelector('.http-status:has-text("201")', { timeout: 10000 })
  await page.click('.http-resp-modes button:nth-child(1)').catch(() => undefined)
  await page.waitForSelector('.http-body .cm-content', { timeout: 3000 })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:action', 'find'))
  await page.waitForSelector('.http-body .cm-search', { timeout: 3000 })
  if (await page.$('.find-bar')) throw new Error('the terminal find bar opened behind the workspace')
})

await step('HTTP workspace: terminal comes back at full size', async () => {
  await page.click('.http-top .icon-btn >> nth=-2')
  await page.waitForSelector('.http-panel.side', { timeout: 3000 })
  await page.click('.http-top .icon-btn >> nth=-1')
  await page.waitForSelector('.http-panel', { state: 'detached', timeout: 3000 })
  await page.click('.term-host.active')
})

await step('command library panel closes', async () => {
  await page.click('.titlebar-actions .icon-btn:nth-child(3)')
  await page.waitForSelector('.cmd-panel', { state: 'detached', timeout: 3000 })
})

if (ssh.host && ssh.key && ssh.user) {
  await step('create SSH session with key auth', async () => {
    await page.click('.sidebar-top .icon-btn:nth-child(2)')
    await page.waitForSelector('.modal')
    await page.fill('.modal input.input.mono >> nth=0', ssh.host)
    await page.fill('.modal input[inputmode="numeric"]', ssh.port)
    await page.fill('.modal .grid-2 input >> nth=0', ssh.user)
    await page.fill('.modal .grid-2 input >> nth=1', 'Test server')
    await page.click('.modal .segmented:not(.session-kind) button:nth-child(2)')
    await page.fill('.modal input[placeholder="~/.ssh/id_ed25519"]', ssh.key)
    await page.fill('.modal input[list="xmt-folders"]', 'staging')
    await shot('05-session-editor')
    await page.click('.modal-foot .btn.primary')
  })

  await step('host key prompt → trust', async () => {
    await page.waitForSelector('.fingerprint', { timeout: 15000 })
    await page.waitForTimeout(400)
    await shot('06-hostkey')
    await page.click('.modal-foot .btn.primary')
  })

    await step('SSH shell connects and runs a command', async () => {
    await page.waitForSelector('.tab.active .dot.connected', { timeout: 20000 })
    await page.waitForTimeout(800)
    await page.click('.term-host.active')
    await page.keyboard.type('echo "ssh-$((6*7))" > xmt-e2e-marker.txt\n')
    await page.waitForTimeout(800)
  })

  await step('SFTP panel follows cd in the terminal', async () => {
    await page.click('.term-host.active')
    await page.keyboard.type('cd /tmp\n')
    await page.waitForSelector('.sftp-path .crumb.last:has-text("tmp")', { timeout: 6000 })
    await page.keyboard.type('cd\n')
    await page.waitForFunction(() => !document.querySelector('.sftp-path .crumb.last')?.textContent?.includes('tmp'), null, { timeout: 6000 })
  })

  await step('SFTP panel lists remote home (sees file created in shell)', async () => {
    await page.waitForSelector('.sftp .file-row', { timeout: 15000 })
    await page.click('.sftp-head .icon-btn:nth-child(4)')
    await page.waitForSelector('.file-row:has-text("xmt-e2e-marker.txt")', { timeout: 10000 })
  })

  await step('SFTP upload and remote stats', async () => {
    const local = join(dataDir, 'xmt-upload-test.txt')
    writeFileSync(local, 'uploaded by e2e\n'.repeat(1000))
    const tabId = await page.evaluate(() => document.querySelector('.tab.active')?.getAttribute('data-id'))
    const dir = await page.evaluate((id) => window.xmt.sftp.home(id), tabId)
    await page.evaluate(([id, d, p]) => window.xmt.sftp.upload(id, d, [p]), [tabId, dir, local])
    await page.waitForSelector('.file-row:has-text("xmt-upload-test.txt")', { timeout: 15000 })
    await page.waitForFunction(() => document.querySelector('.statusbar')?.textContent?.includes('%'), null, { timeout: 20000 })
    await page.click('.file-row:has-text("xmt-upload-test.txt")')
    await shot('07-ssh-sftp')
  })

  await step('SFTP deep search finds the uploaded file', async () => {
    await page.fill('.sftp-search input', 'xmt-upload')
    await page.press('.sftp-search input', 'Enter')
    await page.waitForSelector('.search-banner', { timeout: 20000 })
    await page.waitForSelector('.search-hit:has-text("xmt-upload-test.txt")', { timeout: 5000 })
    await shot('12-sftp-search')
    await page.click('.search-banner .icon-btn')
    await page.fill('.sftp-search input', '')
  })

  await step('SFTP sort by size', async () => {
    await page.click('.sftp-cols button:nth-child(2)')
    await page.waitForSelector('.sftp-cols button.on:has-text("Размер")', { timeout: 3000 })
    await page.click('.sftp-cols button:nth-child(1)')
  })

  await step('edit remote file and save (⌘S)', async () => {
    await page.dblclick('.file-row:has-text("xmt-upload-test.txt")')
    await page.waitForSelector('.editor-window .cm-content', { timeout: 10000 })
    await page.click('.editor-window .cm-content')
    await page.keyboard.press('Meta+ArrowUp')
    await page.keyboard.type('EDITED-BY-E2E\n')
    await page.waitForSelector('.dirty-dot', { timeout: 3000 })
    await shot('13-editor')
    await page.keyboard.press('Meta+s')
    await page.waitForSelector('.dirty-dot', { state: 'detached', timeout: 10000 })
    await waitForFile(join(homedir(), 'xmt-upload-test.txt'), 'EDITED-BY-E2E')
    await page.click('.editor-head .icon-btn')
    await page.waitForSelector('.editor-window', { state: 'detached', timeout: 3000 })
  })

  await step('chmod via context menu', async () => {
    await page.click('.file-row:has-text("xmt-upload-test.txt")', { button: 'right' })
    await page.click('.ctx-menu button:has-text("Права доступа")')
    await page.fill('.modal input', '600')
    await page.press('.modal input', 'Enter')
    const file = join(homedir(), 'xmt-upload-test.txt')
    const until = Date.now() + 5000
    while ((statSync(file).mode & 0o777) !== 0o600 && Date.now() < until) await new Promise((r) => setTimeout(r, 150))
    if ((statSync(file).mode & 0o777) !== 0o600) throw new Error('mode not applied')
  })

  await step('SFTP delete', async () => {
    for (const name of ['xmt-upload-test.txt', 'xmt-e2e-marker.txt']) {
      await page.click(`.file-row:has-text("${name}")`, { button: 'right' })
      await page.click('.ctx-menu button.danger')
      await page.click('.modal-foot .btn.danger')
      await page.waitForSelector(`.file-row:has-text("${name}")`, { state: 'detached', timeout: 10000 })
    }
  })

  await step('deleting a symlink to a folder keeps the target contents', async () => {
    const target = join(homedir(), 'xmt-e2e-target')
    const link = join(homedir(), 'xmt-e2e-link')
    rmSync(target, { recursive: true, force: true })
    rmSync(link, { force: true })
    mkdirSync(target)
    writeFileSync(join(target, 'keep.txt'), 'keep')
    symlinkSync(target, link)
    try {
      await page.click('.sftp-head .icon-btn:nth-child(4)')
      await page.click('.file-row:has-text("xmt-e2e-link")', { button: 'right' })
      await page.click('.ctx-menu button.danger')
      await page.click('.modal-foot .btn.danger')
      await page.waitForSelector('.file-row:has-text("xmt-e2e-link")', { state: 'detached', timeout: 10000 })
      if (!existsSync(join(target, 'keep.txt'))) throw new Error('symlink target contents were deleted')
      let linkGone = false
      try {
        lstatSync(link)
      } catch {
        linkGone = true
      }
      if (!linkGone) throw new Error('symlink was not removed')
    } finally {
      rmSync(target, { recursive: true, force: true })
      rmSync(link, { force: true })
    }
  })

  await step('remote monitor panel', async () => {
    await page.click('.sb-toggle')
    await page.waitForTimeout(2500)
    await shot('08-monitor-remote')
    await page.click('.sb-toggle')
  })

  await step('remote monitor: end a process on the server, with the sudo switch on offer', async () => {
    const name = `northshell-remote-victim-${process.pid}`
    const victim = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)', name], { stdio: 'ignore' })
    const ended = new Promise((resolve) => victim.on('exit', (_code, signal) => resolve(signal)))
    try {
      await page.click('.sb-toggle')
      await page.click('.mon-top .mon-expand')
      await page.waitForSelector('.modal.full', { timeout: 3000 })
      await page.click('.mon-toolbar [role=tab]:nth-child(1)')
      await page.fill('.mon-search input', name)
      await page.waitForFunction(() => document.querySelectorAll('.modal.full .sort-table tbody tr:not(.sort-expansion)').length === 1, null, { timeout: 20000 })
      await page.click('.modal.full .sort-table tbody .proc-check')
      await page.waitForSelector('.kill-bar label:has-text("sudo")', { timeout: 3000 })
      await page.click('.kill-bar .btn:has-text("Terminate"), .kill-bar .btn:has-text("Завершить")')
      await page.click('.kill-bar.confirm .btn.danger')
      const signal = await Promise.race([ended, new Promise((r) => setTimeout(() => r('timeout'), 10000))])
      if (signal !== 'SIGTERM') throw new Error(`the server-side process got ${signal}`)
    } finally {
      victim.kill('SIGKILL')
      if (await page.$('.modal.full')) await page.keyboard.press('Escape')
    }
    await page.click('.sb-toggle')
  })

  await step('reconnect after remote exit', async () => {
    await page.click('.term-host.active')
    await page.keyboard.type('exit\n')
    await page.waitForSelector('.term-overlay', { timeout: 10000 })
    await shot('09-disconnected')
    await page.click('.term-overlay .btn.primary')
    await page.waitForSelector('.tab.active .dot.connected', { timeout: 20000 })
  })
}

await step('hover tooltip explains icon buttons', async () => {
  await page.hover('.titlebar-actions .icon-btn:nth-child(5)')
  await page.waitForSelector('.tooltip:has-text("Настройки")', { timeout: 3000 })
  await page.mouse.move(700, 500)
})

await step('sessions sidebar can be resized by dragging', async () => {
  const before = (await page.locator('.sidebar').boundingBox()).width
  const handle = await page.locator('.sidebar .resize-handle').boundingBox()
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 200)
  await page.mouse.down()
  await page.mouse.move(handle.x + 90, handle.y + 200, { steps: 6 })
  await page.mouse.up()
  const after = (await page.locator('.sidebar').boundingBox()).width
  if (after - before < 60) throw new Error(`sidebar width ${before} → ${after}`)
  await page.dblclick('.sidebar .resize-handle')
})

await step('settings dialog and light theme', async () => {
  await page.click('.titlebar-actions .icon-btn:nth-child(5)')
  await page.waitForSelector('.settings')
  await page.waitForTimeout(400)
  await shot('10-settings')
  await page.click('.ui-theme-card:has-text("Светлая")')
  await page.click('.theme-chip:has-text("Paper")')
  await page.waitForTimeout(400)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  await shot('11-light-theme')
})

await step('SSH session with a tunnel: a refused port is fixed in one click, a pasted address is split', async () => {
  await page.click('.sidebar-top .icon-btn:nth-child(2)')
  await page.waitForSelector('.modal')
  await page.fill('.modal input.input.mono >> nth=0', 'tunnel-host.example')
  await page.fill('.modal .grid-2 input >> nth=1', 'Tunnel test')
  await page.click('.tunnels-head .btn')
  const card = page.locator('.tunnel-card').first()
  await card.locator('input').nth(0).fill('80')
  await card.locator('input').nth(1).fill('http://db.internal:5432/admin')
  await card.locator('input').nth(2).focus()
  await card.locator('.tunnel-note.is-error .tunnel-fix').click()
  // A second tunnel on the same port must not be saved.
  await page.click('.tunnels-head .btn')
  const second = page.locator('.tunnel-card').nth(1)
  await second.locator('.segmented button').nth(2).click()
  await second.locator('input').nth(0).fill('8080')
  await page.click('.modal-foot .btn:not(.primary):not(.ghost)')
  await second.locator('.tunnel-note.is-error').waitFor({ timeout: 3000 })
  await second.locator('input').nth(0).fill('1080')
  await page.click('.tunnels-head .btn') // left empty: dropped on save
  await shot('12-tunnels')
  await page.click('.modal-foot .btn:not(.primary):not(.ghost)')
  await page.waitForSelector('.modal', { state: 'detached', timeout: 3000 })
  const saved = JSON.parse(readFileSync(join(dataDir, 'sessions.json'), 'utf8')).sessions.find((x) => x.name === 'Tunnel test')
  const got = JSON.stringify(saved?.tunnels.map(({ id, ...rest }) => rest))
  const want = JSON.stringify([
    { type: 'local', listenPort: 8080, targetHost: 'db.internal', targetPort: 5432, enabled: true },
    { type: 'dynamic', listenPort: 1080, targetHost: '', targetPort: 0, enabled: true }
  ])
  if (got !== want) throw new Error(`saved tunnels: ${got}`)
})

await app.close()
api.close()
console.log(failures === 0 ? '\nAll E2E steps passed' : `\n${failures} step(s) failed`)
process.exit(failures === 0 ? 0 : 1)
