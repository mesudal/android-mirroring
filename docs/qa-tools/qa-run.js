#!/usr/bin/env node
// 시나리오를 DroidBridge 없이 바로 돌려 보기 — 실행기(src/qa-runner.js)·드라이버(src/qa-driver.js)를 그대로 쓴다.
// 시나리오를 쓰고 나서 실제 휴대폰에서 단계가 맞는지 빠르게 확인하는 용도다. 정식 QA 실행·기록은 DroidBridge 로 한다.
//
//   node docs/qa-tools/qa-run.js --A <시리얼> [--B <시리얼>] [--C <시리얼>] <ID> [<ID> …]
//
//   옵션
//     --csv <기준표.csv>     항목 제목·기대 결과·실행 방식을 기준표에서 읽는다 (없으면 시나리오 제목만)
//     --pkg net.zerotalk.user --variant user   대상 앱 (기본: 단체 사용자)
//     --answer auto|ask      사람 단계: auto = prompt 는 바로 계속, ask 는 Skipped 로 (기본)
//                            ask  = 터미널에서 직접 답한다
//     --out <폴더>           실패 증거(스크린샷·XML) 저장 폴더 (기본: 임시 폴더)
//     --no-user              사용자 폴더 시나리오는 빼고 저장소 것만
//
// 계정 비밀번호는 다루지 않는다 — $account.* 는 빈 값이다. 휴대폰이 이미 로그인돼 있어야 로그인이 필요한 항목이 돈다.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const readline = require('readline')
const { createRunner } = require('../../src/qa-runner')
const { createDriver } = require('../../src/qa-driver')
const { collectScenarios } = require('../../src/qa-scenario')
const { parseChecklist } = require('../../src/qa-checklist')

const argv = process.argv.slice(2)
const flags = {}
const ids = []
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--no-user') flags.noUser = true
  else if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[++i]
  else ids.push(...argv[i].split(',').filter(Boolean))
}
if (!flags.A || !ids.length) {
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').filter(l => l.startsWith('//')).map(l => l.slice(3)).join('\n'))
  process.exit(1)
}

function findAdb() {
  if (process.env.ADB && fs.existsSync(process.env.ADB)) return process.env.ADB
  try {
    const out = require('child_process').execFileSync(process.platform === 'win32' ? 'where' : 'which', ['adb'], { encoding: 'utf8' })
    const first = out.split(/\r?\n/).find(Boolean)
    if (first) return first.trim()
  } catch { }
  const c = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'DroidBridge', 'resources', 'bin', 'adb.exe')
  return fs.existsSync(c) ? c : 'adb'
}

// 시나리오: DroidBridge 와 같은 순서(저장소 → 사용자 폴더)
const appId = flags.appId || 'zerotalk'
const root = path.resolve(__dirname, '..', '..')
const dirs = [path.join(root, 'qa', 'scenarios', appId)]
if (!flags.noUser) dirs.push(path.join(process.env.APPDATA || path.join(os.homedir(), 'Library', 'Application Support'), 'droidbridge', 'qa-scenarios', appId))
const files = []
for (const d of dirs) {
  if (!fs.existsSync(d)) continue
  for (const f of fs.readdirSync(d).filter(f => f.endsWith('.json')).sort()) files.push({ name: f, data: JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')) })
}
const { scenarios, procedures, errors } = collectScenarios(files)
if (errors.length) { console.log(`시나리오 오류 ${errors.length}건 — 오류가 있는 시나리오는 빠진다`); for (const e of errors) console.log('  ✗ ' + e) }

let items = ids.map(id => ({ id, title: scenarios.get(id)?.title || '' }))
if (flags.csv) {
  const r = parseChecklist(fs.readFileSync(flags.csv, 'utf8'))
  if (r.ok) items = ids.map(id => r.items.find(i => i.id === id) || { id })
}

const adb = findAdb()
const pkg = flags.pkg || 'net.zerotalk.user'
const variantId = flags.variant || 'user'
const roles = {}
for (const k of ['A', 'B', 'C']) if (flags[k]) roles[k] = { driver: createDriver({ adb, serial: flags[k] }), pkg, variantId, account: {}, serial: flags[k] }

const outDir = flags.out || fs.mkdtempSync(path.join(os.tmpdir(), 'qa-run-'))
const answerMode = flags.answer || 'auto'
let rl = null
const question = q => new Promise(res => { rl = rl || readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, res) })

const t0 = Date.now()
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s`
const hooks = {
  progress(e) {
    if (e.type === 'item-start') console.log(`\n▶ ${e.itemId} ${e.title || ''}`)
    else if (e.type === 'item-end') console.log(`■ ${e.status.padEnd(7)} ${e.itemId}  ${e.reason || ''}`)
    else if (e.type === 'step') console.log(`${stamp()}  [${e.part}${e.dev ? ' ' + e.dev : ''}] ${e.label}`)
  },
  async ask(req) {
    console.log(`${stamp()}  ? ${req.kind === 'prompt' ? '사람 할 일' : '판정'}: ${String(req.message || '').replace(/\n/g, ' / ')}`)
    if (answerMode === 'ask') {
      const a = (await question(req.kind === 'prompt' ? '   [Enter=계속, b=Blocked, s=중단] ' : '   [p=Pass, f=Fail, b=Blocked, Enter=Skipped] ')).trim().toLowerCase()
      if (a === 's') return { action: 'stop' }
      if (req.kind === 'prompt') return a === 'b' ? { action: 'block' } : { action: 'continue' }
      return { result: { p: 'Pass', f: 'Fail', b: 'Blocked' }[a] || 'Skipped' }
    }
    return req.kind === 'prompt' ? { action: 'continue' } : { result: 'Skipped', note: '자동 시험 실행 — 판정 생략' }
  },
  async evidence(itemId, role, file, data) {
    const p = path.join(outDir, itemId, file)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, data)
    return p
  },
}

;(async () => {
  const runner = createRunner({ roles, scenarios, procedures, hooks })
  process.on('SIGINT', () => { console.log('\n중단 요청 — 정리 후 멈춥니다'); runner.stop() })
  const r = await runner.run({ items })
  rl?.close()
  console.log('\n── 결과 ──')
  for (const it of r.items) {
    console.log(`${it.status.padEnd(7)} ${it.id}  ${it.reason || ''}  (${(it.durationMs / 1000).toFixed(1)}s)`)
    for (const s of it.steps.filter(s => !s.ok)) console.log(`         ✗ [${s.part}] ${s.label} — ${s.message}`)
    for (const n of it.notes || []) console.log(`         · ${n}`)
    for (const e of it.evidence || []) console.log(`         증거 ${e}`)
  }
  process.exit(r.items.every(i => ['Pass', 'Skipped'].includes(i.status)) ? 0 : 1)
})().catch(e => { console.error(e.stack || e.message); process.exit(1) })
