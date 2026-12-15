const { app, BrowserWindow, ipcMain, dialog, safeStorage, shell, clipboard, nativeImage } = require('electron')
const { autoUpdater } = require('electron-updater')
const path = require('path')
const { spawn, execFile, execSync, execFileSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const MirrorBridge = require('./mirror-bridge')
const { createDriver } = require('./qa-driver')
const qaApps = require('./qa-apps')
const apkInfo = require('./apk-info')
const qaChecklist = require('./qa-checklist')
const qaScenario = require('./qa-scenario')
const qaResults = require('./qa-results')
const qaRound = require('./qa-round')
const qaRunner = require('./qa-runner')
const CertManager = require('./cert-manager')
const ProxyServer = require('./proxy-server')
const jira = require('./jira')
const { ensureUnelevated } = require('./win-elevation')

const WINDOW_PREFERENCES = path.join(app.getPath('userData'), 'window-preferences.json')
const MIN_WINDOW_WIDTH = 720
const MIN_WINDOW_HEIGHT = 320

function isAlwaysOnTopPreferenceEnabled() {
  try {
    const preferences = JSON.parse(fs.readFileSync(WINDOW_PREFERENCES, 'utf8'))
    return preferences.alwaysOnTop === true
  } catch {
    return false
  }
}

const isDev = process.argv.includes('--dev')
let binDir = app.isPackaged
  ? path.join(process.resourcesPath, 'bin')
  : path.join(__dirname, '..', 'bin')

if (app.isPackaged) {
  try {
    if (!fs.existsSync(binDir)) fs.mkdirSync(binDir, { recursive: true })
    fs.accessSync(binDir, fs.constants.W_OK)
  } catch (e) {
    const userBin = path.join(app.getPath('userData'), 'bin')
    if (!fs.existsSync(userBin)) fs.mkdirSync(userBin, { recursive: true })
    
    if (fs.existsSync(binDir)) {
      fs.readdirSync(binDir).forEach(f => {
        const src = path.join(binDir, f)
        const dst = path.join(userBin, f)
        if (!fs.existsSync(dst)) {
          try { fs.copyFileSync(src, dst) } catch(err) {}
        }
      })
    }
    binDir = userBin
  }
}

const platform = process.platform
const adbBin = platform === 'win32' ? 'adb.exe' : 'adb'

// ── 바이너리 자동 탐색: bin/ 폴더 → 시스템 PATH 순서로 검색 ──
function resolveBin(name) {
  const cleanName = name.replace('.exe', '')
  const local = path.join(binDir, name)
  if (fs.existsSync(local)) return local

  // macOS / Linux - GUI 환경에서 터미널 PATH($PATH) 유실 문제 보완을 위해 표준 설치 경로 직접 탐색
  if (platform === 'darwin' || platform === 'linux') {
    const standardPaths = [
      `/opt/homebrew/bin/${cleanName}`, // Apple Silicon Homebrew
      `/usr/local/bin/${cleanName}`,    // Intel Mac Homebrew / Standard Local
      `/usr/bin/${cleanName}`,
      `/bin/${cleanName}`,
    ]
    for (const p of standardPaths) {
      if (fs.existsSync(p)) return p
    }
  }

  try {
    const cmd = platform === 'win32' ? `where ${name}` : `which ${cleanName}`
    const found = execSync(cmd, { encoding: 'utf8' }).split('\n')[0].trim()
    if (found && fs.existsSync(found)) return found
  } catch { }
  return null
}


let adbPath = resolveBin(adbBin)

let mainWindow = null
const mirrors = new Map()   // 기기 serial 별 MirrorBridge
const recordingProcesses = new Map()
const recordingStopping = new Set()
let clipboardPollTimer = null
let lastDesktopClipboard = null
let proxyServer = null
let certManager = null
let updateCheckInProgress = false
let manualUpdateCheck = false
let latestUpdateStatus = null

// 미러링 로그를 파일로도 남긴다. 사용자가 "안 된다"고 할 때 이 파일 하나면 원인이
// 잡힌다. 앱 시작마다 비우므로 한 세션치를 넘어 자라지 않는다.
const MIRROR_LOG = path.join(app.getPath('userData'), 'mirror.log')
try { fs.writeFileSync(MIRROR_LOG, '') } catch { }

// 미러링 로그 채널. 화면 패널과 로그 파일 양쪽으로 보낸다.
function logMirror(msg, serial = null) {
  mainWindow?.webContents.send('mirror:log', msg, serial)
  // 기기 여러 대를 동시에 미러링하면 줄이 섞인다 — 파일에는 어느 기기 줄인지 시리얼을 붙인다
  try { fs.appendFileSync(MIRROR_LOG, `${new Date().toISOString()} ${serial ? `[${serial}] ` : ''}${msg}\n`) } catch { }
}

function sendUpdateStatus(status) {
  latestUpdateStatus = status
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send('app:update-status', status)
}

function startUpdateCheck(manual = false) {
  if (!app.isPackaged || platform !== 'win32' || updateCheckInProgress) {
    return Promise.resolve({ ok: false, reason: 'unavailable' })
  }
  updateCheckInProgress = true
  manualUpdateCheck = manual
  sendUpdateStatus({ state: 'checking', manual })
  return autoUpdater.checkForUpdates()
    .then(() => ({ ok: true }))
    .catch(error => {
      logMirror(`[업데이트] 확인 실패: ${error.message}`)
      sendUpdateStatus({ state: 'error', message: error.message, manual })
      manualUpdateCheck = false
      return { ok: false, message: error.message }
    })
    .finally(() => { updateCheckInProgress = false })
}

function setupAutoUpdater() {
  if (!app.isPackaged || platform !== 'win32' || isDev) return

  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.on('checking-for-update', () => logMirror('[업데이트] 새 버전 확인 중'))
  autoUpdater.on('update-not-available', info => {
    logMirror(`[업데이트] 최신 버전 사용 중 (${info.version})`)
    sendUpdateStatus({ state: 'current', version: info.version, manual: manualUpdateCheck })
    manualUpdateCheck = false
  })
  autoUpdater.on('update-available', async info => {
    logMirror(`[업데이트] 새 버전 발견: ${info.version}`)
    manualUpdateCheck = false
    sendUpdateStatus({ state: 'available', version: info.version })
  })
  autoUpdater.on('download-progress', progress => {
    sendUpdateStatus({ state: 'downloading', percent: Math.floor(progress.percent) })
  })
  autoUpdater.on('update-downloaded', async info => {
    logMirror(`[업데이트] ${info.version} 다운로드 완료`)
    sendUpdateStatus({ state: 'downloaded', version: info.version })
  })
  autoUpdater.on('error', error => {
    logMirror(`[업데이트] 오류: ${error.message}`)
    sendUpdateStatus({ state: 'error', message: error.message, manual: manualUpdateCheck })
    manualUpdateCheck = false
  })
}

function getMirror(serial) {
  if (!serial) throw new Error('미러링할 기기를 지정해야 합니다')
  if (!mirrors.has(serial)) {
    mirrors.set(serial, new MirrorBridge({
      adbPath,
      binDir,
      onLog: msg => logMirror(msg, serial),
      onClipboard: syncDeviceClipboard,
    }))
  }
  return mirrors.get(serial)
}

function stopDesktopClipboardSync() {
  clearInterval(clipboardPollTimer)
  clipboardPollTimer = null
  lastDesktopClipboard = null
}

function startDesktopClipboardSync() {
  stopDesktopClipboardSync()
  lastDesktopClipboard = clipboard.readText()
  clipboardPollTimer = setInterval(() => {
    const text = clipboard.readText()
    if (text === lastDesktopClipboard) return
    lastDesktopClipboard = text
    if (text.length > 1024 * 1024) {
      logMirror('[클립보드] 1MB를 넘는 텍스트는 동기화하지 않습니다')
      return
    }
    mirrors.forEach(bridge => bridge.setClipboard(text))
  }, 500)
}

function syncDeviceClipboard(text) {
  if (text.length > 1024 * 1024) {
    logMirror('[클립보드] 기기에서 받은 텍스트가 1MB를 넘어 동기화하지 않습니다')
    return
  }
  try { clipboard.writeText(text) } catch (error) {
    logMirror(`[클립보드] PC 클립보드에 쓰지 못했습니다: ${error.message}`)
    return
  }
  lastDesktopClipboard = text
  logMirror('[클립보드] Android → PC 동기화 완료')
}

// ── 윈도우 생성 ────────────────────────────────────────────────
// 시작 크기만 화면 작업 영역에 맞춘다. 최소 크기는 별도로 작게 유지해 사용자가 창을 줄일 수 있다.
function pickLaunchSize() {
  try {
    const { screen } = require('electron')
    const avail = screen.getPrimaryDisplay().workAreaSize
    return {
      width: Math.min(1600, Math.max(1, avail.width - 60)),
      height: Math.min(900, Math.max(1, avail.height - 60)),
    }
  } catch {
    return { width: 1600, height: 900 }
  }
}

function createWindow() {
  const launch = pickLaunchSize()
  mainWindow = new BrowserWindow({
    width: launch.width, height: launch.height,
    minWidth: Math.min(MIN_WINDOW_WIDTH, launch.width),
    minHeight: Math.min(MIN_WINDOW_HEIGHT, launch.height),
    title: `안드로이드 미러링 v${app.getVersion()}`,
    autoHideMenuBar: true,   // Alt 를 눌러도 메뉴바가 나타나지 않게
    backgroundColor: '#0e0e10',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    titleBarStyle: platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  mainWindow.setAlwaysOnTop(isAlwaysOnTopPreferenceEnabled())
  // 렌더러 예외는 DevTools 에만 남아 조용히 사라진다(핸들러가 통째로 죽어도 UI 는
  // 멀쩡해 보인다). 경고 이상을 로그 파일로 끌어내 원인 추적이 가능하게 한다.
  mainWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    if (level < 2) return
    try {
      fs.appendFileSync(MIRROR_LOG,
        `${new Date().toISOString()} [renderer] ${message}  (${sourceId}:${line})\n`)
    } catch { }
  })
  // 페이지의 <title> 이 창 제목을 덮어쓰지 않도록 실행 버전을 고정한다.
  mainWindow.webContents.on('page-title-updated', event => {
    event.preventDefault()
    mainWindow?.setTitle(`안드로이드 미러링 v${app.getVersion()}`)
  })
  mainWindow.webContents.on('did-finish-load', () => {
    if (latestUpdateStatus) sendUpdateStatus(latestUpdateStatus)
  })

  // 상단 메뉴바(File/Edit/View/…)를 화면에서만 감춘다. 메뉴 자체는 살아 있어서
  // Ctrl+R(새로고침) 같은 기본 단축키는 그대로 동작한다.
  // 다시 보이게 하려면 아래 한 줄을 주석 처리하면 된다.
  mainWindow.setMenuBarVisibility(false)

  mainWindow.loadFile(path.join(__dirname, '..', 'public', 'index.html'))
  if (isDev) mainWindow.webContents.openDevTools()
  mainWindow.on('closed', () => {
    mirrors.forEach(bridge => bridge.destroy())
    mirrors.clear()
    stopLogcat()   // 창이 닫혀도 adb logcat 이 남아 돌지 않게
    stopDesktopClipboardSync()
    mainWindow = null
  })
}

app.whenReady().then(() => {
  // 관리자 권한으로 떴으면(모든 사용자용 설치 + 업데이트 뒤 자동 재실행) 일반 권한으로 다시 띄운다.
  // 관리자 권한 창에는 Windows 가 탐색기의 파일 드롭을 막아 APK 끌어 놓기 설치가 안 된다. (src/win-elevation.js)
  if (platform === 'win32' && app.isPackaged && !process.argv.includes('--allow-elevated')) {
    const r = ensureUnelevated({
      execFileSync, spawn, fs, path, execPath: process.execPath, log: logMirror,
      markerFile: path.join(app.getPath('userData'), 'unelevate.json'),
    })
    if (r === 'relaunched') { app.quit(); return }
  }
  setupAutoUpdater()
  createWindow()
  if (app.isPackaged && platform === 'win32' && !isDev) {
    startUpdateCheck(false)
  }
})
app.on('window-all-closed', () => { if (platform !== 'darwin') app.quit() })
app.on('activate', () => { if (!mainWindow) createWindow() })
ipcMain.handle('app:update-check', () => startUpdateCheck(true))
ipcMain.handle('app:update-download', async () => {
  if (!app.isPackaged || platform !== 'win32' || isDev) {
    return { ok: false, reason: 'unavailable' }
  }
  try {
    sendUpdateStatus({ state: 'downloading', percent: 0 })
    await autoUpdater.downloadUpdate()
    return { ok: true }
  } catch (error) {
    logMirror(`[업데이트] 다운로드 실패: ${error.message}`)
    sendUpdateStatus({ state: 'error', source: 'download', message: error.message, manual: true })
    return { ok: false, message: error.message }
  }
})
ipcMain.handle('app:update-install', () => {
  if (!app.isPackaged || platform !== 'win32' || isDev) {
    return { ok: false, reason: 'unavailable' }
  }
  autoUpdater.quitAndInstall(true, true)
  return { ok: true }
})

ipcMain.handle('window:get-always-on-top', () => !!mainWindow?.isAlwaysOnTop())
ipcMain.handle('window:set-always-on-top', (_, enabled) => {
  if (!mainWindow || typeof enabled !== 'boolean') {
    return { ok: false, message: '창 고정 설정을 변경할 수 없습니다.' }
  }
  try {
    fs.writeFileSync(WINDOW_PREFERENCES, JSON.stringify({ alwaysOnTop: enabled }), 'utf8')
    mainWindow.setAlwaysOnTop(enabled)
    return { ok: true, enabled }
  } catch (error) {
    return { ok: false, message: `창 고정 설정을 저장하지 못했습니다: ${error.message}` }
  }
})

// ── ADB 유틸 ──────────────────────────────────────────────────
function runAdb(args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile(adbPath, args, { timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(stderr || err.message)
      else resolve(stdout.trim())
    })
  })
}

// ── QA 자동화 ──────────────────────────────────────────────────
// 미러링 대상과 무관하게 기기를 지정해 제어한다. 드라이버는 기기별로 하나만 만들어
// 재사용한다 — 드라이버가 그 기기의 adb 명령 큐를 들고 있기 때문이다.
const qaDrivers = new Map()

function getQaDriver(serial) {
  let driver = qaDrivers.get(serial)
  if (!driver) {
    driver = createDriver({ adb: () => adbPath, serial })
    qaDrivers.set(serial, driver)
  }
  return driver
}

const qaSerialOk = serial => typeof serial === 'string' && serial.trim() !== ''

// 렌더러(QA 탭)가 쓰는 요소 모양. 넓이가 없는 노드는 누를 수 없으므로 center 를 비운다.
function qaElement(node, index) {
  const b = node.bounds
  return {
    index,
    text: node.text, desc: node.desc, id: node.id, className: node.cls,
    bounds: `[${b.x1},${b.y1}][${b.x2},${b.y2}]`,
    center: node.visible ? { x: node.cx, y: node.cy } : null,
    enabled: node.enabled, checked: node.checked, clickable: node.clickable,
    packageName: node.pkg,
  }
}
// ── IPC 핸들러들 ──────────────────────────────────────────────

// 기기 목록
ipcMain.handle('adb:devices', async () => {
  try {
    const out = await runAdb(['devices', '-l'])
    return out.split('\n')
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('List of devices'))
      // 상태가 'device'인 줄만 (offline/unauthorized 제외)
      .filter(l => /\s+device\b/.test(l))
      .map(line => {
        const parts = line.split(/\s+/)
        const serial = parts[0]
        const model = (line.match(/model:(\S+)/) || [])[1] || serial
        const product = (line.match(/product:(\S+)/) || [])[1] || ''
        return { serial, model: model.replace(/_/g, ' '), product }
      })
  } catch { return [] }
})

ipcMain.handle('qa:packages', async (_, serial) => {
  if (!qaSerialOk(serial)) return { ok: false, message: 'QA 기기를 먼저 선택해 주세요' }
  try {
    // --user 0: 보안 폴더 등 다른 사용자 프로필이 있는 기기는 사용자 지정 없이 조회하면
    // "Shell does not have permission to access user 150" 으로 실패한다 (SM-G986N 에서 실측).
    const r = await getQaDriver(serial).shell('pm list packages -3 --user 0')
    if (!r.ok) return { ok: false, message: `설치된 앱 목록을 가져오지 못했습니다: ${r.message}` }
    const packages = r.out.split(/\r?\n/)
      .map(line => line.trim().replace(/^package:/, ''))
      .filter(name => name && /^[\w.]+$/.test(name))
      .sort((a, b) => a.localeCompare(b))
    return { ok: true, packages }
  } catch (error) {
    return { ok: false, message: `설치된 앱 목록을 가져오지 못했습니다: ${String(error?.message || error)}` }
  }
})

// QA 대상 앱 목록 (qa-apps.js). 렌더러는 모듈을 못 쓰므로 IPC 로 넘긴다.
ipcMain.handle('qa:apps', () => ({ ok: true, apps: qaApps.QA_APPS }))

// 지정 기기에 앱의 타입별 패키지가 깔려 있는지와 버전. 앱 선택 창·QA 탭이 쓴다.
ipcMain.handle('qa:app-status', async (_, { serial, appId } = {}) => {
  if (!qaSerialOk(serial)) return { ok: false, message: 'QA 기기를 먼저 선택해 주세요' }
  const app = qaApps.findApp(appId)
  if (!app) return { ok: false, message: `등록되지 않은 앱입니다: ${appId}` }
  try {
    const driver = getQaDriver(serial)
    const variants = []
    for (const v of app.variants) {
      // --user 0 을 붙이면 패키지 인자가 무시되고 전체가 나온다 — 붙이지 않는다 (qa-apps.js 참고)
      const r = await driver.shell(`dumpsys package ${v.pkg}`)
      const ver = qaApps.parsePackageVersion(r.out, v.pkg)
      variants.push({ id: v.id, name: v.name, pkg: v.pkg, installed: !!ver, ...(ver || {}) })
    }
    return { ok: true, appId: app.id, variants }
  } catch (error) {
    return { ok: false, message: String(error?.message || error) }
  }
})

// ── 업데이트 테스트용 APK ───────────────────────────────────────
// 앱 타입마다 dev APK 두 개를 등록한다: 기존 버전(base) · 업데이트 버전(update).
// 흐름: ① 기존 버전 설치(깔린 앱은 지우고 새로 — 깨끗한 출발점) → 이전 버전에서 확인할 것 확인
//       → ② 업데이트 설치(adb install -r, 데이터 유지) → 누락·동작 이상 확인.
// 파일은 복사하지 않고 경로만 기억한다 — 같은 경로에 새로 빌드하면 크기·수정 시각이 바뀐 것을 보고 다시 읽는다.
//   userData/qa-apks.json = { [appId]: { [variantId]: { base?: entry, update?: entry } } }
//   entry = { path, size, mtimeMs, info, registeredAt }
// 이전 형식({ [variantId]: entry } — 업데이트 APK 하나만 있던 것)은 update 로 읽는다.
const QA_APKS = path.join(app.getPath('userData'), 'qa-apks.json')
const QA_APK_KINDS = { base: '기존 버전', update: '업데이트' }

function loadQaApks() {
  try {
    const data = JSON.parse(fs.readFileSync(QA_APKS, 'utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
    for (const variants of Object.values(data)) {
      for (const [id, v] of Object.entries(variants || {})) {
        if (v && v.path) variants[id] = { update: v }   // 이전 형식
      }
    }
    return data
  } catch { return {} }
}

function saveQaApks(data) {
  fs.writeFileSync(QA_APKS, JSON.stringify(data, null, 2))
}

// 등록 항목을 읽고, 파일이 바뀌었으면 다시 분석해 저장한다. 등록이 없으면 null.
function qaApkEntry(appId, variantId, kind) {
  const all = loadQaApks()
  const entry = all[appId]?.[variantId]?.[kind]
  if (!entry?.path) return null
  let stat
  try { stat = fs.statSync(entry.path) } catch {
    return { ...entry, missing: true }
  }
  if (stat.size !== entry.size || stat.mtimeMs !== entry.mtimeMs) {
    entry.info = apkInfo.inspectApk(entry.path)
    entry.size = stat.size
    entry.mtimeMs = stat.mtimeMs
    try { saveQaApks(all) } catch { }
  }
  return { ...entry, missing: false }
}

// 렌더러로 보낼 모양 (서명 인증서 지문은 길어서 앞부분만)
function qaApkView(entry) {
  if (!entry) return { registered: false }
  const i = entry.info || {}
  return {
    registered: true,
    path: entry.path,
    fileName: path.basename(entry.path),
    missing: !!entry.missing,
    ok: !!i.ok && !entry.missing,
    message: entry.missing ? `APK 파일이 없습니다: ${entry.path}` : (i.ok ? '' : (i.message || '')),
    package: i.package || '',
    versionCode: i.versionCode ?? null,
    versionName: i.versionName || '',
    minSdk: i.minSdk ?? null,
    size: entry.size,
    signer: i.signer ? { scheme: i.signer.scheme, hash: i.signer.hash, sha256: i.signer.sha256.slice(0, 16) } : null,
  }
}

function qaVariantOrError(appId, variantId) {
  const variant = qaApps.findVariant(appId, variantId)
  return variant ? { variant } : { error: { ok: false, message: `등록되지 않은 앱 타입입니다: ${appId}/${variantId}` } }
}

function qaKindOrError(kind) {
  return QA_APK_KINDS[kind] ? null : { ok: false, message: `APK 종류가 올바르지 않습니다: ${kind}` }
}

// 기기에 설치된 버전·서명과 Android SDK
async function qaInstalledInfo(serial, pkg) {
  const driver = getQaDriver(serial)
  const r = await driver.shell(`dumpsys package ${pkg}`)
  const ver = qaApps.parsePackageVersion(r.out, pkg)
  const sdk = await driver.sdk()
  return {
    installed: ver ? { ...ver, signer: apkInfo.parseDeviceSigner(r.out, pkg) } : null,
    device: { sdk },
  }
}

// 이 기기에 설치할 수 있는지. 기존 버전은 "지우고 새로", 업데이트는 "덮어 설치(데이터 유지)" 기준으로 본다.
function qaInstallCheck(kind, entry, installed, device, pkg) {
  if (!entry) return null
  if (entry.missing) return { level: 'error', canInstall: false, message: `APK 파일이 없습니다: ${entry.path}` }
  const args = { apk: entry.info, installed, device, expectPkg: pkg }
  return kind === 'base' ? apkInfo.checkBaseInstall(args) : apkInfo.checkUpdate(args)
}

// APK 등록. filePath 가 없으면 파일 선택 창을 연다. 다른 패키지의 APK 는 받지 않는다.
ipcMain.handle('qa:apk-register', async (_, { appId, variantId, kind, filePath } = {}) => {
  try {
    const { variant, error } = qaVariantOrError(appId, variantId)
    if (error) return error
    const kindError = qaKindOrError(kind)
    if (kindError) return kindError
    let file = filePath
    if (!file) {
      const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
        title: `${variant.name} ${QA_APK_KINDS[kind]} APK 선택`,
        filters: [{ name: 'APK', extensions: ['apk'] }],
        properties: ['openFile'],
      })
      if (canceled || !filePaths?.length) return { ok: false, canceled: true }
      file = filePaths[0]
    }
    if (typeof file !== 'string' || !/\.apk$/i.test(file)) return { ok: false, message: '.apk 파일만 등록할 수 있습니다' }
    const info = apkInfo.inspectApk(file)
    if (!info.ok) return { ok: false, message: info.message }
    if (info.package !== variant.pkg) {
      return { ok: false, message: `다른 앱의 APK 입니다 — APK ${info.package}, ${variant.name} 은 ${variant.pkg}` }
    }
    const stat = fs.statSync(file)
    const all = loadQaApks()
    all[appId] = all[appId] || {}
    all[appId][variantId] = all[appId][variantId] || {}
    const entry = { path: file, size: stat.size, mtimeMs: stat.mtimeMs, info, registeredAt: new Date().toISOString() }
    all[appId][variantId][kind] = entry
    saveQaApks(all)
    logMirror(`[QA] ${variant.name} ${QA_APK_KINDS[kind]} APK 등록: ${path.basename(file)} v${info.versionName} (${info.versionCode})`)
    return { ok: true, apk: qaApkView({ ...entry, missing: false }) }
  } catch (e) {
    return { ok: false, message: String(e?.message || e) }
  }
})

ipcMain.handle('qa:apk-unregister', async (_, { appId, variantId, kind } = {}) => {
  try {
    const kindError = qaKindOrError(kind)
    if (kindError) return kindError
    const all = loadQaApks()
    if (all[appId]?.[variantId]?.[kind]) {
      delete all[appId][variantId][kind]
      saveQaApks(all)
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, message: String(e?.message || e) }
  }
})

// 등록된 두 APK 의 정보와 짝 검사, serial 이 있으면 그 기기의 설치 상태와 각각의 설치 판정
ipcMain.handle('qa:apk-status', async (_, { serial, appId, variantId } = {}) => {
  try {
    const { variant, error } = qaVariantOrError(appId, variantId)
    if (error) return error
    const base = qaApkEntry(appId, variantId, 'base')
    const update = qaApkEntry(appId, variantId, 'update')
    const okInfo = e => (e && !e.missing ? e.info : null)
    const out = {
      ok: true,
      base: qaApkView(base),
      update: qaApkView(update),
      pair: apkInfo.checkPair(okInfo(base), okInfo(update)),
    }
    if (!qaSerialOk(serial) || (!base && !update)) return out
    const { installed, device } = await qaInstalledInfo(serial, variant.pkg)
    out.installed = installed
    out.checks = {
      base: qaInstallCheck('base', base, installed, device, variant.pkg),
      update: qaInstallCheck('update', update, installed, device, variant.pkg),
    }
    return out
  } catch (e) {
    return { ok: false, message: String(e?.message || e) }
  }
})

// 등록된 APK 를 기기에 설치한다. 설치 직전에 판정을 다시 해서 안 되는 경우는 거부한다.
//   update : adb install -r (데이터 유지) — 실제 사용자의 업데이트와 같다
//   base   : 판정(checkBaseInstall)의 action 대로. 데이터는 지울 수밖에 없을 때만 지운다
//            install → adb install / upgrade → adb install -r (데이터 유지)
//            reinstall(더 높은 버전·다른 서명) → adb uninstall(데이터 초기화) 후 adb install
async function qaInstallApk({ serial, appId, variantId, kind } = {}) {
  try {
    if (!qaSerialOk(serial)) return { ok: false, message: 'QA 기기를 먼저 선택해 주세요' }
    const { variant, error } = qaVariantOrError(appId, variantId)
    if (error) return error
    const kindError = qaKindOrError(kind)
    if (kindError) return kindError
    const label = `${variant.name} ${QA_APK_KINDS[kind]}`
    const entry = qaApkEntry(appId, variantId, kind)
    if (!entry) return { ok: false, message: `등록된 ${QA_APK_KINDS[kind]} APK 가 없습니다` }
    const before = await qaInstalledInfo(serial, variant.pkg)
    const check = qaInstallCheck(kind, entry, before.installed, before.device, variant.pkg)
    // 기존 버전이 이미 같은 버전으로 깔려 있으면 할 일이 없다 — 실패가 아니라 '건너뜀'이다
    if (kind === 'base' && check.action === 'none') return { ok: true, skipped: true, message: check.message }
    if (!check.canInstall) return { ok: false, message: check.message }

    const driver = getQaDriver(serial)
    const failReason = r => {
      const out = `${r.out || ''}\n${r.message || ''}`.trim()
      return (/Failure \[([^\]]+)\]/.exec(out) || [])[1] || out.split('\n').pop() || '알 수 없는 오류'
    }
    const uninstallFirst = kind === 'base' && check.action === 'reinstall'
    if (uninstallFirst) {
      logMirror(`[QA] ${serial} ${variant.name} 삭제 — ${check.message}`)
      const u = await driver.exec(['uninstall', variant.pkg], { timeout: 2 * 60 * 1000 })
      if (!u.ok || !/Success/.test(`${u.out}${u.message}`)) {
        logMirror(`[QA] ${variant.name} 삭제 실패: ${failReason(u)}`)
        return { ok: false, message: `기존 앱 삭제 실패: ${failReason(u)}` }
      }
    }
    logMirror(`[QA] ${serial} ${label} 설치 시작: ${path.basename(entry.path)}`)
    const keepData = kind === 'update' || check.action === 'upgrade'
    const args = keepData ? ['install', '-r', entry.path] : ['install', entry.path]
    const r = await driver.exec(args, { timeout: 5 * 60 * 1000 })
    if (!r.ok || !/Success/.test(`${r.out || ''}${r.message || ''}`)) {
      logMirror(`[QA] ${label} 설치 실패: ${failReason(r)}`)
      // 기존 버전은 이미 앱을 지웠을 수 있다 — 그 사실도 같이 알린다
      const removed = uninstallFirst ? ' (설치돼 있던 앱은 이미 삭제됐습니다)' : ''
      return { ok: false, message: `설치 실패: ${failReason(r)}${removed}` }
    }
    const after = await qaInstalledInfo(serial, variant.pkg)
    const ver = i => (i ? `v${i.versionName} (${i.versionCode})` : '미설치')
    logMirror(`[QA] ${label} 설치 완료: ${ver(before.installed)} → ${ver(after.installed)}`)
    return { ok: true, message: `${label} 설치 완료: ${ver(before.installed)} → ${ver(after.installed)}`, before: before.installed, after: after.installed }
  } catch (e) {
    return { ok: false, message: String(e?.message || e) }
  }
}

// 버튼(앱 선택 창)과 QA 실행기(업데이트 테스트) 둘 다 이 함수로 설치한다
ipcMain.handle('qa:apk-install', (_, opts) => qaInstallApk(opts))

// 지정 기기의 현재 화면 구조를 요소 목록으로 돌려준다
ipcMain.handle('qa:inspect', async (_, serial) => {
  if (!qaSerialOk(serial)) return { ok: false, message: 'QA 기기를 먼저 선택해 주세요' }
  try {
    const r = await getQaDriver(serial).dump()
    if (!r.ok) return { ok: false, message: r.message }
    if (!r.nodes.length) return { ok: false, message: '화면 구조 XML에서 요소를 찾지 못했습니다' }
    const elements = r.nodes.map(qaElement)
    const appPackage = elements.find(element => element.packageName)?.packageName || ''
    return { ok: true, appPackage, elements, xml: r.xml }
  } catch (error) {
    return { ok: false, message: String(error?.message || error) }
  }
})

// 좌표({ x, y }) 또는 셀렉터({ sel })로 누른다. 셀렉터는 qa-xml 의 셀렉터 객체다.
ipcMain.handle('qa:tap', async (_, input) => {
  try {
    if (!input || typeof input !== 'object') return { ok: false, message: '탭할 위치를 지정해 주세요' }
    const { serial, x, y, sel, timeout = 3000 } = input
    if (!qaSerialOk(serial)) return { ok: false, message: 'QA 기기를 먼저 선택해 주세요' }
    const driver = getQaDriver(serial)
    if (sel !== undefined) {
      const r = await driver.tap(sel, { timeout })
      if (!r.ok) return { ok: false, message: r.message }
      return { ok: true, x: r.x, y: r.y, label: r.node?.label || '' }
    }
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0) {
      return { ok: false, message: '탭 좌표가 올바르지 않습니다' }
    }
    const r = await driver.tapAt(x, y)
    return r.ok ? { ok: true, x, y } : { ok: false, message: r.message }
  } catch (error) {
    return { ok: false, message: String(error?.message || error) }
  }
})
// Wi-Fi 연결
ipcMain.handle('adb:connect', async (_, ip, port = 5555) => {
  try {
    const r = await runAdb(['connect', `${ip}:${port}`])
    return { ok: r.includes('connected'), message: r }
  } catch (e) { return { ok: false, message: String(e) } }
})

// Wi-Fi(TCP) 연결 해제. USB 는 끊는 개념이 없어 이 호출이 필요 없다.
ipcMain.handle('adb:disconnect', async (_, target) => {
  try {
    return { ok: true, message: await runAdb(['disconnect', target]) }
  } catch (e) { return { ok: false, message: String(e) } }
})

// ── 미러링 IPC (MirrorBridge 사용) ────────────────────────────
ipcMain.handle('mirror:start', async (_, { serial, maxSize, videoBitrate, fps, screenOff }) => {
  try {
    adbPath = resolveBin(adbBin) // 재탐색 (setup 이후 변경 대응)
    await getMirror(serial).start({ serial, maxSize, videoBitrate, fps, screenOff: !!screenOff })
    if (!clipboardPollTimer) startDesktopClipboardSync()
    return { ok: true }
  } catch (e) {
    return { ok: false, message: e.message }
  }
})

ipcMain.handle('mirror:stop', async (_, serial) => {
  const bridge = mirrors.get(serial)
  await bridge?.stop()
  if (bridge) mirrors.delete(serial)
  if (![...mirrors.values()].some(item => item.running)) stopDesktopClipboardSync()
  return { ok: true }
})

ipcMain.handle('mirror:init', async (_, serial) => {
  return await getMirror(serial).startWss()
})

// ── 화면 캡처 ──────────────────────────────────────────────────
// 미리보기 → 저장/취소 흐름이라 캡처 시점에는 파일을 만들지 않는다.
// 버퍼를 들고 있다가 사용자가 '저장'을 누를 때만 디스크에 쓴다.
const lastCaptures = new Map()

// exec-out 은 PNG 를 stdout 으로 바로 준다 — sdcard 경유·pull·rm 이 전부 불필요하다
function screencap(serial) {
  return new Promise(resolve => {
    const proc = spawn(adbPath, ['-s', serial, 'exec-out', 'screencap', '-p'])
    const chunks = []
    let err = ''
    proc.stdout.on('data', d => chunks.push(d))
    proc.stderr.on('data', d => { err += d })
    proc.on('error', e => resolve({ ok: false, message: `adb 실행 실패: ${e.message}` }))
    proc.on('close', () => {
      const buf = Buffer.concat(chunks)
      if (buf.length < 8 || buf.subarray(1, 4).toString() !== 'PNG') {
        resolve({ ok: false, message: err.trim() || '캡처 결과가 PNG 가 아닙니다' })
        return
      }
      resolve({ ok: true, buf })
    })
  })
}

ipcMain.handle('adb:screenshot', async (_, serial) => {
  const r = await screencap(serial)
  if (!r.ok) return r
  lastCaptures.set(serial, r.buf)
  return { ok: true, dataUrl: 'data:image/png;base64,' + r.buf.toString('base64') }
})

ipcMain.handle('capture:save', async (_, serial) => {
  const capture = lastCaptures.get(serial)
  if (!capture) return { ok: false, message: '저장할 캡처가 없습니다' }
  const { filePath } = await dialog.showSaveDialog(mainWindow, {
    title: '캡처 저장',
    defaultPath: `screenshot_${Date.now()}.png`,
    filters: [{ name: 'PNG 이미지', extensions: ['png'] }],
  })
  if (!filePath) return { ok: false, canceled: true }
  try {
    fs.writeFileSync(filePath, capture)
    return { ok: true, path: filePath }
  } catch (e) {
    return { ok: false, message: String(e) }
  }
})

// 이미지 클립보드는 렌더러의 ClipboardItem 보다 Electron 네이티브 쪽이 확실하다
// (버퍼가 이미 메인에 있어서 왕복도 없다)
ipcMain.handle('capture:copy', (_, serial) => {
  const capture = lastCaptures.get(serial)
  if (!capture) return { ok: false, message: '복사할 캡처가 없습니다' }
  const img = nativeImage.createFromBuffer(capture)
  if (img.isEmpty()) return { ok: false, message: '이미지를 읽지 못했습니다' }
  clipboard.writeImage(img)
  return { ok: true }
})

ipcMain.handle('capture:discard', (_, serial) => { lastCaptures.delete(serial); return { ok: true } })

// ── Jira ───────────────────────────────────────────────────────
// API 토큰은 OS 키체인(Windows 는 DPAPI)으로 암호화해 userData 에 둔다. 평문으로 굴리면
// userData 를 읽을 수 있는 아무 프로세스나 계정 토큰을 가져갈 수 있다.
// 토큰은 렌더러로 절대 돌려보내지 않는다 — 저장 여부(hasToken)만 알려준다.
const JIRA_CFG = path.join(app.getPath('userData'), 'jira.json')

function loadJiraCfg() {
  try {
    const c = JSON.parse(fs.readFileSync(JIRA_CFG, 'utf8'))
    c.site = c.site || jira.DEFAULT_SITE       // 사이트는 입력받지 않고 고정값을 쓴다
    if (c.token) {
      if (c.enc && safeStorage.isEncryptionAvailable()) {
        try { c.token = safeStorage.decryptString(Buffer.from(c.token, 'base64')) } catch { c.token = '' }
      }
    }
    return c
  } catch { return { site: jira.DEFAULT_SITE } }
}

function saveJiraCfg(cfg) {
  const out = { ...cfg, enc: false }
  if (out.token && safeStorage.isEncryptionAvailable()) {
    out.token = safeStorage.encryptString(out.token).toString('base64')
    out.enc = true
  }
  fs.writeFileSync(JIRA_CFG, JSON.stringify(out, null, 2), { mode: 0o600 })
}

ipcMain.handle('jira:load', () => {
  const c = loadJiraCfg()
  return {
    site: c.site || '', email: c.email || '',
    project: c.project || '', projectName: c.projectName || '',
    issueType: c.issueType || '버그',
    fieldDefs: c.fieldDefs || [], fieldValues: c.fieldValues || {},
    // 스프린트: 'off'(백로그) | 'active'(발행할 때마다 진행 중인 스프린트) | 'fixed'(고른 스프린트)
    sprintMode: c.sprintMode || 'off',
    boardId: c.boardId || null, boardName: c.boardName || '',
    sprintId: c.sprintId || null, sprintName: c.sprintName || '',
    hasToken: !!c.token, encrypted: !!c.enc,
  }
})

// token 이 빈 문자열이면 기존 토큰을 그대로 둔다 (설정만 고칠 때 매번 다시 넣지 않도록)
ipcMain.handle('jira:save', (_, cfg) => {
  const prev = loadJiraCfg()
  // 빈 값은 '안 보냈다'는 뜻으로 본다 — 연결 테스트 전이라 아직 못 고른 항목이 기존 설정을 지우면 안 된다
  const keep = (v, old) => (v === undefined || v === '' ? old : v)
  const next = {
    site: keep(cfg.site, prev.site), email: keep(cfg.email, prev.email),
    project: keep(cfg.project, prev.project), projectName: keep(cfg.projectName, prev.projectName),
    issueType: keep(cfg.issueType, prev.issueType), token: keep(cfg.token, prev.token),
    // 고정 필드는 '없애기'도 가능해야 하므로 보낸 그대로 덮어쓴다
    fieldDefs: cfg.fieldDefs ?? prev.fieldDefs, fieldValues: cfg.fieldValues ?? prev.fieldValues,
    // 스프린트 설정도 '지정 안 함'으로 되돌릴 수 있어야 하므로 보낸 값이 있으면 그대로 덮어쓴다
    sprintMode: cfg.sprintMode ?? prev.sprintMode ?? 'off',
    boardId: cfg.sprintMode !== undefined ? (cfg.boardId || null) : prev.boardId,
    boardName: cfg.sprintMode !== undefined ? (cfg.boardName || '') : prev.boardName,
    sprintId: cfg.sprintMode !== undefined ? (cfg.sprintId || null) : prev.sprintId,
    sprintName: cfg.sprintMode !== undefined ? (cfg.sprintName || '') : prev.sprintName,
  }
  if (!['off', 'active', 'fixed'].includes(next.sprintMode)) next.sprintMode = 'off'
  try {
    saveJiraCfg(next)
    return { ok: true, encrypted: safeStorage.isEncryptionAvailable() }
  } catch (e) {
    return { ok: false, message: String(e) }
  }
})

ipcMain.handle('jira:test', () => jira.testConn(loadJiraCfg()))

ipcMain.handle('jira:ping', () => jira.pingAuth(loadJiraCfg()))

ipcMain.handle('jira:issue-types', (_, projectKey) => jira.listIssueTypes(loadJiraCfg(), projectKey))


ipcMain.handle('jira:assignable', (_, { projectKey, query }) =>
  jira.searchAssignable(loadJiraCfg(), projectKey, query))

ipcMain.handle('jira:fields', (_, { projectKey, issueTypeId }) =>
  jira.listCreateFields(loadJiraCfg(), projectKey, issueTypeId))

// 스프린트 설정용 — 프로젝트의 보드, 보드의 진행 중·예정 스프린트
ipcMain.handle('jira:boards', (_, projectKey) => jira.listBoards(loadJiraCfg(), projectKey))

ipcMain.handle('jira:sprints', (_, boardId) => jira.listSprints(loadJiraCfg(), boardId))

ipcMain.handle('jira:create', async (_, issue0) => {
  const cfg = loadJiraCfg()
  // 등록 관례: 제목·본문에 가운뎃점(U+00B7)을 쓰지 않는다 — '/' 로 바꿔 보내고 몇 개 바꿨는지 알려 준다
  const sumFix = jira.replaceMiddleDots(issue0.summary)
  const descFix = jira.replaceMiddleDots(issue0.description)
  const issue = { ...issue0, summary: sumFix.text, description: descFix.text }
  // 등록 팝업에서 고른 추가 필드를 Jira 모양으로 바꿔 같이 보낸다
  const extra = jira.buildExtraFields(issue.fieldDefs, issue.fieldValues)
  if (issue.assigneeId) extra.assignee = { accountId: issue.assigneeId }
  const r = await jira.createIssue(cfg, { ...issue, project: issue.project || cfg.project, extra })
  if (!r.ok) return r
  if (sumFix.count + descFix.count) r.middleDots = sumFix.count + descFix.count

  // 올린 첨부 이름 — 마지막에 본문에 그림·영상·링크로 붙인다 (attachmentMarkup)
  const attached = []
  const attach = async (name, buf) => {
    const a = await jira.attachFile(cfg, r.key, jira.safeAttachName(name), buf)
    if (a.ok) attached.push(a.filename)
    return a
  }

  // QA 실패 항목에서 연 경우: 실행 기록에 남은 증거(스크린샷·화면 구조·logcat)를 붙인다.
  // 렌더러가 보낸 경로는 실행 기록 폴더 안의 것만 받는다.
  if (issue.qaRunId && Array.isArray(issue.qaEvidence)) {
    for (const rel of issue.qaEvidence.slice(0, 10)) {
      const p = qaEvidencePath(issue.qaRunId, rel)
      if (!p) continue
      try {
        const a = await attach(`${issue.qaItemId || 'qa'}_${path.basename(p)}`, fs.readFileSync(p))
        if (!a.ok) r.warn = (r.warn ? r.warn + ' / ' : '') + `증거 첨부 실패(${path.basename(p)}): ${a.message}`
      } catch (e) {
        r.warn = (r.warn ? r.warn + ' / ' : '') + `증거 파일을 읽지 못했습니다: ${e.message}`
      }
    }
  }

  // 이슈는 이미 만들어졌으니, 첨부가 실패해도 성공으로 돌려주고 사유만 같이 준다
  if (issue.attachShot && issue.serial) {
    const shot = await screencap(issue.serial)
    if (shot.ok) {
      const a = await attach(`screenshot_${Date.now()}.png`, shot.buf)
      if (!a.ok) r.warn = '스크린샷 첨부 실패: ' + a.message
    } else {
      r.warn = '스크린샷 촬영 실패: ' + shot.message
    }
  }
  if (issue.attachLog && issue.logText) {
    const a = await attach(`logcat_${Date.now()}.txt`,
      Buffer.from(issue.logText, 'utf8'))
    if (!a.ok) r.warn = (r.warn ? r.warn + ' / ' : '') + '로그 첨부 실패: ' + a.message
  }
  if (issue.videoPath) {
    try {
      const buf = fs.readFileSync(issue.videoPath)
      const a = await attach(path.basename(issue.videoPath), buf)
      if (!a.ok) r.warn = (r.warn ? r.warn + ' / ' : '') + '영상 첨부 실패: ' + a.message
    } catch (e) {
      r.warn = (r.warn ? r.warn + ' / ' : '') + '영상 파일을 읽지 못했습니다: ' + e.message
    }
  }

  // 첨부를 본문 끝에 보이게 한다. 실패해도 첨부 칸에는 남아 있으니 경고로만 돌려준다.
  const markup = jira.attachmentMarkup(attached)
  if (markup) {
    const desc = String(issue.description || '').trimEnd()
    const u = await jira.setDescription(cfg, r.key, desc ? desc + '\n\n' + markup : markup)
    if (!u.ok) r.warn = (r.warn ? r.warn + ' / ' : '') + '첨부를 본문에 넣지 못했습니다(첨부 칸에는 있음): ' + u.message
  }

  // 스프린트 지정 — 첨부와 마찬가지로 실패해도 이슈는 이미 만들어졌으니 경고로만 돌려준다.
  // '진행 중' 모드는 발행할 때마다 지금 진행 중인 스프린트를 찾으므로 스프린트가 바뀌어도 설정을 다시 할 필요가 없다.
  const sprintWarn = msg => { r.warn = (r.warn ? r.warn + ' / ' : '') + msg }
  if (cfg.sprintMode === 'active' || cfg.sprintMode === 'fixed') {
    const target = await jira.resolveSprint(cfg, cfg)
    if (!target.ok) sprintWarn('스프린트 지정 실패: ' + target.message)
    else if (!target.sprint) { if (target.message) sprintWarn(target.message) }
    else {
      const a = await jira.addIssueToSprint(cfg, target.sprint.id, r.key)
      if (a.ok) r.sprint = target.sprint.name
      else sprintWarn(`스프린트 '${target.sprint.name}' 추가 실패: ${a.message}`)
    }
  }

  // 등록 후 한 번 다시 읽어 첨부 개수·레이블이 보낸 대로인지 본다 (다르면 경고만 — 이슈는 이미 있다)
  try {
    const expLabels = [...(Array.isArray(issue.labels) ? issue.labels : []), ...(Array.isArray(extra.labels) ? extra.labels : [])]
    const g = await jira.getIssue(cfg, r.key, ['attachment', 'labels'])
    if (g.ok) {
      for (const w of jira.verifyCreated({ attachments: attached.length, labels: expLabels }, g.fields)) sprintWarn(w)
    } else sprintWarn('등록 확인 조회 실패: ' + g.message)
  } catch (e) { sprintWarn('등록 확인 조회 실패: ' + e.message) }
  return r
})

// QA 등록 창의 중복 후보 — 회차 메모의 이슈 키 + 프로젝트의 열린 이슈 중 항목 ID 가 들어간 것.
// { jql } 을 주면 그 JQL 로 그대로 검색한다(읽기만).
ipcMain.handle('jira:search', async (_, opts = {}) => {
  try {
    const cfg = loadJiraCfg()
    if (opts.jql) return await jira.searchIssues(cfg, String(opts.jql), opts.fields, opts.maxResults)
    return await jira.findQaCandidates(cfg, { project: opts.project || cfg.project, itemId: opts.itemId, keys: opts.keys })
  } catch (e) { return { ok: false, message: String(e?.message || e) } }
})

// 기존 이슈에 재현 댓글. 사람이 초안을 고쳐 [보내기]를 눌렀을 때만 온다.
// 증거 첨부는 선택 — 실행 기록 폴더 안의 파일만 받고, 올린 이름을 댓글 끝에 [^이름] 으로 붙인다.
ipcMain.handle('jira:comment', async (_, opts = {}) => {
  try {
    const cfg = loadJiraCfg()
    const key = String(opts.key || '')
    if (!jira.isIssueKey(key)) return { ok: false, message: `이슈 키가 올바르지 않습니다: ${key}` }
    let body = String(opts.body || '').trim()
    if (!body) return { ok: false, message: '댓글 내용이 비어 있습니다' }
    const warn = []
    const names = []
    if (opts.qaRunId && Array.isArray(opts.qaEvidence)) {
      for (const rel of opts.qaEvidence.slice(0, 10)) {
        const p = qaEvidencePath(opts.qaRunId, rel)
        if (!p) continue
        try {
          const a = await jira.attachFile(cfg, key, jira.safeAttachName(`${opts.qaItemId || 'qa'}_${path.basename(p)}`), fs.readFileSync(p))
          if (a.ok) names.push(a.filename)
          else warn.push(`증거 첨부 실패(${path.basename(p)}): ${a.message}`)
        } catch (e) { warn.push(`증거 파일을 읽지 못했습니다: ${e.message}`) }
      }
    }
    if (names.length) body += '\n\n' + names.map(n => `* [^${n}]`).join('\n')
    const r = await jira.addComment(cfg, key, body)
    if (r.ok && warn.length) r.warn = warn.join(' / ')
    if (!r.ok && names.length) r.message += ` (첨부 ${names.length}개는 이미 이슈에 올라갔습니다)`
    return r
  } catch (e) { return { ok: false, message: String(e?.message || e) } }
})

// 외부 브라우저로 여는 주소는 Atlassian 것만 허용한다 (이슈 링크 + 토큰 발급 페이지)
ipcMain.handle('jira:open', (_, url) => {
  if (!/^https:\/\/([\w.-]+\.atlassian\.net|id\.atlassian\.com)\//.test(url || '')) return { ok: false }
  shell.openExternal(url)
  return { ok: true }
})

// 렌더러가 레이아웃에 필요한 최소 너비를 요청할 수 있다. 시작 크기보다 더 작게도 줄일 수 있다.
ipcMain.handle('window:set-min-size', (_, width) => {
  if (!mainWindow || !Number.isFinite(width)) return { ok: false }
  // 렌더러가 보내는 값은 '콘텐츠' 기준인데 setMinimumSize 는 창 테두리를 포함한 크기다.
  // 그 차이를 안 더하면 콘텐츠가 그만큼 모자라 마지막 컬럼이 창 끝에 붙는다.
  const [winW] = mainWindow.getSize()
  const [contentW] = mainWindow.getContentSize()
  const frameW = Math.max(0, winW - contentW)

  const w = Math.max(MIN_WINDOW_WIDTH, Math.round(width) + frameW)
  const [, minH] = mainWindow.getMinimumSize()
  mainWindow.setMinimumSize(w, minH)
  // 이미 그보다 좁으면 넓혀 준다 (setMinimumSize 만으로는 기존 창이 안 바뀐다)
  const [cw, ch] = mainWindow.getSize()
  if (cw < w) mainWindow.setSize(w, ch)
  return { ok: true, frameW }
})

// 녹화 시작. ADB 프로세스가 즉시 종료되면 시작 실패로 보고, 실제로 살아 있는지 확인한 뒤
// 성공을 반환한다. screenrecord 는 동작 중 별도 출력을 내지 않으므로 잠시 생존 여부를 본다.
ipcMain.handle('adb:record-start', async (_, { serial, bitrate, size }) => {
  if (recordingProcesses.has(serial)) return { ok: false, message: '이미 녹화 중입니다' }
  if (!adbPath) return { ok: false, message: 'adb 를 찾을 수 없습니다' }

  const args = ['-s', serial, 'shell', 'screenrecord',
    '--bit-rate', String((bitrate || 4) * 1000000),
    '--time-limit', '180']
  if (size) args.push('--size', size)
  args.push('/sdcard/_db_rec.mp4')

  return new Promise(resolve => {
    let output = ''
    let startupTimer = null
    let started = false
    let proc
    try { proc = spawn(adbPath, args) } catch (error) {
      resolve({ ok: false, message: `adb 녹화 실행 실패: ${error.message}` })
      return
    }
    recordingProcesses.set(serial, proc)
    recordingStopping.delete(serial)
    const finishStart = result => {
      if (!startupTimer) return
      clearTimeout(startupTimer)
      startupTimer = null
      resolve(result)
    }
    const collect = chunk => { output += chunk.toString() }
    proc.stdout.on('data', collect)
    proc.stderr.on('data', collect)
    proc.on('error', error => {
      if (recordingProcesses.get(serial) === proc) recordingProcesses.delete(serial)
      finishStart({ ok: false, message: `adb 녹화 실행 실패: ${error.message}` })
      if (started && !recordingStopping.has(serial)) {
        mainWindow?.webContents.send('adb:record-ended', { message: error.message }, serial)
      }
    })
    proc.on('close', code => {
      if (recordingProcesses.get(serial) === proc) recordingProcesses.delete(serial)
      if (!started) {
        finishStart({
          ok: false,
          message: output.trim() || `녹화를 시작하지 못했습니다 (종료 코드 ${code})`,
        })
      } else if (!recordingStopping.has(serial)) {
        mainWindow?.webContents.send('adb:record-ended', {
          message: output.trim() || `기기 녹화가 종료되었습니다 (종료 코드 ${code})`,
        }, serial)
      }
    })
    startupTimer = setTimeout(() => {
      started = true
      finishStart({ ok: true })
    }, 800)
  })
})

// SIGINT 를 받은 screenrecord 가 mdat flush → moov atom 기록 → mdat 크기 패치까지
// 마치고 스스로 종료할 때까지 대기한다. 여기서 로컬 adb 를 먼저 kill 하면 shell 세션이
// 끊기며 그 마무리가 중단되어 moov 없는 미완결 mp4(재생 불가)가 남는다.
// 종료 제한을 넘기면 ADB 를 끊고 오류를 반환해 저장 파일이 불완전할 수 있음을 알린다.
function waitRecordingExit(serial, timeoutMs = 15000) {
  const proc = recordingProcesses.get(serial)
  if (!proc) return Promise.resolve(false)
  return new Promise(resolve => {
    const timer = setTimeout(() => { proc.kill(); resolve(true) }, timeoutMs)
    proc.once('close', () => { clearTimeout(timer); resolve(false) })
  })
}

// 녹화 중지 + 저장
ipcMain.handle('adb:record-stop', async (_, serial) => {
  try {
    recordingStopping.add(serial)
    // 기기에서 실행 중인 screenrecord 프로세스에 SIGINT 전송 (정상 종료 → 파일 무결성 보장)
    await runAdb(['-s', serial, 'shell', 'pkill', '-2', 'screenrecord']).catch(() => { })
    const timedOut = await waitRecordingExit(serial)
    recordingProcesses.delete(serial)
    if (timedOut) throw new Error('녹화 종료 응답이 늦어 저장 파일이 불완전할 수 있습니다')
    const { filePath } = await dialog.showSaveDialog(mainWindow, {
      title: '녹화 파일 저장',
      defaultPath: `recording_${Date.now()}.mp4`,
      filters: [{ name: 'MP4', extensions: ['mp4'] }],
    })
    if (!filePath) return { ok: false, canceled: true }
    await runAdb(['-s', serial, 'pull', '/sdcard/_db_rec.mp4', filePath])
    await runAdb(['-s', serial, 'shell', 'rm', '/sdcard/_db_rec.mp4'])
    return { ok: true, path: filePath }
  } catch (e) { return { ok: false, message: String(e) } }
  finally {
    recordingStopping.delete(serial)
  }
})

// APK 선택 다이얼로그
ipcMain.handle('dialog:openApk', async () => {
  const { filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'APK 파일 선택',
    filters: [{ name: 'APK', extensions: ['apk', 'xapk'] }],
    properties: ['openFile', 'multiSelections'],
  })
  return filePaths || []
})

// 일반 파일 선택 다이얼로그 (파일 전송용)
ipcMain.handle('dialog:openFile', async () => {
  const { filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: '파일 선택 (Android로 전송)',
    properties: ['openFile', 'multiSelections'],
  })
  return filePaths || []
})

ipcMain.handle('dialog:openVideo', async () => {
  const { filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: '첨부할 영상 선택',
    properties: ['openFile'],
    filters: [{ name: '영상', extensions: ['mp4', 'mkv', 'webm', 'mov', 'avi', 'gif'] }],
  })
  return (filePaths && filePaths[0]) || ''
})

// APK 설치
ipcMain.handle('adb:install', (_, { serial, apkPath }) => {
  if (typeof apkPath !== 'string' || !apkPath.trim()) {
    return { ok: false, output: 'APK 파일 경로를 읽을 수 없습니다.' }
  }
  return new Promise(resolve => {
    const proc = spawn(adbPath, ['-s', serial, 'install', '-r', apkPath])
    let output = ''
    let done = false
    const finish = r => { if (!done) { done = true; resolve(r) } }
    proc.stdout.on('data', d => { output += d; mainWindow?.webContents.send('adb:install-log', output) })
    proc.stderr.on('data', d => { output += d })
    // 핸들러가 없으면 spawn 실패 시 처리되지 않은 'error' 로 메인 프로세스가 죽고,
    // resolve 도 안 되어 렌더러는 영영 "설치 중" 상태로 남는다.
    proc.on('error', e => finish({ ok: false, output: `adb 실행 실패: ${e.message}` }))
    proc.on('close', () => finish({ ok: output.includes('Success'), output }))
  })
})

// 파일 push (PC → 기기)
ipcMain.handle('adb:push', async (_, { serial, localPath, remotePath }) => {
  try {
    return { ok: true, result: await runAdb(['-s', serial, 'push', localPath, remotePath]) }
  } catch (e) { return { ok: false, message: String(e) } }
})

// 파일 pull (기기 → PC)
ipcMain.handle('adb:pull', async (_, { serial, remotePath }) => {
  try {
    const { filePath } = await dialog.showSaveDialog(mainWindow, {
      defaultPath: path.basename(remotePath),
    })
    if (!filePath) return { ok: false }
    await runAdb(['-s', serial, 'pull', remotePath, filePath])
    return { ok: true, path: filePath }
  } catch (e) { return { ok: false, message: String(e) } }
})

// 키 이벤트
ipcMain.handle('adb:keyevent', async (_, { serial, keycode }) => {
  try {
    await runAdb(['-s', serial, 'shell', 'input', 'keyevent', String(keycode)]); return { ok: true }
  } catch (e) { return { ok: false, message: String(e) } }
})

// 현재 액티비티(화면명) 조회
ipcMain.handle('adb:current-activity', async (_, serial) => {
  try {
    let out = await runAdb(['-s', serial, 'shell', 'dumpsys window displays'])
    let match = out.match(/mCurrentFocus=Window\{[^\s]+\s+[^\s]+\s+([^\s\}]+)/)
    if (match && match[1] && match[1] !== 'null') {
      return { ok: true, activity: match[1] }
    }

    out = await runAdb(['-s', serial, 'shell', 'dumpsys activity activities'])
    match = out.match(/mResumedActivity:.*?([a-zA-Z0-9_\.]+\/[a-zA-Z0-9_\.]+)/)
    if (match && match[1]) {
      return { ok: true, activity: match[1] }
    }

    out = await runAdb(['-s', serial, 'shell', 'dumpsys activity top'])
    match = out.match(/ACTIVITY\s+([a-zA-Z0-9_\.]+\/[a-zA-Z0-9_\.]+)/)
    if (match && match[1]) {
      return { ok: true, activity: match[1] }
    }

    return { ok: false, message: 'Not found' }
  } catch (e) {
    return { ok: false, message: String(e) }
  }
})

// 현재 액티비티 상세 정보 조회
ipcMain.handle('adb:activity-info', async (_, { serial, activityName }) => {
  try {
    const out = await runAdb(['-s', serial, 'shell', `dumpsys activity ${activityName}`])
    return { ok: true, info: out }
  } catch (e) {
    return { ok: false, message: String(e) }
  }
})

// ── 현재 앱 / 기기 정보 ────────────────────────────────────────

// 포그라운드 앱의 버전과 PID. PID 는 LogCat 을 이 앱만 보이게 거르는 데 쓴다.
ipcMain.handle('app:info', async (_, { serial, pkg }) => {
  if (!pkg) return { ok: false, message: '패키지를 알 수 없습니다' }
  try {
    const out = await runAdb(['-s', serial, 'shell', 'dumpsys', 'package', pkg])
    const pick = re => (out.match(re) || [])[1] || null
    // pidof 는 앱이 안 떠 있으면 비어 있다 — 실패해도 정보 조회는 계속한다
    const pid = await runAdb(['-s', serial, 'shell', 'pidof', '-s', pkg]).catch(() => '')
    return {
      ok: true,
      pkg,
      versionName: pick(/versionName=(\S+)/),
      versionCode: pick(/versionCode=(\d+)/),
      lastUpdate: pick(/lastUpdateTime=(.+)/),
      pid: (pid || '').trim() || null,
    }
  } catch (e) {
    return { ok: false, message: String(e) }
  }
})

// 현재 앱에 대한 동작. QA 에서 손이 가장 자주 가는 것들만 추렸다.
const APP_ACTIONS = {
  'force-stop': pkg => ['shell', 'am', 'force-stop', pkg],
  'clear': pkg => ['shell', 'pm', 'clear', pkg],
  'restart': pkg => ['shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'],
  'settings': pkg => ['shell', 'am', 'start', '-a',
    'android.settings.APPLICATION_DETAILS_SETTINGS', '-d', 'package:' + pkg],
}

ipcMain.handle('app:action', async (_, { serial, pkg, action }) => {
  const build = APP_ACTIONS[action]
  if (!build || !pkg) return { ok: false, message: '알 수 없는 동작입니다' }
  try {
    const out = await runAdb(['-s', serial, ...build(pkg)])

    // pm clear 는 데이터를 지우면서 앱을 죽인다. QA 흐름에서는 지운 직후 다시 띄워
    // 초기 상태를 보는 일이 대부분이라 바로 실행까지 이어준다.
    // (clear 직후에는 패키지가 아직 준비되지 않아 잠깐 기다려야 monkey 가 먹는다)
    if (action === 'clear') {
      await new Promise(r => setTimeout(r, 700))
      await runAdb(['-s', serial, ...APP_ACTIONS.restart(pkg)]).catch(() => { })
    }
    return { ok: true, output: out }
  } catch (e) {
    return { ok: false, message: String(e) }
  }
})

// 전화번호. iphonesubinfo 의 트랜잭션 번호는 Android 버전마다 달라서 몇 개를 훑는다.
// 응답은 바인더 parcel 덤프라 '...' 조각을 이어 붙여야 문자열이 나온다.
// SIM 에 번호가 안 적힌 기기도 흔해서 못 읽는 게 정상인 경우도 많다.
async function readPhoneNumber(serial) {
  for (const code of [15, 19, 16, 13]) {
    try {
      const out = await runAdb(['-s', serial, 'shell', 'service', 'call', 'iphonesubinfo', String(code)], 8000)
      const joined = (out.match(/'[^']*'/g) || []).join('')
      const num = joined.replace(/[^\d+]/g, '')
      if (/^\+?\d{9,15}$/.test(num)) return num
    } catch { }
  }
  return null
}

// 티켓에 붙일 환경 정보. getprop 한 번으로 대부분 나온다.
ipcMain.handle('device:info', async (_, serial) => {
  try {
    const props = await runAdb(['-s', serial, 'shell', 'getprop'])
    const p = k => (props.match(new RegExp('\\[' + k + '\\]: \\[(.*?)\\]')) || [])[1] || null
    const size = await runAdb(['-s', serial, 'shell', 'wm', 'size']).catch(() => '')
    const density = await runAdb(['-s', serial, 'shell', 'wm', 'density']).catch(() => '')
    const battery = await runAdb(['-s', serial, 'shell', 'dumpsys', 'battery']).catch(() => '')
    const phone = await readPhoneNumber(serial)
    return {
      ok: true,
      model: p('ro.product.model'),
      manufacturer: p('ro.product.manufacturer'),
      release: p('ro.build.version.release'),
      sdk: p('ro.build.version.sdk'),
      buildId: p('ro.build.display.id'),
      serial,
      // Override 가 있으면 그게 실제 사용 해상도다 (Physical 은 패널 원본)
      resolution: (size.match(/Override size:\s*(\S+)/) || size.match(/Physical size:\s*(\S+)/) || [])[1] || null,
      density: (density.match(/Physical density:\s*(\S+)/) || [])[1] || null,
      battery: (battery.match(/level:\s*(\d+)/) || [])[1] || null,
      phone,
    }
  } catch (e) {
    return { ok: false, message: String(e) }
  }
})

// ── LogCat 스트리밍 ────────────────────────────────────────────
const logcatProcesses = new Map()

function stopLogcat(serial) {
  if (serial) {
    const proc = logcatProcesses.get(serial)
    if (proc) { proc.kill(); logcatProcesses.delete(serial) }
    return
  }
  logcatProcesses.forEach(proc => proc.kill())
  logcatProcesses.clear()
}

ipcMain.handle('logcat:start', async (_, serial) => {
  try {
    if (!serial) return { ok: false, message: 'LogCat 기기를 지정해야 합니다' }
    stopLogcat(serial)
    // -T 200: 버퍼 전체(수만 줄)가 아니라 최근 200줄부터 흘린다
    const proc = spawn(adbPath, ['-s', serial, 'logcat', '-v', 'threadtime', '-T', '200'])
    logcatProcesses.set(serial, proc)
    const send = d => mainWindow?.webContents.send('logcat:data', d.toString(), serial)
    proc.stdout.on('data', send)
    proc.stderr.on('data', send)
    // 핸들러가 없으면 spawn 실패 시 처리되지 않은 'error' 로 메인 프로세스가 죽는다
    proc.on('error', e => {
      mainWindow?.webContents.send('logcat:data', `[logcat 실행 실패] ${e.message}\n`, serial)
      if (logcatProcesses.get(serial) === proc) {
        logcatProcesses.delete(serial)
        mainWindow?.webContents.send('logcat:stopped', serial)
      }
    })
    proc.on('close', () => {
      if (logcatProcesses.get(serial) === proc) {
        logcatProcesses.delete(serial)
        mainWindow?.webContents.send('logcat:stopped', serial)
      }
    })
    return { ok: true }
  } catch (e) {
    return { ok: false, message: String(e) }
  }
})

ipcMain.handle('logcat:stop', async (_, serial) => {
  stopLogcat(serial)
  return { ok: true }
})

// 지금 화면에 보이는 로그(필터 적용분)를 txt 로 저장한다. 내용은 렌더러가 만들어 넘긴다.
ipcMain.handle('logcat:save', async (_, text) => {
  if (!text) return { ok: false, message: '저장할 로그가 없습니다' }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const { filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'LogCat 저장',
    defaultPath: `logcat_${stamp}.txt`,
    filters: [{ name: '텍스트 파일', extensions: ['txt'] }],
  })
  if (!filePath) return { ok: false, canceled: true }
  try {
    fs.writeFileSync(filePath, text, 'utf8')
    return { ok: true, path: filePath }
  } catch (e) {
    return { ok: false, message: String(e) }
  }
})

// ── QA 자동 진행 (체크리스트 → 시나리오 실행 → 회차 기록) ───────────────────
// 저장 위치 (전부 userData 아래 — 저장소가 공개라 계정·결과를 코드 쪽에 두지 않는다)
//   qa-accounts.json              테스트 계정. 비밀번호는 safeStorage 로 암호화, 렌더러로 돌려보내지 않는다
//   qa-checklists/<appId>.json    가져온 체크리스트 (시트 CSV 를 읽은 결과)
//   qa-scenarios/<appId>/*.json   사용자가 추가하는 시나리오 (앱에 들어 있는 qa/scenarios/<appId> 보다 우선)
//   qa-runs/<runId>/result.json   실행 기록 + 항목별 증거(스크린샷·화면 구조·logcat)
const QA_ACCOUNTS = path.join(app.getPath('userData'), 'qa-accounts.json')
const QA_CHECKLISTS = path.join(app.getPath('userData'), 'qa-checklists')
const QA_USER_SCENARIOS = path.join(app.getPath('userData'), 'qa-scenarios')
const QA_RUNS = path.join(app.getPath('userData'), 'qa-runs')
const QA_ROUNDS = path.join(app.getPath('userData'), 'qa-rounds')
const QA_BUILTIN_SCENARIOS = path.join(__dirname, '..', 'qa', 'scenarios')
const QA_BUILTIN_COPY_DIR = '기본(참고용)'
const ACCOUNT_FIELDS = ['label', 'id', 'company', 'phone', 'name', 'email']
const safeId = s => /^[a-z][a-z0-9-]*$/.test(String(s || ''))

// ── 테스트 계정 ──
function loadQaAccountsRaw() {
  try {
    const list = JSON.parse(fs.readFileSync(QA_ACCOUNTS, 'utf8'))
    return Array.isArray(list) ? list : []
  } catch { return [] }
}

function saveQaAccountsRaw(list) {
  fs.writeFileSync(QA_ACCOUNTS, JSON.stringify(list, null, 2), { mode: 0o600 })
}

// 실행기용 — 비밀번호를 풀어서 준다. 렌더러로는 절대 보내지 않는다.
function qaAccountForRun(key) {
  const a = loadQaAccountsRaw().find(x => x.key === key)
  if (!a) return null
  let password = ''
  if (a.password) {
    try { password = a.enc ? safeStorage.decryptString(Buffer.from(a.password, 'base64')) : a.password } catch { password = '' }
  }
  const out = { password }
  for (const f of ACCOUNT_FIELDS) out[f] = a[f] || ''
  return out
}

ipcMain.handle('qa:accounts-load', () => ({
  ok: true,
  accounts: loadQaAccountsRaw().map(a => {
    const out = { key: a.key, hasPassword: !!a.password }
    for (const f of ACCOUNT_FIELDS) out[f] = a[f] || ''
    return out
  }),
}))

// 저장. password 가 빈 문자열이면 기존 비밀번호를 그대로 둔다 (Jira 토큰과 같은 방식).
ipcMain.handle('qa:accounts-save', (_, acc = {}) => {
  try {
    const list = loadQaAccountsRaw()
    const key = acc.key || `acc-${Date.now().toString(36)}`
    const prev = list.find(x => x.key === key) || {}
    const next = { ...prev, key }
    for (const f of ACCOUNT_FIELDS) next[f] = String(acc[f] ?? prev[f] ?? '').trim()
    if (!next.label) next.label = next.id || '이름 없는 계정'
    if (acc.password) {
      if (safeStorage.isEncryptionAvailable()) {
        next.password = safeStorage.encryptString(String(acc.password)).toString('base64')
        next.enc = true
      } else { next.password = String(acc.password); next.enc = false }
    }
    const i = list.findIndex(x => x.key === key)
    if (i >= 0) list[i] = next; else list.push(next)
    saveQaAccountsRaw(list)
    return { ok: true, key, encrypted: next.password ? !!next.enc : true }
  } catch (e) { return { ok: false, message: String(e?.message || e) } }
})

ipcMain.handle('qa:accounts-delete', (_, key) => {
  try {
    saveQaAccountsRaw(loadQaAccountsRaw().filter(x => x.key !== key))
    return { ok: true }
  } catch (e) { return { ok: false, message: String(e?.message || e) } }
})

// ── 체크리스트 ──
function qaChecklistFile(appId) { return path.join(QA_CHECKLISTS, `${appId}.json`) }

function loadQaChecklist(appId) {
  if (!safeId(appId)) return null
  try { return JSON.parse(fs.readFileSync(qaChecklistFile(appId), 'utf8')) } catch { return null }
}

ipcMain.handle('qa:checklist', (_, appId) => {
  const c = loadQaChecklist(appId)
  // tags: 변경 기반 실행 범위에서 고를 기능 태그 목록 (렌더러는 모듈을 못 써서 여기서 계산한다)
  return c ? { ok: true, checklist: { ...c, tags: qaResults.allTags(c.items) } } : { ok: true, checklist: null }
})

// 시트를 CSV 로 내려받은 파일을 가져온다. 앱마다 하나 — 다시 가져오면 바꾼다.
ipcMain.handle('qa:checklist-import', async (_, { appId, filePath } = {}) => {
  try {
    if (!safeId(appId) || !qaApps.findApp(appId)) return { ok: false, message: '등록되지 않은 앱입니다' }
    let file = filePath
    if (!file) {
      const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
        title: '체크리스트 CSV 선택 (구글 시트 → 파일 → 다운로드 → CSV)',
        filters: [{ name: 'CSV', extensions: ['csv'] }],
        properties: ['openFile'],
      })
      if (canceled || !filePaths?.length) return { ok: false, canceled: true }
      file = filePaths[0]
    }
    const parsed = qaChecklist.parseChecklist(fs.readFileSync(file, 'utf8'), { name: path.basename(file, path.extname(file)) })
    if (!parsed.ok) return parsed
    const data = { appId, name: parsed.name, file, importedAt: new Date().toISOString(), columns: parsed.columns, warnings: parsed.warnings, items: parsed.items }
    fs.mkdirSync(QA_CHECKLISTS, { recursive: true })
    fs.writeFileSync(qaChecklistFile(appId), JSON.stringify(data, null, 2))
    logMirror(`[QA] 체크리스트 가져옴: ${path.basename(file)} — ${parsed.items.length}개 항목${parsed.warnings.length ? ` (경고 ${parsed.warnings.length})` : ''}`)
    return { ok: true, checklist: { ...data, tags: qaResults.allTags(data.items) } }
  } catch (e) { return { ok: false, message: `체크리스트를 읽지 못했습니다: ${e?.message || e}` } }
})

// ── 회차 시트 ──
// 이번 회차에 사람이 결과를 적는 탭(원본 QA 파일의 "관리기능" 등)을 CSV 로 가져온다. 앱마다 하나.
// 기준(절차·시나리오)은 체크리스트를 그대로 쓰고, 여기서는 범위(결과 칸이 Skip 이 아닌 ID)·참고 메모·
// 결과를 붙여넣을 줄 순서만 가져온다 (qa-round.js).
function qaRoundFile(appId) { return path.join(QA_ROUNDS, `${appId}.json`) }
function loadQaRound(appId) {
  if (!safeId(appId)) return null
  try { return JSON.parse(fs.readFileSync(qaRoundFile(appId), 'utf8')) } catch { return null }
}

ipcMain.handle('qa:round', (_, appId) => ({ ok: true, round: loadQaRound(appId) }))

// gradeCol/gradeValue: 등급 열로 거르기(선택 — CSV 는 시트 필터로 숨긴 줄도 담는다), onlyEmpty: 결과 칸이 비었거나 To do 인 줄만
ipcMain.handle('qa:round-import', async (_, { appId, resultCol, memoCol, gradeCol, gradeValue, onlyEmpty } = {}) => {
  try {
    if (!safeId(appId) || !qaApps.findApp(appId)) return { ok: false, message: '등록되지 않은 앱입니다' }
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '회차 시트 CSV 선택 (결과를 적는 탭을 연 채로 파일 → 다운로드 → CSV)',
      filters: [{ name: 'CSV', extensions: ['csv'] }],
      properties: ['openFile'],
    })
    if (canceled || !filePaths?.length) return { ok: false, canceled: true }
    const file = filePaths[0]
    const parsed = qaRound.parseRound(fs.readFileSync(file, 'utf8'), {
      resultCol: resultCol || 'O', memoCol: memoCol ?? 'P',
      gradeCol: String(gradeCol || '').trim(), gradeValue: String(gradeValue || ''), onlyEmpty: !!onlyEmpty,
    })
    if (!parsed.ok) return parsed
    const data = { appId, name: path.basename(file, path.extname(file)), file, importedAt: new Date().toISOString(), ...parsed }
    fs.mkdirSync(QA_ROUNDS, { recursive: true })
    fs.writeFileSync(qaRoundFile(appId), JSON.stringify(data, null, 2))
    logMirror(`[QA] 회차 시트 가져옴: ${path.basename(file)} — ${parsed.rows.length}개 항목, 이번 범위 ${parsed.targets.length}개`
      + `${parsed.gradeCol ? ` (등급 ${parsed.gradeCol}열 ${parsed.gradeValue || '값 있음'})` : ''}${parsed.onlyEmpty ? ' (빈 칸·To do 만)' : ''}`)
    return { ok: true, round: data, targets: parsed.targets }
  } catch (e) { return { ok: false, message: `회차 시트를 읽지 못했습니다: ${e?.message || e}` } }
})

ipcMain.handle('qa:round-clear', (_, appId) => {
  try { if (safeId(appId)) fs.rmSync(qaRoundFile(appId), { force: true }) } catch { }
  return { ok: true }
})

// 결과 열에 붙여넣을 글 — 회차 시트를 가져온 뒤 시작한 실행들의 항목별 최근 결과
ipcMain.handle('qa:round-column', (_, appId) => {
  const round = loadQaRound(appId)
  if (!round) return { ok: false, message: '가져온 회차 시트가 없습니다' }
  const since = new Date(round.importedAt).getTime()
  const runs = loadQaRuns().filter(r => new Date(r.startedAt).getTime() >= since)
  const latest = qaResults.latestResults(runs, { appId })
  return { ok: true, ...qaRound.roundColumn(round, latest), runs: runs.length, resultCol: round.resultCol, header: round.header, importedAt: round.importedAt }
})

// ── 시나리오 ──
// 앱에 들어 있는 것(qa/scenarios/<appId>) 다음에 사용자 폴더(userData/qa-scenarios/<appId>)를 읽어,
// 같은 id 는 사용자 것이 이긴다. 앱을 새로 빌드하지 않고 QA 담당자가 시나리오를 더할 수 있게.
function loadQaScenarios(appId) {
  const files = []
  for (const [dir, origin] of [[path.join(QA_BUILTIN_SCENARIOS, appId), '앱 기본'], [path.join(QA_USER_SCENARIOS, appId), '사용자']]) {
    let names = []
    try { names = fs.readdirSync(dir).filter(n => n.toLowerCase().endsWith('.json')).sort() } catch { continue }
    for (const n of names) {
      try { files.push({ name: `${origin}/${n}`, data: JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) }) } catch (e) {
        files.push({ name: `${origin}/${n}`, data: null, error: `JSON 오류: ${e.message}` })
      }
    }
  }
  // 앱이 목록에 있으면 로그 이벤트 이름(event)을 미리 확인한다 — 모르는 앱이면 실행 때 확인
  const app = qaApps.findApp(appId)
  const col = qaScenario.collectScenarios(files.filter(f => f.data), app ? { logEvents: qaApps.logEventNames(appId) } : {})
  for (const f of files) if (f.error) col.errors.unshift(`${f.name}: ${f.error}`)
  return col
}

ipcMain.handle('qa:scenarios', (_, appId) => {
  if (!safeId(appId)) return { ok: false, message: '앱이 올바르지 않습니다' }
  const { scenarios, procedures, errors } = loadQaScenarios(appId)
  return {
    ok: true,
    scenarios: [...scenarios.values()].map(s => ({
      id: s.id, title: s.title || '', mode: s.mode || 'auto', roles: s.roles || ['A'],
      update: s.update || '', variants: s.variants || null, file: s._file,
    })),
    procedures: Object.keys(procedures),
    errors,
    userDir: path.join(QA_USER_SCENARIOS, appId),
  }
})

// builtin: 앱에 든 기본 시나리오는 설치 파일(asar) 안이라 탐색기로 못 연다 — 사용자 폴더 아래
// "기본(참고용)" 에 복사해 보여 준다. 하위 폴더라 실행기는 읽지 않는다(사용자 폴더 맨 위 *.json 만 읽음).
// 고치려면 그 파일을 사용자 폴더로 복사해 고친다 — 같은 id 면 사용자 것이 이긴다.
ipcMain.handle('qa:scenario-folder', async (_, appId, builtin = false) => {
  if (!safeId(appId)) return { ok: false, message: '앱이 올바르지 않습니다' }
  let dir = path.join(QA_USER_SCENARIOS, appId)
  fs.mkdirSync(dir, { recursive: true })
  if (builtin) {
    dir = path.join(dir, QA_BUILTIN_COPY_DIR)
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.mkdirSync(dir, { recursive: true })
      const src = path.join(QA_BUILTIN_SCENARIOS, appId)
      for (const n of fs.readdirSync(src).filter(x => x.toLowerCase().endsWith('.json'))) {
        fs.writeFileSync(path.join(dir, n), fs.readFileSync(path.join(src, n)))
      }
      fs.writeFileSync(path.join(dir, '읽어 주세요.txt'), [
        '앱에 들어 있는 기본 시나리오의 복사본입니다. 이 폴더의 파일은 실행에 쓰이지 않고, 열 때마다 새로 덮어씁니다.',
        '고치거나 더하려면 고칠 시나리오만 한 단계 위 폴더(사용자 시나리오 폴더)에 새 .json 파일로 옮겨 고치세요.',
        '같은 id 의 시나리오는 사용자 폴더 것이 이깁니다. 작성법: 저장소 docs/QA-작성-가이드.md',
      ].join('\r\n'))
    } catch (e) { return { ok: false, message: `기본 시나리오를 복사하지 못했습니다: ${e.message}` } }
  }
  const err = await shell.openPath(dir)
  return err ? { ok: false, message: err } : { ok: true, dir }
})

// ── 실행 기록 ──
function loadQaRuns() {
  let dirs = []
  try { dirs = fs.readdirSync(QA_RUNS) } catch { return [] }
  const runs = []
  for (const d of dirs) {
    try { runs.push(JSON.parse(fs.readFileSync(path.join(QA_RUNS, d, 'result.json'), 'utf8'))) } catch { }
  }
  return runs.sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt))
}

function qaRunDir(runId) {
  if (!/^[0-9]{8}-[0-9]{6}(-\d+)?$/.test(String(runId || ''))) return null
  return path.join(QA_RUNS, runId)
}

function saveQaRun(run) {
  const dir = qaRunDir(run.id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(run, null, 2))
}

ipcMain.handle('qa:runs', (_, { appId, variantId } = {}) => ({
  ok: true,
  runs: loadQaRuns()
    .filter(r => (!appId || r.app?.id === appId) && (!variantId || r.app?.variant === variantId))
    .map(r => ({ id: r.id, startedAt: r.startedAt, finishedAt: r.finishedAt, app: r.app, build: r.build, update: r.update, scope: r.scope, summary: r.summary, stopped: !!r.stopped })),
}))

ipcMain.handle('qa:run-detail', (_, runId) => {
  const dir = qaRunDir(runId)
  if (!dir) return { ok: false, message: '실행 기록 id 가 올바르지 않습니다' }
  try {
    const run = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'))
    // 실패가 몰린 기능(태그) — 지금 체크리스트의 태그로 묶는다
    const checklist = run.app?.id ? loadQaChecklist(run.app.id) : null
    const tagFailures = checklist ? qaResults.tagFailureSummary(run.items, checklist.items) : []
    // Blocked·Skipped·확인 필요를 종류(환경·도구·앱·사전 조건 …)와 사유로 묶은 것
    const blockedSummary = qaResults.blockedSummary(run.items || [])
    return { ok: true, run, tagFailures, blockedSummary }
  } catch (e) {
    return { ok: false, message: `실행 기록을 읽지 못했습니다: ${e.message}` }
  }
})

// 증거 파일 열기 — 실행 기록 폴더 안의 파일만
function qaEvidencePath(runId, rel) {
  const dir = qaRunDir(runId)
  if (!dir || typeof rel !== 'string') return null
  const p = path.resolve(dir, rel)
  return p.startsWith(path.resolve(dir) + path.sep) ? p : null
}

ipcMain.handle('qa:evidence-open', async (_, { runId, file } = {}) => {
  const p = file ? qaEvidencePath(runId, file) : qaRunDir(runId)
  if (!p) return { ok: false, message: '열 수 없는 경로입니다' }
  const err = await shell.openPath(p)
  return err ? { ok: false, message: err } : { ok: true }
})

// 실패 항목으로 Jira 티켓을 만들면 그 키를 기록에 남긴다 — 다음 회차에서 "수정 확인/재발" 을 이어 본다
// extra: 판정과 별개인 버그(Pass 항목에서 따로 등록 등) — 판정용 키(it.jira)는 두고 jiraExtra 배열에 더한다.
// 이미 다른 키가 연결된 항목에 또 연결해도 jiraExtra 로 간다(덮어쓰지 않는다). 항목 상태는 바꾸지 않는다.
ipcMain.handle('qa:link-jira', (_, { runId, itemId, phase = '', key, extra = false } = {}) => {
  try {
    const dir = qaRunDir(runId)
    if (!dir || !key) return { ok: false, message: '잘못된 요청입니다' }
    if (!jira.isIssueKey(key)) return { ok: false, message: `이슈 키가 올바르지 않습니다: ${key}` }
    const file = path.join(dir, 'result.json')
    const run = JSON.parse(fs.readFileSync(file, 'utf8'))
    const it = run.items.find(i => i.id === itemId && (i.phase || '') === phase)
    if (!it) return { ok: false, message: '항목을 찾지 못했습니다' }
    if (it.jira === key || (it.jiraExtra || []).includes(key)) return { ok: true, already: true }
    if (extra || it.jira) it.jiraExtra = [...(it.jiraExtra || []), String(key)]
    else it.jira = String(key)
    fs.writeFileSync(file, JSON.stringify(run, null, 2))
    return { ok: true }
  } catch (e) { return { ok: false, message: String(e?.message || e) } }
})

// 시트에 붙여 넣을 CSV (ID, 결과, 버그 내용) — 이번 회차에 안 돌린 항목은 지난 결과로 채운다
ipcMain.handle('qa:export', async (_, runId) => {
  try {
    const dir = qaRunDir(runId)
    if (!dir) return { ok: false, message: '실행 기록 id 가 올바르지 않습니다' }
    const run = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'))
    const checklist = loadQaChecklist(run.app.id)
    const items = checklist?.items || run.items.map(i => ({ id: i.id }))
    const latest = qaResults.latestResults(loadQaRuns(), { appId: run.app.id, variantId: run.app.variant, before: new Date(run.startedAt).getTime() })
    const csv = qaResults.toSheetCsv(items, run.items, latest)
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'QA 결과 CSV 저장',
      defaultPath: `QA_${run.app.id}_${run.app.variant}_${run.id}.csv`,
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    })
    if (canceled || !filePath) return { ok: false, canceled: true }
    fs.writeFileSync(filePath, csv)
    return { ok: true, filePath }
  } catch (e) { return { ok: false, message: String(e?.message || e) } }
})

// 실행 전에 이번 범위에 몇 항목이 드는지 미리 보여 준다
function qaSelection({ appId, variantId, scope, picked, keepSmoke, changedTags, related }) {
  const checklist = loadQaChecklist(appId)
  if (!checklist) return { ok: false, message: '체크리스트를 먼저 가져와 주세요' }
  const { scenarios } = loadQaScenarios(appId)
  const latest = qaResults.latestResults(loadQaRuns(), { appId, variantId })
  // 기준표 적용 체크로 이 타입에 해당하지 않는 항목은 뺀다 (체크리스트에 적용 정보가 없으면 거르지 않는다)
  const appColumn = qaApps.findVariant(appId, variantId)?.sheetColumn || null
  const tags = Array.isArray(changedTags) ? changedTags.filter(t => typeof t === 'string') : []
  const items = qaResults.selectItems({ items: checklist.items, scenarios, latest, scope, picked, keepSmoke, variantId, appColumn, changedTags: tags, related: related !== false })
  const excluded = appColumn ? checklist.items.filter(i => qaChecklist.appliesTo(i, appColumn) === false).length : 0
  // 변경 기반 범위면 항목마다 들어온 사유(바뀐 기능 / 연관 / 필수 / 지난 실패)
  let reasons = null
  if (scope === 'changed') {
    const mine = checklist.items.filter(i => qaChecklist.appliesTo(i, appColumn) !== false)
    reasons = Object.fromEntries(qaResults.changedPlan({ items: mine, changedTags: tags, related: related !== false, latest }))
  }
  return { ok: true, checklist, scenarios, latest, items, appColumn, excluded, reasons }
}

ipcMain.handle('qa:run-preview', (_, opts = {}) => {
  const s = qaSelection(opts)
  if (!s.ok) return s
  const withScenario = s.items.filter(i => s.scenarios.has(i.id)).length
  return {
    ok: true, count: s.items.length, withScenario, manual: s.items.length - withScenario, total: s.checklist.items.length,
    excluded: s.excluded, appColumn: s.appColumn,
    reasonCounts: s.reasons ? Object.values(s.reasons).reduce((n, r) => ({ ...n, [r]: (n[r] || 0) + 1 }), {}) : null,
    latest: s.latest,
  }
})

// ── 실행 ──
// 기기마다 logcat 을 따로 띄워 항목 구간만 잘라 증거로 남긴다. 화면의 LogCat(logcat:start)과는 별개 프로세스다.
function startQaLogcat(serial) {
  const lines = []
  let dropped = 0
  let pending = ''
  const proc = spawn(adbPath, ['-s', serial, 'logcat', '-v', 'threadtime', '-T', '1'])
  proc.on('error', e => logMirror(`[QA] ${serial} logcat 실행 실패: ${e.message}`))
  proc.stdout.on('data', d => {
    const parts = (pending + d.toString('utf8')).split(/\r?\n/)
    pending = parts.pop()
    lines.push(...parts)
    if (lines.length > 60000) { const cut = lines.length - 50000; lines.splice(0, cut); dropped += cut }
  })
  proc.stderr.on('data', () => { })
  return {
    mark: () => dropped + lines.length,
    slice: m => lines.slice(Math.max(0, m - dropped)),
    stop: () => { try { proc.kill() } catch { } },
  }
}

let qaActive = null      // { runner, runId, pendingAsk: Map, logcats }

// QA 실행 동안 역할 기기가 꺼짐 시간으로 잠들지 않게 stay_on_while_plugged_in=7 (USB·충전 중 화면 유지).
// 원래 값은 미러링 브리지와 같은 저장소(STAY_ON_ORIGINAL)에 — 이미 미러링이 바꿔 뒀으면 그 원래 값을 그대로 쓴다.
// STAY_ON_HELD 에 넣어 두면 실행 중에 미러링을 멈춰도 브리지가 되돌리지 않는다.
async function qaKeepAwake(serials) {
  for (const serial of serials) {
    try {
      const r = await getQaDriver(serial).shell('settings get global stay_on_while_plugged_in')
      const cur = String(r.out || '').trim()
      if (!r.ok || !/^\d+$/.test(cur)) { logMirror(`[QA] ${serial} 화면 켜짐 유지 값을 읽지 못해 그대로 둡니다: ${r.message || cur}`); continue }
      if (!(serial in MirrorBridge.STAY_ON_ORIGINAL)) MirrorBridge.STAY_ON_ORIGINAL[serial] = cur
      MirrorBridge.STAY_ON_HELD.add(serial)
      if (cur !== '7') {
        const w = await getQaDriver(serial).shell('settings put global stay_on_while_plugged_in 7')
        if (!w.ok) logMirror(`[QA] ${serial} 화면 켜짐 유지 설정 실패(계속 진행): ${w.message}`)
      }
    } catch (e) { logMirror(`[QA] ${serial} 화면 켜짐 유지 설정 실패(계속 진행): ${e.message}`) }
  }
}

// 실행이 끝나면(중단·오류 포함) 되돌린다. 그 기기를 지금 미러링 중이면 미러링이 멈출 때 브리지가 되돌리므로 그대로 둔다.
async function qaReleaseAwake(serials) {
  for (const serial of serials) {
    if (!MirrorBridge.STAY_ON_HELD.delete(serial)) continue
    if (mirrors.get(serial)?.running) continue
    if (!(serial in MirrorBridge.STAY_ON_ORIGINAL)) continue
    try {
      const r = await getQaDriver(serial).shell(`settings put global stay_on_while_plugged_in ${MirrorBridge.STAY_ON_ORIGINAL[serial]}`)
      if (r.ok) delete MirrorBridge.STAY_ON_ORIGINAL[serial]
      else logMirror(`[QA] ${serial} 화면 켜짐 유지 되돌리기 실패: ${r.message}`)
    } catch (e) { logMirror(`[QA] ${serial} 화면 켜짐 유지 되돌리기 실패: ${e.message}`) }
  }
}

// 역할 기기마다 설치된 버전을 읽어, 같은 앱(패키지)인데 버전이 다르거나 설치돼 있지 않으면 경고 문구를 만든다.
// 실행을 막지는 않는다(일부러 다른 버전을 섞는 경우가 있다). 반환: { info: { 역할: qaInstalledInfo }, warnings }
// skip: 비교에서 뺄 역할 — 업데이트 테스트의 역할 A 는 실행 중에 기존 버전을 새로 설치하므로 지금 버전이 의미 없다
async function qaRoleVersions(roles, skip = []) {
  const entries = await Promise.all(Object.entries(roles).map(async ([role, r]) =>
    [role, await qaInstalledInfo(r.serial, r.pkg).catch(() => ({ installed: null }))]))
  const info = Object.fromEntries(entries)
  const warnings = []
  const byPkg = new Map()
  for (const [role, r] of Object.entries(roles)) {
    if (skip.includes(role)) continue
    const ins = info[role]?.installed
    if (!ins) { warnings.push(`역할 ${role} 기기에 ${r.pkg} 가 설치돼 있지 않거나 버전을 읽지 못했습니다`); continue }
    if (!byPkg.has(r.pkg)) byPkg.set(r.pkg, [])
    byPkg.get(r.pkg).push([role, ins])
  }
  for (const [pkg, list] of byPkg) {
    if (new Set(list.map(([, i]) => i.versionCode)).size > 1) {
      warnings.push(`역할마다 ${pkg} 버전이 다릅니다: ${list.map(([role, i]) => `${role} v${i.versionName} (${i.versionCode})`).join(' · ')}`)
    }
  }
  return { info, warnings }
}

function qaSend(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload)
}

function newRunId() {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  const base = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  let id = base
  let n = 1
  while (fs.existsSync(path.join(QA_RUNS, id))) id = `${base}-${n++}`
  return id
}

// opts = { appId, roles: { A: { serial, variantId, accountKey }, ... }, scope, picked, keepSmoke, changedTags, related, update, manualForUnscripted }
ipcMain.handle('qa:run', async (_, opts = {}) => {
  if (qaActive) return { ok: false, message: '이미 QA 를 실행 중입니다' }
  try {
    const app0 = qaApps.findApp(opts.appId)
    if (!app0) return { ok: false, message: '등록되지 않은 앱입니다' }
    const roleCfg = opts.roles || {}
    if (!roleCfg.A?.serial) return { ok: false, message: '역할 A(시험 대상) 기기를 선택해 주세요' }
    const dutVariant = qaApps.findVariant(app0.id, roleCfg.A.variantId)
    if (!dutVariant) return { ok: false, message: '역할 A 의 앱 타입을 선택해 주세요' }
    const serials = Object.values(roleCfg).map(r => r?.serial).filter(Boolean)
    if (new Set(serials).size !== serials.length) return { ok: false, message: '한 기기를 두 역할에 배정할 수 없습니다' }
    // 같은 계정으로 두 기기에 로그인하면 한쪽이 로그아웃되거나 송수신 판정이 꼬인다
    const accRoles = new Map()
    for (const [role, rc] of Object.entries(roleCfg)) {
      if (!rc?.serial || !rc.accountKey) continue
      if (accRoles.has(rc.accountKey)) return { ok: false, message: `같은 테스트 계정을 역할 ${accRoles.get(rc.accountKey)}·${role} 에 배정할 수 없습니다 — 역할마다 다른 계정을 골라 주세요` }
      accRoles.set(rc.accountKey, role)
    }

    const sel = qaSelection({ appId: app0.id, variantId: dutVariant.id, scope: opts.scope, picked: opts.picked, keepSmoke: !!opts.keepSmoke, changedTags: opts.changedTags, related: opts.related })
    if (!sel.ok) return sel
    if (opts.scope === 'changed' && !(opts.changedTags || []).length) return { ok: false, message: '이번에 바뀐 기능을 하나 이상 골라 주세요' }
    if (!sel.items.length) return { ok: false, message: '이번 범위에 실행할 항목이 없습니다' }
    if (opts.update) {
      const base = qaApkEntry(app0.id, dutVariant.id, 'base')
      const upd = qaApkEntry(app0.id, dutVariant.id, 'update')
      if (!base || !upd) return { ok: false, message: `업데이트 테스트를 하려면 ${dutVariant.name} 의 기존 버전·업데이트 APK 를 둘 다 등록해 주세요` }
    }

    const roles = {}
    const logcats = {}
    for (const [role, rc] of Object.entries(roleCfg)) {
      if (!rc?.serial) continue
      const variant = qaApps.findVariant(app0.id, rc.variantId) || dutVariant
      const account = rc.accountKey ? qaAccountForRun(rc.accountKey) : null
      if (rc.accountKey && !account) return { ok: false, message: `역할 ${role} 의 테스트 계정을 찾지 못했습니다` }
      // log: 앱 로그 판정(expect:'log')의 이벤트 사전·제외 줄 — qa-apps.js logEvents/logIgnore
      // stable: 통과 뒤 안정 확인(settleMs·errorPopups) — qa-apps.js. 시나리오 settle 이 덮는다
      roles[role] = { driver: getQaDriver(rc.serial), pkg: variant.pkg, variantId: variant.id, account, serial: rc.serial, log: qaApps.logRulesFor(app0.id, variant.id), stable: qaApps.stableRulesFor(app0.id, variant.id) }
    }
    for (const [role, r] of Object.entries(roles)) logcats[role] = startQaLogcat(r.serial)

    const runId = newRunId()
    const runDir = qaRunDir(runId)
    fs.mkdirSync(runDir, { recursive: true })
    const startedAt = new Date().toISOString()
    const versions = await qaRoleVersions(roles, opts.update ? ['A'] : [])
    const before = versions.info.A || { installed: null }
    const warnings = versions.warnings
    const pendingAsk = new Map()
    let askSeq = 0

    // 기본은 기기별 동시 진행: 1대 항목을 같은 앱 타입 기기 모두에서 동시에 돌리고 2대 항목은 그다음에 한 번 (qa-runner createLaneRunner)
    const makeRunner = opts.lanes === false ? qaRunner.createRunner : qaRunner.createLaneRunner
    const runner = makeRunner({
      roles,
      scenarios: sel.scenarios,
      procedures: loadQaScenarios(app0.id).procedures,
      options: { manualForUnscripted: opts.manualForUnscripted !== false, appColumn: sel.appColumn },
      hooks: {
        progress: e => qaSend('qa:progress', { runId, ...e }),
        ask: req => new Promise(resolve => {
          const id = ++askSeq
          pendingAsk.set(id, resolve)
          qaSend('qa:prompt', { runId, requestId: id, ...req })
        }),
        evidence: async (itemId, role, file, data) => {
          const rel = path.join(itemId.replace(/[^\w.-]/g, '_'), file)
          const p = path.join(runDir, rel)
          fs.mkdirSync(path.dirname(p), { recursive: true })
          fs.writeFileSync(p, data)
          return rel.split(path.sep).join('/')
        },
        logcat: { mark: role => logcats[role]?.mark() ?? 0, slice: (role, m) => logcats[role]?.slice(m) ?? [] },
        installApk: async kind => {
          qaSend('qa:progress', { runId, type: 'log', message: `${dutVariant.name} ${kind === 'base' ? '기존 버전' : '업데이트'} 설치 중...` })
          return qaInstallApk({ serial: roles.A.serial, appId: app0.id, variantId: dutVariant.id, kind })
        },
      },
    })
    qaActive = { runner, runId, pendingAsk, logcats }
    logMirror(`[QA] 실행 시작 ${runId}: ${app0.name} ${dutVariant.name} · ${sel.items.length}개 항목${opts.update ? ' · 업데이트 테스트' : ''}`)
    for (const w of warnings) logMirror(`[QA] 경고: ${w}`)
    qaSend('qa:progress', {
      runId, type: 'run-start', total: sel.items.length, update: !!opts.update,
      devices: Object.fromEntries(Object.entries(roles).map(([k, r]) => [k, r.serial])),   // 역할 → 기기 (화면의 역할 배지용)
      items: sel.items.map(it => ({ id: it.id, title: it.title || '' })),   // 실행 중 결과 화면의 항목 목록 (아직 안 돈 것은 To do)
      warnings,
    })
    for (const w of warnings) qaSend('qa:progress', { runId, type: 'log', message: `경고: ${w}` })

    // 실행은 기다리지 않고 돌려보낸다 — 진행은 qa:progress 로 흘린다
    ;(async () => {
      let out = { items: [], stopped: false }
      let error = ''
      const awakeSerials = Object.values(roles).map(r => r.serial)
      try {
        await qaKeepAwake(awakeSerials)
        out = await runner.run({ items: sel.items, update: !!opts.update })
      } catch (e) { error = String(e?.message || e) } finally { await qaReleaseAwake(awakeSerials).catch(() => {}) }
      for (const l of Object.values(logcats)) l.stop()
      const after = await qaInstalledInfo(roles.A.serial, dutVariant.pkg).catch(() => ({ installed: null }))
      const items = out.items.map(it => ({
        ...it,
        change: it.phase === 'before' ? '' : qaResults.classifyChange(qaResults.verdictStatus(sel.latest[it.id]), it.status),
        prev: sel.latest[it.id] ? { status: sel.latest[it.id].status, runId: sel.latest[it.id].runId, jira: sel.latest[it.id].jira || '' } : null,
        jira: sel.latest[it.id]?.jira && it.status !== 'Pass' ? sel.latest[it.id].jira : '',
        why: sel.reasons?.[it.id] || undefined,   // 변경 기반 범위: changed / related / smoke / failed
      }))
      const apkInfoOf = kind => {
        const e = qaApkEntry(app0.id, dutVariant.id, kind)
        const i = e?.info || {}
        return e ? { fileName: path.basename(e.path), versionName: i.versionName, versionCode: i.versionCode, sha256: i.signer?.sha256?.slice(0, 12) || '' } : null
      }
      const run = {
        id: runId, startedAt, finishedAt: new Date().toISOString(),
        app: { id: app0.id, name: app0.name, variant: dutVariant.id, variantName: dutVariant.name, pkg: dutVariant.pkg },
        build: after.installed || before.installed || null,
        buildBefore: before.installed || null,
        update: opts.update ? { base: apkInfoOf('base'), update: apkInfoOf('update') } : null,
        scope: {
          mode: opts.scope || 'default', keepSmoke: !!opts.keepSmoke, picked: opts.scope === 'custom' ? (opts.picked || []) : undefined,
          changedTags: opts.scope === 'changed' ? (opts.changedTags || []) : undefined,
          related: opts.scope === 'changed' ? opts.related !== false : undefined,
        },
        devices: Object.fromEntries(Object.entries(roles).map(([k, r]) => [k, { serial: r.serial, variant: r.variantId }])),
        checklist: sel.checklist.name,
        stopped: !!out.stopped, error: error || out.message || '',
        warnings: warnings.length ? warnings : undefined,   // 실행 전 점검 경고 (역할마다 버전이 다름 등)
        items,
        summary: qaResults.summarize(items),
      }
      try { saveQaRun(run) } catch (e) { logMirror(`[QA] 실행 기록 저장 실패: ${e.message}`) }
      qaActive = null
      const s = run.summary
      logMirror(`[QA] 실행 끝 ${runId}: Pass ${s.Pass} · Fail ${s.Fail} · Blocked ${s.Blocked} · 재실패 ${s.regression} · 수정 확인 ${s.fixed}${run.stopped ? ' (중단됨)' : ''}${run.error ? ` — ${run.error}` : ''}`)
      qaSend('qa:progress', { runId, type: 'run-end', summary: s, stopped: run.stopped, error: run.error })
    })()
    return { ok: true, runId, count: sel.items.length }
  } catch (e) {
    qaActive = null
    return { ok: false, message: String(e?.message || e) }
  }
})

// 중단 — 지금 단계가 끝나면 멈추고, teardown 은 끝까지 돈다. 사람 응답을 기다리던 중이면 그것도 끝낸다.
ipcMain.handle('qa:stop', () => {
  if (!qaActive) return { ok: false, message: '실행 중이 아닙니다' }
  qaActive.runner.stop()
  for (const resolve of qaActive.pendingAsk.values()) resolve({ action: 'stop' })
  qaActive.pendingAsk.clear()
  return { ok: true }
})

ipcMain.handle('qa:answer', (_, { requestId, answer } = {}) => {
  const resolve = qaActive?.pendingAsk.get(requestId)
  if (!resolve) return { ok: false, message: '기다리는 질문이 없습니다' }
  qaActive.pendingAsk.delete(requestId)
  resolve(answer || {})
  return { ok: true }
})

ipcMain.handle('qa:status', () => ({ ok: true, running: !!qaActive, runId: qaActive?.runId || '' }))

// ── 세팅 체크 ──────────────────────────────────────────────────
ipcMain.handle('setup:check', async () => {
  adbPath = resolveBin(adbBin)  // 재탐색

  let adbVersion = null, deviceCount = 0
  const serverJarExists = fs.existsSync(path.join(binDir, 'scrcpy-server'))

  if (adbPath) {
    try { adbVersion = (await runAdb(['--version'])).split('\n')[0] } catch { }
    try {
      const out = await runAdb(['devices'])
      deviceCount = out.split('\n').slice(1).filter(l => /\s+device\b/.test(l.trim())).length
    } catch { }
  }
  return {
    adb: { found: !!adbPath, path: adbPath, version: adbVersion },
    scrcpy: { found: true, version: `server jar ${serverJarExists ? '있음(캐시)' : '없음(자동 다운로드)'}` },
    deviceCount,
    platform,
  }
})

// ── 패킷 분석 프록시 IPC ────────────────────────────────────────
ipcMain.handle('proxy:start', async (_, port) => {
  try {
    if (proxyServer) await proxyServer.stop()

    const certDir = path.join(app.getPath('userData'), 'proxy-certs')
    certManager = new CertManager(certDir)
    proxyServer = new ProxyServer(certManager, (packet) => {
      mainWindow?.webContents.send('proxy:packet', packet)
    }, {
      onBlocked: ip => logMirror(`[프록시] 허용되지 않은 기기의 접속을 막았습니다: ${ip} — 이 기기를 쓰려면 "기기 프록시 설정"을 하세요`),
    })
    proxyServer.setAllowed(proxyAllowed.values())   // 캡처를 다시 켜도 설정해 둔 기기는 그대로 허용
    const actualPort = await proxyServer.start(port || 8888)
    return { ok: true, port: actualPort }
  } catch (e) {
    return { ok: false, message: e.message }
  }
})

ipcMain.handle('proxy:stop', async () => {
  if (proxyServer) {
    await proxyServer.stop()
    proxyServer = null
  }
  return { ok: true }
})

// 프록시 접속을 허용한 기기: serial → 기기 Wi-Fi IP. "기기 프록시 설정"한 기기만 프록시를 쓸 수 있다.
const proxyAllowed = new Map()

function applyProxyAllowed() {
  proxyServer?.setAllowed(proxyAllowed.values())
}

// 기기에 프록시 설정 (ADB) — 기기의 Wi-Fi IP 를 허용 목록에 넣고, 기기와 같은 망의 PC 주소를 프록시로 준다
ipcMain.handle('proxy:setup-device', async (_, { serial, proxyPort }) => {
  try {
    const ipOut = await runAdb(['-s', serial, 'shell', 'ip', '-o', '-4', 'addr', 'show'])
    const deviceIp = ProxyServer.parseDeviceIpv4(ipOut)
    if (!deviceIp) return { ok: false, message: '기기의 Wi-Fi IP 를 찾지 못했습니다 — 기기가 PC 와 같은 Wi-Fi 에 연결돼 있어야 합니다' }
    const pcIp = ProxyServer.pickPcIpFor(deviceIp, os.networkInterfaces())
    await runAdb(['-s', serial, 'shell', 'settings', 'put', 'global', 'http_proxy', `${pcIp}:${proxyPort}`])
    proxyAllowed.set(serial, deviceIp)
    applyProxyAllowed()
    logMirror(`[프록시] ${serial} (${deviceIp}) 허용 → ${pcIp}:${proxyPort}`)
    return { ok: true, pcIp, proxyPort, deviceIp }
  } catch (e) {
    return { ok: false, message: String(e) }
  }
})

// 기기에서 프록시 해제 — 허용 목록에서도 뺀다
ipcMain.handle('proxy:clear-device', async (_, serial) => {
  try {
    await runAdb(['-s', serial, 'shell', 'settings', 'put', 'global', 'http_proxy', ':0'])
    proxyAllowed.delete(serial)
    applyProxyAllowed()
    return { ok: true }
  } catch (e) {
    return { ok: false, message: String(e) }
  }
})

// CA 인증서를 기기에 push
ipcMain.handle('proxy:install-cert', async (_, serial) => {
  try {
    if (!certManager) {
      const certDir = path.join(app.getPath('userData'), 'proxy-certs')
      certManager = new CertManager(certDir)
    }
    const certPath = certManager.getCACertPath()
    await runAdb(['-s', serial, 'push', certPath, '/sdcard/Download/DroidBridge_CA.crt'])
    // 인증서 파일 경로 권한(Scoped Storage) 문제 회피를 위해, Android 내장 '인증서 설치 파일 선택기' 호출
    await runAdb(['-s', serial, 'shell', 'am', 'start', '-a', 'android.credentials.INSTALL'])
    return { ok: true }
  } catch (e) {
    return { ok: false, message: String(e) }
  }
})

// PC의 로컬 IP 조회
ipcMain.handle('proxy:get-pc-ip', async () => {
  const nets = os.networkInterfaces()
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address
      }
    }
  }
  return '127.0.0.1'
})

// APK 패치 및 설치 (apk-mitm)
ipcMain.handle('proxy:patch-and-install-apk', async (_, serial) => {
  try {
    // 1. Java 설치 확인
    try {
      await new Promise((resolve, reject) => {
        require('child_process').exec('java -version', (err) => {
          if (err) reject(new Error('Java가 설치되어 있지 않습니다. PC에 Java(JRE)를 설치해 주세요. (apk-mitm 필수 요구사항)'))
          else resolve()
        })
      })
    } catch (e) {
      return { ok: false, message: e.message }
    }

    // 2. APK 파일 선택
    const { canceled, filePaths } = await dialog.showOpenDialog(BrowserWindow.getAllWindows()[0], {
      title: '패치할 원본 APK 파일 선택',
      properties: ['openFile'],
      filters: [{ name: 'APK Files', extensions: ['apk'] }]
    })
    
    if (canceled || filePaths.length === 0) return { ok: false, message: '취소됨', isCancel: true }
    
    const originalApkPath = filePaths[0]
    
    // 3. npx apk-mitm 실행
    const patchedApkPath = await new Promise((resolve, reject) => {
      // apk-mitm은 실행된 위치에 '파일명-patched.apk'를 생성함
      const targetDir = path.dirname(originalApkPath)
      const apkName = path.basename(originalApkPath)
      const patchedName = apkName.replace(/\.apk$/i, '-patched.apk')
      const expectedPatchedPath = path.join(targetDir, patchedName)

      // 이전 패치 파일이 있다면 삭제
      if (fs.existsSync(expectedPatchedPath)) {
        fs.unlinkSync(expectedPatchedPath)
      }

      const execProcess = require('child_process').exec(`npx apk-mitm "${apkName}"`, { cwd: targetDir }, (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`패치 실패: ${error.message}\n${stderr}`))
        } else {
          resolve(expectedPatchedPath)
        }
      })
    })

    // 4. 생성된 패치 파일을 기기에 설치
    if (!fs.existsSync(patchedApkPath)) {
      throw new Error('패치된 파일이 생성되지 않았습니다.')
    }
    
    await runAdb(['-s', serial, 'install', '-r', patchedApkPath])
    
    return { ok: true, message: '패치 및 기기 설치가 완료되었습니다!' }
  } catch (e) {
    return { ok: false, message: String(e) }
  }
})
