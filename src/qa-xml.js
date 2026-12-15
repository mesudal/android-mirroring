// QA 자동화 — uiautomator 화면 구조(XML) 파싱과 셀렉터 매칭.
// 순수 로직이라 Electron 없이 단독 실행된다 (`node src/qa-xml.js` = 자가진단).
//
// npm 의존성을 늘리지 않으려고 XML 파서를 쓰지 않는다. uiautomator 덤프는
// `<node 속성="값" ... >` 형태가 규칙적이고 속성값 안의 < > & " 는 전부 엔티티로
// 이스케이프돼 나오므로 정규식으로 충분하다.
//
// Flutter 화면 주의 (제로톡 net.zerotalk.free 에서 실측, 2026-11-11):
//   - 글자가 `text` 가 아니라 `content-desc` 에 들어온다.
//   - `resource-id` 는 비어 있다 (앱이 Semantics identifier 를 달지 않는 한).
//   - 여러 줄 문구는 한 노드의 content-desc 에 줄바꿈(&#10;)으로 이어져 온다.
// 그래서 text 계열 셀렉터는 text 와 content-desc 를 **둘 다** 본다.

// 안드로이드 원문은 오타("hierchary")다. 철자가 고쳐져도 잡히게 느슨하게 맞춘다.
const DUMP_TAIL_RE = /UI hier\w+ dumped to:.*$/s
const NODE_RE = /<node\b([^>]*?)\/?>/g
const ATTR_RE = /([\w:-]+)="([^"]*)"/g
const BOUNDS_RE = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/

const SELECTOR_KEYS = [
  'text', 'textContains', 'textMatches', 'desc', 'descContains', 'id', 'class',
  'enabled', 'checked', 'clickable', 'index', 'xy', 'at', 'anyWindow',
]

// at 이 허용하는 범위. 0~1 은 찾은 요소 안, 그 밖은 요소 바깥이다(요소 크기 배수).
// 이름 있는 글자 옆의 이름 없는 버튼(플로팅 마이크 등)을 누를 때 쓴다.
const AT_MIN = -10
const AT_MAX = 10

// 눌러서는 안 되는 버튼 글자 — 실제 문자·알림이 나가거나 계정이 풀린다. 이런 단계는 시나리오에서 prompt 로 사람에게 맡긴다.
// 시나리오 검증(qa-scenario.js)·드라이버 탭 직전 확인(qa-driver.js)·에이전트 도구(docs/qa-tools/qa-phone.js)가 같이 쓴다.
// "1:1 문의 내역"(목록 보기)은 누를 수 있다 — 등록 화면으로 가는 [문의 등록] 은 따로 막힌다.
// 호출음(설정 줄)은 소리 설정이라 막지 않는다
const FORBIDDEN_LABEL = /긴급\s*알림|전체\s*무전|호출(?!음)|관리자\s*1:1|1:1\s*문의(?!\s*내역)|문의\s*등록|인증\s*번호|인증번호\s*(전송|발송|받기)|로그아웃|회원\s*탈퇴/
// 버튼 글자는 짧다. 이보다 긴 줄(설명 문구·안내 문장)은 버튼으로 보지 않는다 — Flutter 는 여러 줄 문구가 한 노드에 온다.
const FORBIDDEN_LINE_MAX = 20

// 노드 글자가 금지 버튼인지. 줄마다 보고, 짧은 줄만 본다.
function isForbiddenLabel(label) {
  return String(label || '').split('\n').some(line => {
    const t = line.trim()
    return !!t && t.length <= FORBIDDEN_LINE_MAX && FORBIDDEN_LABEL.test(t)
  })
}

// 누르기 직전 확인용: 노드가 금지 버튼인지. 입력란·스위치·체크박스는 버튼이 아니라 막지 않는다 —
// "인증번호*" 입력란처럼 금지 낱말이 입력란 이름으로 붙어도 그 칸을 눌러 값을 넣을 수 있어야 한다.
const NOT_BUTTON_CLASS = /(^|\.)(EditText|Switch|CheckBox|SeekBar|RadioButton)$/
function isForbiddenNode(node) {
  if (!node) return false
  if (NOT_BUTTON_CLASS.test(String(node.cls || ''))) return false
  return isForbiddenLabel(node.label)
}

// 셀렉터의 글자 조건이 금지 버튼을 가리키면 그 글자, 아니면 ''. (시나리오 검증용 — 적힌 글자 그대로 본다)
function forbiddenSelectorText(sel) {
  if (!sel || typeof sel !== 'object') return ''
  for (const k of ['text', 'textContains', 'textMatches', 'desc', 'descContains']) {
    if (typeof sel[k] !== 'string') continue
    // 정규식은 공백 표기(\s? \s* \s+)를 띄어쓰기로 바꿔 글자로 본다
    const v = k === 'textMatches' ? sel[k].replace(/\\s[*+?]?/g, ' ') : sel[k]
    if (FORBIDDEN_LABEL.test(v)) return sel[k]
  }
  return ''
}

// (x, y) 를 덮는 글자 있는 보이는 노드 중 문서상 마지막(가장 안쪽). 없으면 null.
// at 으로 요소 바깥을 누를 때 실제로 눌리는 것이 무엇인지 확인하는 데 쓴다.
function hitTest(nodes, x, y) {
  let hit = null
  for (const n of nodes || []) {
    if (!n.visible || !n.label || !n.bounds) continue
    const b = n.bounds
    if (x >= b.x1 && x <= b.x2 && y >= b.y1 && y <= b.y2) hit = n
  }
  return hit
}

// 증거로 남기는 화면 구조에서 계정 값·비밀번호 칸을 가린다.
// text / content-desc 값이 secrets 중 하나와 같거나(앞뒤 공백 무시) •●* 로만 된 값이면 '(가림)' 으로 바꾼다.
// secrets: 문자열 배열(배정된 계정의 아이디·비밀번호 등). 2자 미만 값은 흔한 글자와 겹쳐 쓰지 않는다.
const MASK_TEXT = '(가림)'
function maskSecretsInXml(xml, secrets = []) {
  const set = new Set((secrets || []).map(v => (v === undefined || v === null ? '' : String(v).trim())).filter(v => v.length >= 2))
  return String(xml || '').replace(/(\s(?:text|content-desc)=)"([^"]*)"/g, (m, head, raw) => {
    const v = decodeEntities(raw).trim()
    if (!v) return m
    if (/^[•●*]+$/.test(v) || set.has(v)) return `${head}"${MASK_TEXT}"`
    return m
  })
}

// 덤프 표준 출력에서 XML 만 남긴다. XML 이 아니면 '' (오류 문구만 온 경우)
function stripDumpTail(raw) {
  const s = String(raw || '')
  const start = s.indexOf('<?xml')
  const from = start >= 0 ? start : s.indexOf('<hierarchy')
  if (from < 0) return ''
  return s.slice(from).replace(DUMP_TAIL_RE, '').trim()
}

function decodeEntities(s) {
  if (!s.includes('&')) return s
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, e) => {
    if (e === 'amp') return '&'
    if (e === 'lt') return '<'
    if (e === 'gt') return '>'
    if (e === 'quot') return '"'
    if (e === 'apos') return "'"
    const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m
  })
}

function parseBounds(s) {
  const m = BOUNDS_RE.exec(s || '')
  if (!m) return null
  const [x1, y1, x2, y2] = m.slice(1).map(Number)
  return { x1, y1, x2, y2 }
}

// bounds 의 중심. 탭 좌표로 쓴다.
function centerOf(b) {
  return { x: Math.floor((b.x1 + b.x2) / 2), y: Math.floor((b.y1 + b.y2) / 2) }
}

// XML → 노드 배열 (문서 순서). 깨졌거나 비어 있으면 [].
// 각 노드: { text, desc, label, id, cls, pkg, bounds, cx, cy, visible, enabled, checked, clickable }
//   label   = text || desc  (Flutter 는 desc 쪽에 글자가 온다)
//   visible = 넓이가 있는가. [0,0][0,0] 같은 노드는 누를 수 없으므로 매칭에서 뺀다.
function parseXml(xml) {
  const src = stripDumpTail(xml)
  if (!src) return []
  const nodes = []
  NODE_RE.lastIndex = 0
  let m
  while ((m = NODE_RE.exec(src))) {
    const a = {}
    ATTR_RE.lastIndex = 0
    let am
    while ((am = ATTR_RE.exec(m[1]))) a[am[1]] = decodeEntities(am[2])
    const bounds = parseBounds(a.bounds)
    if (!bounds) continue   // bounds 없는 노드는 쓸 데가 없다
    const c = centerOf(bounds)
    const text = a.text || ''
    const desc = a['content-desc'] || ''
    nodes.push({
      text, desc,
      label: text || desc,
      id: a['resource-id'] || '',
      cls: a.class || '',
      pkg: a.package || '',
      bounds, cx: c.x, cy: c.y,
      visible: bounds.x2 > bounds.x1 && bounds.y2 > bounds.y1,
      enabled: a.enabled !== 'false',
      checked: a.checked === 'true',
      clickable: a.clickable === 'true',
    })
  }
  return nodes
}

// 화면 크기 — 최상위 노드의 bounds. 상태바·내비게이션바를 뺀 앱 창 크기일 수 있으므로
// 정확한 물리 해상도가 필요하면 드라이버의 `wm size` 를 쓴다.
function screenOf(nodes) {
  const b = nodes[0]?.bounds
  return b ? { width: b.x2, height: b.y2 } : null
}

// 셀렉터 검증. 문제 없으면 null, 있으면 사유 문자열.
function selectorError(sel) {
  if (!sel || typeof sel !== 'object' || Array.isArray(sel)) return '셀렉터가 객체가 아닙니다'
  const keys = Object.keys(sel)
  if (!keys.length) return '셀렉터가 비어 있습니다'
  const unknown = keys.filter(k => !SELECTOR_KEYS.includes(k))
  if (unknown.length) return `모르는 셀렉터 키: ${unknown.join(', ')}`
  if (sel.xy !== undefined) {
    const ok = Array.isArray(sel.xy) && sel.xy.length === 2 &&
      sel.xy.every(v => typeof v === 'number' && v >= 0 && v <= 1)
    if (!ok) return 'xy 는 [0~1, 0~1] 비율 좌표여야 합니다'
    if (keys.length > 1) return 'xy 는 다른 조건과 함께 쓸 수 없습니다'
  }
  if (sel.textMatches !== undefined) {
    try { new RegExp(sel.textMatches) } catch (e) { return `textMatches 정규식 오류: ${e.message}` }
  }
  if (sel.index !== undefined && !Number.isInteger(sel.index)) {
    return 'index 는 정수여야 합니다 (0 = 첫 번째, -1 = 마지막)'
  }
  if (keys.length === 1 && keys[0] === 'index') return 'index 만으로는 찾을 수 없습니다'
  if (sel.at !== undefined) {
    const ok = Array.isArray(sel.at) && sel.at.length === 2 &&
      sel.at.every(v => typeof v === 'number' && Number.isFinite(v) && v >= AT_MIN && v <= AT_MAX)
    if (!ok) return `at 은 찾은 요소 기준 [가로, 세로] 비율이어야 합니다 (0~1 은 요소 안, ${AT_MIN}~${AT_MAX} 까지 바깥)`
    if (sel.xy !== undefined) return 'at 은 xy 와 함께 쓸 수 없습니다'
    if (keys.every(k => k === 'at' || k === 'index')) return 'at 은 요소를 찾는 조건과 함께 써야 합니다'
  }
  if (sel.anyWindow !== undefined) {
    if (typeof sel.anyWindow !== 'boolean') return 'anyWindow 는 true/false 여야 합니다'
    if (sel.xy !== undefined) return 'anyWindow 는 xy 와 함께 쓸 수 없습니다'
    if (keys.every(k => ['anyWindow', 'at', 'index'].includes(k))) return 'anyWindow 는 요소를 찾는 조건과 함께 써야 합니다'
  }
  return null
}

// 글자 비교는 앞뒤 공백을 무시한다. Flutter 가 문구 끝에 줄바꿈을 붙여 주는 일이 있다.
const norm = s => String(s).trim()

function matches(node, sel, re) {
  if (sel.text !== undefined) {
    const want = norm(sel.text)
    if (norm(node.text) !== want && norm(node.desc) !== want) return false
  }
  if (sel.textContains !== undefined) {
    if (!node.text.includes(sel.textContains) && !node.desc.includes(sel.textContains)) return false
  }
  if (re && !re.test(node.text) && !re.test(node.desc)) return false
  if (sel.desc !== undefined && norm(node.desc) !== norm(sel.desc)) return false
  if (sel.descContains !== undefined && !node.desc.includes(sel.descContains)) return false
  if (sel.id !== undefined) {
    // "btn_ptt" 는 "com.app:id/btn_ptt" 와 맞는다. 전체 문자열을 줘도 된다.
    if (node.id !== sel.id && !node.id.endsWith('/' + sel.id)) return false
  }
  if (sel.class !== undefined) {
    // "Button" 은 "android.widget.Button" 과 맞는다
    if (node.cls !== sel.class && !node.cls.endsWith('.' + sel.class)) return false
  }
  if (sel.enabled !== undefined && node.enabled !== sel.enabled) return false
  if (sel.checked !== undefined && node.checked !== sel.checked) return false
  if (sel.clickable !== undefined && node.clickable !== sel.clickable) return false
  return true
}

// 조건에 맞는 보이는 노드 전부 (문서 순서). index 는 여기서 적용하지 않는다.
// xy 셀렉터나 잘못된 셀렉터는 [].
function findAll(nodes, sel) {
  if (selectorError(sel) || sel.xy !== undefined) return []
  const re = sel.textMatches !== undefined ? new RegExp(sel.textMatches) : null
  return nodes.filter(n => n.visible && matches(n, sel, re))
}

// 한 개만. index 가 있으면 n번째(0부터), 음수면 뒤에서(-1 = 마지막), 없으면 첫 번째. 없으면 null.
// 같은 글자가 여럿일 때 팝업 쪽 버튼은 보통 덤프의 마지막이다.
function find(nodes, sel) {
  const list = findAll(nodes, sel)
  const i = sel?.index || 0
  return list[i < 0 ? list.length + i : i] || null
}

// 셀렉터 → 탭 좌표. xy 는 화면 비율로, 나머지는 찾은 노드의 중심으로 계산한다.
// screen 은 { width, height }. 못 구하면 null.
function resolvePoint(nodes, sel, screen) {
  if (selectorError(sel)) return null
  if (sel.xy !== undefined) {
    const sc = screen || screenOf(nodes)
    if (!sc) return null
    return { x: Math.round(sc.width * sel.xy[0]), y: Math.round(sc.height * sel.xy[1]) }
  }
  const n = find(nodes, sel)
  return n ? { ...pointOf(n, sel), node: n } : null
}

// 찾은 노드에서 누를 곳. 기본은 중심, sel.at = [가로, 세로] 비율이면 노드 기준 그 위치.
// Flutter 체크박스처럼 한 노드 안에서 왼쪽(체크)과 글자(약관 링크)가 다른 동작을 할 때 쓴다.
// 0~1 밖이면 노드 바깥 — 예: [0.5, -1.4] 는 노드 위쪽으로 높이 1.4배 떨어진 곳.
function pointOf(node, sel) {
  if (!sel || !Array.isArray(sel.at) || !node.bounds) return { x: node.cx, y: node.cy }
  const b = node.bounds
  return { x: Math.round(b.x1 + (b.x2 - b.x1) * sel.at[0]), y: Math.round(b.y1 + (b.y2 - b.y1) * sel.at[1]) }
}

// 사람이 읽는 셀렉터 표기 — 로그·실패 사유에 쓴다
function describeSelector(sel) {
  if (!sel || typeof sel !== 'object') return String(sel)
  return Object.entries(sel).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ')
}

module.exports = {
  SELECTOR_KEYS, FORBIDDEN_LABEL, MASK_TEXT,
  isForbiddenLabel, isForbiddenNode, forbiddenSelectorText, hitTest, maskSecretsInXml,
  stripDumpTail, decodeEntities, parseBounds, centerOf,
  parseXml, screenOf, selectorError, findAll, find, resolvePoint, pointOf, describeSelector,
}

// ── 자가진단 ────────────────────────────────────────────────────
if (require.main === module) {
  const assert = require('assert')

  // 실기기(SM-G986N, Android 13)에서 뜬 Flutter 화면 덤프를 줄인 것 + 네이티브 노드 몇 개
  const HEAD = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>`
  const node = (attrs, inner) => {
    const base = { index: '0', text: '', 'resource-id': '', class: 'android.view.View',
      package: 'net.zerotalk.free', 'content-desc': '', checkable: 'false', checked: 'false',
      clickable: 'false', enabled: 'true', bounds: '[0,0][1080,2201]', ...attrs }
    const s = Object.entries(base).map(([k, v]) => `${k}="${v}"`).join(' ')
    return inner === undefined ? `<node ${s} />` : `<node ${s}>${inner}</node>`
  }
  const SAMPLE = HEAD + `<hierarchy rotation="0">` + node({ class: 'android.widget.FrameLayout' },
    node({ 'content-desc': '전화번호 수집 동의&#10;제로톡은 통화 상태를 구분하기 위해 수집합니다.', bounds: '[0,73][1080,2201]' }) +
    node({ class: 'android.widget.Button', 'content-desc': '앱 종료', clickable: 'true', bounds: '[458,1321][630,1447]' }) +
    node({ class: 'android.widget.Button', 'content-desc': '동의하기', clickable: 'true', bounds: '[630,1321][845,1447]' }) +
    node({ class: 'android.widget.TextView', text: '확인', 'resource-id': 'com.app:id/btn_ok', clickable: 'true', bounds: '[100,100][300,200]' }) +
    node({ class: 'android.widget.TextView', text: '확인', 'resource-id': 'com.app:id/btn_ok2', clickable: 'true', enabled: 'false', bounds: '[100,300][300,400]' }) +
    node({ class: 'android.widget.Switch', text: 'A &amp; B &lt;1&gt; &quot;q&quot;', checked: 'true', bounds: '[0,500][200,560]' }) +
    node({ text: '단말기 변경 횟수가 3회 남았습니다', bounds: '[0,600][800,660]' }) +
    node({ text: '숨은 확인', 'resource-id': 'android:id/navigationBarBackground', bounds: '[0,0][0,0]' })
  ) + `</hierarchy>`

  // 덤프 꼬리 문구 제거 — 안드로이드 원문 오타(hierchary)와 바른 철자 둘 다
  assert.strictEqual(stripDumpTail(SAMPLE + 'UI hierchary dumped to: /dev/tty'), SAMPLE)
  assert.strictEqual(stripDumpTail(SAMPLE + '\nUI hierarchy dumped to: /dev/tty\n'), SAMPLE)
  assert.strictEqual(stripDumpTail(SAMPLE), SAMPLE)
  // XML 이 아닌 출력(오류 문구)은 빈 문자열
  assert.strictEqual(stripDumpTail('ERROR: could not get idle state.'), '')
  assert.strictEqual(stripDumpTail(''), '')
  assert.strictEqual(stripDumpTail(null), '')
  // 앞에 경고 줄이 섞여도 XML 부터 자른다
  assert.strictEqual(stripDumpTail('WARNING: linker\n' + SAMPLE), SAMPLE)

  // 파싱
  const nodes = parseXml(SAMPLE + 'UI hierchary dumped to: /dev/tty')
  assert.strictEqual(nodes.length, 9)
  assert.deepStrictEqual(screenOf(nodes), { width: 1080, height: 2201 })
  assert.strictEqual(nodes[1].desc, '전화번호 수집 동의\n제로톡은 통화 상태를 구분하기 위해 수집합니다.')
  assert.strictEqual(nodes[1].label, nodes[1].desc, 'text 가 비면 label 은 desc')
  assert.strictEqual(nodes[6].text, 'A & B <1> "q"', '엔티티 복원')
  assert.strictEqual(nodes[6].checked, true)
  assert.strictEqual(nodes[5].enabled, false)
  assert.strictEqual(nodes[8].visible, false, '넓이 0 노드')
  assert.strictEqual(decodeEntities('&#xAC00;&#44032;&apos;&unknown;'), "가가'&unknown;")

  // bounds 와 중심
  assert.deepStrictEqual(parseBounds('[458,1321][630,1447]'), { x1: 458, y1: 1321, x2: 630, y2: 1447 })
  assert.strictEqual(parseBounds('[1,2]'), null)
  assert.strictEqual(parseBounds(undefined), null)
  assert.deepStrictEqual(centerOf({ x1: 458, y1: 1321, x2: 630, y2: 1447 }), { x: 544, y: 1384 })
  assert.deepStrictEqual(centerOf({ x1: 0, y1: 0, x2: 1, y2: 1 }), { x: 0, y: 0 })

  // 셀렉터: text 는 text·content-desc 양쪽 완전 일치
  assert.strictEqual(find(nodes, { text: '동의하기' }).cx, 737)          // Flutter: desc 쪽
  assert.strictEqual(find(nodes, { text: '확인' }).id, 'com.app:id/btn_ok')  // 네이티브: text 쪽
  assert.strictEqual(find(nodes, { text: '동의' }), null, '완전 일치는 부분 문자열에 안 맞는다')
  assert.strictEqual(find(nodes, { text: ' 동의하기 ' }).cx, 737, '앞뒤 공백 무시')
  // 넓이 0 노드는 안 잡힌다
  assert.strictEqual(find(nodes, { text: '숨은 확인' }), null)
  assert.strictEqual(find(nodes, { id: 'navigationBarBackground' }), null)

  // textContains / textMatches
  assert.strictEqual(find(nodes, { textContains: '수집 동의' }).bounds.y1, 73)
  assert.strictEqual(findAll(nodes, { textContains: '확인' }).length, 2)
  assert.ok(find(nodes, { textMatches: '단말기 변경 횟수가 \\d+회' }))
  assert.strictEqual(find(nodes, { textMatches: '단말기 변경 횟수가 \\d+번' }), null)
  assert.ok(find(nodes, { textMatches: '^전화번호 수집 동의\\n' }), '여러 줄 desc')

  // desc / id / class
  assert.strictEqual(find(nodes, { desc: '앱 종료' }).cx, 544)
  assert.strictEqual(find(nodes, { desc: '확인' }), null, 'desc 는 content-desc 만 본다')
  assert.ok(find(nodes, { descContains: '통화 상태' }))
  assert.strictEqual(find(nodes, { id: 'btn_ok' }).cy, 150)
  assert.strictEqual(find(nodes, { id: 'com.app:id/btn_ok2' }).cy, 350)
  assert.strictEqual(find(nodes, { id: 'ok' }), null, 'id 는 "/" 뒤 전체가 맞아야 한다')
  assert.strictEqual(findAll(nodes, { class: 'Button' }).length, 2)
  assert.strictEqual(findAll(nodes, { class: 'android.widget.Button' }).length, 2)

  // index / 상태 조건
  assert.strictEqual(find(nodes, { text: '확인', index: 1 }).id, 'com.app:id/btn_ok2')
  assert.strictEqual(find(nodes, { text: '확인', index: 2 }), null)
  assert.strictEqual(find(nodes, { text: '확인', enabled: false }).id, 'com.app:id/btn_ok2')
  assert.strictEqual(findAll(nodes, { class: 'Switch', checked: true }).length, 1)
  assert.strictEqual(findAll(nodes, { class: 'Switch', checked: false }).length, 0)
  assert.strictEqual(findAll(nodes, { clickable: true }).length, 4)

  // 좌표 계산
  assert.deepStrictEqual(resolvePoint(nodes, { xy: [0.5, 0.82] }), { x: 540, y: 1805 })
  assert.deepStrictEqual(resolvePoint(nodes, { xy: [0.5, 0.5] }, { width: 1080, height: 2400 }), { x: 540, y: 1200 })
  const p = resolvePoint(nodes, { text: '동의하기' })
  assert.deepStrictEqual([p.x, p.y], [737, 1384])
  assert.strictEqual(resolvePoint(nodes, { text: '없는 버튼' }), null)
  assert.strictEqual(resolvePoint([], { xy: [0.5, 0.5] }), null, '화면 크기를 모르면 null')
  // at: 노드 안 비율 위치 (Flutter 체크박스 — 왼쪽 네모만 체크, 글자는 약관 링크)
  const cb = { cx: 540, cy: 1132, bounds: { x1: 192, y1: 1048, x2: 888, y2: 1216 } }
  assert.deepStrictEqual(pointOf(cb, { text: '서비스 이용약관', at: [0.08, 0.5] }), { x: 248, y: 1132 })
  assert.deepStrictEqual(pointOf(cb, { text: '서비스 이용약관' }), { x: 540, y: 1132 })
  const pa = resolvePoint(nodes, { text: '동의하기', at: [0, 0] })
  assert.ok(pa && pa.x <= p.x && pa.y <= p.y, '노드 왼쪽 위')
  assert.ok(selectorError({ at: [0.1, 0.5] }), 'at 만으로는 못 찾는다')
  assert.ok(selectorError({ text: 'a', at: [11, 0] }), 'at 범위')
  assert.strictEqual(selectorError({ text: 'a', at: [0.5, -1.4] }), null, '요소 바깥도 된다')
  assert.deepStrictEqual(pointOf({ bounds: { x1: 352, y1: 1233, x2: 772, y2: 1329 }, cx: 562, cy: 1281 }, { text: 'ch', at: [0.5, -1.4] }), { x: 562, y: 1099 })
  // anyWindow — 모든 창 덤프에서 찾는다 (플로팅)
  assert.strictEqual(selectorError({ text: 'ch', anyWindow: true }), null)
  assert.ok(selectorError({ anyWindow: true }), 'anyWindow 만으로는 못 찾는다')
  assert.ok(selectorError({ text: 'ch', anyWindow: 'yes' }), 'anyWindow 는 불리언')
  assert.ok(selectorError({ xy: [0.5, 0.5], anyWindow: true }), 'xy 와 같이 못 쓴다')
  // --windows 덤프(<displays><display><window>…<hierarchy>…)도 노드를 모두 읽는다
  const WIN = HEAD + '<displays><display id="0"><window index="0" type="TYPE_SYSTEM"><hierarchy rotation="0">' +
    node({ 'content-desc': '뒤로', bounds: '[0,2256][300,2400]' }) + '</hierarchy></window><window index="1" type="TYPE_SYSTEM"><hierarchy rotation="0">' +
    node({ text: 'v55-테스트 채널10', package: 'net.zerotalk.user', bounds: '[352,1233][772,1329]' }) + '</hierarchy></window></display></displays>'
  assert.deepStrictEqual(parseXml(WIN).map(n => n.label), ['뒤로', 'v55-테스트 채널10'])
  assert.ok(selectorError({ xy: [0.1, 0.1], at: [0.1, 0.1] }), 'xy 와 같이 못 쓴다')
  assert.strictEqual(selectorError({ text: 'a', at: [0.1, 0.5] }), null)

  // 셀렉터 검증
  assert.strictEqual(selectorError({ text: '확인' }), null)
  assert.strictEqual(selectorError({ xy: [0.5, 0.82] }), null)
  assert.ok(selectorError(null))
  assert.ok(selectorError({}))
  assert.ok(selectorError({ txt: '오타' }))
  assert.ok(selectorError({ xy: [540, 1800] }), '픽셀 좌표는 거부')
  assert.ok(selectorError({ xy: [0.5, 0.5], text: '확인' }))
  assert.ok(selectorError({ textMatches: '([' }))
  assert.ok(selectorError({ index: 1 }))
  assert.strictEqual(selectorError({ text: '확인', index: -1 }), null, '음수 index = 뒤에서')
  assert.ok(selectorError({ text: '확인', index: 0.5 }))
  assert.strictEqual(find(nodes, { text: '확인', index: -1 }).id, 'com.app:id/btn_ok2', '-1 = 마지막')
  assert.strictEqual(find(nodes, { text: '확인', index: -2 }).id, 'com.app:id/btn_ok')
  assert.strictEqual(find(nodes, { text: '확인', index: -3 }), null)
  assert.ok(resolvePoint(nodes, { text: '확인', index: -1 }).node.id.endsWith('btn_ok2'))

  // 금지 버튼
  for (const l of ['긴급알림', '긴급 알림', '전체무전', '호출', '관리자 1:1', '관리자1:1', '1:1 문의', '문의 등록', '인증번호 전송', '로그아웃', '회원 탈퇴']) {
    assert.ok(isForbiddenLabel(l), l)
  }
  for (const l of ['1:1 문의 내역', '1:1 무전', '1:1 요청 보내기', '확인', '', null, '인증하기']) assert.ok(!isForbiddenLabel(l), String(l))
  assert.ok(isForbiddenLabel('설정\n로그아웃'), '여러 줄 중 짧은 줄')
  assert.ok(!isForbiddenLabel('호출음 설정'), '호출음 설정 줄은 누를 수 있다')
  assert.ok(!isForbiddenNode({ cls: 'android.widget.EditText', label: '인증번호*' }), '입력란은 막지 않는다')
  assert.ok(!isForbiddenNode({ cls: 'android.widget.Switch', label: '긴급알림' }), '스위치는 막지 않는다')
  assert.ok(isForbiddenNode({ cls: 'android.widget.Button', label: '인증번호 전송' }))
  assert.ok(isForbiddenNode({ cls: 'android.view.View', label: '로그아웃' }))
  assert.ok(!isForbiddenNode(null))
  assert.ok(!isForbiddenLabel('상대방이 미접속 상태라 확성기 호출 기능으로 다시 시도할 수 있습니다'), '긴 안내 문장은 버튼이 아니다')
  assert.strictEqual(forbiddenSelectorText({ text: '로그아웃' }), '로그아웃')
  assert.strictEqual(forbiddenSelectorText({ textMatches: '^긴급\\s?알림$' }), '^긴급\\s?알림$')
  assert.strictEqual(forbiddenSelectorText({ text: '1:1 문의 내역' }), '')
  assert.strictEqual(forbiddenSelectorText({ class: 'Button', index: 0 }), '')
  // 위치 → 그 위치의 가장 안쪽 글자 노드
  assert.strictEqual(hitTest(nodes, 700, 1400).label, '동의하기')
  assert.strictEqual(hitTest(nodes, 5000, 5000), null)

  // 증거 가리기: 계정 값과 같은 글자, •●* 만 있는 글자
  const sec = HEAD + '<hierarchy>' + node({ text: 'qa_user01', bounds: '[0,0][10,10]' }) + node({ text: '••••••', bounds: '[0,0][10,10]' }) +
    node({ 'content-desc': ' p@ss&amp;1 ', bounds: '[0,0][10,10]' }) + node({ text: '로그인', bounds: '[0,0][10,10]' }) + node({ text: '1', bounds: '[0,0][10,10]' }) + '</hierarchy>'
  const masked = maskSecretsInXml(sec, ['qa_user01', 'p@ss&1', '1', '', null])
  assert.deepStrictEqual(parseXml(masked).map(n => n.label), ['(가림)', '(가림)', '(가림)', '로그인', '1'])
  assert.ok(!masked.includes('qa_user01') && !masked.includes('p@ss'))
  assert.strictEqual(maskSecretsInXml(sec, []).includes('qa_user01'), true, '계정 값이 없으면 •만 가린다')
  assert.strictEqual(maskSecretsInXml('', ['x']), '')
  assert.deepStrictEqual(findAll(nodes, { textMatches: '([' }), [], '잘못된 셀렉터는 예외 없이 []')
  assert.strictEqual(find(nodes, null), null)

  // 빈 화면 · 깨진 XML
  assert.deepStrictEqual(parseXml(''), [])
  assert.deepStrictEqual(parseXml('ERROR: could not get idle state.'), [])
  assert.deepStrictEqual(parseXml(HEAD + '<hierarchy rotation="0"></hierarchy>'), [])
  assert.deepStrictEqual(parseXml(HEAD + '<hierarchy rotation="0" />'), [])
  // 전송이 중간에 끊긴 덤프: 온전한 노드까지만 건진다
  const cut = SAMPLE.slice(0, SAMPLE.indexOf('동의하기') + 10)
  const partial = parseXml(cut)
  assert.strictEqual(partial.length, 3)
  assert.strictEqual(partial[2].desc, '앱 종료')
  // bounds 가 깨진 노드는 버린다
  assert.deepStrictEqual(parseXml(HEAD + '<hierarchy><node text="x" bounds="[0,0]" /></hierarchy>'), [])
  assert.strictEqual(screenOf([]), null)

  assert.strictEqual(describeSelector({ text: '확인', index: 1 }), 'text="확인" index=1')

  console.log('qa-xml 자가진단 통과')
}
