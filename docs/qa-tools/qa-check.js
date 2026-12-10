#!/usr/bin/env node
// 시나리오 파일 점검 — DroidBridge 를 켜지 않고 시나리오 JSON 오류와 빠진 항목을 본다.
//
//   node docs/qa-tools/qa-check.js
//       저장소 qa/scenarios/zerotalk 와 사용자 폴더(%APPDATA%\droidbridge\qa-scenarios\zerotalk)를 읽어
//       시나리오 수와 오류를 보여 준다. 오류가 있는 시나리오는 실행에서 빠진다.
//
//   node docs/qa-tools/qa-check.js --csv "QA 기준표.csv" [--app "AOS 단체 사용자"]
//       기준표 CSV 와 맞춰 보고, 그 앱에서 해야 하는데 시나리오가 없는 항목을 실행 방식별로 보여 준다.
//
//   옵션: --appId zerotalk (기본)  --no-user (사용자 폴더 빼기)
'use strict'
const fs = require('fs')
const path = require('path')
const os = require('os')
const { collectScenarios } = require('../../src/qa-scenario')
const { parseChecklist, appliesTo, execKind } = require('../../src/qa-checklist')

const args = process.argv.slice(2)
const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const appId = opt('--appId') || 'zerotalk'
const csvPath = opt('--csv')
const appCol = opt('--app') || 'AOS 단체 사용자'

const root = path.resolve(__dirname, '..', '..')
const dirs = [{ label: '저장소', dir: path.join(root, 'qa', 'scenarios', appId) }]
if (!args.includes('--no-user')) {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'Library', 'Application Support')
  dirs.push({ label: '사용자 폴더', dir: path.join(appData, 'droidbridge', 'qa-scenarios', appId) })
}

// DroidBridge 와 같은 순서: 저장소 → 사용자 폴더. 같은 ID 면 나중 것(사용자 폴더)을 쓴다. 하위 폴더는 읽지 않는다.
const files = []
for (const { label, dir } of dirs) {
  if (!fs.existsSync(dir)) { console.log(`(${label} 없음: ${dir})`); continue }
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    const name = `${label}/${f}`
    try { files.push({ name, data: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) }) }
    catch (e) { console.log(`✗ ${name}: JSON 문법 오류 — ${e.message}`); process.exitCode = 1 }
  }
}
const { scenarios, errors } = collectScenarios(files)
console.log(`시나리오 ${scenarios.size}개 · 오류 ${errors.length}건`)
for (const e of errors) console.log(`  ✗ ${e}`)
if (errors.length) process.exitCode = 1

if (csvPath) {
  const r = parseChecklist(fs.readFileSync(csvPath, 'utf8'), { name: path.basename(csvPath) })
  if (!r.ok) { console.log(`CSV 를 읽지 못했습니다: ${r.message}`); process.exit(1) }
  const ids = new Set(r.items.map(i => i.id))
  const orphan = [...scenarios.keys()].filter(id => !ids.has(id))
  if (orphan.length) console.log(`\n기준표에 없는 시나리오 ID (${orphan.length}): ${orphan.join(', ')}`)

  const label = { auto: '자동', intervene: '조작필요', judge: '조작만 자동', manual: '수동', na: '해당 없음', '': '(빈칸)' }
  const target = r.items.filter(i => appliesTo(i, appCol) !== false)
  const groups = {}
  for (const it of target) {
    if (scenarios.has(it.id)) continue
    const k = label[execKind(it)]
    ;(groups[k] = groups[k] || []).push(it)
  }
  const missing = Object.values(groups).reduce((n, g) => n + g.length, 0)
  console.log(`\n[${appCol}] 대상 ${target.length}개 · 시나리오 있음 ${target.length - missing}개 · 없음 ${missing}개`)
  for (const [k, list] of Object.entries(groups)) {
    console.log(`\n  ${k} ${list.length}개`)
    for (const it of list) console.log(`    ${it.id}  ${it.title}`)
  }
}
