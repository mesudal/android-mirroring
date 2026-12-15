// QA 시나리오 형식 — 검증·공통 절차 펼치기·변수 치환. 순수 로직 (`node src/qa-scenario.js` = 자가진단).
//
// 시나리오 하나 = 체크리스트 항목 하나 (id 가 체크리스트 ID 와 같다).
// {
//   "id": "ZRT_CAA_008",              체크리스트 ID
//   "title": "수신 표시",              (선택) 비우면 체크리스트 제목을 쓴다
//   "mode": "auto" | "semi" | "manual",
//   "roles": ["A", "B"],              필요한 기기 역할. A 가 시험 대상(DUT)
//   "variants": ["free"],             (선택) 이 앱 타입에만 해당. 없으면 모든 타입
//   "update": "before"|"after"|"both",(선택) 업데이트 테스트에서 언제 돌릴지. 없으면 after(=일반 실행)
//   "exclusive": true,                (선택) 공용 데이터(단체 설정·공지 …)를 바꾸는 항목 — 기기별 동시 진행(레인)에 넣지 않고 한 번만 돈다
//   "settle": 10000,                  (선택) 본 절차가 통과한 뒤 이 시간(ms) 동안 크래시·앱 이탈·오류 팝업을 지켜본다.
//                                     없으면 앱 기본값(qa-apps.js settleMs, 기본 0 = 안 봄). 0 이면 이 항목은 끈다
//   "allowBackground": true,          (선택) 안정 확인에서 앱이 앞 화면에서 벗어나도 실패로 보지 않는다(홈으로 나가는 항목 등)
//   "unverified": ["소리 들림"],       (선택) 자동으로 확인하지 못하는 기대 — 통과 뒤 사람에게 묻고, 물을 수 없으면 확인 필요(hold)
//   "covers": "화면 표시·로그",        (선택) 자동 판정이 덮는 범위 메모(문서용, 실행에는 쓰지 않음)
//   "pre": [단계...],                 사전 조건 — 실패하면 Blocked
//   "steps": [단계...],               본 절차 — 실패하면 Fail
//   "teardown": [단계...]             항상 실행 (바꾼 네트워크·권한 되돌리기)
// }
//
// 단계 모양
//   동작 { "dev": "A", "do": "tap", "sel": {...} }
//   판정 { "dev": "A", "expect": "visible", "sel": {...}, "timeout": 5000 }
//   흐름 { "parallel": [단계 또는 [단계...]] } / { "do": "prompt"|"ask", "message": "..." } / { "use": "공통절차", "dev": "A" }
//   "optional": true 를 붙인 단계는 실패해도 건너뛰고 계속한다 (기기·OS 버전에 따라 안 나오는 권한 창 등)
//
// 변수: "$account.id" (그 단계 기기의 테스트 계정), "$accounts.B.id" (다른 역할 계정), "$pkg" (그 기기의 앱 패키지),
//       "$var.이름" (실행 중 저장한 값). 비밀번호 같은 값은 로그·리포트에 찍지 않는다 (드라이버가 가린다).

const qx = require('./qa-xml')

const MODES = ['auto', 'semi', 'manual']
const UPDATE_PHASES = ['before', 'after', 'both']
const ROLES = ['A', 'B', 'C']
const SETTLE_MAX_MS = 60000   // 통과 뒤 안정 확인 상한 — 지침의 "같은 흐름 30초" 기준의 두 배까지

// 동작: 필수 필드 검사기. 값이 문자열이면 오류 메시지.
const ACTIONS = {
  tap: s => needSel(s) || forbidden(s),
  longPress: s => needSel(s) || optNum(s, 'ms') || forbidden(s),
  tapAt: s => (Array.isArray(s.xy) ? qx.selectorError({ xy: s.xy }) : (isNum(s.x) && isNum(s.y) ? null : 'xy:[0~1,0~1] 또는 x·y 픽셀이 필요합니다')),
  swipe: s => (ratioPair(s.from) && ratioPair(s.to) ? optNum(s, 'ms') : 'from·to 는 [0~1, 0~1] 비율 좌표여야 합니다'),
  scrollTo: s => needSel(s),
  // clear: true — 입력 전에 칸을 비운다(끝으로 이동 + DEL × 지금 글자 수, 모르면 30)
  type: s => (s.value === undefined ? 'value 가 필요합니다'
    : s.clear !== undefined && typeof s.clear !== 'boolean' ? 'clear 는 true/false 입니다'
      : (s.sel ? qx.selectorError(s.sel) : null)),
  // 키보드가 떠 있을 때만 ESC 로 닫는다 — key back 은 입력 화면·바텀시트까지 닫으므로 키보드 내리기에 쓰지 않는다
  hideKeyboard: () => null,
  key: s => (s.key === undefined ? 'key 가 필요합니다' : null),
  launch: () => null,
  stop: () => null,
  clearData: () => null,
  sleep: s => (isNum(s.ms) && s.ms >= 0 ? null : 'ms 가 필요합니다'),
  adb: s => (typeof s.cmd === 'string' && s.cmd.trim() ? null : 'cmd 가 필요합니다'),
  network: s => (typeof s.on === 'boolean' ? null : 'on: true/false 가 필요합니다'),
  screenOff: () => null,
  screenOn: () => null,
  openNotifications: () => null,
  closeNotifications: () => null,
  // reset: true — 거부(grant:false) 뒤 "다시 묻지 않음" 표시까지 지운다
  permission: s => (typeof s.perm === 'string' && typeof s.grant === 'boolean'
    ? (s.reset === undefined ? null : typeof s.reset !== 'boolean' ? 'reset 은 true/false 입니다' : s.reset && s.grant ? 'reset 은 grant:false 와 함께 씁니다' : null)
    : 'perm 과 grant: true/false 가 필요합니다'),
  overlay: s => (typeof s.allow === 'boolean' ? null : 'allow: true/false 가 필요합니다'),
  location: s => (typeof s.on === 'boolean' ? null : 'on: true/false 가 필요합니다'),
  snapshot: s => (typeof s.name === 'string' && s.name ? null : 'name 이 필요합니다'),
  save: s => {
    if (!(typeof s.name === 'string' && /^[A-Za-z0-9_]+$/.test(s.name))) return 'name(영문·숫자·_) 이 필요합니다 — $var.<name> 으로 쓴다'
    if (s.match !== undefined) { try { new RegExp(s.match) } catch (e) { return `match 정규식 오류: ${e.message}` } }
    return needSel(s)
  },
  prompt: s => (typeof s.message === 'string' && s.message ? null : 'message 가 필요합니다'),
  ask: s => (typeof s.message === 'string' && s.message ? null : 'message 가 필요합니다'),
  // 임의 값(영문 소문자·숫자)을 $var.<name> 으로 — 임시 사용자의 닉네임·아이디·비밀번호처럼 파일에 적으면 안 되거나
  // 실행마다 달라야 하는 값. 값은 기록에 남기지 않는다.
  random: s => {
    if (!(typeof s.name === 'string' && /^[A-Za-z0-9_]+$/.test(s.name))) return 'name(영문·숫자·_) 이 필요합니다 — $var.<name> 으로 쓴다'
    if (s.len !== undefined && !(Number.isInteger(s.len) && s.len >= 2 && s.len <= 20)) return 'len 은 2~20 정수입니다'
    if (s.prefix !== undefined && !/^[A-Za-z0-9_]*$/.test(String(s.prefix))) return 'prefix 는 영문·숫자·_ 만 됩니다 (기기 입력이 영문·숫자만 된다)'
    return null
  },
  // 이 항목을 Skipped 로 끝낸다 — 계정 권한·빌드가 항목 조건과 다를 때 if/unless 안에서 쓴다
  skip: s => (typeof s.message === 'string' && s.message ? null : 'message 가 필요합니다'),
}

// 판정
const EXPECTS = {
  visible: s => needSel(s) || optNum(s, 'timeout'),
  gone: s => needSel(s) || optNum(s, 'timeout'),          // 제한 시간 동안 한 번도 안 보임
  disappears: s => needSel(s) || optNum(s, 'timeout'),    // 제한 시간 안에 사라짐 (조작 직후 확인)
  activity: s => (typeof s.contains === 'string' && s.contains ? optNum(s, 'timeout') : 'contains 가 필요합니다'),
  appRunning: s => optNum(s, 'timeout'),
  appNotRunning: s => optNum(s, 'timeout'),
  audioPlaying: s => optNum(s, 'timeout') || optUsage(s),   // usage: 'VOICE_COMMUNICATION' — 그 용도의 재생만 본다
  audioSilent: s => optNum(s, 'timeout') || optUsage(s),
  // 마이크(송신): 앱이 지금 녹음 중인가 / 녹음이 끝났나 (dumpsys audio 녹음 상태)
  micActive: s => optNum(s, 'timeout'),
  micIdle: s => optNum(s, 'timeout'),
  // 알림 (지금 떠 있는 것만, 보관 기록 제외):
  //   { expect:'notification', dev, channel?, titleContains?, textContains?, textMatches?, since?:'item'|'step', timeout?(최대 180000) }
  //   { expect:'noNotification', dev, channel?, titleContains?, textContains?, textMatches?, since?, timeout? } — 기다리는 동안 새로 안 뜸
  notification: s => notifError(s),
  noNotification: s => notifError(s),
  // 앱 로그(항목 구간 logcat):
  //   { expect:'log', dev, match:'<정규식>' | event:'<앱 로그 이벤트 이름>', count?(기본 1, N건 이상), absent?:true, since?:'item'|'action'|'step', timeout? }
  //   since: item = 항목 시작 뒤 / action(기본) = 직전 동작(do) 단계 시작 뒤(동작이 아직 없으면 항목 시작) / step = 이 판정 시작 뒤
  //   absent:true = 기다리는 동안 count 건 이상 나오면 실패 (기본 timeout 3000)
  log: (s, opt) => logError(s, opt),
  // 여럿 중 하나: { expect:'any', dev, of:[판정…], timeout? } — timeout 안에 하나라도 맞으면 통과 (stepErrors 에서 따로 검증)
  any: () => null,
  count: s => needSel(s) || (['==', '!=', '>=', '<=', '>', '<'].includes(s.op || '==') && isNum(s.value) ? null : 'op(==,>=,…) 와 숫자 value 가 필요합니다'),
  // 숫자 판정: 요소 글자에서 숫자를 뽑아(match 의 첫 괄호, 기본은 첫 정수) value 또는 저장값($var.<var>) + delta 와 비교
  //   { expect:'number', dev, sel, match?, op:'eq'|'ne'|'gt'|'ge'|'lt'|'le', value? | var?, delta?, timeout? }
  number: s => {
    const e = needSel(s) || optNum(s, 'timeout') || optNum(s, 'delta')
    if (e) return e
    if (!NUMBER_OPS.includes(s.op || 'eq')) return `op 는 ${NUMBER_OPS.join(' / ')} 입니다`
    if (s.match !== undefined) { try { new RegExp(s.match) } catch (err) { return `match 정규식 오류: ${err.message}` } }
    const hasValue = s.value !== undefined
    const hasVar = s.var !== undefined
    if (hasValue === hasVar) return 'value(숫자) 와 var($var 이름) 중 하나만 주세요'
    if (hasValue && !isNum(s.value)) return 'value 는 숫자여야 합니다'
    if (hasVar && !(typeof s.var === 'string' && /^[A-Za-z0-9_]+$/.test(s.var))) return 'var 는 $var 이름(영문·숫자·_)입니다 — save 로 저장한 이름'
    return null
  },
  sameAsSnapshot: s => (typeof s.name === 'string' && s.name ? (s.ignore === undefined || Array.isArray(s.ignore) ? null : 'ignore 는 정규식 문자열 배열입니다') : 'name 이 필요합니다'),
}

const NUMBER_OPS = ['eq', 'ne', 'gt', 'ge', 'lt', 'le']

// 기기를 쓰지 않는 단계 (dev 가 없어도 된다)
const NO_DEVICE = new Set(['sleep', 'prompt', 'ask'])

function isNum(v) { return typeof v === 'number' && Number.isFinite(v) }
function ratioPair(v) { return Array.isArray(v) && v.length === 2 && v.every(n => isNum(n) && n >= 0 && n <= 1) }
function needSel(s) { return s.sel ? qx.selectorError(s.sel) : 'sel 이 필요합니다' }
function optNum(s, k) { return s[k] === undefined || isNum(s[k]) ? null : `${k} 는 숫자여야 합니다` }
function optUsage(s) { return s.usage === undefined || (typeof s.usage === 'string' && /^[A-Z_]+$/.test(s.usage)) ? null : "usage 는 'VOICE_COMMUNICATION' 같은 대문자 이름입니다" }
const NOTIF_MAX_TIMEOUT = 180000   // 푸시는 늦게 올 수 있다(가입 거절 알림 약 1분) — 3분까지
const NOTIF_SINCE = ['item', 'step']
function notifError(s) {
  const e = optNum(s, 'timeout')
  if (e) return e
  if (s.timeout !== undefined && !(s.timeout >= 0 && s.timeout <= NOTIF_MAX_TIMEOUT)) return `timeout 은 0~${NOTIF_MAX_TIMEOUT} 입니다`
  for (const k of ['channel', 'titleContains', 'textContains', 'textMatches']) {
    if (s[k] !== undefined && !(typeof s[k] === 'string' && s[k])) return `${k} 는 빈 칸이 아닌 글자입니다`
  }
  if (s.textMatches !== undefined) { try { new RegExp(s.textMatches) } catch (err) { return `textMatches 정규식 오류: ${err.message}` } }
  if (s.since !== undefined && !NOTIF_SINCE.includes(s.since)) return "since 는 'item'(항목 시작 뒤) 또는 'step'(이 단계 시작 뒤)입니다"
  return null
}
const LOG_SINCE = ['item', 'action', 'step']
const LOG_MAX_TIMEOUT = 180000
// opt.logEvents: 이 앱의 로그 이벤트 이름 목록(qa-apps logEventNames). 주어지면 모르는 이름은 오류, 없으면 실행 때 확인한다
function logError(s, opt = {}) {
  const hasMatch = s.match !== undefined
  const hasEvent = s.event !== undefined
  if (hasMatch === hasEvent) return 'match(정규식) 와 event(앱 로그 이벤트 이름) 중 하나만 주세요'
  if (hasMatch) {
    if (!(typeof s.match === 'string' && s.match)) return 'match 는 빈 칸이 아닌 정규식 글자입니다'
    try { new RegExp(s.match) } catch (err) { return `match 정규식 오류: ${err.message}` }
  } else {
    if (!(typeof s.event === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(s.event))) return 'event 는 앱 로그 이벤트 이름(영문·숫자·_)입니다'
    if (Array.isArray(opt.logEvents) && !opt.logEvents.includes(s.event)) return `이 앱에 없는 로그 이벤트: ${s.event} (있는 것: ${opt.logEvents.join(', ') || '없음'})`
  }
  if (s.count !== undefined && !(Number.isInteger(s.count) && s.count >= 1)) return 'count 는 1 이상의 정수입니다 (N건 이상)'
  if (s.absent !== undefined && typeof s.absent !== 'boolean') return 'absent 는 true/false 입니다'
  if (s.since !== undefined && !LOG_SINCE.includes(s.since)) return "since 는 'item'(항목 시작 뒤) / 'action'(직전 동작 뒤, 기본) / 'step'(이 판정 시작 뒤)입니다"
  const e = optNum(s, 'timeout')
  if (e) return e
  if (s.timeout !== undefined && !(s.timeout >= 0 && s.timeout <= LOG_MAX_TIMEOUT)) return `timeout 은 0~${LOG_MAX_TIMEOUT} 입니다`
  return null
}
// any 안에 넣을 수 있는 판정 — 한 번 보고 끝나는(기준 시점을 새로 잡지 않는) 것만
const ANY_OK = new Set(['visible', 'activity', 'appRunning', 'audioPlaying', 'micActive', 'log'])
// 금지 버튼(긴급알림·로그아웃·인증번호 전송 …)을 누르는 단계는 받지 않는다 — 사람에게 맡긴다
function forbidden(s) {
  const t = qx.forbiddenSelectorText(s.sel)
  return t ? `"${t}" 는 누르면 실제로 발송되거나 계정이 풀리는 금지 버튼입니다 — 이 단계는 { "do": "prompt" } 로 사람에게 맡기세요` : null
}

// 단계 하나 검증. roles 는 이 시나리오가 선언한 역할 (공통 절차 검증 때는 null).
function stepErrors(step, path, roles, procedures, opt = {}) {
  const errs = []
  const add = m => errs.push(`${path}: ${m}`)
  if (!step || typeof step !== 'object' || Array.isArray(step)) { add('단계가 객체가 아닙니다'); return errs }
  if (step.parallel !== undefined) {
    if (!Array.isArray(step.parallel) || step.parallel.length < 2) add('parallel 은 2개 이상의 단계(또는 단계 배열) 목록이어야 합니다')
    else step.parallel.forEach((branch, i) => {
      const list = Array.isArray(branch) ? branch : [branch]
      list.forEach((s, j) => errs.push(...stepErrors(s, `${path}.parallel[${i}]${Array.isArray(branch) ? `[${j}]` : ''}`, roles, procedures, opt)))
    })
    return errs
  }
  // 조건부: { if: <셀렉터>, dev, then: [단계…], timeout? } — 셀렉터가 보일 때만 then 을 돈다 (안 보이면 통과로 건너뜀)
  // { unless: <셀렉터>, dev, then } — 지금 안 보이면 / { ifNoVar: "이름", then } — $var.이름 이 아직 없으면
  if (step.ifNoVar !== undefined) {
    if (!(typeof step.ifNoVar === 'string' && /^[A-Za-z0-9_]+$/.test(step.ifNoVar))) add('ifNoVar 는 $var 이름(영문·숫자·_)입니다')
    if (!Array.isArray(step.then) || !step.then.length) add('ifNoVar — then 단계 배열이 필요합니다')
    else step.then.forEach((s, i) => errs.push(...stepErrors(s, `${path}.then[${i}]`, roles, procedures, opt)))
    return errs
  }
  if (step.if !== undefined || step.unless !== undefined) {
    const e = qx.selectorError(step.if ?? step.unless)
    if (e) add(`if 셀렉터 — ${e}`)
    if (step.if !== undefined && step.unless !== undefined) add('if 와 unless 는 함께 쓸 수 없습니다')
    if (!step.dev) add('if — dev(역할)가 필요합니다')
    else if (roles && !roles.includes(step.dev) && !String(step.dev).startsWith('$')) add(`if — 역할 ${step.dev} 가 roles 에 없습니다`)
    if (step.timeout !== undefined && !(isNum(step.timeout) && step.timeout >= 0)) add('if — timeout 은 0 이상의 숫자입니다')
    if (!Array.isArray(step.then) || !step.then.length) add('if — then 단계 배열이 필요합니다')
    else step.then.forEach((s, i) => errs.push(...stepErrors(s, `${path}.then[${i}]`, roles, procedures, opt)))
    return errs
  }
  if (step.use !== undefined) {
    if (typeof step.use !== 'string' || !step.use) add('use 는 공통 절차 이름입니다')
    else if (procedures && !procedures[step.use]) add(`공통 절차 "${step.use}" 가 없습니다`)
    for (const d of [step.dev, ...(Array.isArray(step.devs) ? step.devs : [])].filter(Boolean)) {
      if (roles && !roles.includes(d) && !String(d).startsWith('$')) add(`역할 ${d} 가 roles 에 없습니다`)
    }
    return errs
  }
  if (step.optional !== undefined && typeof step.optional !== 'boolean') add('optional 은 true/false 입니다')
  const kind = step.do !== undefined ? 'do' : step.expect !== undefined ? 'expect' : null
  if (!kind) { add('do / expect / parallel / use 중 하나가 필요합니다'); return errs }
  const table = kind === 'do' ? ACTIONS : EXPECTS
  const name = step[kind]
  const check = table[name]
  if (!check) { add(`모르는 ${kind === 'do' ? '동작' : '판정'}: ${name}`); return errs }
  if (kind === 'expect' && name === 'any') {
    // { expect:'any', dev, of:[판정…], timeout? } — 판정마다 dev 가 없으면 바깥 dev 를 쓴다
    if (!Array.isArray(step.of) || step.of.length < 2) add('any — of 에 판정 2개 이상이 필요합니다')
    else step.of.forEach((sub, i) => {
      const at = `${path}.of[${i}]`
      if (!sub || typeof sub !== 'object' || sub.expect === undefined || sub.do !== undefined) { errs.push(`${at}: any 안에는 판정(expect)만 넣습니다`); return }
      if (!ANY_OK.has(sub.expect)) { errs.push(`${at}: any 안에는 ${[...ANY_OK].join(' / ')} 만 넣을 수 있습니다`); return }
      if (sub.expect === 'log' && (sub.absent || sub.since === 'step')) { errs.push(`${at}: any 안의 log 는 absent·since:'step' 을 쓸 수 없습니다`); return }
      if (sub.timeout !== undefined) { errs.push(`${at}: any 안의 판정에는 timeout 을 두지 않습니다 — any 의 timeout 을 쓰세요`); return }
      errs.push(...stepErrors({ dev: step.dev, ...sub }, at, roles, procedures, opt))
    })
    if (step.timeout !== undefined && !(isNum(step.timeout) && step.timeout >= 0 && step.timeout <= LOG_MAX_TIMEOUT)) add(`any — timeout 은 0~${LOG_MAX_TIMEOUT} 입니다`)
  } else {
    const e = check(step, opt)
    if (e) add(`${name} — ${e}`)
  }
  if (!NO_DEVICE.has(name)) {
    if (!step.dev) add(`${name} — dev(역할)가 필요합니다`)
    else if (roles && !roles.includes(step.dev) && !String(step.dev).startsWith('$')) add(`${name} — 역할 ${step.dev} 가 roles 에 없습니다`)
  }
  return errs
}

// 시나리오 검증 → 오류 문자열 배열 (없으면 [])
function validateScenario(sc, procedures = {}, opt = {}) {
  const errs = []
  if (!sc || typeof sc !== 'object' || Array.isArray(sc)) return ['시나리오가 객체가 아닙니다']
  if (typeof sc.id !== 'string' || !sc.id) errs.push('id 가 필요합니다')
  const where = sc.id || '?'
  if (!MODES.includes(sc.mode || 'auto')) errs.push(`${where}: mode 는 auto / semi / manual 입니다`)
  if (sc.update !== undefined && !UPDATE_PHASES.includes(sc.update)) errs.push(`${where}: update 는 before / after / both 입니다`)
  const roles = sc.roles === undefined ? ['A'] : sc.roles
  if (!Array.isArray(roles) || !roles.length || !roles.every(r => ROLES.includes(r))) errs.push(`${where}: roles 는 ["A"], ["A","B"], ["A","B","C"] 형태입니다`)
  else if (!roles.includes('A')) errs.push(`${where}: 역할 A(시험 대상)가 있어야 합니다`)
  if (sc.exclusive !== undefined && typeof sc.exclusive !== 'boolean') errs.push(`${where}: exclusive 는 true/false 입니다`)
  if (sc.variants !== undefined && !(Array.isArray(sc.variants) && sc.variants.every(v => typeof v === 'string'))) errs.push(`${where}: variants 는 타입 id 배열입니다`)
  if (sc.settle !== undefined && !(isNum(sc.settle) && sc.settle >= 0 && sc.settle <= SETTLE_MAX_MS)) errs.push(`${where}: settle 은 0~${SETTLE_MAX_MS} 사이 ms 숫자입니다`)
  if (sc.allowBackground !== undefined && typeof sc.allowBackground !== 'boolean') errs.push(`${where}: allowBackground 는 true/false 입니다`)
  if (sc.unverified !== undefined && !(Array.isArray(sc.unverified) && sc.unverified.every(v => typeof v === 'string' && v.trim()))) errs.push(`${where}: unverified 는 빈 칸이 아닌 글자 배열입니다 (예: ["소리 들림"])`)
  if (sc.covers !== undefined && typeof sc.covers !== 'string') errs.push(`${where}: covers 는 글자입니다`)
  for (const part of ['pre', 'steps', 'teardown']) {
    const list = sc[part]
    if (list === undefined) continue
    if (!Array.isArray(list)) { errs.push(`${where}: ${part} 는 배열입니다`); continue }
    list.forEach((s, i) => errs.push(...stepErrors(s, `${where}.${part}[${i}]`, Array.isArray(roles) ? roles : null, procedures, opt)))
  }
  if (!Array.isArray(sc.steps) || !sc.steps.length) {
    if ((sc.mode || 'auto') === 'auto') errs.push(`${where}: steps 가 비어 있습니다`)
  }
  return errs
}

// 공통 절차 파일 { "procedures": { "이름": [단계...] } } 검증
function validateProcedures(procs, opt = {}) {
  const errs = []
  if (!procs || typeof procs !== 'object' || Array.isArray(procs)) return ['procedures 는 객체입니다']
  for (const [name, steps] of Object.entries(procs)) {
    if (!Array.isArray(steps)) { errs.push(`공통 절차 ${name}: 단계 배열이어야 합니다`); continue }
    steps.forEach((s, i) => errs.push(...stepErrors(s, `공통 절차 ${name}[${i}]`, null, procs, opt)))
  }
  return errs
}

// use 를 펼친다. 공통 절차 안의 "dev": "$dev" 는 호출한 쪽의 dev 로 바뀐다.
// devs 를 주면 기기마다 한 번씩 차례로 펼친다 (예: 같은 채널 입장을 A·B 둘 다).
function expandSteps(steps, procedures, depth = 0) {
  if (depth > 8) throw new Error('공통 절차가 너무 깊게(또는 서로) 불립니다')
  const out = []
  for (const step of steps || []) {
    if (step && step.use) {
      const body = procedures[step.use]
      if (!body) throw new Error(`공통 절차 "${step.use}" 가 없습니다`)
      const devs = Array.isArray(step.devs) && step.devs.length ? step.devs : [step.dev || 'A']
      for (const dev of devs) {
        const bound = JSON.parse(JSON.stringify(body), (k, v) => (v === '$dev' ? dev : v))
        out.push(...expandSteps(bound, procedures, depth + 1).map(s => ({ ...s, _from: step.use })))
      }
    } else if (step && (step.if || step.unless || step.ifNoVar) && Array.isArray(step.then)) {
      out.push({ ...step, then: expandSteps(step.then, procedures, depth + 1) })
    } else if (step && Array.isArray(step.parallel)) {
      out.push({ ...step, parallel: step.parallel.map(b => (Array.isArray(b) ? expandSteps(b, procedures, depth + 1) : expandSteps([b], procedures, depth + 1))) })
    } else out.push(step)
  }
  return out
}

// 문자열 안의 $변수 를 바꾼다. 값이 없으면 오류 (빈 값으로 조용히 진행하지 않게).
//   ctx = { dev, accounts: { A: {...} }, pkgs: { A: 'net…' }, vars: {} }
function substitute(value, ctx) {
  if (typeof value !== 'string' || !value.includes('$')) return value
  // accounts.X 를 account 보다 먼저 맞춰야 한다 ("$accounts.B.id" 가 "$account" 로 먼저 잡히지 않게)
  return value.replace(/\$(accounts\.([ABC])|account|pkg|var)(?:\.([A-Za-z0-9_]+))?/g, (m, kind, role, field) => {
    let v
    if (kind === 'pkg') v = ctx.pkgs?.[ctx.dev]
    else if (kind === 'var') v = ctx.vars?.[field]
    else {
      const acc = ctx.accounts?.[kind === 'account' ? ctx.dev : role]
      if (!acc) throw new Error(`역할 ${kind === 'account' ? ctx.dev : role} 에 테스트 계정이 배정되지 않았습니다`)
      v = acc[field]
    }
    if (v === undefined || v === null || v === '') throw new Error(`변수 ${m} 의 값이 없습니다`)
    return String(v)
  })
}

// 단계 객체 전체에 치환을 적용한 사본 (원본은 그대로)
function bindStep(step, ctx) {
  const c = { ...ctx, dev: step.dev || ctx.dev }
  return JSON.parse(JSON.stringify(step), (k, v) => (typeof v === 'string' && k !== 'dev' ? substitute(v, c) : v))
}

// 시나리오 묶음 정리: 파일 여러 개(배열·단일·공통 절차)를 받아 { scenarios: Map, procedures, errors }
// opt.logEvents: 이 앱의 로그 이벤트 이름 목록 — 주면 event 이름을 미리 확인한다
function collectScenarios(files, opt = {}) {
  const procedures = {}
  const scenarios = new Map()
  const errors = []
  const raw = []
  for (const { name, data } of files) {
    if (data && data.procedures) {
      const e = validateProcedures(data.procedures, opt)
      if (e.length) errors.push(...e.map(x => `${name}: ${x}`))
      Object.assign(procedures, data.procedures)
    }
    const list = Array.isArray(data) ? data : data && Array.isArray(data.scenarios) ? data.scenarios : data && data.id ? [data] : []
    for (const sc of list) raw.push({ name, sc })
  }
  for (const { name, sc } of raw) {
    const e = validateScenario(sc, procedures, opt)
    if (e.length) { errors.push(...e.map(x => `${name}: ${x}`)); continue }
    if (scenarios.has(sc.id)) errors.push(`${name}: ${sc.id} 가 다른 파일에도 있습니다 — 나중 것을 씁니다`)
    scenarios.set(sc.id, { mode: 'auto', roles: ['A'], pre: [], teardown: [], ...sc, _file: name })
  }
  return { scenarios, procedures, errors }
}

module.exports = {
  MODES, ACTIONS, EXPECTS, NUMBER_OPS, NOTIF_MAX_TIMEOUT, LOG_MAX_TIMEOUT, SETTLE_MAX_MS, validateScenario, validateProcedures, expandSteps, substitute, bindStep, collectScenarios,
}

// ── 자가진단 ────────────────────────────────────────────────────
if (require.main === module) {
  const assert = require('assert')
  const procs = {
    '권한 동의 통과': [
      { dev: '$dev', expect: 'visible', sel: { text: '동의하기' } },
      { dev: '$dev', do: 'tap', sel: { text: '동의하기' } },
    ],
    '아이디 로그인': [
      { dev: '$dev', do: 'tap', sel: { class: 'EditText', index: 0 } },
      { dev: '$dev', do: 'type', value: '$account.id' },
      { use: '권한 동의 통과', dev: '$dev' },
    ],
  }
  assert.deepStrictEqual(validateProcedures(procs), [])

  const good = {
    id: 'ZRT_CAA_008', mode: 'auto', roles: ['A', 'B'],
    pre: [{ use: '아이디 로그인', devs: ['A', 'B'] }],
    steps: [
      { dev: 'B', do: 'longPress', sel: { desc: 'PTT' }, ms: 3000 },
      { parallel: [{ dev: 'A', expect: 'visible', sel: { textContains: '수신중' }, timeout: 5000 }, [{ dev: 'B', do: 'sleep', ms: 100 }, { dev: 'B', expect: 'audioSilent' }]] },
      { dev: 'A', expect: 'count', sel: { class: 'Button' }, op: '>=', value: 2 },
      { do: 'ask', message: '소리가 들립니까?' },
    ],
    teardown: [{ dev: 'A', do: 'network', on: true }],
  }
  assert.deepStrictEqual(validateScenario(good, procs), [])

  // 흔한 실수들
  const bad = (patch, re) => {
    const e = validateScenario({ ...good, ...patch }, procs)
    assert.ok(e.some(x => re.test(x)), `${re} 를 기대했는데: ${e.join(' | ')}`)
  }
  bad({ id: '' }, /id 가 필요/)
  bad({ mode: 'fast' }, /mode/)
  bad({ roles: ['B'] }, /역할 A/)
  bad({ roles: ['A', 'D'] }, /roles/)
  bad({ update: 'later' }, /update/)
  bad({ steps: [{ dev: 'A', do: 'fly' }] }, /모르는 동작: fly/)
  bad({ steps: [{ dev: 'A', expect: 'shiny' }] }, /모르는 판정: shiny/)
  bad({ steps: [{ do: 'tap', sel: { text: 'x' } }] }, /dev\(역할\)/)
  bad({ steps: [{ dev: 'C', do: 'tap', sel: { text: 'x' } }] }, /역할 C 가 roles 에 없습니다/)
  bad({ steps: [{ dev: 'A', do: 'tap', sel: { txt: 'x' } }] }, /모르는 셀렉터 키/)
  bad({ steps: [{ dev: 'A', do: 'tap' }] }, /sel 이 필요/)
  bad({ steps: [{ dev: 'A', do: 'swipe', from: [0.5, 0.9], to: [600, 100] }] }, /비율 좌표/)
  bad({ steps: [{ parallel: [{ dev: 'A', do: 'stop' }] }] }, /2개 이상/)
  bad({ steps: [{ use: '없는 절차', dev: 'A' }] }, /공통 절차 "없는 절차"/)
  bad({ steps: [] }, /steps 가 비어/)
  bad({ steps: [{ dev: 'A', expect: 'count', sel: { text: 'x' }, op: '~', value: 1 }] }, /op/)
  // 금지 버튼 누르기 → prompt 로 바꾸라는 오류. 목록 보기(1:1 문의 내역)는 된다
  bad({ steps: [{ dev: 'A', do: 'tap', sel: { text: '로그아웃' } }] }, /금지 버튼.*prompt/)
  bad({ steps: [{ dev: 'A', do: 'longPress', sel: { textContains: '긴급알림' } }] }, /금지 버튼/)
  bad({ steps: [{ dev: 'A', do: 'tap', sel: { textMatches: '^인증번호\\s?전송$' } }] }, /금지 버튼/)
  assert.deepStrictEqual(validateScenario({ ...good, steps: [{ dev: 'A', do: 'tap', sel: { text: '1:1 문의 내역' } }, { dev: 'A', expect: 'visible', sel: { text: '로그아웃' } }] }, procs), [], '보이는지 확인은 된다')
  // 새 단계·옵션
  assert.deepStrictEqual(validateScenario({ ...good, steps: [
    { dev: 'A', do: 'hideKeyboard' },
    { dev: 'A', do: 'type', sel: { class: 'EditText', index: -1 }, value: '1', clear: true },
    { dev: 'A', do: 'permission', perm: 'CAMERA', grant: false, reset: true },
    { dev: 'A', expect: 'audioPlaying', usage: 'VOICE_COMMUNICATION' },
    { dev: 'A', expect: 'number', sel: { textContains: '명' }, op: 'eq', var: 'before', delta: 1 },
    { dev: 'A', expect: 'number', sel: { textContains: '명' }, match: '(\\d+)\\s*/', op: 'ge', value: 0 },
  ] }, procs), [])
  bad({ steps: [{ dev: 'A', do: 'type', value: '1', clear: 'yes' }] }, /clear/)
  bad({ steps: [{ dev: 'A', do: 'permission', perm: 'CAMERA', grant: true, reset: true }] }, /reset 은 grant:false/)
  bad({ steps: [{ dev: 'A', expect: 'audioSilent', usage: 'voice' }] }, /usage/)
  // 마이크·알림 판정
  assert.deepStrictEqual(validateScenario({ ...good, steps: [
    { dev: 'A', expect: 'micActive', timeout: 3000 },
    { dev: 'A', expect: 'micIdle' },
    { dev: 'B', expect: 'notification', channel: 'chat_channel', textContains: '안녕', since: 'item', timeout: 180000 },
    { dev: 'B', expect: 'notification', titleContains: '$var.nick', textMatches: '^\\d+건$', since: 'step' },
    { dev: 'B', expect: 'noNotification', channel: 'chat_channel', timeout: 20000 },
  ] }, procs), [])
  bad({ steps: [{ dev: 'A', expect: 'notification', timeout: 200000 }] }, /timeout 은 0~180000/)
  bad({ steps: [{ dev: 'A', expect: 'notification', since: 'run' }] }, /since/)
  bad({ steps: [{ dev: 'A', expect: 'notification', textMatches: '(' }] }, /textMatches 정규식/)
  bad({ steps: [{ dev: 'A', expect: 'noNotification', channel: '' }] }, /channel/)
  bad({ steps: [{ expect: 'micActive' }] }, /dev/)
  bad({ steps: [{ dev: 'A', expect: 'number', sel: { text: 'x' }, op: '==', value: 1 }] }, /op 는 eq/)
  bad({ steps: [{ dev: 'A', expect: 'number', sel: { text: 'x' } }] }, /하나만/)
  bad({ steps: [{ dev: 'A', expect: 'number', sel: { text: 'x' }, value: 1, var: 'a' }] }, /하나만/)
  bad({ steps: [{ dev: 'A', expect: 'number', sel: { text: 'x' }, var: '$var.a' }] }, /var 는/)
  bad({ steps: [{ dev: 'A', expect: 'number', sel: { text: 'x' }, value: 1, match: '(' }] }, /match 정규식/)
  // 로그 판정
  assert.deepStrictEqual(validateScenario({ ...good, steps: [
    { dev: 'A', expect: 'log', event: 'rxStart' },
    { dev: 'B', expect: 'log', match: 'Synthesize\\] request = ko-KR', count: 2, since: 'item', timeout: 20000 },
    { dev: 'A', expect: 'log', event: 'stale', absent: true, since: 'step' },
    { dev: 'B', expect: 'any', timeout: 15000, of: [{ expect: 'audioPlaying' }, { expect: 'log', event: 'rxStart' }, { dev: 'A', expect: 'visible', sel: { text: '수신 중' } }] },
  ] }, procs, { logEvents: ['rxStart', 'stale'] }), [])
  bad({ steps: [{ dev: 'A', expect: 'log' }] }, /하나만/)
  bad({ steps: [{ dev: 'A', expect: 'log', match: 'a', event: 'b' }] }, /하나만/)
  bad({ steps: [{ dev: 'A', expect: 'log', match: '(' }] }, /match 정규식/)
  bad({ steps: [{ dev: 'A', expect: 'log', event: 'rx-start' }] }, /event 는/)
  bad({ steps: [{ dev: 'A', expect: 'log', event: 'rxStart', count: 0 }] }, /count/)
  bad({ steps: [{ dev: 'A', expect: 'log', event: 'rxStart', count: 1.5 }] }, /count/)
  bad({ steps: [{ dev: 'A', expect: 'log', event: 'rxStart', absent: 'yes' }] }, /absent/)
  bad({ steps: [{ dev: 'A', expect: 'log', event: 'rxStart', since: 'run' }] }, /since/)
  bad({ steps: [{ dev: 'A', expect: 'log', event: 'rxStart', timeout: 999999 }] }, /timeout 은 0~180000/)
  bad({ steps: [{ expect: 'log', event: 'rxStart' }] }, /dev/)
  // 앱을 알면 모르는 이벤트 이름을 미리 잡는다 / 모르면(opt 없음) 실행 때 확인
  assert.ok(validateScenario({ ...good, steps: [{ dev: 'A', expect: 'log', event: 'nope' }] }, procs, { logEvents: ['rxStart'] }).some(e => /없는 로그 이벤트: nope/.test(e)))
  assert.deepStrictEqual(validateScenario({ ...good, steps: [{ dev: 'A', expect: 'log', event: 'nope' }] }, procs), [])
  // any 검증
  bad({ steps: [{ dev: 'A', expect: 'any', of: [{ expect: 'audioPlaying' }] }] }, /2개 이상/)
  bad({ steps: [{ dev: 'A', expect: 'any', of: [{ expect: 'audioPlaying' }, { do: 'tap', sel: { text: 'x' } }] }] }, /판정\(expect\)만/)
  bad({ steps: [{ dev: 'A', expect: 'any', of: [{ expect: 'audioPlaying' }, { expect: 'notification' }] }] }, /만 넣을 수 있습니다/)
  bad({ steps: [{ dev: 'A', expect: 'any', of: [{ expect: 'audioPlaying' }, { expect: 'log', event: 'stale', absent: true }] }] }, /absent/)
  bad({ steps: [{ dev: 'A', expect: 'any', of: [{ expect: 'audioPlaying', timeout: 100 }, { expect: 'micActive' }] }] }, /any 의 timeout/)
  bad({ steps: [{ dev: 'A', expect: 'any', of: [{ expect: 'audioPlaying' }, { expect: 'log', match: '(' }] }] }, /match 정규식/)
  bad({ steps: [{ dev: 'A', expect: 'any', of: [{ expect: 'audioPlaying' }, { dev: 'C', expect: 'micActive' }] }] }, /역할 C/)
  // exclusive: 불리언만
  assert.deepStrictEqual(validateScenario({ ...good, exclusive: true }, procs), [])
  bad({ exclusive: 'yes' }, /exclusive 는 true\/false/)
  // 통과 뒤 안정 확인·자동 미확인 기대
  assert.deepStrictEqual(validateScenario({ ...good, settle: 10000, allowBackground: true, unverified: ['소리 들림', '상대 기기 수신'], covers: '화면 표시' }, procs), [])
  assert.deepStrictEqual(validateScenario({ ...good, settle: 0, unverified: [] }, procs), [], 'settle 0 = 끔, 빈 목록 허용')
  bad({ settle: -1 }, /settle 은 0~60000/)
  bad({ settle: 120000 }, /settle 은 0~60000/)
  bad({ settle: '10s' }, /settle 은/)
  bad({ allowBackground: 'yes' }, /allowBackground 는 true\/false/)
  bad({ unverified: '소리 들림' }, /unverified 는 빈 칸이 아닌 글자 배열/)
  bad({ unverified: ['소리 들림', ' '] }, /unverified/)
  bad({ covers: ['a'] }, /covers 는 글자/)
  // manual 은 steps 가 없어도 된다 (사람이 판정)
  assert.deepStrictEqual(validateScenario({ id: 'X_1', mode: 'manual' }), [])

  // 공통 절차 펼치기: $dev 바인딩, devs 반복, 중첩
  const expanded = expandSteps(good.pre, procs)
  assert.strictEqual(expanded.length, 8, '로그인(2 + 동의 2) × A·B')
  assert.deepStrictEqual(expanded.map(s => s.dev), ['A', 'A', 'A', 'A', 'B', 'B', 'B', 'B'])
  assert.strictEqual(expanded[1].value, '$account.id', '변수는 실행할 때 바꾼다')
  assert.throws(() => expandSteps([{ use: 'loop' }], { loop: [{ use: 'loop' }] }), /너무 깊게/)
  // parallel 안의 단계도 펼친다
  const par = expandSteps([{ parallel: [{ use: '권한 동의 통과', dev: 'A' }, { dev: 'B', do: 'stop' }] }], procs)
  assert.strictEqual(par[0].parallel[0].length, 2)

  // 변수 치환
  const ctx = { dev: 'A', accounts: { A: { id: 'qa01', password: 'pw!' }, B: { id: 'qa02' } }, pkgs: { A: 'net.zerotalk.free' }, vars: { ch: 'test1' } }
  assert.strictEqual(substitute('$account.id', ctx), 'qa01')
  assert.strictEqual(substitute('$accounts.B.id 에게', ctx), 'qa02 에게')
  assert.strictEqual(substitute('$pkg', ctx), 'net.zerotalk.free')
  assert.strictEqual(substitute('채널 $var.ch', ctx), '채널 test1')
  assert.strictEqual(substitute('그냥 글자', ctx), '그냥 글자')
  assert.throws(() => substitute('$accounts.C.id', ctx), /역할 C 에 테스트 계정/)
  assert.throws(() => substitute('$account.phone', ctx), /값이 없습니다/)
  const bound = bindStep({ dev: 'B', do: 'type', value: '$account.id', sel: { text: '$var.ch' } }, ctx)
  assert.deepStrictEqual([bound.value, bound.sel.text, bound.dev], ['qa02', 'test1', 'B'], '단계의 dev 계정을 쓴다')

  // 파일 묶음
  const col = collectScenarios([
    { name: '_common.json', data: { procedures: procs } },
    { name: 'CA.json', data: [good, { id: 'ZRT_CAA_009', steps: [{ dev: 'A', do: 'tap', sel: { text: 'x' } }] }] },
    { name: 'broken.json', data: { id: 'ZRT_BAD', steps: [{ dev: 'A', do: 'fly' }] } },
  ])
  assert.deepStrictEqual([...col.scenarios.keys()], ['ZRT_CAA_008', 'ZRT_CAA_009'])
  assert.deepStrictEqual(col.scenarios.get('ZRT_CAA_009').roles, ['A'], '기본 역할 A')
  assert.ok(col.errors.some(e => e.startsWith('broken.json') && /fly/.test(e)), '잘못된 시나리오는 빼고 오류로 알린다')

  console.log('qa-scenario 자가진단 통과 — 검증·공통 절차·변수·파일 묶음')
}
