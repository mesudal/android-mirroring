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

// 시트 결과 칸 낱말 (드롭다운: To do / Pass / Fail / Blocked / Skip)
const SHEET_WORD = { Pass: 'Pass', Fail: 'Fail', Blocked: 'Blocked', Skipped: 'Skip' }

// text: 회차 시트 탭을 CSV 로 내려받은 내용
// 반환: { ok, rows: [{ row, id, result, memo }], header: { id, result, memo }, warnings, firstRow, lastRow }
//   row 는 시트 줄 번호(1부터). ID 가 아닌 줄(머리글·빈 줄·구분 줄)도 줄 번호를 세어 붙여넣을 칸이 어긋나지 않게 한다.
function parseRound(text, { resultCol = 'O', memoCol = 'P' } = {}) {
  const rc = colIndex(resultCol)
  const mc = memoCol ? colIndex(memoCol) : -1
  if (rc < 0) return { ok: false, message: `결과 열 "${resultCol}" 을(를) 알 수 없습니다 (예: O)` }
  if (memoCol && mc < 0) return { ok: false, message: `메모 열 "${memoCol}" 을(를) 알 수 없습니다 (예: P)` }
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
    rows.push({ row: i + 1, id, result: clean(r[rc]), memo: mc >= 0 ? String(r[mc] ?? '').trim() : '' })
  })
  if (!rows.length) return { ok: false, message: '항목 줄이 없습니다' }
  return {
    ok: true, rows, warnings, original,
    header: { id: clean(headerRow?.[ic]) || 'ID', result: clean(headerRow?.[rc]), memo: mc >= 0 ? clean(headerRow?.[mc]) : '' },
    resultCol: String(resultCol).toUpperCase(), memoCol: memoCol ? String(memoCol).toUpperCase() : '',
    firstRow: rows[0].row, lastRow: rows[rows.length - 1].row,
  }
}

// 이번에 돌릴 항목 (결과 칸이 Skip 인 줄은 뺀다)
function roundTargets(round) { return (round?.rows || []).filter(r => !isSkip(r.result)).map(r => r.id) }

// 결과 열에 붙여넣을 글. 첫 항목 줄(firstRow)부터 마지막 항목 줄까지 한 줄에 한 칸.
//   latest: { [id]: { status } } — 이번 회차 실행 결과(항목별 최근)
//   Skip 이던 칸과 이번에 결과가 없는 칸(안 돌림·중단·To do)은 원래 값을 그대로 둔다 — 붙여넣어도 바뀌지 않게.
//   ID 가 아닌 줄(구분 줄)·중복 ID 줄도 원래 값.
function roundColumn(round, latest = {}) {
  const byRow = new Map((round?.rows || []).map(r => [r.row, r]))
  const lines = []
  let changed = 0
  for (let n = round.firstRow; n <= round.lastRow; n++) {
    const r = byRow.get(n)
    if (!r) { lines.push(round.original?.[n] ?? ''); continue }
    const word = !isSkip(r.result) && SHEET_WORD[latest[r.id]?.status]
    if (word && word !== r.result) changed++
    lines.push(word || r.result)
  }
  return { text: lines.join('\n'), changed, startCell: `${round.resultCol}${round.firstRow}` }
}

module.exports = { colIndex, isSkip, parseRound, roundTargets, roundColumn }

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
  console.log('qa-round 자가진단 통과 — 열 문자·Skip 제외·줄 순서 결과 열')
}
