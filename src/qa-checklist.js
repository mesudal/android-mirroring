// QA 체크리스트 가져오기 — 구글 시트(예: "(무전기) 제로톡 클라이언트 QA" 의 v56 탭)를
// CSV 로 내려받은 파일을 항목 목록으로 바꾼다. 순수 로직 (`node src/qa-checklist.js` = 자가진단).
//
// 시트 모양은 사람이 꾸민 표라 고정돼 있지 않다고 보고 느슨하게 읽는다.
//   - 맨 위에 제목·설명 줄이 있을 수 있다 → ID 모양(ZRT_AAA_001)이 처음 나오는 줄 바로 위를 머리글로 본다
//   - 대분류·중분류는 병합 셀이라 첫 줄에만 값이 있다 → 빈칸이면 위의 값을 이어 쓴다
//   - 열 이름은 키워드로 맞춘다 (사전 조건 / 사전조건 / 전제 조건 …)
//   - ID 가 없는 줄(구분 제목 등)은 건너뛴다
// 기기별 결과 열(시트가 기기마다 결과 열을 둔다)은 읽지 않는다 — 결과는 앱이 회차별로 따로 기록한다.

const ID_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/

// 열 이름 키워드. 앞에 있는 키일수록 먼저 맞춘다 (title 의 '항목' 이 다른 열을 먹지 않게 마지막에 둔다).
const COLUMN_KEYWORDS = [
  ['id', [/^(tc\s*)?id$/i, /^no\.?$/i, /번호/, /^항목\s*id$/i]],
  ['major', [/대\s*분류/]],
  ['minor', [/중\s*분류/]],
  ['sub', [/소\s*분류/]],
  ['pre', [/사전\s*조건/, /전제\s*조건/, /precondition/i]],
  ['steps', [/절차/, /수행\s*방법/, /테스트\s*방법/, /^steps?$/i]],
  ['expected', [/기대\s*결과/, /예상\s*결과/, /expected/i]],
  ['platform', [/플랫폼/, /^os$/i, /platform/i]],
  ['priority', [/중요도/, /우선\s*순위/, /priority/i]],
  ['type', [/^타입$/, /유형/, /^type$/i]],
  ['note', [/비고/, /^note$/i]],
  ['execMode', [/실행\s*방식/]],
  ['humanTask', [/사람이\s*할\s*일/]],
  ['tags', [/기능\s*태그/, /^태그$/, /^tags?$/i]],
  ['grade', [/^등급$/, /^grade$/i]],
  ['apps', [/^적용\s*앱$/]],
  ['title', [/테스트\s*항목/, /확인\s*항목/, /시험\s*항목/, /테스트\s*내용/, /^항목$/, /^제목$/, /title/i, /항목/]],
]
const FILL_DOWN = ['major', 'minor', 'sub']

// 적용 체크 열 — "이 항목을 어느 앱에서 테스트하는가" (QA 기준표 I~N 열).
// 머리글이 "AOS 무료" / "iOS 단체 사용자" 처럼 플랫폼 + 타입이고 값이 체크박스(TRUE/FALSE)다.
// 열 이름이 곧 앱 식별자이고, qa-apps.js 타입의 sheetColumn 과 맞춘다.
const TARGET_HEADER_RE = /^(aos|ios)\s+\S/i
const CHECKED_RE = /^(true|1|o|y|yes|v|✓|✔|☑|체크)$/i
// 2026-12-09 부터 기준표는 이 6열 대신 "적용 앱" 한 칸(드롭다운 여러 항목 선택)이다.
// 구글 시트는 여러 항목을 "AOS 무료, iOS 무료" 처럼 쉼표로 이어 내보낸다. 두 형식 다 읽는다.
const normTarget = s => clean(s).replace(/\s+/g, ' ').replace(/^aos\b/i, 'AOS').replace(/^ios\b/i, 'iOS')

// 원본 탭 형식(플랫폼 한 칸 + 타입 한 칸) → 적용 대상 목록. 판단할 수 없으면 null (거르지 않는다).
//   플랫폼: 모든 OS / 공통 = AOS + iOS, 그 밖엔 적힌 것
//   타입: 공통 = 무료 + 단체 사용자, 관리자 = 단체 관리자만, 무료 / 단체(사용자)
function targetsFromLegacy(platform, type) {
  const p = clean(platform).toLowerCase()
  const t = clean(type)
  if (!p || !t) return null
  const plats = /모든|공통|all/.test(p) ? ['AOS', 'iOS']
    : [/aos|android/.test(p) && 'AOS', /ios/.test(p) && 'iOS'].filter(Boolean)
  let kinds
  if (/관리자/.test(t)) kinds = ['단체 관리자']
  else if (/공통/.test(t)) kinds = ['무료', '단체 사용자']
  else kinds = [/무료/.test(t) && '무료', /단체|사용자/.test(t) && '단체 사용자'].filter(Boolean)
  if (!plats.length || !kinds.length) return null
  return plats.flatMap(pl => kinds.map(k => `${pl} ${k}`))
}

// "적용 앱" 칸 → 적용 대상 목록. 앱 이름 모양(AOS …/iOS …)이 아닌 조각은 버린다.
function targetsFromCell(text) {
  const out = []
  for (const part of clean(text).split(/[,;\n]+/)) {
    const t = normTarget(part)
    if (TARGET_HEADER_RE.test(t) && !out.includes(t)) out.push(t)
  }
  return out
}

// 항목이 이 앱(적용 체크 열 이름)에 해당하는지. true / false, 판단할 정보가 없으면 null.
function appliesTo(item, column) {
  if (!column || !Array.isArray(item?.targets)) return null
  return item.targets.includes(normTarget(column))
}

// RFC 4180 CSV. 따옴표 안의 줄바꿈·쉼표·"" 를 처리하고 맨 앞 BOM 을 뗀다.
function parseCsv(text) {
  const s = String(text || '').replace(/^﻿/, '')
  const rows = []
  let row = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++ } else quoted = false
      } else cell += c
      continue
    }
    if (c === '"' && cell === '') quoted = true
    else if (c === ',') { row.push(cell); cell = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++
      row.push(cell); rows.push(row); row = []; cell = ''
    } else cell += c
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row) }
  return rows
}

const clean = v => String(v ?? '').replace(/\r\n/g, '\n').trim()

// 머리글 한 줄 → { 필드: 열 번호 }. 한 열은 한 필드에만 쓴다.
function mapColumns(header) {
  const map = {}
  const used = new Set()
  for (const [field, patterns] of COLUMN_KEYWORDS) {
    for (const re of patterns) {
      const idx = header.findIndex((h, i) => !used.has(i) && re.test(clean(h).replace(/\s+/g, ' ')))
      if (idx >= 0) { map[field] = idx; used.add(idx); break }
    }
  }
  return map
}

// CSV 문자열 → { ok, items, columns, warnings } / { ok:false, message }
function parseChecklist(csvText, { name = '' } = {}) {
  const rows = parseCsv(csvText).filter(r => r.some(c => clean(c)))
  if (!rows.length) return { ok: false, message: '빈 파일입니다' }

  // ID 열: ID 모양 값이 가장 많은 열
  const width = Math.max(...rows.map(r => r.length))
  let idCol = -1
  let best = 0
  for (let c = 0; c < width; c++) {
    const n = rows.filter(r => ID_RE.test(clean(r[c]))).length
    if (n > best) { best = n; idCol = c }
  }
  if (idCol < 0) return { ok: false, message: '항목 ID(예: ZRT_AAA_001)가 있는 열을 찾지 못했습니다. 시트를 CSV 로 내려받았는지 확인해 주세요' }
  const firstIdRow = rows.findIndex(r => ID_RE.test(clean(r[idCol])))
  const header = firstIdRow > 0 ? rows[firstIdRow - 1] : []
  const columns = mapColumns(header)
  columns.id = idCol
  const usedCols = new Set(Object.values(columns))
  const targetCols = header
    .map((h, i) => ({ i, name: normTarget(h) }))
    .filter(c => !usedCols.has(c.i) && TARGET_HEADER_RE.test(c.name))
  if (targetCols.length) columns.targets = targetCols.map(c => c.i)

  const warnings = []
  if (columns.title === undefined) warnings.push('테스트 항목(제목) 열을 찾지 못했습니다')
  if (columns.expected === undefined) warnings.push('기대 결과 열을 찾지 못했습니다')

  const items = []
  const seen = new Set()
  const carry = {}
  for (let r = firstIdRow; r < rows.length; r++) {
    const row = rows[r]
    const get = f => (columns[f] === undefined ? '' : clean(row[columns[f]]))
    for (const f of FILL_DOWN) {
      const v = get(f)
      if (v) carry[f] = v
    }
    const id = get('id')
    if (!ID_RE.test(id)) continue
    if (seen.has(id)) { warnings.push(`ID 가 중복됩니다: ${id} (${r + 1}번째 줄, 처음 것만 씁니다)`); continue }
    seen.add(id)
    const priorityText = get('priority')
    const priorityNum = Number((/\d+/.exec(priorityText) || [])[0])
    const targets = targetCols.length
      ? targetCols.filter(c => CHECKED_RE.test(clean(row[c.i]))).map(c => c.name)
      : columns.apps !== undefined
        ? targetsFromCell(get('apps'))
        : targetsFromLegacy(get('platform'), get('type'))
    items.push({
      id,
      order: items.length,
      major: get('major') || carry.major || '',
      minor: get('minor') || carry.minor || '',
      sub: get('sub') || carry.sub || '',
      title: get('title'),
      pre: get('pre'),
      steps: get('steps'),
      expected: get('expected'),
      platform: get('platform'),
      priority: Number.isFinite(priorityNum) ? priorityNum : null,
      priorityText,
      type: get('type'),
      note: get('note'),
      targets,                       // ['AOS 무료', 'iOS 단체 사용자', …] 또는 null(알 수 없음)
      execMode: get('execMode'),     // 자동 / 조작필요 / 조작만 자동 / 수동 / 해당 없음 (AOS)
      humanTask: get('humanTask'),
      tags: splitTags(get('tags')),  // 기능 태그 (비어 있으면 itemTags() 가 대분류·중분류를 쓴다)
      grade: get('grade'),           // 필수 / 필요시 (옛 낱말 회귀 / 전체)
    })
  }
  if (!items.length) return { ok: false, message: '가져올 항목이 없습니다' }
  return { ok: true, name, items, columns, warnings }
}

// 플랫폼 열 값으로 iOS 전용 항목인지 — 지금 자동화는 Android 만 한다
function isIosOnly(item) {
  if (Array.isArray(item?.targets) && item.targets.length) return item.targets.every(t => /^ios\b/i.test(t))
  const p = String(item?.platform || '').toLowerCase()
  if (!p) return false
  return /ios/.test(p) && !/aos|android|공통|all/.test(p)
}

// 기능 태그 칸: 쉼표·줄바꿈·가운뎃점으로 나눈다
function splitTags(text) {
  return [...new Set(clean(text).split(/[,\n·;]+/).map(s => s.trim()).filter(Boolean))]
}

// 항목의 기능 태그. 기능 태그 칸이 비어 있으면 대분류·중분류를 태그로 쓴다
// (같은 중분류 = 바뀐 기능, 같은 대분류 = 영향받을 수 있는 기능).
function itemTags(item) {
  if (Array.isArray(item?.tags) && item.tags.length) return item.tags
  return [item?.major, item?.minor].map(clean).filter(Boolean)
}

// 등급 칸 → 'smoke'(필수: 업데이트마다 늘 돈다) | 'regression'(필요시: 관련 기능이 바뀌었을 때) | 'full' | ''
// 시트 낱말은 필수 / 필요시 (2026-12-09 에 "회귀" → "필요시" 로 바꿨다). 옛 시트·CSV 를 위해 옛 낱말도 읽는다.
function gradeKind(item) {
  const g = clean(item?.grade).toLowerCase()
  if (!g) return ''
  if (/필수|smoke|핵심/.test(g)) return 'smoke'
  if (/필요\s*시|회귀|regression/.test(g)) return 'regression'
  if (/전체|full/.test(g)) return 'full'
  return ''
}

// 실행 방식 열 값 → 'auto' | 'intervene' | 'judge' | 'manual' | 'na' | '' (비어 있거나 모름)
// 시트 낱말: 자동 / 조작필요(옛 "개입") / 조작만 자동(옛 "사람 판정") / 수동 / 해당 없음
function execKind(item) {
  const m = clean(item?.execMode).replace(/\s+/g, '')
  if (!m) return ''
  if (/해당없음/.test(m)) return 'na'
  if (/조작만자동|사람판정/.test(m)) return 'judge'
  if (/조작필요|개입/.test(m)) return 'intervene'
  if (/수동/.test(m)) return 'manual'
  if (/자동/.test(m)) return 'auto'
  return ''
}

module.exports = { ID_RE, parseCsv, mapColumns, parseChecklist, isIosOnly, targetsFromLegacy, targetsFromCell, appliesTo, execKind, splitTags, itemTags, gradeKind }

// ── 자가진단 ────────────────────────────────────────────────────
if (require.main === module) {
  const assert = require('assert')

  // CSV: 따옴표 안 줄바꿈·쉼표·"" , CRLF, BOM
  assert.deepStrictEqual(parseCsv('﻿a,b\r\n"x,1","줄1\n줄2"\r\n"say ""hi""",\n'),
    [['a', 'b'], ['x,1', '줄1\n줄2'], ['say "hi"', '']])
  assert.deepStrictEqual(parseCsv('a,b'), [['a', 'b']], '끝 줄바꿈 없음')
  assert.deepStrictEqual(parseCsv(''), [])

  // 시트 모양: 제목 줄 + 머리글 + 병합 셀(빈칸) + 구분 줄 + 기기별 결과 열
  const CSV = [
    '(무전기) 제로톡 클라이언트 QA,,,,,,,,,',
    'v56,,,,,,,,,',
    '대분류,중분류,ID,플랫폼,타입,중요도,테스트 항목,사전 조건,테스트 절차,기대 결과,S9 결과,S20 결과',
    'A. 권한,AA. 권한,ZRT_AAA_001,AOS,공통,5,최초 실행 권한,"앱 최초 설치 상태","1. 앱 실행\n2. 동의하기",권한 안내가 보인다,Pass,',
    ',,ZRT_AAA_002,AOS,공통,4,오디오 권한 거부,,앱 실행 후 거부,"안내 문구, 재요청",,',
    '"[참고] 이 구간은 무료용만",,,,,,,,,',
    ',AB. 업데이트,ZRT_ABA_001,iOS,공통,3,업데이트 안내,,,,',
    'B. 로그인,BA. 무료용,ZRT_BAA_001,AOS/iOS,무료용,높음 5,이메일 로그인,,,,',
    ',,ZRT_AAA_001,AOS,,,중복 ID,,,,',
  ].join('\n')
  const r = parseChecklist(CSV, { name: 'v56' })
  assert.ok(r.ok, r.message)
  assert.deepStrictEqual(r.items.map(i => i.id), ['ZRT_AAA_001', 'ZRT_AAA_002', 'ZRT_ABA_001', 'ZRT_BAA_001'])
  assert.strictEqual(r.columns.id, 2)
  assert.strictEqual(r.columns.title, 6, '"테스트 항목" 열')
  assert.strictEqual(r.columns.steps, 8, '"테스트 절차" 열')
  const [a1, a2, ab, ba] = r.items
  assert.strictEqual(a1.steps, '1. 앱 실행\n2. 동의하기', '셀 안 줄바꿈 유지')
  assert.strictEqual(a1.priority, 5)
  assert.strictEqual(a2.major, 'A. 권한', '병합 셀은 위 값을 이어 쓴다')
  assert.strictEqual(a2.minor, 'AA. 권한')
  assert.strictEqual(a2.expected, '안내 문구, 재요청')
  assert.strictEqual(ab.minor, 'AB. 업데이트', '새 중분류')
  assert.strictEqual(ba.major, 'B. 로그인')
  assert.strictEqual(ba.priority, 5, '"높음 5" 에서 숫자만')
  assert.ok(r.warnings.some(w => w.includes('중복')), '중복 ID 경고')
  assert.deepStrictEqual(r.items.map(i => i.order), [0, 1, 2, 3], '시트 순서 유지')

  // iOS 전용 판별
  assert.strictEqual(isIosOnly(ab), true)
  assert.strictEqual(isIosOnly(ba), false, 'AOS/iOS 는 공통')
  assert.strictEqual(isIosOnly(a1), false)
  assert.strictEqual(isIosOnly({ platform: '' }), false)

  // 원본 탭 형식: 플랫폼·타입 한 칸 → 적용 대상
  assert.deepStrictEqual(a1.targets, ['AOS 무료', 'AOS 단체 사용자'], 'AOS + 공통')
  assert.deepStrictEqual(ba.targets, ['AOS 무료', 'iOS 무료'], 'AOS/iOS + 무료용')
  assert.deepStrictEqual(targetsFromLegacy('모든 OS', '단체용(관리자)'), ['AOS 단체 관리자', 'iOS 단체 관리자'])
  assert.deepStrictEqual(targetsFromLegacy('iOS', '단체용(사용자)'), ['iOS 단체 사용자'])
  assert.strictEqual(targetsFromLegacy('AOS', ''), null, '타입이 비면 모른다')
  assert.strictEqual(appliesTo(a1, 'AOS 단체 사용자'), true)
  assert.strictEqual(appliesTo(a1, 'AOS 단체 관리자'), false)
  assert.strictEqual(appliesTo({ targets: null }, 'AOS 무료'), null, '모르면 거르지 않는다')
  assert.strictEqual(appliesTo(a1, ''), null, '앱 열이 없으면 거르지 않는다')

  // QA 기준표 형식: 적용 체크 6열(체크박스) + 실행 방식 · 사람이 할 일
  const MASTER = [
    'ID,대분류,중분류,테스트 항목,사전 조건,테스트 절차,기대 결과,중요도,AOS 무료,AOS 단체 사용자,AOS 단체 관리자,iOS 무료,iOS 단체 사용자,iOS 단체 관리자,적용 메모,실행 방식 (AOS),사람이 할 일,기기 수,조작 단계 (AI용)',
    'ZRT_AAA_001,A. 앱 실행,AA. 권한,전화번호 수집 동의,앱 최초 설치,1. 앱 첫 실행,동의 화면,5,TRUE,TRUE,FALSE,FALSE,FALSE,FALSE,iOS 는 수집 안 함,자동,,1,[A] 앱 실행',
    'ZRT_ABA_002,A. 앱 실행,AB. 업데이트,필수 업데이트,,1. 앱 실행,업데이트 화면,,TRUE,TRUE,FALSE,TRUE,TRUE,FALSE,,개입,담당자에게 서버 최소 버전 설정 요청,1,[A] 앱 실행',
    'ZRT_FAA_002,F. 기타,FA. 관리자,긴급알림 확인,,,,,FALSE,FALSE,TRUE,FALSE,FALSE,TRUE,,사람 판정,,1,',
    'ZRT_IDA_002,I. 기타,ID. iOS,iOS 전용,,,,,FALSE,FALSE,FALSE,TRUE,TRUE,FALSE,,해당 없음,,0,',
  ].join('\n')
  const m = parseChecklist(MASTER)
  assert.ok(m.ok, m.message)
  assert.strictEqual(m.columns.steps, 5, '"조작 단계" 가 아니라 "테스트 절차" 를 절차로 읽는다')
  assert.strictEqual(m.columns.targets.length, 6, '적용 체크 6열')
  const [m1, m2, m3, m4] = m.items
  assert.deepStrictEqual(m1.targets, ['AOS 무료', 'AOS 단체 사용자'])
  assert.deepStrictEqual(m3.targets, ['AOS 단체 관리자', 'iOS 단체 관리자'])
  assert.strictEqual(m1.execMode, '자동')
  assert.strictEqual(m2.humanTask, '담당자에게 서버 최소 버전 설정 요청')
  assert.deepStrictEqual(m.items.map(execKind), ['auto', 'intervene', 'judge', 'na'])
  assert.strictEqual(appliesTo(m2, 'aos  단체 사용자'), true, '열 이름 대소문자·공백은 느슨하게')
  assert.strictEqual(appliesTo(m3, 'AOS 무료'), false)
  assert.strictEqual(isIosOnly(m4), true, '적용 체크가 iOS 만이면 iOS 전용')
  assert.strictEqual(isIosOnly(m3), false)
  assert.strictEqual(m1.priority, 5)

  // 지금 기준표 형식: 적용 앱 한 칸(여러 항목, 쉼표) + 결과 칸 + 적용 메모
  const ONE = [
    'ID,대분류,중분류,테스트 항목,사전 조건,테스트 절차,기대 결과,등급,적용 앱,결과 (담당자1),결과 (담당자2),버그 내용 / 메모,적용 메모,실행 방식 (AOS),사람이 할 일,기능 태그',
    'ZRT_AAA_001,A. 앱 실행,AA. 권한,전화번호 수집 동의,앱 최초 설치,1. 앱 첫 실행,동의 화면,필수,"AOS 무료, AOS 단체 사용자",To do,To do,,iOS 는 수집 안 함,자동,,',
    'ZRT_FAA_002,F. 기타,FA. 관리자,긴급알림 확인,,,,필요시,"aos  단체 관리자,iOS 단체 관리자, 메모",Pass,,,,조작만 자동,,',
    'ZRT_IDA_002,I. 기타,ID. iOS,iOS 전용,,,,필요시,iOS 무료,,,,,해당 없음,,',
    'ZRT_ZZZ_001,Z. 기타,ZZ. 빈칸,적용 앱 빈칸,,,,필요시,,,,,,자동,,',
  ].join('\n')
  const o = parseChecklist(ONE)
  assert.ok(o.ok, o.message)
  assert.strictEqual(o.columns.apps, 8, '"적용 앱" 열')
  assert.strictEqual(o.columns.targets, undefined, '결과·메모 열을 적용 체크로 읽지 않는다')
  assert.strictEqual(o.columns.title, 3, '"적용 앱" 이 제목 열을 먹지 않는다')
  const [o1, o2, o3, o4] = o.items
  assert.deepStrictEqual(o1.targets, ['AOS 무료', 'AOS 단체 사용자'])
  assert.deepStrictEqual(o2.targets, ['AOS 단체 관리자', 'iOS 단체 관리자'], '공백·대소문자 느슨하게, 앱 이름 아닌 조각은 버림')
  assert.deepStrictEqual(o4.targets, [], '빈칸은 어느 앱도 아님 (체크가 하나도 없는 것과 같다)')
  assert.strictEqual(appliesTo(o1, 'AOS 단체 사용자'), true)
  assert.strictEqual(appliesTo(o1, 'AOS 단체 관리자'), false)
  assert.strictEqual(isIosOnly(o3), true)
  assert.strictEqual(gradeKind(o1), 'smoke')
  assert.strictEqual(gradeKind(o2), 'regression')
  assert.deepStrictEqual(o.items.map(execKind), ['auto', 'judge', 'na', 'auto'])
  assert.deepStrictEqual(targetsFromCell('AOS 무료;\niOS 무료, AOS 무료'), ['AOS 무료', 'iOS 무료'], '세미콜론·줄바꿈, 중복 제거')

  // 기능 태그 · 등급
  const TAGGED = parseChecklist([
    'ID,대분류,중분류,테스트 항목,기대 결과,기능 태그,등급',
    'ZRT_ACA_001,A. 앱 실행,AC. 공지사항,공지 팝업,보인다,"공지사항, 앱 실행 · 팝업",필수',
    'ZRT_AAA_001,A. 앱 실행,AA. 권한,권한,보인다,,회귀',
  ].join('\n'))
  assert.ok(TAGGED.ok, TAGGED.message)
  const [t1, t2] = TAGGED.items
  assert.deepStrictEqual(t1.tags, ['공지사항', '앱 실행', '팝업'])
  assert.deepStrictEqual(itemTags(t1), ['공지사항', '앱 실행', '팝업'])
  assert.deepStrictEqual(itemTags(t2), ['A. 앱 실행', 'AA. 권한'], '태그가 비면 대분류·중분류')
  assert.deepStrictEqual([gradeKind(t1), gradeKind(t2), gradeKind({ grade: '' })], ['smoke', 'regression', ''])
  assert.strictEqual(gradeKind({ grade: '필요시' }), 'regression', '새 낱말 "필요시"')
  assert.strictEqual(gradeKind({ grade: '필요 시' }), 'regression')
  assert.deepStrictEqual(['조작필요', '조작 필요', '조작만 자동', '자동'].map(execMode => execKind({ execMode })),
    ['intervene', 'intervene', 'judge', 'auto'], '새 실행 방식 낱말 ("조작만 자동" 이 "자동" 으로 읽히지 않게)')
  assert.deepStrictEqual(splitTags('a, b\nb ; c'), ['a', 'b', 'c'], '중복 제거')

  // 머리글이 없어도 ID 열만으로 읽는다 (경고)
  const bare = parseChecklist('ZRT_X_001,제목\nZRT_X_002,제목2')
  assert.ok(bare.ok && bare.items.length === 2)
  assert.ok(bare.warnings.length >= 1)

  // 실패
  assert.strictEqual(parseChecklist('').ok, false)
  assert.ok(/ID/.test(parseChecklist('a,b\nc,d').message))

  console.log('qa-checklist 자가진단 통과 — CSV·머리글·병합 셀·중복·iOS·적용 체크·실행 방식')
}
