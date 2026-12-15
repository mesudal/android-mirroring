// QA 회차 기록 — 항목별 지난 결과, 회차 사이 변화, 이번 실행 범위, CSV 내보내기.
// 순수 로직 (`node src/qa-results.js` = 자가진단).
//
// 회차 = 실행 한 번 (run). 같은 앱·타입의 실행들을 시간순으로 보고, 항목마다 "가장 최근에 실행된 결과"를
// 지난 결과로 쓴다. 2차를 Fail 만 골라 돌리면 Pass 항목은 2차에 없으므로, 회차 단위가 아니라
// 항목 단위로 최근 결과를 찾아야 한다.

const { appliesTo, execKind, itemTags, gradeKind } = require('./qa-checklist')

// ── 변경 기반 실행 범위 ──
// 이번 업데이트에서 바뀐 기능 태그를 고르면:
//   changed  그 태그가 붙은 항목 (바뀐 기능 자체)
//   related  그 항목들과 태그를 하나라도 공유하는 항목 (영향받을 수 있는 기능 — A-1 이 바뀌면 A)
//   smoke    등급 "필수" 항목 (업데이트마다 늘 도는 기본 점검)
//   failed   지난 Fail·Blocked (수정됐는지 확인)
// 반환: Map(id → 사유). 사유는 위 순서로 먼저 걸린 것 하나.
function changedPlan({ items, changedTags = [], related = true, latest = {} }) {
  const wanted = new Set(changedTags.map(t => String(t).trim()).filter(Boolean))
  const plan = new Map()
  if (!wanted.size) return plan
  const direct = (items || []).filter(it => itemTags(it).some(t => wanted.has(t)))
  for (const it of direct) plan.set(it.id, 'changed')
  if (related) {
    // 바뀐 태그 자신은 빼고, 바뀐 항목들에 함께 붙은 태그로 넓힌다
    const near = new Set(direct.flatMap(itemTags).filter(t => !wanted.has(t)))
    for (const it of items || []) if (!plan.has(it.id) && itemTags(it).some(t => near.has(t))) plan.set(it.id, 'related')
  }
  for (const it of items || []) if (!plan.has(it.id) && gradeKind(it) === 'smoke') plan.set(it.id, 'smoke')
  for (const it of items || []) {
    const st = latest[it.id]?.status
    if (!plan.has(it.id) && (st === 'Fail' || st === 'Blocked')) plan.set(it.id, 'failed')
  }
  return plan
}

// 체크리스트의 기능 태그 목록 (항목 수 많은 순 → 이름순). 화면의 태그 고르기용.
function allTags(items) {
  const n = new Map()
  for (const it of items || []) for (const t of itemTags(it)) n.set(t, (n.get(t) || 0) + 1)
  return [...n].map(([tag, count]) => ({ tag, count })).sort((a, b) => a.tag.localeCompare(b.tag, 'ko'))
}

// 회차 결과를 기능 태그로 묶어 실패가 몰린 기능을 보여 준다 (원인 범위 좁히기).
// 반환: [{ tag, fail, total, ids }] — 실패가 있는 태그만, 실패 많은 순.
function tagFailureSummary(runItems, checklistItems) {
  const byId = new Map((checklistItems || []).map(i => [i.id, i]))
  const agg = new Map()
  for (const r of runItems || []) {
    if (r.phase === 'before' || r.status === 'Skipped' || r.status === 'To do') continue
    const item = byId.get(r.id)
    if (!item) continue
    const bad = r.status === 'Fail' || r.status === 'Blocked'
    for (const t of itemTags(item)) {
      const a = agg.get(t) || { tag: t, fail: 0, total: 0, ids: [] }
      a.total++
      if (bad) { a.fail++; a.ids.push(r.id) }
      agg.set(t, a)
    }
  }
  return [...agg.values()].filter(a => a.fail).sort((a, b) => b.fail - a.fail || b.fail / b.total - a.fail / a.total || a.tag.localeCompare(b.tag, 'ko'))
}

const STATUSES = ['Pass', 'Fail', 'Blocked', 'Skipped', 'To do']

// 지난 결과 → 이번 결과의 의미
//   fixed      Fail/Blocked → Pass      수정 확인
//   regression Pass → Fail             회귀 (이번 수정으로 깨짐) — 가장 눈에 띄게
//   still      Fail → Fail             아직 안 고쳐짐
//   new        처음 실행
//   same       그 외 (Pass→Pass 등)
function classifyChange(prev, now) {
  if (!now || now === 'To do' || now === 'Skipped') return ''
  if (!prev || prev === 'To do') return 'new'
  if ((prev === 'Fail' || prev === 'Blocked') && now === 'Pass') return 'fixed'
  if (prev === 'Pass' && (now === 'Fail' || now === 'Blocked')) return 'regression'
  if (prev === 'Fail' && now === 'Fail') return 'still'
  return 'same'
}

// 실행 기록들(result.json 들) → { [itemId]: { status, reason, runId, at, jira } }
// 같은 앱·타입만 본다. 실제로 실행된 결과(Pass/Fail/Blocked/Skipped)만 센다 — 중단·미실행(To do)은 건너뛴다.
// 단 사람이 "확인 필요" 로 남긴 To do(hold)는 판정을 바꾸지 않고 표시(hold: true)만 얹는다 — 지난 진짜 판정
// (Pass/Fail/Blocked)은 그대로 두어 변화 분류·지난 실패 범위·회차 결과 열이 계속 쓴다. 기본 범위는 hold 를 보고 다시 넣는다.
// 지난 판정이 없으면 { status: 'To do', hold: true }.
// 환경·도구 Blocked, 대상 아님이 아닌 Skipped 는 앱 판정이 아니라서, 그 앞의 판정을 decided 로 같이 둔다(회차 결과 열이 대신 쓴다).
// 업데이트 테스트의 '업데이트 전' 단계 결과는 기존 버전의 결과라 회차 비교에 쓰지 않는다.
function notVerdict(e) {
  return !!e && ((e.status === 'Blocked' && (e.blockKind === 'env' || e.blockKind === 'tool')) ||
    (e.status === 'Skipped' && !!e.skipKind && e.skipKind !== 'na'))
}
// 변화 분류에 쓸 지난 판정 — 환경·도구 Blocked 등 앱 판정이 아니면 그 앞의 판정(decided)을 쓴다
function verdictStatus(e) {
  if (!e) return undefined
  return notVerdict(e) && e.decided ? e.decided.status : e.status
}
function latestResults(runs, { appId, variantId, before = Infinity } = {}) {
  const sorted = (runs || [])
    .filter(r => r && r.app?.id === appId && (!variantId || r.app?.variant === variantId))
    .filter(r => new Date(r.startedAt).getTime() < before)
    .sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt))
  const latest = {}
  for (const run of sorted) {
    for (const it of run.items || []) {
      if (!it || it.phase === 'before' || (it.status === 'To do' && !it.hold)) continue
      const prior = latest[it.id]
      if (it.status === 'To do' && it.hold) {
        latest[it.id] = prior
          ? { ...prior, hold: true, holdRunId: run.id, holdReason: it.reason || '' }
          : { status: 'To do', reason: it.reason || '', runId: run.id, at: run.startedAt, jira: it.jira || '', hold: true, holdRunId: run.id, holdReason: it.reason || '' }
        continue
      }
      const e = { status: it.status, reason: it.reason || '', runId: run.id, at: run.startedAt, jira: it.jira || prior?.jira || '' }
      // 결과 종류 — 회차 시트 결과 열 복사가 환경·도구 Blocked 등을 시트에 적지 않으려고 본다 (qa-round.js)
      if (it.blockKind) e.blockKind = it.blockKind
      if (it.skipKind) e.skipKind = it.skipKind
      if (notVerdict(e) && prior) {
        const d = notVerdict(prior) || prior.status === 'To do' ? prior.decided : prior
        if (d) { const { decided: _d, hold: _h, holdRunId: _r, holdReason: _x, ...rest } = d; e.decided = rest }
      }
      latest[it.id] = e
    }
  }
  return latest
}

// 이번 실행 범위.
//   scope: 'default' — 지난 Fail·Blocked + 자동 시나리오 항목 전체 + 아직 안 돌린 항목 (Pass 인 수동·반자동 항목만 뺀다)
//          'failed'  — 지난 Fail·Blocked 만 (수정 확인만 빠르게)
//          'all'     — 전부
//          'custom'  — picked 에 든 것만
//          'changed' — 바뀐 기능 + 연관 + 필수 + 지난 실패 (changedPlan)
//          'graded'  — 기준표 등급 칸에 값(필수·회귀·전체)이 있는 항목만 (사용자가 고른 묶음만 시험할 때)
//   keepSmoke: true 면, 지난 Pass 인 사람 판정 항목이라도 등급 "필수" 는 포함 ('default' 에서만).
//              기준표에서 중요도 열을 지우고 등급으로 합쳤다 (2026-12-02)
//   appColumn: 기준표 적용 체크 열 이름(예: 'AOS 무료'). 주면 이 앱에 체크되지 않은 항목은 어느 범위에서도 뺀다
// 반환: 체크리스트 순서를 지킨 항목 배열
function selectItems({ items, scenarios, latest = {}, scope = 'default', picked = [], keepSmoke = false, variantId = null, appColumn = null, changedTags = [], related = true }) {
  const pickedSet = new Set(picked)
  const mine = (items || []).filter(it => appliesTo(it, appColumn) !== false)
  const plan = scope === 'changed' ? changedPlan({ items: mine, changedTags, related, latest }) : null
  // 사람 시간이 들지 않는 항목: 자동 시나리오가 있고, 기준표 실행 방식이 개입·사람 판정·수동이 아닌 것
  const isAuto = it => {
    const sc = scenarios?.get ? scenarios.get(it.id) : scenarios?.[it.id]
    if (!sc || (sc.mode || 'auto') !== 'auto') return false
    if (['intervene', 'judge', 'manual'].includes(execKind(it))) return false
    return !variantId || !sc.variants || sc.variants.includes(variantId)
  }
  return mine.filter(it => {
    const prev = latest[it.id]?.status
    switch (scope) {
      case 'all': return true
      case 'changed': return plan.has(it.id)
      case 'graded': return !!String(it.grade || '').trim()
      case 'custom': return pickedSet.has(it.id)
      case 'failed': return prev === 'Fail' || prev === 'Blocked'
      default: {
        if (!prev || prev === 'To do' || prev === 'Fail' || prev === 'Blocked') return true
        if (latest[it.id]?.hold) return true             // 확인 필요 — 지난 판정 위에 얹힌 표시
        if (prev === 'Skipped') return false            // iOS 전용·대상 아님 — 다시 돌려도 같다
        if (isAuto(it)) return true                  // 자동은 사람 시간이 안 드니 다시 돌린다 (회귀 확인)
        return !!keepSmoke && gradeKind(it) === 'smoke'
      }
    }
  })
}

// 요약 숫자. hold = To do 중 사람이 "확인 필요" 로 남긴 것
function summarize(items) {
  const s = { total: 0, Pass: 0, Fail: 0, Blocked: 0, Skipped: 0, 'To do': 0, hold: 0, fixed: 0, regression: 0, still: 0 }
  for (const it of items || []) {
    if (it.phase === 'before') continue
    s.total++
    if (s[it.status] !== undefined) s[it.status]++
    if (it.hold) s.hold++
    if (it.change && s[it.change] !== undefined) s[it.change]++
  }
  return s
}

// Blocked·Skipped·확인 필요를 종류(blockKind/skipKind)와 사유 머리말로 묶는다 — 결과표에서
// "환경 문제 12개는 기기 연결 끊김" 처럼 원인별로 보고, 도구(tool) 쪽은 시나리오 수정 대상으로 보낸다.
// 종류가 없는 예전 기록은 kind ''. 반환: [{ status, kind, label, prefix, count, ids }] — 많은 순.
const BLOCK_KIND_LABEL = { env: '환경', tool: '도구', app: '앱', pre: '사전 조건' }
const SKIP_KIND_LABEL = { na: '대상 아님', human: '사람이 건너뜀', step: '시나리오 건너뜀' }

// 사유의 머리말: 레인 표시("[역할 B 기기] Blocked — ")를 떼고 첫 ':' 앞까지 (없으면 앞 30자)
function reasonPrefix(reason) {
  let r = String(reason || '').split(' / ')[0].replace(/^\[역할 [A-Z] 기기\]\s*(?:\S+(?: do)?\s+—\s+)?/, '').trim()
  const i = r.indexOf(':')
  r = i > 0 ? r.slice(0, i) : r.slice(0, 30)
  return r.trim() || '(사유 없음)'
}

function blockedSummary(items) {
  const groups = new Map()
  for (const it of items || []) {
    if (!it || it.phase === 'before') continue
    let status = it.status
    let kind = ''
    let label = ''
    if (it.status === 'Blocked') { kind = it.blockKind || ''; label = BLOCK_KIND_LABEL[kind] || '종류 모름' }
    else if (it.status === 'Skipped') { kind = it.skipKind || ''; label = SKIP_KIND_LABEL[kind] || '종류 모름' }
    else if (it.status === 'To do' && it.hold) { status = 'hold'; kind = 'hold'; label = '확인 필요' }
    else continue
    const prefix = status === 'hold' ? '확인 필요' : reasonPrefix(it.reason)
    const key = `${status}|${kind}|${prefix}`
    const g = groups.get(key) || { status, kind, label, prefix, count: 0, ids: [] }
    g.count++
    g.ids.push(it.id)
    groups.set(key, g)
  }
  const order = { Blocked: 0, hold: 1, Skipped: 2 }
  return [...groups.values()].sort((a, b) => order[a.status] - order[b.status] || b.count - a.count || a.prefix.localeCompare(b.prefix, 'ko'))
}

// 시트에 붙여 넣기 좋은 CSV: ID, 결과, 버그 내용. 체크리스트 순서 그대로 전 항목을 쓴다 —
// 이번 회차에 안 돌린 항목은 지난 결과를 채워 시트 한 열을 통째로 붙일 수 있게 한다.
function toSheetCsv(checklistItems, runItems, latest = {}) {
  const byId = new Map()
  for (const it of runItems || []) if (it.phase !== 'before') byId.set(it.id, it)
  const q = v => {
    const s = String(v ?? '')
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const lines = ['ID,결과,버그 내용']
  for (const item of checklistItems || []) {
    const now = byId.get(item.id)
    const src = now && now.status !== 'To do' ? now : latest[item.id] ? { ...latest[item.id], carried: true } : now
    const status = src?.status || 'To do'
    const bug = status === 'Fail' || status === 'Blocked'
      ? [src.jira, src.reason].filter(Boolean).join(' ')
      : ''
    lines.push([item.id, status, bug].map(q).join(','))
  }
  return '﻿' + lines.join('\r\n') + '\r\n'    // 엑셀·시트가 UTF-8 로 읽게 BOM
}

module.exports = { STATUSES, classifyChange, latestResults, verdictStatus, selectItems, summarize, toSheetCsv, changedPlan, allTags, tagFailureSummary, blockedSummary, reasonPrefix, BLOCK_KIND_LABEL, SKIP_KIND_LABEL }

// ── 자가진단 ────────────────────────────────────────────────────
if (require.main === module) {
  const assert = require('assert')
  assert.strictEqual(verdictStatus({ status: 'Blocked', blockKind: 'env', decided: { status: 'Fail' } }), 'Fail', '환경 Blocked 는 앞 판정으로')
  assert.strictEqual(verdictStatus({ status: 'Blocked', blockKind: 'env' }), 'Blocked')
  assert.strictEqual(verdictStatus({ status: 'Pass', hold: true }), 'Pass')
  assert.strictEqual(verdictStatus(undefined), undefined)

  assert.strictEqual(classifyChange('Fail', 'Pass'), 'fixed')
  assert.strictEqual(classifyChange('Blocked', 'Pass'), 'fixed')
  assert.strictEqual(classifyChange('Pass', 'Fail'), 'regression')
  assert.strictEqual(classifyChange('Fail', 'Fail'), 'still')
  assert.strictEqual(classifyChange(undefined, 'Pass'), 'new')
  assert.strictEqual(classifyChange('Pass', 'Pass'), 'same')
  assert.strictEqual(classifyChange('Pass', 'To do'), '', '안 돌린 것은 비교하지 않는다')

  // 1차: 전부 / 2차: Fail 만 / 다른 타입·다른 앱 기록 섞임 / 2차의 업데이트 전 단계 결과
  const app = (variant = 'free') => ({ id: 'zerotalk', variant })
  const runs = [
    { id: 'r1', startedAt: '2026-11-11T01:00:00Z', app: app(), items: [
      { id: 'A1', status: 'Pass' }, { id: 'A2', status: 'Fail', reason: '문구 없음', jira: 'ZT-1' },
      { id: 'A3', status: 'Pass' }, { id: 'A4', status: 'Skipped' }, { id: 'A5', status: 'Blocked' },
    ] },
    { id: 'r2', startedAt: '2026-11-12T01:00:00Z', app: app(), items: [
      { id: 'A2', status: 'Pass' }, { id: 'A5', status: 'To do', reason: '중단됨' },
      { id: 'A1', status: 'Fail', phase: 'before' },
    ] },
    { id: 'rX', startedAt: '2026-11-13T01:00:00Z', app: app('admin'), items: [{ id: 'A1', status: 'Fail' }] },
    { id: 'rY', startedAt: '2026-11-13T01:00:00Z', app: { id: 'other', variant: 'free' }, items: [{ id: 'A1', status: 'Fail' }] },
  ]
  const latest = latestResults(runs, { appId: 'zerotalk', variantId: 'free' })
  assert.strictEqual(latest.A1.status, 'Pass', '업데이트 전 단계·다른 타입·다른 앱 결과는 쓰지 않는다')
  assert.strictEqual(latest.A2.status, 'Pass', '2차 결과가 최신')
  assert.strictEqual(latest.A2.runId, 'r2')
  assert.strictEqual(latest.A2.jira, 'ZT-1', '지난 Jira 연결은 이어 간다')
  assert.strictEqual(latest.A3.runId, 'r1', '2차에서 안 돌린 Pass 는 1차 결과 그대로')
  assert.strictEqual(latest.A5.status, 'Blocked', '중단(To do)은 덮어쓰지 않는다')
  assert.strictEqual(latestResults(runs, { appId: 'zerotalk', variantId: 'free', before: Date.parse('2026-11-12T00:00:00Z') }).A2.status, 'Fail', 'before 시각 이전만')

  // 실행 범위
  const items = [
    { id: 'A1', grade: '필수' }, { id: 'A2' }, { id: 'A3', grade: '필수' },
    { id: 'A4' }, { id: 'A5' }, { id: 'A6' }, { id: 'A7', grade: '회귀' },
  ]
  const scenarios = new Map([
    ['A1', { mode: 'manual' }], ['A2', { mode: 'auto' }], ['A3', { mode: 'auto' }],
    ['A7', { mode: 'auto', variants: ['admin'] }],
  ])
  const prev = { A1: { status: 'Pass' }, A2: { status: 'Fail' }, A3: { status: 'Pass' }, A4: { status: 'Skipped' }, A5: { status: 'Blocked' }, A7: { status: 'Pass' } }
  const ids = o => selectItems({ items, scenarios, latest: prev, variantId: 'free', ...o }).map(i => i.id)
  assert.deepStrictEqual(ids({}), ['A2', 'A3', 'A5', 'A6'], '기본: Fail·Blocked + 자동 + 처음 — Pass 수동(A1)·Skipped(A4)·이 타입 대상 아닌 자동(A7) 제외')
  assert.deepStrictEqual(ids({ keepSmoke: true }), ['A1', 'A2', 'A3', 'A5', 'A6'], '필수 등급인 사람 판정 항목(A1)은 포함')
  assert.deepStrictEqual(ids({ scope: 'graded' }), ['A1', 'A3', 'A7'], '등급 칸에 값이 있는 항목만 (지난 결과와 무관)')
  assert.deepStrictEqual(ids({ scope: 'failed' }), ['A2', 'A5'])
  assert.deepStrictEqual(ids({ scope: 'all' }).length, 7)
  assert.deepStrictEqual(ids({ scope: 'custom', picked: ['A6', 'A1'] }), ['A1', 'A6'], '체크리스트 순서 유지')
  assert.deepStrictEqual(selectItems({ items, scenarios, latest: {} }).length, 7, '첫 회차는 전부')

  // 기준표 적용 체크 · 실행 방식
  const tItems = [
    { id: 'T1', targets: ['AOS 무료'] }, { id: 'T2', targets: ['AOS 단체 관리자'] },
    { id: 'T3', targets: null }, { id: 'T4', targets: ['AOS 무료'], execMode: '개입' },
  ]
  const tSc = new Map([['T1', { mode: 'auto' }], ['T4', { mode: 'auto' }]])
  const tPrev = { T1: { status: 'Pass' }, T3: { status: 'Pass' }, T4: { status: 'Pass' } }
  const tIds = o => selectItems({ items: tItems, scenarios: tSc, latest: tPrev, appColumn: 'AOS 무료', ...o }).map(i => i.id)
  assert.deepStrictEqual(tIds({ scope: 'all' }), ['T1', 'T3', 'T4'], '이 앱에 체크 안 된 T2 는 전부 범위에서도 빠진다 (모르는 T3 는 둔다)')
  assert.deepStrictEqual(tIds({}), ['T1'], '기본: 지난 Pass 인 개입 항목(T4)은 자동 시나리오가 있어도 사람 시간이 드니 뺀다')
  assert.deepStrictEqual(tIds({ scope: 'custom', picked: ['T2', 'T3'] }), ['T3'])

  // 변경 기반 범위: A-1(AC. 공지사항)이 바뀌면 A(앱 실행) 전체 + 필수 + 지난 실패
  const cItems = [
    { id: 'AA1', major: 'A. 앱 실행', minor: 'AA. 권한' },
    { id: 'AC1', major: 'A. 앱 실행', minor: 'AC. 공지사항' },
    { id: 'BA1', major: 'B. 로그인', minor: 'BA. 무료', grade: '필수' },
    { id: 'CA1', major: 'C. 송수신', minor: 'CA. PTT' },
    { id: 'CB1', major: 'C. 송수신', minor: 'CB. 관리자', tags: ['PTT', '관리자'] },
    { id: 'DA1', major: 'D. 채널', minor: 'DA. 목록' },
    { id: 'XX1', major: 'X. 관리자', minor: 'XA. 관리자', targets: ['AOS 단체 관리자'] },
  ]
  const plan = changedPlan({ items: cItems, changedTags: ['AC. 공지사항'], latest: { DA1: { status: 'Fail' } } })
  assert.deepStrictEqual([...plan], [['AC1', 'changed'], ['AA1', 'related'], ['BA1', 'smoke'], ['DA1', 'failed']])
  assert.deepStrictEqual([...changedPlan({ items: cItems, changedTags: ['AC. 공지사항'], related: false })], [['AC1', 'changed'], ['BA1', 'smoke']], '연관 끄기')
  assert.deepStrictEqual([...changedPlan({ items: cItems, changedTags: ['PTT'] })].map(([id]) => id), ['CB1', 'BA1'], '명시 태그: 관리자 태그는 공유 항목이 없다')
  assert.strictEqual(changedPlan({ items: cItems, changedTags: [] }).size, 0, '태그를 안 고르면 비어 있다')
  const cIds = o => selectItems({ items: cItems, scenarios: new Map(), scope: 'changed', appColumn: 'AOS 무료', ...o }).map(i => i.id)
  assert.deepStrictEqual(cIds({ changedTags: ['XA. 관리자'] }), ['BA1'], '이 앱 대상 아닌 항목은 바뀐 태그여도 빠진다')
  assert.deepStrictEqual(cIds({ changedTags: ['AC. 공지사항'] }), ['AA1', 'AC1', 'BA1'], '체크리스트 순서')
  assert.ok(allTags(cItems).some(t => t.tag === 'A. 앱 실행' && t.count === 2))
  assert.ok(allTags(cItems).some(t => t.tag === 'PTT' && t.count === 1))

  // 기능별 실패 묶음
  const fs1 = tagFailureSummary([
    { id: 'AA1', status: 'Fail' }, { id: 'AC1', status: 'Fail' }, { id: 'BA1', status: 'Pass' },
    { id: 'CA1', status: 'Blocked' }, { id: 'DA1', status: 'Skipped' }, { id: 'AA1', status: 'Fail', phase: 'before' },
  ], cItems)
  assert.deepStrictEqual(fs1[0], { tag: 'A. 앱 실행', fail: 2, total: 2, ids: ['AA1', 'AC1'] }, '실패가 몰린 기능이 맨 위')
  assert.ok(!fs1.some(a => a.tag === 'B. 로그인'), '실패 없는 기능은 빼고')
  assert.ok(fs1.some(a => a.tag === 'CA. PTT' && a.fail === 1))

  // 요약
  const s = summarize([
    { id: 'A1', status: 'Pass', change: 'fixed' }, { id: 'A2', status: 'Fail', change: 'regression' },
    { id: 'A3', status: 'To do' }, { id: 'A1', status: 'Pass', phase: 'before' },
  ])
  assert.deepStrictEqual([s.total, s.Pass, s.Fail, s['To do'], s.fixed, s.regression], [3, 1, 1, 1, 1, 1])

  // 확인 필요(hold): To do 라 최근 결과로 치지 않는다 → 다음 기본 범위에 다시 든다
  {
    const hRuns = [
      { id: 'h1', startedAt: '2026-11-11T01:00:00Z', app: app(), items: [{ id: 'H1', status: 'Pass' }, { id: 'H2', status: 'Pass' }] },
      { id: 'h2', startedAt: '2026-11-12T01:00:00Z', app: app(), items: [{ id: 'H1', status: 'To do', hold: true, reason: '확인 필요: 소리 애매' }] },
    ]
    const hl = latestResults(hRuns, { appId: 'zerotalk', variantId: 'free' })
    assert.deepStrictEqual([hl.H1.status, hl.H1.hold, hl.H1.runId, hl.H1.holdRunId], ['Pass', true, 'h1', 'h2'], '확인 필요는 지난 판정 위에 표시만 얹는다')
    // 사람 판정 항목(시나리오 없음): 지난 Pass(H2)는 빠지고, 확인 필요(H1)는 다시 든다
    assert.deepStrictEqual(selectItems({ items: [{ id: 'H1' }, { id: 'H2' }], scenarios: new Map(), latest: hl }).map(i => i.id), ['H1'])
    assert.deepStrictEqual(selectItems({ items: [{ id: 'H1' }, { id: 'H2' }], scenarios: new Map(), latest: hl, scope: 'failed' }).map(i => i.id), [], '지난 Pass 라 지난 실패만 범위에는 들지 않는다')
    // 지난 판정이 없으면 To do + hold
    const only = latestResults([{ id: 'o1', startedAt: '2026-11-12T01:00:00Z', app: app(), items: [{ id: 'O1', status: 'To do', hold: true }] }], { appId: 'zerotalk', variantId: 'free' })
    assert.deepStrictEqual([only.O1.status, only.O1.hold], ['To do', true])
    // 리뷰 지적: Pass/Fail → 확인 필요 → Fail/Pass 가 regression/fixed·still 로 분류돼야 한다. 지난 실패 범위도 유지
    {
      const r3 = [
        { id: 'k1', startedAt: '2026-11-11T01:00:00Z', app: app(), items: [{ id: 'X', status: 'Pass' }, { id: 'Y', status: 'Fail', jira: 'J-1' }] },
        { id: 'k2', startedAt: '2026-11-12T01:00:00Z', app: app(), items: [{ id: 'X', status: 'To do', hold: true }, { id: 'Y', status: 'To do', hold: true }] },
      ]
      const l3 = latestResults(r3, { appId: 'zerotalk', variantId: 'free' })
      assert.strictEqual(classifyChange(l3.X.status, 'Fail'), 'regression')
      assert.strictEqual(classifyChange(l3.Y.status, 'Pass'), 'fixed')
      assert.strictEqual(classifyChange(l3.Y.status, 'Fail'), 'still')
      assert.strictEqual(l3.Y.jira, 'J-1')
      assert.deepStrictEqual(selectItems({ items: [{ id: 'X' }, { id: 'Y' }], scenarios: new Map(), latest: l3, scope: 'failed' }).map(i => i.id), ['Y'])
    }
    // 환경 Blocked 는 그 앞의 판정을 decided 로 같이 둔다
    {
      const r4 = [
        { id: 'e1', startedAt: '2026-11-11T01:00:00Z', app: app(), items: [{ id: 'E', status: 'Pass' }] },
        { id: 'e2', startedAt: '2026-11-12T01:00:00Z', app: app(), items: [{ id: 'E', status: 'Blocked', blockKind: 'env' }] },
        { id: 'e3', startedAt: '2026-11-13T01:00:00Z', app: app(), items: [{ id: 'E', status: 'Skipped', skipKind: 'human' }] },
      ]
      const l4 = latestResults(r4, { appId: 'zerotalk', variantId: 'free' })
      assert.deepStrictEqual([l4.E.status, l4.E.decided?.status, l4.E.decided?.runId], ['Skipped', 'Pass', 'e1'], '연달아 판정 아님이어도 마지막 판정을 이어 둔다')
    }
    // 다음 실행에서 판정하면 그 결과가 최근 결과
    hRuns.push({ id: 'h3', startedAt: '2026-11-13T01:00:00Z', app: app(), items: [{ id: 'H1', status: 'Pass' }] })
    assert.deepStrictEqual([latestResults(hRuns, { appId: 'zerotalk', variantId: 'free' }).H1.status, latestResults(hRuns, { appId: 'zerotalk', variantId: 'free' }).H1.hold], ['Pass', undefined])
    assert.strictEqual(summarize(hRuns[1].items).hold, 1)
    // 결과 종류도 최근 결과에 실린다 (회차 시트 결과 열이 환경 Blocked 를 적지 않게)
    hRuns.push({ id: 'h4', startedAt: '2026-11-14T01:00:00Z', app: app(), items: [{ id: 'H1', status: 'Blocked', blockKind: 'env' }, { id: 'H2', status: 'Skipped', skipKind: 'human' }] })
    const kl = latestResults(hRuns, { appId: 'zerotalk', variantId: 'free' })
    assert.deepStrictEqual([kl.H1.blockKind, kl.H2.skipKind, kl.H1.skipKind], ['env', 'human', undefined])
  }

  // Blocked·Skipped·확인 필요 묶음
  {
    const bs = blockedSummary([
      { id: 'B1', status: 'Blocked', blockKind: 'env', reason: '환경 문제(기기 연결 끊김): adb: device not found' },
      { id: 'B2', status: 'Blocked', blockKind: 'env', reason: '[역할 B 기기] Blocked — 환경 문제(기기 연결 끊김): x / [역할 A 기기] Pass' },
      { id: 'B3', status: 'Blocked', blockKind: 'pre', reason: '사전 조건 실패: [A] tap text="확인" — 요소 없음' },
      { id: 'B4', status: 'Blocked', reason: '기기 부족: 역할 B 에 기기가 배정되지 않았습니다' },
      { id: 'S1', status: 'Skipped', skipKind: 'na', reason: 'iOS 전용 항목' },
      { id: 'S2', status: 'Skipped', skipKind: 'human', reason: '사람이 건너뜀' },
      { id: 'T1', status: 'To do', hold: true, reason: '확인 필요: 애매' },
      { id: 'T2', status: 'To do', reason: '중단됨' },
      { id: 'P1', status: 'Pass' }, { id: 'F1', status: 'Fail', reason: 'x' },
      { id: 'B5', status: 'Blocked', blockKind: 'env', reason: '환경 문제(기기 연결 끊김): y', phase: 'before' },
    ])
    assert.deepStrictEqual(bs.map(g => [g.status, g.kind, g.prefix, g.count, g.ids.join(',')]), [
      ['Blocked', 'env', '환경 문제(기기 연결 끊김)', 2, 'B1,B2'],
      ['Blocked', '', '기기 부족', 1, 'B4'],
      ['Blocked', 'pre', '사전 조건 실패', 1, 'B3'],
      ['hold', 'hold', '확인 필요', 1, 'T1'],
      ['Skipped', 'human', '사람이 건너뜀', 1, 'S2'],
      ['Skipped', 'na', 'iOS 전용 항목', 1, 'S1'],
    ])
    assert.strictEqual(bs[1].label, '종류 모름', '예전 기록(종류 없음)')
    assert.strictEqual(bs[0].label, '환경')
    assert.deepStrictEqual(blockedSummary([]), [])
  }

  // CSV: 체크리스트 순서, 안 돌린 항목은 지난 결과, 따옴표 처리, BOM
  const csv = toSheetCsv(
    [{ id: 'A1' }, { id: 'A2' }, { id: 'A3' }, { id: 'A9' }],
    [{ id: 'A2', status: 'Fail', reason: '버튼이 "회색"으로, 안 눌림', jira: 'ZT-9' }, { id: 'A1', status: 'Pass' }],
    { A3: { status: 'Pass' } })
  assert.ok(csv.startsWith('﻿ID,결과,버그 내용\r\n'))
  assert.deepStrictEqual(csv.replace('﻿', '').trim().split('\r\n'), [
    'ID,결과,버그 내용', 'A1,Pass,', 'A2,Fail,"ZT-9 버튼이 ""회색""으로, 안 눌림"', 'A3,Pass,', 'A9,To do,',
  ])

  console.log('qa-results 자가진단 통과 — 변화 분류·최근 결과·실행 범위·요약·CSV')
}
