// 회차 시트 — 이번 회차에 사람이 실제로 결과를 적는 탭(예: 원본 QA 파일의 "관리기능" 탭)을 CSV 로 읽는다.
//
// 기준(절차·기대 결과·시나리오)은 그대로 "QA 기준표" 체크리스트를 쓰고, 회차 시트에서는 세 가지만 가져온다.
//   · 이번에 돌릴 항목: ID 열에 있는 항목 중 결과 열이 Skip 이 아닌 것
//   · 참고 메모: 메모 열(버그 내용·시나리오 메모) — 사람 판정 창과 Jira 초안에 보여 준다
//   · 결과를 적을 자리: 시트의 줄 순서 그대로 결과 열 한 칸씩 — 결과 열 첫 칸(2행)에 통째로 붙여넣는다
// 회차 시트는 줄 순서가 ID 순이 아니고 결과 열이 사람 이름이라, 열은 머리글이 아니라 열 문자(O, P)로 고른다.
'use strict'

const { parseCsv, ID_RE } = require('./qa-checklist')

const clean = v => String(v ?? '').replace(/\s+/g, ' ').trim()

// 'O' → 14, 'AA' → 26. 잘못된 값이면 -1
function colIndex(letter) {
  const s = String(letter || '').trim().toUpperCase()
  if (!/^[A-Z]{1,2}$/.test(s)) return -1
  return [...s].reduce((n, c) => n * 26 + (c.charCodeAt(0) - 64), 0) - 1
}

const isSkip = v => /^skip/i.test(clean(v))
const isEmptyOrTodo = v => { const s = clean(v); return !s || /^to\s*do$/i.test(s) }

// 시트 결과 칸 낱말 (드롭다운: To do / Pass / Fail / Blocked / Skip)
const SHEET_WORD = { Pass: 'Pass', Fail: 'Fail', Blocked: 'Blocked', Skipped: 'Skip' }

// 메모 열의 Jira 이슈 키 (예: ABC-123). 같은 키는 한 번만
const ISSUE_KEY_RE = /\b[A-Z][A-Z0-9]+-\d+\b/g
function memoIssueKeys(memo) { return [...new Set(String(memo || '').match(ISSUE_KEY_RE) || [])] }

// 등급 칸 거르기: gradeValue 가 비면 "값이 있는 칸", 아니면 쉼표로 나눈 낱말 중 하나와 같은 칸(대소문자 무관)
function gradeMatches(cell, gradeValue) {
  const v = clean(cell)
  const want = String(gradeValue || '').split(',').map(clean).filter(Boolean)
  if (!want.length) return !!v
  return want.some(w => w.toLowerCase() === v.toLowerCase())
}

// 시트가 Blocked 를 어떤 글자로 쓰는지 — 원래 칸 값에서 Block / Blocked 를 찾아 그 철자를 쓴다. 없으면 'Blocked'
function blockWord(round) {
  const vals = [...Object.values(round?.original || {}), ...(round?.rows || []).map(r => r.result)]
  return vals.map(clean).find(v => /^block(ed)?$/i.test(v)) || 'Blocked'
}

// text: 회차 시트 탭을 CSV 로 내려받은 내용
// 반환: { ok, rows: [{ row, id, result, memo, memoKeys, grade? }], header: { id, result, memo }, warnings, firstRow, lastRow, targets }
//   row 는 시트 줄 번호(1부터). ID 가 아닌 줄(머리글·빈 줄·구분 줄)도 줄 번호를 세어 붙여넣을 칸이 어긋나지 않게 한다.
//   gradeCol: 등급 열 문자(선택). 주면 gradeValue(비면 "값 있음")에 맞지 않는 줄은 이번 범위에서 뺀다
//     — CSV 는 시트 필터로 숨긴 줄도 담기 때문에, 시트에서 필터로 고른 묶음은 이 열로 다시 걸러야 한다.
//   onlyEmpty: true 면 결과 칸이 비었거나 To do 인 줄만 이번 범위로 (다른 사람이 이미 적은 줄은 건드리지 않게)
function parseRound(text, { resultCol = 'O', memoCol = 'P', gradeCol = '', gradeValue = '', onlyEmpty = false } = {}) {
  const rc = colIndex(resultCol)
  const mc = memoCol ? colIndex(memoCol) : -1
  const gc = gradeCol ? colIndex(gradeCol) : -1
  if (rc < 0) return { ok: false, message: `결과 열 "${resultCol}" 을(를) 알 수 없습니다 (예: O)` }
  if (memoCol && mc < 0) return { ok: false, message: `메모 열 "${memoCol}" 을(를) 알 수 없습니다 (예: P)` }
  if (gradeCol && gc < 0) return { ok: false, message: `등급 열 "${gradeCol}" 을(를) 알 수 없습니다 (예: J)` }
  const grid = parseCsv(String(text || ''))
  // ID 열 = ID 모양 값이 가장 많은 열
  const counts = []
  for (const r of grid) r.forEach((v, i) => { if (ID_RE.test(clean(v))) counts[i] = (counts[i] || 0) + 1 })
  let ic = -1
  counts.forEach((n, i) => { if (n && (ic < 0 || n > counts[ic])) ic = i })
  if (ic < 0) return { ok: false, message: 'ID 열을 찾지 못했습니다 (ZRT_AAA_001 같은 ID 가 있는 탭인지 확인해 주세요)' }
  const rows = []
  const warnings = []
  const seen = new Set()
  let headerRow = null
  const original = {}   // 줄 번호 → 결과 칸 원래 값 (ID 가 아닌 줄·중복 줄까지 — 붙여넣어도 지워지지 않게)
  grid.forEach((r, i) => {
    original[i + 1] = clean(r[rc])
    const id = clean(r[ic])
    if (!ID_RE.test(id)) { if (!rows.length && !headerRow && clean(r[ic])) headerRow = r; return }
    if (seen.has(id)) { warnings.push(`${i + 1}행 ${id}: 중복 ID — 첫 줄만 씁니다`); return }
    seen.add(id)
    const memo = mc >= 0 ? String(r[mc] ?? '').trim() : ''
    const row = { row: i + 1, id, result: clean(r[rc]), memo, memoKeys: memoIssueKeys(memo) }
    if (gc >= 0) row.grade = clean(r[gc])
    rows.push(row)
  })
  if (!rows.length) return { ok: false, message: '항목 줄이 없습니다' }
  const out = {
    ok: true, rows, warnings, original,
    header: { id: clean(headerRow?.[ic]) || 'ID', result: clean(headerRow?.[rc]), memo: mc >= 0 ? clean(headerRow?.[mc]) : '', grade: gc >= 0 ? clean(headerRow?.[gc]) : '' },
    resultCol: String(resultCol).toUpperCase(), memoCol: memoCol ? String(memoCol).toUpperCase() : '',
    gradeCol: gradeCol ? String(gradeCol).toUpperCase() : '', gradeValue: clean(gradeValue), onlyEmpty: !!onlyEmpty,
    firstRow: rows[0].row, lastRow: rows[rows.length - 1].row,
  }
  out.targets = roundTargets(out)
  return out
}

// 이번에 돌릴 항목: 결과 칸이 Skip 인 줄은 뺀다. 가져올 때 고른 등급 거르기·빈 칸만 옵션도 여기서 (round 에 저장된 값)
function roundTargets(round) {
  return (round?.rows || []).filter(r => {
    if (isSkip(r.result)) return false
    if (round.gradeCol && !gradeMatches(r.grade, round.gradeValue)) return false
    if (round.onlyEmpty && !isEmptyOrTodo(r.result)) return false
    return true
  }).map(r => r.id)
}

// 시트에 적지 않을 결과 — 앱 결과가 아니라 실행 환경·도구 문제이거나 사람이 아직 확정하지 않은 것.
//   Blocked(환경·도구), Skipped(대상 아님 외 — 사람이 건너뜀·시나리오 건너뜀), 확인 필요(hold).
//   종류가 없는 예전 기록은 그대로 적는다.
function keepOriginal(res) {
  if (!res) return true
  if (res.hold && res.status === 'To do') return true   // 지난 판정 없이 확인 필요만 — 판정이 있으면 hold 는 표시일 뿐
  if (res.status === 'Blocked' && (res.blockKind === 'env' || res.blockKind === 'tool')) return true
  if (res.status === 'Skipped' && res.skipKind && res.skipKind !== 'na') return true
  return false
}

// 결과 열에 붙여넣을 글. 첫 항목 줄(firstRow)부터 마지막 항목 줄까지 한 줄에 한 칸.
//   latest: { [id]: { status, blockKind?, skipKind?, hold? } } — 이번 회차 실행 결과(항목별 최근)
//   Skip 이던 칸과 이번에 결과가 없는 칸(안 돌림·중단·To do)은 원래 값을 그대로 둔다 — 붙여넣어도 바뀌지 않게.
//   환경·도구 Blocked, 대상 아님이 아닌 Skipped, 확인 필요도 원래 값 (keepOriginal).
//   그 결과가 시트에 적지 않을 것이면 그 앞의 판정(latest.decided — 같은 회차 안의 앞선 실행)을 대신 쓴다.
//   가져올 때 등급 거르기·빈 칸만을 골랐으면 이번 범위 밖 줄(다른 사람이 이미 적은 줄 등)도 원래 값.
//   ID 가 아닌 줄(구분 줄)·중복 ID 줄도 원래 값. Blocked 는 시트가 쓰는 철자(Block / Blocked)로.
function roundColumn(round, latest = {}) {
  const byRow = new Map((round?.rows || []).map(r => [r.row, r]))
  const words = { ...SHEET_WORD, Blocked: blockWord(round) }
  const inScope = (round.gradeCol || round.onlyEmpty) ? new Set(roundTargets(round)) : null
  const lines = []
  let changed = 0
  let kept = 0
  for (let n = round.firstRow; n <= round.lastRow; n++) {
    const r = byRow.get(n)
    if (!r) { lines.push(round.original?.[n] ?? ''); continue }
    let res = latest[r.id]
    if (res && keepOriginal(res) && res.decided && !keepOriginal(res.decided)) res = res.decided
    const outOfScope = !!res && !!inScope && !inScope.has(r.id)
    const skipRes = !!res && (outOfScope || keepOriginal(res))
    if (skipRes && !isSkip(r.result)) kept++   // 결과는 있지만 시트에 적지 않은 칸 수
    const word = !isSkip(r.result) && !skipRes && words[res?.status]
    if (word && word !== r.result) changed++
    lines.push(word || r.result)
  }
  const last = round.rows?.[round.rows.length - 1]
  return {
    text: lines.join('\n'), changed, kept,
    startCell: `${round.resultCol}${round.firstRow}`, endCell: `${round.resultCol}${round.lastRow}`,
    lastId: last?.id || '', blockWord: words.Blocked,
  }
}

module.exports = { colIndex, isSkip, parseRound, roundTargets, roundColumn, memoIssueKeys, blockWord, gradeMatches }

// ── 자가진단 ────────────────────────────────────────────────────
if (require.main === module) {
  const assert = require('assert')
  assert.strictEqual(colIndex('A'), 0)
  assert.strictEqual(colIndex('o'), 14)
  assert.strictEqual(colIndex('P'), 15)
  assert.strictEqual(colIndex('AA'), 26)
  assert.strictEqual(colIndex('1'), -1)
  assert.strictEqual(colIndex(''), -1)

  // 관리기능 탭 모양: 결과 열이 사람 이름, 줄 순서가 ID 순이 아님, 중간에 구분 줄
  const cols = (id, o, p) => [id, 'AOS', '공통', 'A', 'AA', '항목', '', '', '', '', 'Skip', '', '', '', o, p]
  const csv = [
    ['ID', '플랫폼', '타입', '대분류', '중분류', '테스트 항목', '사전 조건', '테스트 절차', '기대 결과', '등급', '영민팀장님', '지안님', '수연님', '민혁', 'AI', '버그 내용 / 시나리오'],
    cols('ZRT_LBA_001', '', '1. 아이디 로그인이 기본이어야 함'),
    cols('ZRT_AAA_002', 'Skip', ''),
    ['', '', '', '— 구분 줄 —'],
    cols('ZRT_BBA_001', 'To do', '"쉼표, 따옴표" 메모'),
    cols('ZRT_BBA_001', 'Pass', '중복'),
    cols('ZRT_CAA_001', 'skip', ''),
  ].map(r => r.map(v => /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v).join(',')).join('\r\n')

  const r = parseRound(csv)
  assert.ok(r.ok, r.message)
  assert.deepStrictEqual(r.rows.map(x => [x.row, x.id, x.result]), [[2, 'ZRT_LBA_001', ''], [3, 'ZRT_AAA_002', 'Skip'], [5, 'ZRT_BBA_001', 'To do'], [7, 'ZRT_CAA_001', 'skip']])
  assert.strictEqual(r.rows[2].memo, '"쉼표, 따옴표" 메모')
  assert.strictEqual(r.header.result, 'AI')
  assert.strictEqual(r.header.memo, '버그 내용 / 시나리오')
  assert.strictEqual(r.warnings.length, 1, '중복 ID 경고')
  assert.deepStrictEqual(roundTargets(r), ['ZRT_LBA_001', 'ZRT_BBA_001'], 'Skip(대소문자 무관) 줄은 범위에서 뺀다')

  const col = roundColumn(r, {
    ZRT_LBA_001: { status: 'Fail' },
    ZRT_AAA_002: { status: 'Pass' },     // 시트가 Skip 이면 결과가 있어도 그대로 Skip
    ZRT_BBA_001: { status: 'Skipped' },  // 앱 낱말 Skipped → 시트 낱말 Skip
  })
  assert.strictEqual(col.startCell, 'O2')
  assert.deepStrictEqual(col.text.split('\n'), ['Fail', 'Skip', '', 'Skip', 'Pass', 'skip'], '줄 순서 유지, 구분 줄·중복 줄은 원래 값')
  assert.strictEqual(col.changed, 2)
  assert.deepStrictEqual(roundColumn(r, {}).text.split('\n'), ['', 'Skip', '', 'To do', 'Pass', 'skip'], '결과가 없으면 원래 값')

  assert.strictEqual(parseRound(csv, { resultCol: '?' }).ok, false)
  assert.strictEqual(parseRound('a,b\n1,2').ok, false)
  assert.deepStrictEqual(r.targets, ['ZRT_LBA_001', 'ZRT_BBA_001'], '가져올 때 범위도 같이 저장')
  assert.strictEqual(col.endCell, 'O7')
  assert.strictEqual(col.lastId, 'ZRT_CAA_001', '마지막 항목 줄의 ID')

  // ① 환경·도구 Blocked, 대상 아님 외 Skipped, 확인 필요는 원래 값 — 종류 없는 예전 기록은 그대로 적는다
  const kinds = roundColumn(r, {
    ZRT_LBA_001: { status: 'Blocked', blockKind: 'env' },
    ZRT_BBA_001: { status: 'Skipped', skipKind: 'human' },
  })
  assert.deepStrictEqual(kinds.text.split('\n'), ['', 'Skip', '', 'To do', 'Pass', 'skip'])
  assert.strictEqual(kinds.changed, 0)
  assert.strictEqual(kinds.kept, 2)
  assert.strictEqual(roundColumn(r, { ZRT_LBA_001: { status: 'Blocked', blockKind: 'tool' } }).text.split('\n')[0], '')
  assert.strictEqual(roundColumn(r, { ZRT_LBA_001: { status: 'To do', hold: true } }).text.split('\n')[0], '', '확인 필요는 적지 않음')
  assert.strictEqual(roundColumn(r, { ZRT_LBA_001: { status: 'Blocked', blockKind: 'app' } }).text.split('\n')[0], 'Blocked', '앱 Blocked 는 적는다')
  assert.strictEqual(roundColumn(r, { ZRT_LBA_001: { status: 'Blocked', blockKind: 'pre' } }).text.split('\n')[0], 'Blocked')
  assert.strictEqual(roundColumn(r, { ZRT_LBA_001: { status: 'Blocked' } }).text.split('\n')[0], 'Blocked', '종류 없는 예전 기록')
  assert.strictEqual(roundColumn(r, { ZRT_BBA_001: { status: 'Skipped', skipKind: 'na' } }).text.split('\n')[3], 'Skip', '대상 아님은 적는다')
  assert.strictEqual(roundColumn(r, { ZRT_BBA_001: { status: 'Skipped' } }).text.split('\n')[3], 'Skip', '종류 없는 Skipped')

  // ② 시트가 Block 으로 쓰면 그 철자로
  assert.strictEqual(blockWord(r), 'Blocked', '없으면 기본 Blocked')
  const csvBlock = csv.replace('ZRT_BBA_001,AOS,공통,A,AA,항목,,,,,Skip,,,,Pass', 'ZRT_BBA_001,AOS,공통,A,AA,항목,,,,,Skip,,,,block')
  const rb = parseRound(csvBlock)
  assert.strictEqual(blockWord(rb), 'block', '중복 줄의 원래 값에서도 찾는다 (대소문자 그대로)')
  assert.strictEqual(roundColumn(rb, { ZRT_LBA_001: { status: 'Blocked', blockKind: 'app' } }).text.split('\n')[0], 'block')
  assert.strictEqual(blockWord({ original: { 3: 'Blocked' }, rows: [{ result: 'BLOCK' }] }), 'Blocked', '처음 찾은 값')
  assert.strictEqual(blockWord({ original: {}, rows: [{ result: 'Blocker' }] }), 'Blocked', 'Blocker 는 아님')

  // ③ 등급 거르기 (J 열 = 10번째 칸: 첫 항목만 "필수", 셋째는 "회귀")
  const csvGrade = csv.replace('ZRT_LBA_001,AOS,공통,A,AA,항목,,,,', 'ZRT_LBA_001,AOS,공통,A,AA,항목,,,,필수')
    .replace('ZRT_BBA_001,AOS,공통,A,AA,항목,,,,,Skip,,,,To do', 'ZRT_BBA_001,AOS,공통,A,AA,항목,,,,회귀,Skip,,,,To do')
  const g1 = parseRound(csvGrade, { gradeCol: 'J' })
  assert.ok(g1.ok, g1.message)
  assert.strictEqual(g1.header.grade, '등급')
  assert.deepStrictEqual(g1.targets, ['ZRT_LBA_001', 'ZRT_BBA_001'], '값 있는 줄만')
  assert.deepStrictEqual(parseRound(csvGrade, { gradeCol: 'J', gradeValue: '필수' }).targets, ['ZRT_LBA_001'])
  assert.deepStrictEqual(parseRound(csvGrade, { gradeCol: 'J', gradeValue: '필수, 회귀' }).targets, ['ZRT_LBA_001', 'ZRT_BBA_001'], '쉼표로 여러 값')
  assert.deepStrictEqual(parseRound(csv, { gradeCol: 'J' }).targets, [], '등급 칸이 모두 비면 범위 없음')
  assert.strictEqual(parseRound(csv, { gradeCol: '1' }).ok, false)
  assert.ok(gradeMatches('필수', '') && !gradeMatches('', '') && gradeMatches('Smoke', 'smoke'))

  // ④ 빈 칸·To do 만
  const csvDone = csv.replace('ZRT_LBA_001,AOS,공통,A,AA,항목,,,,,Skip,,,,,', 'ZRT_LBA_001,AOS,공통,A,AA,항목,,,,,Skip,,,,Pass,')
  assert.deepStrictEqual(parseRound(csvDone, { onlyEmpty: true }).targets, ['ZRT_BBA_001'], 'Pass 가 적힌 줄은 뺀다')
  assert.deepStrictEqual(parseRound(csv, { onlyEmpty: true }).targets, ['ZRT_LBA_001', 'ZRT_BBA_001'], '빈 칸·To do 는 남긴다')
  assert.deepStrictEqual(roundTargets({ rows: [{ id: 'X', result: 'Fail' }] }), ['X'], '옵션 없는 예전 회차 파일')
  // 빈 칸만으로 가져왔으면 범위 밖 줄(이미 Pass 가 적힌 줄)은 다른 범위로 돌려 결과가 생겨도 원래 값
  {
    const rd = parseRound(csvDone, { onlyEmpty: true })
    const c = roundColumn(rd, { ZRT_LBA_001: { status: 'Fail' }, ZRT_BBA_001: { status: 'Pass' } })
    assert.deepStrictEqual(c.text.split('\n'), ['Pass', 'Skip', '', 'Pass', 'Pass', 'skip'], '범위 밖 줄은 덮지 않는다')
    assert.deepStrictEqual([c.changed, c.kept], [1, 1])
    // 등급 거르기 밖 줄도 원래 값
    const rg = parseRound(csvGrade, { gradeCol: 'J', gradeValue: '필수' })
    assert.deepStrictEqual(roundColumn(rg, { ZRT_LBA_001: { status: 'Pass' }, ZRT_BBA_001: { status: 'Fail' } }).text.split('\n').slice(0, 4), ['Pass', 'Skip', '', 'To do'])
  }
  // 환경 Blocked·확인 필요가 마지막이면 그 앞의 판정(decided / hold 아래 판정)을 적는다
  assert.strictEqual(roundColumn(r, { ZRT_LBA_001: { status: 'Blocked', blockKind: 'env', decided: { status: 'Pass' } } }).text.split('\n')[0], 'Pass')
  assert.strictEqual(roundColumn(r, { ZRT_LBA_001: { status: 'Fail', hold: true } }).text.split('\n')[0], 'Fail', '확인 필요 아래 판정')
  assert.strictEqual(roundColumn(r, { ZRT_LBA_001: { status: 'Blocked', blockKind: 'env', decided: { status: 'Skipped', skipKind: 'human' } } }).text.split('\n')[0], '', '앞 판정도 적지 않을 것이면 원래 값')

  // ⑥ 메모의 이슈 키
  assert.deepStrictEqual(memoIssueKeys('ABC-12 재현, abc-3 아님, XY2-7 / ABC-12'), ['ABC-12', 'XY2-7'])
  assert.deepStrictEqual(memoIssueKeys(''), [])
  const rk = parseRound(csv.replace('1. 아이디 로그인이 기본이어야 함', 'QA-101 참고'))
  assert.deepStrictEqual(rk.rows[0].memoKeys, ['QA-101'])
  assert.deepStrictEqual(rk.rows[1].memoKeys, [])
  console.log('qa-round 자가진단 통과 — 열 문자·Skip 제외·줄 순서 결과 열·결과 종류 거름·Block 철자·등급·빈 칸만·이슈 키')
}
