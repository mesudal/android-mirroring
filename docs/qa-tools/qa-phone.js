#!/usr/bin/env node
// 연결된 휴대폰 화면 읽기·조작 — 시나리오를 쓸 때 실제 화면 글자와 셀렉터를 확인하는 용도.
// DroidBridge 실행기와 같은 드라이버(src/qa-driver.js)·셀렉터 규칙(src/qa-xml.js)을 쓰므로
// 여기서 찾히는 셀렉터는 시나리오에서도 그대로 찾힌다.
//
//   node docs/qa-tools/qa-phone.js devices
//   node docs/qa-tools/qa-phone.js screen <시리얼> [--all] [--windows]   지금 화면의 요소 목록
//   node docs/qa-tools/qa-phone.js shot   <시리얼> <저장할.png>          스크린샷
//   node docs/qa-tools/qa-phone.js xml    <시리얼> <저장할.xml>          화면 구조 원본
//   node docs/qa-tools/qa-phone.js find   <시리얼> text=확인 [class=Button …]  셀렉터가 무엇을 찾는지
//   node docs/qa-tools/qa-phone.js tap    <시리얼> text=확인 [class=Button …]  찾아서 누름 (JSON 도 됨)
//   node docs/qa-tools/qa-phone.js tapxy  <시리얼> <가로 0~1> <세로 0~1>  화면 비율 위치를 누름
//   node docs/qa-tools/qa-phone.js key    <시리얼> back|home|enter|…
//   node docs/qa-tools/qa-phone.js launch <시리얼> <패키지>              앱을 앞으로 (데이터 유지)
//
// adb 는 환경변수 ADB → PATH 의 adb → 설치된 DroidBridge 의 adb 순으로 찾는다.
// 실제로 발송되는 버튼(긴급알림·전체무전·호출·인증번호·로그아웃 …)은 tap/tapxy 로 누르지 않는다.
'use strict'
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const { createDriver } = require('../../src/qa-driver')
const { FORBIDDEN_LABEL } = require('../../src/qa-xml')

// 눌러서는 안 되는 버튼. 실제 문자·알림이 나가거나 계정이 풀린다 — 이런 단계는 시나리오에서 prompt 로 사람에게 맡긴다.
// 목록은 src/qa-xml.js 의 FORBIDDEN_LABEL 한 곳이다(시나리오 검증·실행기 드라이버도 같은 목록을 쓴다).
// 여기서는 글자 길이와 상관없이 더 엄하게 본다 — 사람이 손으로 누르는 도구라서.
const FORBIDDEN = FORBIDDEN_LABEL

function findAdb() {
  if (process.env.ADB && fs.existsSync(process.env.ADB)) return process.env.ADB
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['adb'], { encoding: 'utf8' })
    const first = out.split(/\r?\n/).find(Boolean)
    if (first) return first.trim()
  } catch { }
  const cands = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'DroidBridge', 'resources', 'bin', 'adb.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DroidBridge', 'resources', 'bin', 'adb.exe'),
    '/opt/homebrew/bin/adb', '/usr/local/bin/adb',
  ]
  return cands.find(p => p && fs.existsSync(p)) || 'adb'
}

function fail(msg) { console.error(msg); process.exit(1) }
const fmtNode = n => {
  const flags = [n.clickable && '누름', n.checked && '체크됨', !n.enabled && '비활성'].filter(Boolean).join(',')
  const label = n.label.replace(/\n/g, '⏎')
  return `${label ? `"${label}"` : '(글자 없음)'}  [${n.cls.split('.').pop()}${flags ? ' ' + flags : ''}]  중심 ${n.cx},${n.cy}  범위 ${n.bounds.x1},${n.bounds.y1}-${n.bounds.x2},${n.bounds.y2}`
}
// 셀렉터: JSON('{"text":"확인"}') 또는 키=값 나열(text=확인 class=Button index=1).
// Windows PowerShell 5.1 은 node 에 넘기는 인자에서 큰따옴표를 지워 {text:확인} 이 되므로 그 모양도 받는다.
function parseSel(parts) {
  const s = parts.join(' ').trim()
  try { return JSON.parse(s) } catch { }
  const body = s.replace(/^\{|\}$/g, '')
  // 키=값 나열에서 = 가 없는 조각은 앞 값에 띄어쓰기로 붙인다 (text=번호 변경 → "번호 변경")
  const pairs = body.includes('=')
    ? parts.reduce((a, p) => (/^\s*[A-Za-z]+\s*=/.test(p) || !a.length ? a.push(p) : (a[a.length - 1] += ' ' + p), a), [])
    : body.split(',')
  const sel = {}
  for (const p of pairs) {
    const m = /^\s*([A-Za-z]+)\s*[=:]\s*(.*?)\s*$/.exec(p)
    if (!m) fail(`셀렉터를 읽지 못했습니다: ${s}\n  예: text=확인 class=Button   또는 '{"text":"확인"}'`)
    let v = m[2]
    try { v = JSON.parse(v) } catch { }   // true / 1 / [0.5,0.5] 는 그 값으로
    sel[m[1]] = v
  }
  return sel
}

async function main() {
  const [cmd, serial, ...rest] = process.argv.slice(2)
  const adb = findAdb()
  if (!cmd || cmd === 'help' || cmd === '-h') {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').filter(l => l.startsWith('//')).map(l => l.slice(3)).join('\n'))
    return
  }
  if (cmd === 'devices') {
    console.log(execFileSync(adb, ['devices', '-l'], { encoding: 'utf8' }))
    return
  }
  if (!serial) fail('기기 시리얼을 주세요 (devices 로 확인)')
  const d = createDriver({ adb, serial })

  if (cmd === 'screen') {
    const r = await d.dump({ windows: rest.includes('--windows') })
    if (!r.ok) fail(r.message)
    const act = await d.currentActivity()
    if (act.ok) console.log(`앱 ${act.pkg} · 화면 ${act.activity || ''}`)
    if (r.screen) console.log(`해상도 ${r.screen.width}x${r.screen.height}`)
    const nodes = r.nodes.filter(n => n.visible && (rest.includes('--all') || n.label || n.clickable || /EditText|CheckBox|Switch/.test(n.cls)))
    for (const n of nodes) console.log('  ' + fmtNode(n))
    console.log(`(요소 ${nodes.length}개${rest.includes('--all') ? '' : ' — 글자·누를 수 있는 것만. 전부 보려면 --all'})`)
    return
  }
  if (cmd === 'shot') {
    const out = rest[0] || 'screen.png'
    const r = await d.screenshot()
    if (!r.ok) fail(r.message)
    fs.writeFileSync(out, r.buf)
    console.log(`저장: ${path.resolve(out)}`)
    return
  }
  if (cmd === 'xml') {
    const out = rest[0] || 'screen.xml'
    const r = await d.dump({ windows: rest.includes('--windows') })
    if (!r.ok) fail(r.message)
    fs.writeFileSync(out, r.xml)
    console.log(`저장: ${path.resolve(out)}`)
    return
  }
  if (cmd === 'find' || cmd === 'tap') {
    const sel = parseSel(rest)
    const r = await d.find(sel)
    if (!r.ok) fail(r.message)
    console.log('찾음: ' + fmtNode(r.node))
    if (cmd === 'find') return
    if (FORBIDDEN.test(r.node.label) || FORBIDDEN.test(JSON.stringify(sel))) {
      fail(`누르지 않습니다: "${r.node.label}" 는 실제로 발송되거나 계정이 풀리는 버튼입니다. 시나리오에서는 prompt 로 사람에게 맡기세요`)
    }
    const t = await d.tap(sel, { timeout: 3000 })
    if (!t.ok) fail(t.message)
    console.log(`누름 (${t.x}, ${t.y})`)
    return
  }
  if (cmd === 'tapxy') {
    const [x, y] = rest.map(Number)
    if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) fail('가로·세로는 0~1 비율로 주세요')
    const r = await d.dump()
    if (r.ok) {
      const s = r.screen || { width: 1, height: 1 }
      const px = x * s.width, py = y * s.height
      const hit = r.nodes.filter(n => n.visible && n.label && px >= n.bounds.x1 && px <= n.bounds.x2 && py >= n.bounds.y1 && py <= n.bounds.y2).pop()
      if (hit && FORBIDDEN.test(hit.label)) fail(`누르지 않습니다: 그 위치는 "${hit.label}" 입니다`)
    }
    const s = await d.screenSize()
    if (!s.ok) fail(s.message)
    const t = await d.tapAt(Math.round(x * s.width), Math.round(y * s.height))
    if (!t.ok) fail(t.message)
    console.log(t.message || '누름')
    return
  }
  if (cmd === 'key') {
    const r = await d.key(rest[0])
    if (!r.ok) fail(r.message)
    console.log(r.message || '키 보냄')
    return
  }
  if (cmd === 'launch') {
    const r = await d.launch(rest[0])
    if (!r.ok) fail(r.message)
    console.log(`앞으로 띄움: ${rest[0]}`)
    return
  }
  fail(`모르는 명령: ${cmd} (help 로 사용법)`)
}

main().catch(e => fail(e.stack || e.message))
