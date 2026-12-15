// QA 시나리오 실행기 — 체크리스트 항목을 차례로 돌려 Pass / Fail / Blocked / Skipped 를 낸다.
// 기기 조작은 드라이버(qa-driver.js)에, 파일 저장·사람 응답·APK 설치는 hooks 로 바깥(main.js)에 맡긴다.
// 그래서 Electron 없이 가짜 기기로 자가진단할 수 있다 (`node src/qa-runner.js`).
//
// 판정 규칙
//   - iOS 전용 항목 → Skipped
//   - 시나리오가 이 앱 타입 대상이 아님(variants) → Skipped
//   - 필요한 역할의 기기가 배정되지 않음 → Blocked (기기 부족)
//   - 사전 조건(pre) 실패 → Blocked
//   - 본 절차(steps) 실패 → Fail. 실패 순간의 스크린샷·화면 구조(계정 값·비밀번호 칸은 가림)를 남긴다
//     단 adb 가 끝내 기기를 못 찾아 실패한 것(드라이버의 "기기 연결 끊김")은 앱 문제가 아니라 Blocked(환경)
//   - 실행 중 앱이 죽음(logcat 의 FATAL EXCEPTION / ANR) → Fail (크래시)
//   - teardown 은 성공·실패·중단과 상관없이 항상 돈다. 시나리오가 끈 네트워크는 그래도 켜져 있지 않으면 되돌린다
//     권한·다른 앱 위에 표시·위치도 항목에서 처음 바꾸기 전 상태를 읽어 두고, teardown 뒤에도 다르면 되돌린다
//   - 시나리오가 없는 항목은 체크리스트 문구를 띄워 사람이 판정한다 (끄면 To do)
//   - 사람이 "확인 필요" 로 답하면 To do + hold:true (다음 실행의 기본 범위에 다시 든다)
//   - 통과 뒤 안정 확인(settle, 기본 끔): 본 절차가 통과하면 정해진 시간 동안 크래시·앱 이탈·오류 팝업을 지켜본다.
//     보이면 Fail "통과 뒤 N초 안에 …" (외부 QA 지침 §7.1: 기대 결과 직후 같은 흐름에서 진행을 막으면 Fail)
//   - 자동으로 확인하지 못한 기대(unverified): 통과 뒤 사람에게 묻는다. 물을 수 없으면 To do + hold(확인 필요)
//
// 결과 종류 (상태 글자는 그대로 두고 따로 남긴다 — 시트에 쓸지·결과표에서 어떻게 묶을지 고르는 데 쓴다)
//   blockKind  env  환경: 역할 기기 없음·테스트 계정 없음·기기 연결 끊김·APK 설치 실패
//              tool 도구: 실행기 예외(시나리오·실행기 쪽 문제)
//              app  앱: 사람이 진행 불가(Blocked)로 응답
//              pre  사전 조건(pre) 실패
//   skipKind   na    적용 대상 아님(iOS 전용·variants·적용 앱·실행 방식 "해당 없음")
//              human 사람이 건너뜀
//              step  시나리오의 skip 단계
//
// 업데이트 테스트 (run({ update: true }))
//   기존 버전 설치 → update:'before'|'both' 시나리오 → 업데이트 설치(데이터 유지) → 나머지 전부
//   'before' 단계에서 snapshot 으로 저장한 화면 글자를 'after' 단계의 sameAsSnapshot 이 비교한다.

const qx = require('./qa-xml')
const { expandSteps, bindStep } = require('./qa-scenario')
const { isIosOnly, appliesTo, execKind } = require('./qa-checklist')
const { isDisconnectMessage, filterNotifs } = require('./qa-driver')

const DEFAULT_TIMEOUT = { visible: 10000, gone: 3000, poll: 5000, notification: 30000, log: 10000, logAbsent: 3000, any: 10000 }
const NOTIF_POLL_MS = 3000   // 알림 판정은 dumpsys notification 이 무거워 다른 판정(pollMs)보다 띄엄띄엄 본다
const ACTION_SETTLE_MS = 300     // 동작 뒤 화면이 바뀔 틈. 판정 단계는 어차피 기다리며 다시 본다
const STOP_CLEANUP_WAIT_MS = 3000   // 중단 뒤 정리(teardown) 단계의 기다림 하나당 상한
const STABLE_POLL_MS = 2500     // 통과 뒤 안정 확인에서 다시 보는 간격 (앞 화면·덤프를 매번 읽는다)

class StopRun extends Error {}           // 사용자가 전체 실행을 멈췄다
class ItemBlocked extends Error {        // 사람이 이 항목을 Blocked 로 판정했다 (__skip__ / __hold__ 는 건너뜀 / 확인 필요)
  constructor(message, kind = '') { super(message); this.kind = kind }
}

// 앱 문제가 아니라 환경(기기 연결 끊김·계정 없음·기기 없음) 때문에 실패한 단계인지
const ENV_FAIL_RE = /테스트 계정이 배정되지 않았습니다|변수 \$accounts?\.[A-Za-z0-9_.]+ 의 값이 없습니다|에 기기가 배정되지 않았습니다/
function isEnvFailure(msg) { return isDisconnectMessage(msg) || ENV_FAIL_RE.test(String(msg || '')) }

const sleep = ms => new Promise(r => setTimeout(r, ms))

// logcat 줄에서 그 앱의 크래시·ANR 을 찾는다. 없으면 ''.
function detectCrash(lines, pkg) {
  const list = Array.isArray(lines) ? lines : String(lines || '').split('\n')
  for (let i = 0; i < list.length; i++) {
    const l = list[i]
    if (l.includes(`ANR in ${pkg}`)) return `ANR: ${l.trim().slice(0, 200)}`
    if (/FATAL EXCEPTION/.test(l)) {
      // 다음 몇 줄 안에 "Process: <pkg>" 가 나와야 이 앱의 크래시다
      const near = list.slice(i, i + 6).join('\n')
      if (near.includes(`Process: ${pkg}`)) return `크래시: ${(list[i + 2] || l).trim().slice(0, 200)}`
    }
    if (/Fatal signal \d+/.test(l) && l.includes(pkg)) return `네이티브 크래시: ${l.trim().slice(0, 200)}`
  }
  return ''
}

// ── 앱 로그 판정 (expect:'log') — 순수 함수 ──
// 로그 판정의 정규식을 정한다. rules = { events: { 이름: 정규식 }, ignore: [정규식] } (qa-apps logRulesFor)
// → { ok:true, re, ignore: [RegExp], what } / { ok:false, message }
// 앱 로그 이벤트(logEvents)는 앱이 logcat 에 남기는 줄이다. 배포 빌드는 남기지 않는다 —
// 단체 사용자 1.0.14(60) 배포본은 송신 24세션 동안 앱 프로세스 줄이 GC 경고 4줄뿐이었다(SM-G781N, 2026-12-15 실측).
const APP_LOG_HINT = ' — 앱 로그가 없는 배포 빌드일 수 있습니다(dev APK 로 돌려야 함)'
const APP_LOG_HINT_ABSENT = ' (배포 빌드는 앱 로그를 남기지 않아 늘 통과합니다)'
function logRuleOf(step, rules = {}) {
  const ignore = []
  for (const src of rules.ignore || []) { try { ignore.push(new RegExp(src)) } catch { } }
  if (step.event !== undefined) {
    const src = (rules.events || {})[step.event]
    if (!src) {
      const names = Object.keys(rules.events || {})
      return { ok: false, message: `이 앱에 없는 로그 이벤트: ${step.event}${names.length ? ` (있는 것: ${names.join(', ')})` : ' — 이 앱에는 로그 이벤트 사전이 없습니다(qa-apps.js logEvents)'}` }
    }
    try { return { ok: true, re: new RegExp(src), ignore, what: `이벤트 ${step.event}`, appLog: true } } catch (e) { return { ok: false, message: `로그 이벤트 ${step.event} 정규식 오류: ${e.message}` } }
  }
  try { return { ok: true, re: new RegExp(step.match), ignore, what: `/${step.match}/` } } catch (e) { return { ok: false, message: `match 정규식 오류: ${e.message}` } }
}

// 줄 배열에서 re 에 맞고 ignore 어느 것에도 안 맞는 줄. 빈 줄은 뺀다.
function matchLogLines(lines, re, ignore = []) {
  const out = []
  for (const l of lines || []) {
    if (!l || !re.test(l)) continue
    if (ignore.some(x => x.test(l))) continue
    out.push(l)
  }
  return out
}

// 로그 판정 구간의 시작 표시(logcat mark).
//   item   = 항목 시작 때 표시 / action = 직전 동작 단계 시작 때(없으면 항목 시작) / step = now(이 판정 시작 때 읽은 값)
// 표시가 없으면 null
function logStartMark(since, { itemMarks = {}, actionMarks = {} } = {}, dev, now) {
  let m
  if (since === 'item') m = itemMarks[dev]
  else if (since === 'step') m = now
  else m = actionMarks[dev] !== undefined ? actionMarks[dev] : itemMarks[dev]
  return m === undefined || m === null ? null : m
}

// 직전 동작 표시를 새로 잡지 않는 동작 — 기다림·기록·키보드 내리기 (tap 직후 sleep 을 둬도 tap 뒤 로그가 구간에 남게)
const NO_ACTION_MARK = new Set(['sleep', 'random', 'skip', 'save', 'snapshot', 'hideKeyboard'])

const LOG_SINCE_TXT = { item: '항목 시작 뒤', action: '직전 동작 뒤', step: '이 판정 시작 뒤' }
const logLine = l => String(l).trim().slice(0, 200)

// 로그·진행 표시에 쓰는 단계 이름. 입력 값은 찍지 않는다 (비밀번호일 수 있다).
function describeStep(step) {
  if (!step) return '?'
  if (step.parallel) return `동시 실행 ${step.parallel.length}갈래`
  if (step.if) return `[${step.dev || '?'}] 보이면(${qx.describeSelector(step.if)}) → ${(step.then || []).length}단계`
  if (step.unless) return `[${step.dev || '?'}] 안 보이면(${qx.describeSelector(step.unless)}) → ${(step.then || []).length}단계`
  if (step.ifNoVar) return `$var.${step.ifNoVar} 없으면 → ${(step.then || []).length}단계`
  const name = step.do || step.expect
  const parts = [step.dev ? `[${step.dev}]` : '', step.expect ? `확인:${name}` : name]
  if (step.sel) parts.push(qx.describeSelector(step.sel))
  if (step.do === 'type') parts.push(`(${String(step.value ?? '').length}자)`)
  if (step.message) parts.push(String(step.message).slice(0, 40))
  if (step.contains) parts.push(step.contains)
  for (const k of ['channel', 'titleContains', 'textContains']) if (step[k]) parts.push(`${k === 'channel' ? '' : k === 'titleContains' ? '제목:' : '내용:'}${String(step[k]).slice(0, 30)}`)
  if (step.expect === 'log') parts.push(step.event ? `이벤트:${step.event}` : `/${String(step.match ?? '').slice(0, 40)}/`, step.absent ? '없어야 함' : '', step.count > 1 ? `${step.count}건 이상` : '')
  if (step.expect === 'any') parts.push(`(${(step.of || []).map(o => o.expect === 'log' ? `log:${o.event || '정규식'}` : o.expect).join(' | ')})`)
  if (step.since) parts.push(`since:${step.since}`)
  if (step.name) parts.push(step.name)
  return parts.filter(Boolean).join(' ')
}

// 숫자 판정용: 글자에서 숫자 하나를 뽑는다. match(정규식)가 있으면 그 첫 괄호(없으면 맞은 전체)에서,
// 없으면 글자 전체에서 첫 숫자. 천 단위 쉼표는 무시한다. 못 뽑으면 null.
//   "공용 사용자 4 / 50명" → 4,  match "/\\s*(\\d+)" → 50,  "참여자 (7)" → 7
function extractNumber(text, match) {
  let src = String(text ?? '')
  if (match) {
    const m = new RegExp(match).exec(src)
    if (!m) return null
    src = m[1] ?? m[0]
  }
  const n = /-?\d[\d,]*(?:\.\d+)?/.exec(src)
  if (!n) return null
  const v = Number(n[0].replace(/,/g, ''))
  return Number.isFinite(v) ? v : null
}

const NUMBER_OP = { eq: '==', ne: '!=', gt: '>', ge: '>=', lt: '<', le: '<=' }

// 증거 XML 에서 가릴 값: 배정된 계정의 모든 글자 값 + random 으로 만든 값(임시 사용자 비밀번호일 수 있다)
function secretValues(roles, extra = []) {
  const out = []
  for (const r of Object.values(roles || {})) {
    for (const v of Object.values(r?.account || {})) if (typeof v === 'string' || typeof v === 'number') out.push(String(v))
  }
  return [...out, ...extra]
}

const visibleLabels = nodes => [...new Set((nodes || []).filter(n => n.visible && n.label).map(n => n.label.trim()).filter(Boolean))]

function compare(op, a, b) {
  switch (op) {
    case '!=': return a !== b
    case '>=': return a >= b
    case '<=': return a <= b
    case '>': return a > b
    case '<': return a < b
    default: return a === b
  }
}

// roles: { A: { driver, pkg, account, variantId, serial, model }, ... } — 배정된 역할만
// hooks: {
//   progress(evt)                         진행 알림 (화면 표시용)
//   ask(req) → Promise<answer>            사람 응답. req.kind = 'prompt' | 'ask'
//                                          prompt 응답 { action: 'continue' | 'block' | 'stop', note }
//                                          ask    응답 { result: 'Pass' | 'Fail' | 'Blocked' | 'Skipped', note } 또는 { action: 'stop' }
//   evidence(itemId, role, file, data) → Promise<저장 경로|null>
//   logcat: { mark(role) → 토큰, slice(role, 토큰) → 줄 배열 }
//   installApk(kind) → Promise<{ ok, message, skipped }>   kind = 'base' | 'update'
// }
function createRunner({ roles, scenarios, procedures = {}, hooks = {}, options = {} }) {
  const opts = { manualForUnscripted: true, launchUnscripted: true, settleMs: ACTION_SETTLE_MS, pollMs: 700, stablePollMs: STABLE_POLL_MS, askUnverified: true, notifPollMs: NOTIF_POLL_MS, stopCleanupMs: STOP_CLEANUP_WAIT_MS, ...options }
  const progress = e => { try { hooks.progress?.(e) } catch { } }
  let stopped = false
  let inTeardown = false   // teardown 중에는 멈춤 요청이 와도 끝까지 돌린다 (되돌리기를 반만 하면 기기가 이상한 상태로 남는다)
  const runVars = {}       // $var.<이름> — save 로 저장, 실행 전체에서 이어진다
  const snapshots = {}     // 이름 → { dev, labels } — 업데이트 전 단계에서 저장해 후 단계에서 비교
  const randomValues = []  // random 으로 만든 값 — 증거 XML 에서 가린다

  const checkStop = () => { if (stopped && !inTeardown) throw new StopRun('중단됨') }

  // 기다림을 끊을지 — 중단 요청 뒤에는 단계의 기다림을 바로 끊고, 정리(teardown) 중의 기다림은
  // 하나당 STOP_CLEANUP_WAIT_MS 까지만 기다린다. 예전엔 단계 사이에서만 중단을 봐서 20초짜리
  // "눌러서 말하기" 대기와 재로그인 정리가 다 끝나야 멈췄다(레인마다, 1분 넘게).
  function stopCancel() {
    const t0 = Date.now()
    return () => stopped && (!inTeardown || Date.now() - t0 > opts.stopCleanupMs)
  }

  async function wait(ms) {
    const until = Date.now() + ms
    const cancel = stopCancel()
    while (Date.now() < until) { checkStop(); if (cancel()) return; await sleep(Math.min(200, until - Date.now())) }
  }

  // cond() 가 { done:true } 를 줄 때까지 반복. 마지막 결과를 돌려준다.
  async function poll(cond, timeout, interval = opts.pollMs) {
    const until = Date.now() + timeout
    const cancel = stopCancel()
    let last
    for (;;) {
      checkStop()
      last = await cond()
      if (last.done || cancel()) return last
      if (Date.now() + interval > until) return last
      await sleep(interval)
    }
  }

  // 알림 기준 시점: 기기 시각 + 그때 떠 있던 알림 key. 알림을 올린 시각을 못 읽으면 key 로 새 알림을 가린다.
  async function notifBaseline(d, pkg) {
    const t = typeof d.deviceNowMs === 'function' ? await d.deviceNowMs() : { ok: false, message: '기기 시각 읽기 없음' }
    const l = await d.notificationList(pkg)
    return {
      nowMs: t.ok ? t.ms : null,
      keys: l.ok ? l.list.map(n => n.key) : null,
      message: [t.ok ? '' : t.message, l.ok ? '' : l.message].filter(Boolean).join(' / '),
    }
  }

  // since:'item' 알림 판정이 있는 항목만 시작 때 기준을 잡는다 — 없는 항목은 adb 를 더 부르지 않는다
  async function captureItemNotifBase(ctx, list) {
    const leaves = []
    const walk = arr => {
      for (const st of arr || []) {
        if (!st || typeof st !== 'object') continue
        if (st.parallel) for (const b of st.parallel) walk(Array.isArray(b) ? b : [b])
        if (st.then) walk(st.then)
        if ((st.expect === 'notification' || st.expect === 'noNotification') && st.since === 'item') leaves.push(st)
      }
    }
    walk(list)
    for (const st of leaves) {
      let b
      // 기준에는 dev·pkg 만 필요하다 — 걸러 낼 글자($var 등)는 항목 중에 save 로 채워질 수 있어 여기서 풀지 않는다(execStep 이 그때 푼다)
      try { b = bindStep({ dev: st.dev, pkg: st.pkg }, { dev: st.dev, accounts: ctx.accounts, pkgs: ctx.pkgs, vars: ctx.vars }) } catch { continue }
      const role = roles[b.dev]
      if (!role) continue
      const p = b.pkg || role.pkg
      const key = `${b.dev}|${p}`
      if (ctx.notifBase[key]) continue
      try { ctx.notifBase[key] = await notifBaseline(role.driver, p) } catch (e) { ctx.notifBase[key] = { nowMs: null, keys: null, message: e.message } }
    }
  }

  const notifFilterOf = s => ({ channel: s.channel, titleContains: s.titleContains, textContains: s.textContains, textMatches: s.textMatches })
  const notifWhat = s => [s.channel && `채널 ${s.channel}`, s.titleContains && `제목 "${s.titleContains}"`, s.textContains && `내용 "${s.textContains}"`, s.textMatches && `내용 /${s.textMatches}/`].filter(Boolean).join(', ') || '조건 없음'
  const notifLabel = n => `[${n.channel || '?'}] ${String(n.title ?? '')} — ${String(n.text ?? n.bigText ?? '')}`.slice(0, 80)

  function roleOf(dev) {
    const r = roles[dev]
    if (!r) throw new Error(`역할 ${dev} 에 기기가 배정되지 않았습니다`)
    return r
  }

  // adb input text 는 기기 키보드 언어를 탄다 — 삼성 키보드가 한글이면 영문이 자모로 들어간다(v55 → ㅍ55).
  // 입력란 글자에 한글이 보이면 지우고 키보드 언어를 바꿔(언어 전환 키 → 안 되면 Shift+Space) 다시 입력한다.
  // 비밀번호란은 ●● 로만 보여 확인할 수 없다 — 앞 입력란에서 언어가 바로잡히므로 순서대로 쓰면 된다.
  // 입력한 값은 메시지에 남기지 않는다 (비밀번호일 수 있다).
  async function retypeIfHangul(d, s, typed) {
    const HANGUL = /[ㄱ-ㆎ가-힣]/
    const read = async () => { const f = await d.find(s.sel); return f.ok ? String(f.node?.text ?? f.node?.label ?? '') : null }
    let text = await read()
    if (text === null || !HANGUL.test(text)) return typed
    for (const sw of ['204', 'keycombination 59 62']) {
      await d.shell(`input keyevent 123 ${Array(text.length + 4).fill(67).join(' ')}`)   // 끝으로 이동 후 지우기
      await d.shell(sw === '204' ? 'input keyevent 204' : `input ${sw}`)
      await sleep(opts.settleMs)
      const again = await d.type(s.value)
      if (!again.ok) return again
      text = await read()
      if (text !== null && !HANGUL.test(text)) return { ok: true, message: `${typed.message} — 키보드가 한글이라 영문으로 바꿔 다시 입력` }
    }
    return { ok: false, message: '키보드가 한글 상태라 영문이 자모로 입력됩니다 — 기기 키보드를 영문으로 바꿔 주세요' }
  }

  // 단계 하나. 성공이면 { ok:true, message }, 실패면 { ok:false, message }.
  async function execStep(step, ctx) {
    checkStop()
    if (step.parallel) {
      const branches = step.parallel.map(b => (Array.isArray(b) ? b : [b]))
      const results = await Promise.all(branches.map(list => runSeq(list, ctx).catch(e => {
        if (e instanceof StopRun || e instanceof ItemBlocked) throw e
        return { ok: false, message: e.message }
      })))
      const bad = results.find(r => !r.ok)
      return bad || { ok: true, message: '동시 실행 완료' }
    }
    if (step.if || step.unless || step.ifNoVar) {
      // 조건부: if = 셀렉터가 보이면(timeout 동안 기다림) / unless = 지금 안 보이면(덤프 한 번) /
      // ifNoVar = $var.<이름> 이 아직 없으면 then 을 돈다. 조건이 안 맞으면 통과(건너뜀)
      let hit
      let what
      if (step.ifNoVar) {
        hit = ctx.vars[step.ifNoVar] === undefined
        what = `$var.${step.ifNoVar} ${hit ? '없음' : '있음'}`
      } else {
        const cond = bindStep({ dev: step.dev, do: 'tap', sel: step.if || step.unless }, { dev: step.dev, accounts: ctx.accounts, pkgs: ctx.pkgs, vars: ctx.vars })
        const d = roleOf(step.dev).driver
        const seen = step.if ? (await d.waitFor(cond.sel, { timeout: step.timeout ?? 3000, cancel: stopCancel() })).ok : (await d.find(cond.sel)).ok
        hit = step.if ? seen : !seen
        what = `${seen ? '보임' : '안 보임'}: ${qx.describeSelector(cond.sel)}`
      }
      if (!hit) return { ok: true, message: `조건 안 맞음 — 건너뜀 (${what})` }
      const r = await runSeq(step.then, ctx)
      return r.ok ? { ok: true, message: `조건 맞음 (${what}) — ${step.then.length}단계 실행` } : { ok: false, message: r.message }
    }

    const s = bindStep(step, { dev: step.dev, accounts: ctx.accounts, pkgs: ctx.pkgs, vars: ctx.vars })
    const name = s.do || s.expect

    // 로그 판정 since:'action' 의 구간 시작 — 동작(사람에게 맡기는 prompt 포함) 직전에 모든 역할의 logcat 위치를 적어 둔다
    if (s.do && !NO_ACTION_MARK.has(name) && hooks.logcat && ctx.actionMarks) {
      for (const dev of Object.keys(roles)) { try { ctx.actionMarks[dev] = hooks.logcat.mark(dev) } catch { } }
    }

    // 기기를 쓰지 않는 단계
    if (name === 'sleep') { await wait(s.ms); return { ok: true, message: `${s.ms}ms 대기` } }
    if (name === 'prompt' || name === 'ask') return ask(s, ctx)
    if (name === 'skip') { ctx.skipped = s.message; ctx.skipKind = 'step'; throw new ItemBlocked('__skip__') }
    if (name === 'random') {
      const abc = 'abcdefghijkmnpqrstuvwxyz23456789'
      let v = String(s.prefix || '')
      for (let i = 0; i < (s.len || 8); i++) v += abc[Math.floor(Math.random() * abc.length)]
      ctx.vars[s.name] = v
      randomValues.push(v)
      return { ok: true, message: `$var.${s.name} = 임의 값 ${v.length}자` }
    }

    const role = roleOf(s.dev)
    const d = role.driver
    const pkg = role.pkg
    const waitOpts = { timeout: s.timeout ?? DEFAULT_TIMEOUT.visible, cancel: stopCancel() }

    if (s.do) {
      let r
      switch (name) {
        case 'tap': r = await d.tap(s.sel, waitOpts); break
        case 'longPress': r = await d.longPress(s.sel, s.ms ?? 1000, waitOpts); break
        case 'tapAt': {
          if (Array.isArray(s.xy)) {
            const p = await d.locate({ xy: s.xy })
            r = p.ok ? await d.tapAt(p.x, p.y) : p
          } else r = await d.tapAt(s.x, s.y)
          break
        }
        case 'swipe': {
          const sz = await d.screenSize()
          if (!sz.ok) { r = sz; break }
          r = await d.swipe(sz.width * s.from[0], sz.height * s.from[1], sz.width * s.to[0], sz.height * s.to[1], s.ms ?? 300)
          break
        }
        case 'scrollTo': r = await d.scrollFind(s.sel, { direction: s.direction || 'down', maxSwipes: s.maxSwipes ?? 8 }); break
        case 'type': {
          let field = null
          if (s.sel) { const t = await d.tap(s.sel, waitOpts); if (!t.ok) { r = t; break } field = t.node || null; await sleep(opts.settleMs) }
          // clear: 지금 칸 글자 수 + 여유만큼 지운다. 칸을 모르면(sel 없음) 30
          if (s.clear) {
            const n = field ? String(field.text || field.label || '').length + 4 : 30
            const c = await d.clearField(n)
            if (!c.ok) { r = c; break }
          }
          r = await d.type(s.value)
          if (r.ok && s.sel && /[A-Za-z]/.test(String(s.value))) r = await retypeIfHangul(d, s, r)
          break
        }
        case 'key': r = await d.key(s.key); break
        case 'hideKeyboard': r = await d.hideKeyboard(); break
        case 'launch': r = await d.launch(s.pkg || pkg); break
        case 'stop': r = await d.stop(s.pkg || pkg); break
        case 'clearData': {
          r = await d.clearData(s.pkg || pkg)
          // pm clear 는 런타임 권한을 초기값으로 되돌린다 — 그 전에 읽어 둔 권한 상태는 낡았고, 이 항목은 일부러 처음 상태로
          // 만든 것이라 이 앱의 권한은 이 항목에서 더는 되돌리지 않는다(되돌리면 시나리오가 준 권한을 다시 빼앗는다)
          if (r.ok) forgetPermState(ctx, s.dev, s.pkg || pkg)
          break
        }
        case 'adb': { const x = await d.shell(s.cmd); r = x.ok ? { ok: true, message: `adb: ${s.cmd}` } : x; break }
        case 'network':
          r = await d.network(s.on)
          if (r.ok) { if (s.on) delete ctx.netOff[s.dev]; else ctx.netOff[s.dev] = true }
          break
        case 'screenOff': r = await d.key('screenOff'); break
        case 'screenOn': r = await d.key('screenOn'); break
        case 'openNotifications': r = await d.notifications(true); break
        case 'closeNotifications': r = await d.notifications(false); break
        // 권한·다른 앱 위에 표시·위치: 항목에서 처음 바꾸기 전 상태를 읽어 두고 teardown 뒤 되돌린다 (restoreDeviceState)
        case 'permission': {
          const p = s.pkg || pkg
          const key = `perm:${p}:${s.perm}`
          await rememberState(ctx, s.dev, key, `${p} 권한 ${s.perm}`, d.permissionState && (() => d.permissionState(p, s.perm)),
            v => d.permission(p, s.perm, v, v ? undefined : { reset: true }))
          r = await d.permission(p, s.perm, s.grant, s.reset ? { reset: true } : undefined)
          if (r.ok) markState(ctx, s.dev, key, s.grant)
          break
        }
        case 'overlay': {
          const p = s.pkg || pkg
          const key = `overlay:${p}`
          await rememberState(ctx, s.dev, key, `${p} 다른 앱 위에 표시`, d.overlayState && (() => d.overlayState(p)),
            v => d.setOverlayMode(p, v))
          r = await d.overlay(p, s.allow)
          if (r.ok) markState(ctx, s.dev, key, s.allow ? 'allow' : 'deny', !s.allow)
          break
        }
        case 'location': {
          await rememberState(ctx, s.dev, 'location', '위치 서비스', d.locationState && (() => d.locationState()), v => d.location(v))
          r = await d.location(s.on)
          if (r.ok) markState(ctx, s.dev, 'location', s.on)
          break
        }
        case 'save': {
          // 화면에서 읽은 글자를 $var.<name> 으로 저장한다 — 지금 채널명·상대 닉네임처럼
          // 테스트 단체마다 다른 값을 시나리오에 적지 않고 쓰기 위해서다. match 가 있으면 그 정규식의
          // 첫 괄호(없으면 맞은 전체)만 저장한다.
          const f = await d.waitFor(s.sel, waitOpts)
          if (!f.ok) { r = f; break }
          let v = String(f.node?.label || '').trim()
          if (s.match) {
            const m = new RegExp(s.match).exec(v)
            if (!m) { r = { ok: false, message: `"${v}" 에서 ${s.match} 를 찾지 못했습니다` }; break }
            v = (m[1] ?? m[0]).trim()
          }
          if (!v) { r = { ok: false, message: `저장할 글자가 비어 있습니다: ${qx.describeSelector(s.sel)}` }; break }
          ctx.vars[s.name] = v
          r = { ok: true, message: `$var.${s.name} = ${v}` }
          break
        }
        case 'snapshot': {
          const dump = await d.dump()
          if (!dump.ok) { r = dump; break }
          snapshots[s.name] = { dev: s.dev, labels: visibleLabels(dump.nodes) }
          r = { ok: true, message: `화면 글자 ${snapshots[s.name].labels.length}개 저장 (${s.name})` }
          break
        }
        default: r = { ok: false, message: `모르는 동작: ${name}` }
      }
      if (r.ok) await sleep(opts.settleMs)
      return { ok: !!r.ok, message: r.message || '' }
    }

    // 판정
    switch (name) {
      case 'visible': {
        const r = await d.waitFor(s.sel, waitOpts)
        return r.ok ? { ok: true, message: `보임: ${r.node?.label || qx.describeSelector(s.sel)}` } : { ok: false, message: r.message }
      }
      case 'gone': {
        const r = await d.waitGone(s.sel, { timeout: s.timeout ?? DEFAULT_TIMEOUT.gone, cancel: stopCancel() })
        return { ok: !!r.ok, message: r.ok ? `안 보임: ${qx.describeSelector(s.sel)}` : r.message }
      }
      case 'disappears': {
        const r = await d.waitDisappear(s.sel, waitOpts)
        return { ok: !!r.ok, message: r.ok ? `사라짐: ${qx.describeSelector(s.sel)}` : r.message }
      }
      case 'activity': {
        const r = await poll(async () => {
          const a = await d.currentActivity()
          return { done: a.ok && !a.locked && a.activity.includes(s.contains), a }
        }, s.timeout ?? DEFAULT_TIMEOUT.poll)
        return r.done ? { ok: true, message: `화면: ${r.a.activity}` } : { ok: false, message: `화면이 ${s.contains} 가 아닙니다 (지금: ${r.a?.locked ? '잠금화면 — 뒤에 ' : ''}${r.a?.activity || '알 수 없음'})` }
      }
      case 'appRunning':
      case 'appNotRunning': {
        const want = name === 'appRunning'
        const r = await poll(async () => {
          const a = await d.appRunning(s.pkg || pkg)
          return { done: a.ok && a.running === want, a }
        }, s.timeout ?? DEFAULT_TIMEOUT.poll)
        return r.done ? { ok: true, message: want ? '앱 실행 중' : '앱 종료됨' }
          : { ok: false, message: want ? '앱이 실행 중이 아닙니다' : '앱이 아직 실행 중입니다' }
      }
      case 'audioPlaying':
      case 'audioSilent': {
        const want = name === 'audioPlaying'
        const r = await poll(async () => {
          const a = await d.audioPlaying(s.pkg || pkg, s.usage ? { usage: s.usage } : undefined)
          return { done: a.ok && a.playing === want, a }
        }, s.timeout ?? DEFAULT_TIMEOUT.poll)
        const u = s.usage ? ` (${s.usage})` : ''
        return r.done ? { ok: true, message: want ? `소리 재생 중${u}` : `소리 없음${u}` }
          : { ok: false, message: want ? `앱이 소리를 내지 않습니다 (재생 중인 오디오 없음${u})` : `앱이 아직 소리를 내고 있습니다${u}` }
      }
      case 'micActive':
      case 'micIdle': {
        const want = name === 'micActive'
        const r = await poll(async () => {
          const a = await d.micActive(s.pkg || pkg)
          return { done: a.ok && a.active === want, a }
        }, s.timeout ?? DEFAULT_TIMEOUT.poll)
        if (r.done) return { ok: true, message: want ? `마이크 사용 중 — 송신 (${r.a.message})` : `마이크 사용 안 함 (${r.a.message})` }
        if (!r.a?.ok) return { ok: false, message: `마이크 상태를 읽지 못했습니다: ${r.a?.message || '알 수 없음'}` }
        return { ok: false, message: want ? `앱이 마이크를 쓰고 있지 않습니다 — 송신 안 됨 (${r.a.message})` : `앱이 아직 마이크를 쓰고 있습니다 — 송신이 끝나지 않음 (${r.a.message})` }
      }
      case 'notification':
      case 'noNotification': {
        // 지금 떠 있는 알림만 본다(보관 기록 제외). since: 'item' = 항목 시작 뒤 / 'step' = 이 단계 시작 뒤에 올라온 것만.
        // noNotification 은 since 가 없으면 'step' — "기다리는 동안 새로 안 뜸" 이다.
        const want = name === 'notification'
        const p = s.pkg || pkg
        const since = s.since || (want ? '' : 'step')
        let base = null
        if (since === 'item') {
          base = ctx.notifBase?.[`${s.dev}|${p}`]
          if (!base) return { ok: false, message: '항목 시작 때 알림 기준을 잡지 못했습니다 (since: item)' }
        } else if (since === 'step') base = await notifBaseline(d, p)
        if (base && base.nowMs === null && !base.keys) return { ok: false, message: `알림 기준 시점을 잡지 못했습니다: ${base.message}` }
        const filter = notifFilterOf(s)
        const r = await poll(async () => {
          const l = await d.notificationList(p)
          if (!l.ok) return { done: false, err: l.message }
          const hit = filterNotifs(l.list, filter, base)
          return { done: hit.length > 0, hit, list: l.list }
        }, s.timeout ?? (want ? DEFAULT_TIMEOUT.notification : DEFAULT_TIMEOUT.poll), opts.notifPollMs)
        const sinceTxt = since === 'item' ? ' (항목 시작 뒤)' : since === 'step' ? ' (이 단계 시작 뒤)' : ''
        if (want) {
          if (r.done) return { ok: true, message: `알림${sinceTxt}: ${notifLabel(r.hit[0])}` }
          if (r.err) return { ok: false, message: `알림 목록을 읽지 못했습니다: ${r.err}` }
          const now = (r.list || []).map(notifLabel)
          return { ok: false, message: `알림이 오지 않았습니다${sinceTxt} — ${notifWhat(s)}. 지금 이 앱 알림 ${now.length}개${now.length ? ': ' + now.slice(0, 3).join(' / ') : ''}` }
        }
        if (r.done) return { ok: false, message: `뜨면 안 되는 알림이 떴습니다${sinceTxt}: ${notifLabel(r.hit[0])}` }
        if (r.err) return { ok: false, message: `알림 목록을 읽지 못해 판정할 수 없습니다: ${r.err}` }
        return { ok: true, message: `새 알림 없음${sinceTxt} — ${notifWhat(s)}` }
      }
      case 'log': return checkLog(s, ctx, role)
      case 'any': {
        // 판정 여럿 중 하나라도 맞으면 통과. 판정마다 한 번씩(timeout 0) 보고, 다 아니면 pollMs 뒤 다시 본다.
        // 예: 수신 확인 = 재생 감지(audioPlaying) 또는 수신 로그(log rxStart)
        const subs = (s.of || []).map(o => ({ dev: s.dev, ...o, timeout: 0 }))
        let fails = []
        const r = await poll(async () => {
          fails = []
          for (const sub of subs) {
            let x
            try { x = await execStep(sub, ctx) } catch (e) {
              if (e instanceof StopRun || e instanceof ItemBlocked) throw e
              x = { ok: false, message: e.message }
            }
            if (x.ok) return { done: true, hit: sub, message: x.message }
            fails.push(`${describeStep(sub)}: ${x.message}`)
          }
          return { done: false }
        }, s.timeout ?? DEFAULT_TIMEOUT.any)
        if (r.done) return { ok: true, message: `하나 맞음 — ${describeStep(r.hit)}: ${r.message}` }
        return { ok: false, message: `어느 것도 맞지 않았습니다 — ${fails.join(' / ')}` }
      }
      case 'number': {
        // 조작 뒤 숫자가 바뀌는 데 시간이 걸리므로 timeout 동안 다시 읽는다
        let target = s.value
        if (s.var !== undefined) {
          const saved = ctx.vars[s.var]
          const base = extractNumber(saved)
          if (base === null) return { ok: false, message: `$var.${s.var} 에 비교할 숫자가 없습니다 (save 로 먼저 저장하세요)` }
          target = base
        }
        target += s.delta || 0
        const op = s.op || 'eq'
        const r = await poll(async () => {
          const f = await d.find(s.sel)
          if (!f.ok) return { done: false, why: f.message }
          const label = String(f.node?.label || '').trim()
          const n = extractNumber(label, s.match)
          if (n === null) return { done: false, why: `"${label}" 에서 숫자를 찾지 못했습니다` }
          return { done: compare(NUMBER_OP[op], n, target), n, label }
        }, s.timeout ?? DEFAULT_TIMEOUT.poll)
        const want = `${NUMBER_OP[op]} ${target}${s.var !== undefined ? ` ($var.${s.var}${s.delta ? ` ${s.delta > 0 ? '+' : ''}${s.delta}` : ''})` : ''}`
        if (r.done) return { ok: true, message: `${r.n} ${want}` }
        if (r.n === undefined) return { ok: false, message: r.why }
        return { ok: false, message: `"${r.label}" 의 숫자 ${r.n} — 기대 ${want}` }
      }
      case 'count': {
        const dump = await d.dump()
        if (!dump.ok) return { ok: false, message: dump.message }
        const n = qx.findAll(dump.nodes, s.sel).length
        const op = s.op || '=='
        return compare(op, n, s.value)
          ? { ok: true, message: `${qx.describeSelector(s.sel)} ${n}개` }
          : { ok: false, message: `${qx.describeSelector(s.sel)} 가 ${n}개 — 기대 ${op} ${s.value}` }
      }
      case 'sameAsSnapshot': {
        const snap = snapshots[s.name]
        if (!snap) return { ok: false, message: `저장된 화면 "${s.name}" 이 없습니다 (업데이트 전 단계의 snapshot 이 실행되지 않았습니다)` }
        const dump = await d.dump()
        if (!dump.ok) return { ok: false, message: dump.message }
        const now = new Set(visibleLabels(dump.nodes))
        const ignore = (s.ignore || []).map(p => new RegExp(p))
        const missing = snap.labels.filter(l => !now.has(l) && !ignore.some(re => re.test(l)))
        return missing.length
          ? { ok: false, message: `업데이트 전에 있던 ${missing.length}개가 사라졌습니다: ${missing.slice(0, 10).join(' / ')}${missing.length > 10 ? ' …' : ''}` }
          : { ok: true, message: `업데이트 전 화면 글자 ${snap.labels.length}개 모두 있음` }
      }
      default:
        return { ok: false, message: `모르는 판정: ${name}` }
    }
  }

  // 앱 로그 판정: 항목 구간 logcat(hooks.logcat) 에서 정규식(또는 앱 로그 이벤트)에 맞는 줄을 센다.
  //   absent 아님: timeout 안에 count 건 이상 나오면 통과 / absent: timeout 동안 count 건 이상 나오면 실패
  async function checkLog(s, ctx, role) {
    const rule = logRuleOf(s, role.log)
    if (!rule.ok) return rule
    if (!hooks.logcat) return { ok: false, message: 'logcat 을 받을 수 없어 로그 판정을 할 수 없습니다' }
    const since = s.since || 'action'
    let now
    if (since === 'step') { try { now = hooks.logcat.mark(s.dev) } catch (e) { return { ok: false, message: `logcat 위치를 읽지 못했습니다: ${e.message}` } } }
    const start = logStartMark(since, { itemMarks: ctx.logMarks, actionMarks: ctx.actionMarks }, s.dev, now)
    if (start === null) return { ok: false, message: `로그 구간 시작을 잡지 못했습니다 (역할 ${s.dev}, since: ${since})` }
    const need = s.count ?? 1
    const timeout = s.timeout ?? (s.absent ? DEFAULT_TIMEOUT.logAbsent : DEFAULT_TIMEOUT.log)
    let total = 0
    const r = await poll(async () => {
      let lines = []
      try { lines = hooks.logcat.slice(s.dev, start) || [] } catch { }
      total = lines.length
      const hit = matchLogLines(lines, rule.re, rule.ignore)
      return { done: hit.length >= need, hit }
    }, timeout)
    const hit = r.hit || []
    const sinceTxt = LOG_SINCE_TXT[since]
    const cnt = need > 1 ? ` ${need}건 이상` : ''
    if (s.absent) {
      if (r.done) return { ok: false, message: `나오면 안 되는 로그가 나왔습니다(${rule.what}, ${sinceTxt}) ${hit.length}건: ${logLine(hit[0])}` }
      // 구간이 통째로 비었으면 "없음" 이 아니라 판정 불가다 — logcat 수집이 끊긴 것(USB 재연결 등)과 깨끗한 결과가 같아 보이지 않게
      if (total === 0) return { ok: false, message: `구간 logcat 이 비어 판정할 수 없습니다(${rule.what} 없어야 함, ${sinceTxt}) — logcat 수집이 끊겼을 수 있음` }
      return { ok: true, message: `로그 없음(${rule.what}${cnt}, ${sinceTxt}) — ${hit.length}건, 구간 ${total}줄${rule.appLog ? APP_LOG_HINT_ABSENT : ''}` }
    }
    if (r.done) return { ok: true, message: `로그 ${hit.length}건(${rule.what}, ${sinceTxt}): ${logLine(hit[0])}` }
    const empty = total === 0 ? ' — 구간 logcat 이 비었습니다(logcat 수집이 끊겼을 수 있음)' : ''
    return { ok: false, message: `로그가 나오지 않았습니다(${rule.what}${cnt}, ${sinceTxt}) — ${hit.length}건, 구간 ${total}줄${empty}${rule.appLog && total ? APP_LOG_HINT : ''}` }
  }

  // 기기 상태 되돌리기 — 항목에서 처음 바꾸기 직전 상태를 읽어 둔다. 드라이버에 읽기 함수가 없으면(가짜 기기 등) 기록하지 않는다.
  //   ctx.devState[dev][key] = { label, prior, last, restore(v), unknown?, message? }
  //   teardown 안에서 처음 바꾸는 값은 기록하지 않는다 — teardown 이 정한 값이 마지막이다.
  async function rememberState(ctx, dev, key, label, read, restore) {
    if (inTeardown) return
    const box = (ctx.devState[dev] ||= {})
    if (box[key] || typeof read !== 'function') return
    if (key.startsWith('perm:') && ctx.permCleared?.[`${dev}|${key.split(':')[1]}`]) return
    let v
    try { v = await read() } catch (e) { v = { ok: false, message: e.message } }
    box[key] = v?.ok ? { label, prior: v.value, restore } : { label, unknown: true, message: v?.message || '' }
  }
  //   undo: 이 값이 "되돌리기" 의 근사값일 뿐인 경우(다른 앱 위에 표시 거부 — 원래는 default 일 수 있다)
  function markState(ctx, dev, key, value, undo = false) {
    const e = ctx.devState[dev]?.[key]
    if (e) { e.last = value; e.byTeardown = inTeardown && !undo }
  }
  function forgetPermState(ctx, dev, pkg) {
    ;(ctx.permCleared ||= {})[`${dev}|${pkg}`] = true
    const box = ctx.devState[dev]
    if (!box) return
    for (const k of Object.keys(box)) if (k.startsWith(`perm:${pkg}:`)) delete box[k]
  }
  // teardown 뒤: 마지막 값이 처음 값과 다르면(= teardown 이 되돌리지 않았으면) 되돌린다. 결과는 notes 에만.
  // teardown 이 마지막으로 정한 값은 시나리오가 의도한 정리라 그대로 둔다(오버레이 거부처럼 되돌리기 근사값은 원래 값으로).
  async function restoreDeviceState(ctx, res) {
    for (const [dev, box] of Object.entries(ctx.devState)) {
      for (const e of Object.values(box)) {
        if (e.last === undefined || e.byTeardown) continue
        if (e.unknown) { res.notes.push(`역할 ${dev} ${e.label}: 바꾸기 전 상태를 읽지 못해 되돌리지 않았습니다${e.message ? ` (${e.message})` : ''}`); continue }
        if (e.last === e.prior) continue
        let r
        try { r = await e.restore(e.prior) } catch (err) { r = { ok: false, message: err.message } }
        res.notes.push(r?.ok ? `역할 ${dev} ${e.label} 을(를) 원래대로(${e.prior}) 되돌렸습니다 (시나리오가 되돌리지 않았음)` : `역할 ${dev} ${e.label} 되돌리기 실패: ${r?.message || ''}`)
      }
    }
  }

  // 사람에게 묻는 단계
  async function ask(s, ctx) {
    if (!hooks.ask) return { ok: false, message: '사람 응답을 받을 수 없습니다' }
    const kind = s.do
    progress({ type: 'waiting', itemId: ctx.item.id, kind, message: s.message })
    const a = await hooks.ask({
      kind, itemId: ctx.item.id, title: ctx.item.title, message: s.message,
      detail: { pre: ctx.item.pre || '', steps: ctx.item.steps || '', expected: ctx.item.expected || '' },
      dev: s.dev || '',
    }) || {}
    if (a.action === 'stop') { stopped = true; throw new StopRun('사용자가 중단했습니다') }
    if (kind === 'prompt') {
      if (a.action === 'block') throw new ItemBlocked(a.note ? `진행 불가: ${a.note}` : '진행할 수 없다고 응답했습니다', 'app')
      return { ok: true, message: '확인 후 계속' }
    }
    ctx.answerNote = a.note || ''
    if (a.result === 'Pass') return { ok: true, message: a.note ? `사람 판정 Pass — ${a.note}` : '사람 판정 Pass' }
    if (a.result === 'Blocked') throw new ItemBlocked(a.note || '사람 판정 Blocked', 'app')
    if (a.result === 'Skipped') { ctx.skipped = a.note || '사람이 건너뜀'; ctx.skipKind = 'human'; throw new ItemBlocked('__skip__') }
    // 확인 필요(보류): 판정하지 않고 To do 로 남긴다 — 다음 실행의 기본 범위에 다시 든다
    if (a.result === 'Hold') { ctx.hold = a.note || ''; throw new ItemBlocked('__hold__') }
    return { ok: false, message: a.note ? `사람 판정 Fail — ${a.note}` : '사람 판정 Fail' }
  }

  // 단계 목록을 차례로. 첫 실패에서 멈춘다.
  async function runSeq(list, ctx, part = 'steps') {
    for (const step of list) {
      checkStop()
      const label = describeStep(step)
      // dev: 이 단계가 조작하는 역할 — 화면에서 "지금 조작 중인 기기" 표시에 쓴다 (기기 없는 단계·동시 실행은 '')
      progress({ type: 'step', itemId: ctx.item.id, part, label, dev: step.parallel ? '' : (step.dev || '') })
      let r
      try { r = await execStep(step, ctx) } catch (e) {
        if (e instanceof StopRun || e instanceof ItemBlocked) throw e
        r = { ok: false, message: e.message }
      }
      checkStop()   // 중단으로 끊긴 기다림은 실패가 아니라 중단(To do)이다
      // optional: 기기·OS 버전에 따라 나오지 않을 수 있는 단계 (예: Android 13 미만엔 알림 권한 창이 없다)
      if (!r.ok && step.optional) {
        ctx.log.push({ part, label, ok: true, message: `건너뜀(선택 단계): ${r.message}` })
        continue
      }
      ctx.log.push({ part, label, ok: r.ok, message: r.message })
      if (!r.ok) return { ok: false, message: `${label} — ${r.message}`, step }
    }
    return { ok: true }
  }

  // 통과 뒤 안정 확인 시간(ms): 시나리오 settle → 역할 A 앱 기본값(qa-apps settleMs) → 0(끔)
  function stableMsOf(sc) {
    if (typeof sc.settle === 'number') return sc.settle
    const v = roles.A?.stable?.settleMs
    return typeof v === 'number' && v > 0 ? v : 0
  }

  // 통과 뒤 안정 확인 — 본 절차가 통과한 뒤 ms 동안 stablePollMs 간격으로
  //   ① 이 항목 구간 logcat 의 크래시·ANR ② 쓰인 역할 기기의 앞 화면이 대상 앱을 벗어남 ③ 앱의 오류 팝업(errorPopups)
  // 을 본다. 하나라도 보이면 { ok:false, message:'통과 뒤 N초 안에 …', crash? }. 중단 요청은 기다림 도중에도 먹는다(StopRun).
  // 앞 화면: 확인을 시작할 때 이미 대상 앱이 아니면(시나리오가 일부러 홈·다른 앱으로 나간 경우) 그 역할은 보지 않는다.
  async function stableCheck(sc, ctx, usedRoles, marks, ms) {
    const t0 = Date.now()
    const after = () => `통과 뒤 ${Math.max(1, Math.ceil((Date.now() - t0) / 1000))}초 안에`
    const watchFg = []
    const notes = []
    const crashOf = dev => {
      const r = roles[dev]
      if (!r?.pkg || !hooks.logcat) return ''
      let lines = []
      try { lines = hooks.logcat.slice(dev, marks[dev]) || [] } catch { }
      return detectCrash(lines, r.pkg)
    }
    // 본 절차 중에 이미 난 크래시는 끝의 크래시 확인이 알린다 — 여기서 "통과 뒤" 로 잘못 말하지 않게 뺀다
    const crashedBefore = new Set(usedRoles.filter(dev => crashOf(dev)))
    if (!sc.allowBackground) {
      for (const dev of usedRoles) {
        const r = roles[dev]
        if (!r?.pkg || typeof r.driver?.currentActivity !== 'function') continue
        const a = await r.driver.currentActivity()
        if (a?.ok && a.pkg === r.pkg) watchFg.push(dev)
        else if (a?.ok) notes.push(`역할 ${dev}: 확인 시작 때 앞 화면이 ${a.pkg} — 앱 이탈은 보지 않음`)
        else notes.push(`역할 ${dev}: 앞 화면을 읽지 못해 앱 이탈은 보지 않음`)
      }
    }
    for (;;) {
      checkStop()
      for (const dev of usedRoles) {
        if (crashedBefore.has(dev)) continue
        const crash = crashOf(dev)
        if (crash) return { ok: false, crash: true, message: `${after()} ${crash} (역할 ${dev})` }
      }
      for (const dev of watchFg) {
        const r = roles[dev]
        const a = await r.driver.currentActivity()
        if (a?.ok && a.pkg !== r.pkg) return { ok: false, message: `${after()} 앱이 앞 화면에서 벗어났습니다(역할 ${dev}, 지금: ${a.activity || a.pkg})` }
      }
      for (const dev of usedRoles) {
        const r = roles[dev]
        const popups = r?.stable?.errorPopups || []
        if (!popups.length || typeof r.driver?.dump !== 'function') continue
        const d = await r.driver.dump()
        if (!d?.ok) continue
        for (const sel of popups) {
          const n = qx.find(d.nodes || [], sel)
          if (n) return { ok: false, message: `${after()} 오류 팝업이 떴습니다(역할 ${dev}): "${String(n.label || qx.describeSelector(sel)).slice(0, 80)}"` }
        }
      }
      const left = t0 + ms - Date.now()
      if (left <= 0) break
      await wait(Math.min(opts.stablePollMs, left))
    }
    checkStop()
    const what = ['크래시', watchFg.length ? '앱 이탈' : '', usedRoles.some(d => roles[d]?.stable?.errorPopups?.length) ? '오류 팝업' : ''].filter(Boolean).join('·')
    return { ok: true, message: `${Math.round(ms / 1000)}초 동안 ${what} 없음${notes.length ? ` (${notes.join(' / ')})` : ''}` }
  }

  // 자동으로 확인하지 못한 기대 — 물을 수 있으면 사람에게, 아니면 확인 필요(hold)로 남긴다
  async function askUnverified(list, ctx) {
    const what = list.join(', ')
    if (!hooks.ask || !opts.askUnverified || stopped) {
      ctx.hold = `자동 미확인 — ${what}`
      ctx.log.push({ part: 'unverified', label: '자동 미확인 기대', ok: true, message: `사람에게 묻지 못해 확인 필요로 남김: ${what}` })
      throw new ItemBlocked('__hold__')
    }
    // 체크리스트 기대 결과는 질문 창이 detail.expected 로 함께 보여 준다
    const r = await ask({ do: 'ask', message: `자동 판정은 통과했습니다. 자동으로 확인하지 못한 기대를 확인해 주세요:\n${list.map(x => `- ${x}`).join('\n')}` }, ctx)
    ctx.log.push({ part: 'unverified', label: `자동 미확인 기대: ${what}`, ok: r.ok, message: r.message })
    return r
  }

  // 실패 순간의 증거: 쓰인 역할 기기마다 스크린샷과 화면 구조
  async function captureEvidence(item, roleList, res) {
    if (!hooks.evidence) return
    const secrets = secretValues(roles, randomValues)
    for (const dev of roleList) {
      const r = roles[dev]
      if (!r) continue
      try {
        const shot = await r.driver.screenshot()
        if (shot.ok) { const p = await hooks.evidence(item.id, dev, `${dev}-screen.png`, shot.buf); if (p) res.evidence.push(p) }
        const dump = await r.driver.dump()
        // 계정 값·비밀번호 칸(•●*)은 가리고 저장한다 — 증거는 Jira 에 첨부될 수 있다
        if (dump.ok) { const p = await hooks.evidence(item.id, dev, `${dev}-screen.xml`, qx.maskSecretsInXml(dump.xml, secrets)); if (p) res.evidence.push(p) }
      } catch (e) { res.notes.push(`증거 저장 실패(${dev}): ${e.message}`) }
    }
  }

  async function runItem(item, phase) {
    const started = Date.now()
    const res = {
      id: item.id, title: item.title || '', phase, status: 'To do', reason: '', mode: '',
      startedAt: new Date(started).toISOString(), durationMs: 0, steps: [], evidence: [], notes: [],
    }
    // extra: { blockKind } (Blocked) / { skipKind } (Skipped) / { hold: true } (To do 확인 필요)
    const done = (status, reason = '', extra = {}) => {
      res.status = status
      res.reason = reason
      Object.assign(res, extra)
      res.durationMs = Date.now() - started
      progress({ type: 'item-end', itemId: item.id, phase, status, reason, ...extra, evidence: [...res.evidence] })   // evidence: 실행 중 결과 화면용
      return res
    }
    progress({ type: 'item-start', itemId: item.id, phase, title: item.title })

    const NA = { skipKind: 'na' }
    if (isIosOnly(item)) return done('Skipped', 'iOS 전용 항목', NA)
    // 기준표 적용 체크: 이 앱(역할 A 의 타입)에서 테스트하는 항목이 아니면 건너뛴다
    if (appliesTo(item, opts.appColumn) === false) return done('Skipped', `${opts.appColumn} 적용 대상이 아닌 항목`, NA)
    const kind = execKind(item)
    if (kind === 'na') return done('Skipped', '실행 방식: 해당 없음', NA)
    const dut = roles.A
    const sc0 = scenarios.get(item.id)
    let sc = sc0
    if (!sc) {
      if (!opts.manualForUnscripted) return done('To do', '시나리오 없음')
      // 시나리오가 없는 항목: 체크리스트 문구를 보여 주고 사람이 판정한다
      sc = { id: item.id, mode: 'manual', roles: ['A'], pre: [], steps: [], teardown: [] }
    }
    res.mode = sc0 ? (sc.mode || 'auto') : 'manual'
    if (sc.variants && dut?.variantId && !sc.variants.includes(dut.variantId)) return done('Skipped', `이 앱 타입(${dut.variantId}) 대상 항목이 아닙니다`, NA)
    const missing = (sc.roles || ['A']).filter(r => !roles[r])
    if (missing.length) return done('Blocked', `기기 부족: 역할 ${missing.join('·')} 에 기기가 배정되지 않았습니다`, { blockKind: 'env' })

    // 항목 시작 전: 쓰는 역할 기기의 화면이 꺼졌으면(잠듦) 다시 깨운다 — 긴 실행 중 꺼짐 시간으로 잠들 수 있다
    for (const dev of sc.roles || ['A']) {
      const dr = roles[dev]?.driver
      if (typeof dr?.isAwake !== 'function') continue
      try {
        const w = await dr.isAwake()
        if (w?.ok && !w.awake) {
          await dr.key('screenOn')
          await dr.shell('wm dismiss-keyguard')
          res.notes.push(`역할 ${dev} 화면이 꺼져 있어(${w.state}) 다시 깨웠습니다`)
          if (opts.settleMs) await sleep(opts.settleMs)
        }
      } catch (e) { res.notes.push(`역할 ${dev} 화면 상태 확인 실패: ${e.message}`) }
    }

    // 시나리오 없는 항목: 사람이 바로 판정할 수 있게 역할 A 기기에서 대상 앱을 앞으로 띄운다.
    // 데이터는 지우지 않는다(이미 켜져 있으면 그 화면 그대로 앞으로 온다). 실패해도 판정은 그대로 진행한다.
    if (!sc0 && opts.launchUnscripted && dut?.pkg) {
      try {
        const l = await dut.driver.launch(dut.pkg)
        if (!l?.ok) res.notes.push(`앱을 앞으로 띄우지 못했습니다: ${l?.message || dut.pkg}`)
        else if (opts.settleMs) await sleep(opts.settleMs)
      } catch (e) { res.notes.push(`앱을 앞으로 띄우지 못했습니다: ${e.message}`) }
    }

    const usedRoles = sc.roles || ['A']
    progress({ type: 'item-roles', itemId: item.id, roles: usedRoles })
    const ctx = {
      // vars 는 실행 전체가 함께 쓴다 — 상대 닉네임처럼 한 번 읽은 값을 다음 항목에서 다시 읽지 않게 (ifNoVar)
      item, log: res.steps, vars: runVars, netOff: {}, devState: {}, answerNote: '', skipped: '', skipKind: '', hold: null, notifBase: {},
      accounts: Object.fromEntries(Object.entries(roles).map(([k, v]) => [k, v.account])),
      pkgs: Object.fromEntries(Object.entries(roles).map(([k, v]) => [k, v.pkg])),
    }
    const marks = {}
    for (const dev of usedRoles) { try { marks[dev] = hooks.logcat?.mark(dev) } catch { } }
    ctx.logMarks = marks        // 로그 판정 since:'item'
    ctx.actionMarks = {}        // 로그 판정 since:'action' — 동작 단계마다 새로 적는다

    let status = 'Pass'
    let reason = ''
    let blockKind = ''
    let evidenceTaken = false
    let crashReported = false   // 안정 확인에서 이미 크래시로 Fail 냈으면 끝의 크래시 확인이 사유를 겹쳐 쓰지 않게
    try {
      const pre = expandSteps(sc.pre || [], procedures)
      await captureItemNotifBase(ctx, [...pre, ...expandSteps(sc.steps || [], procedures)])
      const preR = await runSeq(pre, ctx, 'pre')
      if (!preR.ok) {
        status = 'Blocked'
        reason = `사전 조건 실패: ${preR.message}`
        blockKind = isEnvFailure(preR.message) ? 'env' : 'pre'
      } else {
        let steps = expandSteps(sc.steps || [], procedures)
        const unverified = Array.isArray(sc.unverified) ? sc.unverified.filter(x => typeof x === 'string' && x.trim()) : []
        const has = name => JSON.stringify(steps).includes(`"do":"${name}"`)
        const task = String(item.humanTask || '').trim()
        // 기준표 실행 방식이 "개입" 인데 시나리오에 사람에게 맡기는 단계가 없으면, 시작 전에 "사람이 할 일" 을 띄운다
        if (sc0 && kind === 'intervene' && task && !has('prompt') && !has('ask')) {
          steps = [{ do: 'prompt', message: `사람이 할 일: ${task}` }, ...steps]
        }
        // 사람 판정 항목(시나리오 없음·manual·기준표 "사람 판정")인데 묻는 단계가 없으면 마지막에 기대 결과로 묻는다
        if ((res.mode === 'manual' || kind === 'judge') && !has('ask')) {
          const lines = []
          if (res.mode === 'manual' && task) lines.push(`사람이 할 일: ${task}`)
          lines.push(item.expected ? `기대 결과: ${item.expected}` : (item.title || item.id))
          if (unverified.length) lines.push(`자동으로 확인하지 못한 기대:\n${unverified.map(x => `- ${x}`).join('\n')}`)
          steps = [...steps, { do: 'ask', message: lines.join('\n') }]
        }
        // 본 절차에 사람 판정(ask)이 있으면 그 답이 판정이다 — 자동 미확인 기대를 따로 다시 묻지 않는다
        const judgedByHuman = has('ask') || steps.some(x => x && x.do === 'ask')
        const r = await runSeq(steps, ctx, 'steps')
        // adb 가 끝내 기기를 못 찾은 실패·테스트 계정이 없는 실패는 앱 문제가 아니다 — Blocked(환경)
        if (!r.ok) {
          if (isDisconnectMessage(r.message)) { status = 'Blocked'; blockKind = 'env'; reason = `환경 문제(기기 연결 끊김): ${r.message}` }
          else if (isEnvFailure(r.message)) { status = 'Blocked'; blockKind = 'env'; reason = `환경 문제(계정·기기 배정): ${r.message}` }
          else { status = 'Fail'; reason = r.message }
        }
        // 통과 뒤 안정 확인 (시나리오가 있는 자동 항목만 — 사람 판정 항목은 이미 사람이 봤다)
        const stableMs = sc0 && res.mode !== 'manual' ? stableMsOf(sc) : 0
        if (status === 'Pass' && stableMs > 0) {
          const label = `통과 뒤 안정 확인 ${Math.round(stableMs / 1000)}초`
          progress({ type: 'step', itemId: item.id, part: 'settle', label, dev: '' })
          const st = await stableCheck(sc, ctx, usedRoles, marks, stableMs)
          ctx.log.push({ part: 'settle', label, ok: st.ok, message: st.message })
          if (!st.ok) { status = 'Fail'; reason = st.message; if (st.crash) crashReported = true }
        }
        // 자동으로 확인하지 못한 기대 — 통과했을 때만 묻는다(실패면 물을 필요가 없다)
        // 묻기 전에 이 항목 구간 logcat 의 크래시·ANR 부터 본다 — 이미 죽은 항목을 사람에게 묻거나 확인 필요(To do)로 덮지 않게
        if (status === 'Pass' && sc0 && unverified.length && !judgedByHuman) {
          for (const dev of usedRoles) {
            let lines = []
            try { lines = hooks.logcat?.slice(dev, marks[dev]) || [] } catch { }
            const crash = dev === 'A' || roles[dev]?.pkg ? detectCrash(lines, roles[dev]?.pkg || '') : ''
            if (crash) { status = 'Fail'; reason = crash; crashReported = true; break }
          }
        }
        if (status === 'Pass' && sc0 && unverified.length && !judgedByHuman) {
          const u = await askUnverified(unverified, ctx)
          if (!u.ok) { status = 'Fail'; reason = u.message }
        }
      }
      if (status !== 'Pass') { await captureEvidence(item, usedRoles, res); evidenceTaken = true }
    } catch (e) {
      if (e instanceof StopRun) { status = 'To do'; reason = '중단됨' }
      else if (e instanceof ItemBlocked) {
        if (e.message === '__skip__') { status = 'Skipped'; reason = ctx.skipped }
        else if (e.message === '__hold__') { status = 'To do'; reason = ctx.hold ? `확인 필요: ${ctx.hold}` : '확인 필요' }
        else { status = 'Blocked'; reason = e.message; blockKind = e.kind || 'app' }
      } else { status = 'Blocked'; reason = `실행 오류: ${e.message}`; blockKind = 'tool' }
    } finally {
      // teardown 은 무슨 일이 있어도 끝까지 돈다 (멈춤 요청은 그 뒤에 반영된다)
      inTeardown = true
      try {
        const td = expandSteps(sc.teardown || [], procedures)
        if (td.length) {
          const t = await runSeq(td, ctx, 'teardown').catch(e => ({ ok: false, message: e.message }))
          if (!t.ok) res.notes.push(`정리 단계 실패: ${t.message}`)
        }
        for (const dev of Object.keys(ctx.netOff)) {
          const n = await roles[dev]?.driver.network(true)
          res.notes.push(n?.ok ? `역할 ${dev} 네트워크를 다시 켰습니다 (시나리오가 켜지 않았음)` : `역할 ${dev} 네트워크 복구 실패: ${n?.message}`)
        }
        await restoreDeviceState(ctx, res)
      } catch (e) { res.notes.push(`정리 단계 오류: ${e.message}`) }
      inTeardown = false
    }

    // 크래시 확인 + 로그 저장
    for (const dev of usedRoles) {
      let lines = []
      try { lines = hooks.logcat?.slice(dev, marks[dev]) || [] } catch { }
      const crash = dev === 'A' || roles[dev]?.pkg ? detectCrash(lines, roles[dev]?.pkg || '') : ''
      // 확인 필요(hold)로 남은 To do 도 크래시가 있으면 Fail 로 덮는다 — 중단(To do, hold 없음)만 그대로 둔다
      if (crash && (status !== 'To do' || ctx.hold !== null) && !crashReported) {
        reason = status === 'Pass' ? crash : `${crash} / ${reason}`
        status = 'Fail'
        if (!evidenceTaken) { await captureEvidence(item, usedRoles, res); evidenceTaken = true }
      }
      if ((status === 'Fail' || status === 'Blocked') && lines.length && hooks.evidence) {
        try {
          const p = await hooks.evidence(item.id, dev, `${dev}-logcat.txt`, lines.join('\n'))
          if (p) res.evidence.push(p)
        } catch { }
      }
    }
    if (ctx.answerNote && !reason) res.notes.push(ctx.answerNote)
    const extra = {}
    if (status === 'Blocked') extra.blockKind = blockKind || 'tool'
    if (status === 'Skipped') extra.skipKind = ctx.skipKind || 'na'
    if (status === 'To do' && ctx.hold !== null) extra.hold = true
    return done(status, reason, extra)
  }

  async function wake() {
    for (const [dev, r] of Object.entries(roles)) {
      try {
        await r.driver.key('screenOn')
        await r.driver.shell('wm dismiss-keyguard')
      } catch (e) { progress({ type: 'log', message: `역할 ${dev} 화면 깨우기 실패: ${e.message}` }) }
    }
  }

  // items: 실행할 체크리스트 항목(순서대로). update: 업데이트 테스트로 돌릴지.
  async function run({ items, update = false }) {
    const results = []
    const markRest = (list, phase, status, reason, extra = {}) => {
      for (const it of list) if (!results.some(r => r.id === it.id && r.phase === phase)) results.push({ id: it.id, title: it.title || '', phase, status, reason, mode: '', durationMs: 0, steps: [], evidence: [], notes: [], ...extra })
    }
    const ENV = { blockKind: 'env' }
    await wake()
    const phaseOf = it => scenarios.get(it.id)?.update
    const runList = async (list, phase) => {
      for (const it of list) {
        if (stopped) break
        results.push(await runItem(it, phase))
      }
      if (stopped) markRest(list, phase, 'To do', '중단됨')
    }

    if (!update) {
      progress({ type: 'phase', phase: 'run', total: items.length })
      await runList(items, '')
      return { items: results, stopped }
    }

    const beforeItems = items.filter(it => ['before', 'both'].includes(phaseOf(it)))
    const afterItems = items.filter(it => phaseOf(it) !== 'before')
    progress({ type: 'phase', phase: 'install-base', total: beforeItems.length + afterItems.length })
    const base = hooks.installApk ? await hooks.installApk('base') : { ok: false, message: 'APK 설치를 할 수 없습니다' }
    if (!base.ok) {
      markRest(beforeItems, 'before', 'Blocked', `기존 버전 설치 실패: ${base.message}`, ENV)
      markRest(afterItems, 'after', 'Blocked', `기존 버전 설치 실패: ${base.message}`, ENV)
      return { items: results, stopped, message: base.message }
    }
    progress({ type: 'phase', phase: 'before', message: base.message })
    await runList(beforeItems, 'before')
    if (stopped) { markRest(afterItems, 'after', 'To do', '중단됨'); return { items: results, stopped } }

    progress({ type: 'phase', phase: 'install-update' })
    const upd = await hooks.installApk('update')
    if (!upd.ok) {
      markRest(afterItems, 'after', 'Blocked', `업데이트 설치 실패: ${upd.message}`, ENV)
      return { items: results, stopped, message: upd.message }
    }
    await wake()
    progress({ type: 'phase', phase: 'after', message: upd.message })
    await runList(afterItems, 'after')
    return { items: results, stopped }
  }

  return { run, stop() { stopped = true }, get stopped() { return stopped } }
}

// ── 기기별 동시 진행 (레인) ─────────────────────────────────────
// 기기 1대짜리 항목(시나리오 역할이 A 뿐)은 같은 앱 타입인 역할 기기(A·B·C) 모두에서 동시에 돌린다 —
// 한 기기에서만 나는 문제를 놓치지 않으려고. 각 기기는 자기 레인에서 "역할 A" 로 돈다.
// 그다음 기기 2대 이상 항목·시나리오 없는 항목(사람 판정)·업데이트 테스트는 기존 실행기로 한 번씩 돈다.
// 결과는 항목 하나로 합친다: 상태는 레인 중 가장 나쁜 것, 사유·증거는 어느 기기(역할)인지 붙여서.
const LANE_SEVERITY = { Fail: 5, Blocked: 4, 'To do': 3, Pass: 2, Skipped: 1 }

// exclusive: true — 공용 데이터(단체 설정·공지 등)를 바꾸는 항목. 기기마다 동시에 돌면 서로 덮어쓰므로 레인에 넣지 않고 한 번만 돈다
function isSingleDevice(sc) {
  if (!sc || sc.mode === 'manual' || sc.update || sc.exclusive) return false
  const r = sc.roles || ['A']
  return r.length === 1 && r[0] === 'A'
}

function mergeLaneResults(id, perLane) {
  const entries = Object.entries(perLane).filter(([, r]) => r)
  if (!entries.length) return { id, title: '', phase: '', status: 'To do', reason: '실행되지 않음', mode: '', durationMs: 0, steps: [], evidence: [], notes: [] }
  const worst = entries.reduce((a, b) => ((LANE_SEVERITY[b[1].status] || 0) > (LANE_SEVERITY[a[1].status] || 0) ? b : a))
  const [, w] = worst
  const bad = entries.filter(([, r]) => r.status !== 'Pass' && r.status !== 'Skipped')
  const reason = bad.length
    ? bad.map(([lane, r]) => `[역할 ${lane} 기기] ${r.status}${r.reason ? ` — ${r.reason}` : ''}`).join(' / ')
    : w.reason
  const out = {
    ...w,
    id,
    status: w.status,
    reason,
    durationMs: Math.max(...entries.map(([, r]) => r.durationMs || 0)),
    steps: entries.flatMap(([lane, r]) => (r.steps || []).map(s => ({ ...s, label: `[역할 ${lane} 기기] ${s.label}` }))),
    evidence: entries.flatMap(([, r]) => r.evidence || []),
    notes: entries.flatMap(([lane, r]) => (r.notes || []).map(n => `[역할 ${lane} 기기] ${n}`)),
    lanes: Object.fromEntries(entries.map(([lane, r]) => [lane, {
      status: r.status, reason: r.reason || '', durationMs: r.durationMs || 0,
      ...(r.blockKind ? { blockKind: r.blockKind } : {}), ...(r.skipKind ? { skipKind: r.skipKind } : {}), ...(r.hold ? { hold: true } : {}),
    }])),
  }
  // 결과 종류는 고른(가장 나쁜) 레인의 것만 — 다른 레인 것이 섞이지 않게
  for (const k of ['blockKind', 'skipKind', 'hold']) { if (w[k] !== undefined) out[k] = w[k]; else delete out[k] }
  return out
}

function createLaneRunner({ roles, scenarios, procedures = {}, hooks = {}, options = {} }) {
  const dut = roles.A
  const laneRoles = Object.keys(roles).filter(k => roles[k] && (k === 'A' || roles[k].variantId === dut?.variantId)).sort()
  const plain = () => createRunner({ roles, scenarios, procedures, hooks, options })
  const active = []
  let stopped = false

  // 사람 확인 창은 한 번에 하나만 — 레인들이 동시에 물으면 차례로 띄운다
  let askChain = Promise.resolve()
  const serialAsk = req => {
    // 중단 뒤에 차례가 온 질문은 띄우지 않는다 — 중단은 이미 떠 있던 질문만 끝내므로, 띄우면 아무도 답하지 않아 실행이 끝나지 않는다
    const p = askChain.then(() => (stopped ? { action: 'stop' } : hooks.ask(req)))
    askChain = p.catch(() => {})
    return p
  }

  // 레인 L 의 실행기: 기기 L 을 역할 A 로 쓰고, 알림·증거·logcat 은 원래 역할 이름(L)으로 되돌린다
  function laneRunner(L) {
    const back = d => (d === 'A' ? L : d)
    const h = {
      ...hooks,
      progress: e => {
        if (!hooks.progress || e.type === 'phase') return
        const out = { ...e, lane: L }
        if (e.dev !== undefined) out.dev = back(e.dev)
        if (e.roles) out.roles = e.roles.map(back)
        hooks.progress(out)
      },
      ask: hooks.ask && (req => serialAsk({ ...req, dev: back(req.dev || 'A'), lane: L, message: `[역할 ${L} 기기] ${req.message || ''}` })),
      evidence: hooks.evidence && ((id, dev, file, data) => hooks.evidence(id, back(dev), file.replace(/^A-/, `${L}-`), data)),
      logcat: hooks.logcat && { mark: d => hooks.logcat.mark(back(d)), slice: (d, m) => hooks.logcat.slice(back(d), m) },
    }
    return createRunner({ roles: { A: roles[L] }, scenarios, procedures, hooks: h, options })
  }

  async function run({ items, update = false }) {
    if (update || laneRoles.length < 2) {
      const r = plain(); active.push(r)
      return r.run({ items, update })
    }
    const single = items.filter(it => isSingleDevice(scenarios.get(it.id)))
    const singleIds = new Set(single.map(it => it.id))
    const rest = items.filter(it => !singleIds.has(it.id))
    hooks.progress?.({ type: 'phase', phase: 'lanes', lanes: laneRoles, total: single.length * laneRoles.length + rest.length, single: single.length, rest: rest.length })

    const perLane = {}
    let anyStopped = false
    if (single.length) {
      const outs = await Promise.all(laneRoles.map(async L => {
        const r = laneRunner(L); active.push(r)
        if (stopped) r.stop()
        const o = await r.run({ items: single })
        return [L, o]
      }))
      for (const [L, o] of outs) {
        if (o.stopped) anyStopped = true
        for (const res of o.items) (perLane[res.id] ||= {})[L] = res
      }
    }
    let restOut = { items: [], stopped: false }
    if (rest.length) {
      if (stopped || anyStopped) {
        restOut.items = rest.map(it => ({ id: it.id, title: it.title || '', phase: '', status: 'To do', reason: '중단됨', mode: '', durationMs: 0, steps: [], evidence: [], notes: [] }))
        restOut.stopped = true
      } else {
        hooks.progress?.({ type: 'phase', phase: 'shared' })
        const r = plain(); active.push(r)
        restOut = await r.run({ items: rest })
      }
    }
    const restById = new Map(restOut.items.map(r => [r.id, r]))
    const merged = items.map(it => (singleIds.has(it.id) ? mergeLaneResults(it.id, perLane[it.id] || {}) : restById.get(it.id))).filter(Boolean)
    return { items: merged, stopped: stopped || anyStopped || restOut.stopped }
  }

  return {
    run,
    stop() { stopped = true; for (const r of active) r.stop() },
    get stopped() { return stopped },
    lanes: laneRoles,
  }
}

module.exports = { createRunner, createLaneRunner, isSingleDevice, mergeLaneResults, detectCrash, describeStep, extractNumber, secretValues, isEnvFailure, logRuleOf, matchLogLines, logStartMark }

// ── 자가진단 (가짜 기기) ────────────────────────────────────────
if (require.main === module) {
  const assert = require('assert')

  // 화면 = 글자 목록. tap 하면 transitions[글자] 로 화면이 바뀐다.
  function fakeDevice(name, { screens, start, transitions = {}, crashOnTap = '' } = {}) {
    const st = { screen: start, net: true, taps: [], typed: [], shell: [], keys: [], running: true, playing: false, logs: [], screenshots: 0, launches: 0 }
    const node = l => ({ text: l, desc: '', label: l, id: '', cls: 'android.widget.Button', visible: true, enabled: true, checked: false, clickable: true, cx: 10, cy: 10, bounds: { x1: 0, y1: 0, x2: 20, y2: 20 } })
    const nodes = () => (screens[st.screen] || []).map(node)
    const find = sel => qx.find(nodes(), sel)
    const d = {
      st,
      async dump() { return { ok: true, xml: `<hierarchy>${st.screen}</hierarchy>`, nodes: nodes() } },
      async waitFor(sel) { const n = find(sel); return n ? { ok: true, node: n } : { ok: false, message: `요소 없음: ${qx.describeSelector(sel)}` } },
      async find(sel) { const n = find(sel); return n ? { ok: true, node: n } : { ok: false, message: `요소 없음: ${qx.describeSelector(sel)}` } },
      async waitGone(sel) { return find(sel) ? { ok: false, message: '보이면 안 되는 요소' } : { ok: true } },
      async waitDisappear(sel) { return find(sel) ? { ok: false, message: '사라지지 않음' } : { ok: true } },
      async tap(sel) {
        const n = find(sel)
        if (!n) return { ok: false, message: `요소 없음: ${qx.describeSelector(sel)}` }
        st.taps.push(n.label)
        if (crashOnTap === n.label) { st.logs.push('E AndroidRuntime: FATAL EXCEPTION: main', 'E AndroidRuntime: Process: net.app, PID: 1', 'E AndroidRuntime: java.lang.NullPointerException') }
        if (transitions[n.label]) st.screen = transitions[n.label]
        return { ok: true, x: 10, y: 10, node: n }
      },
      async longPress(sel, ms) { st.playing = true; return d.tap(sel) },
      async type(v) { st.typed.push(v); return { ok: true, message: `텍스트 입력 (${String(v).length}자)` } },
      async key(k) { st.keys.push(k); return { ok: true } },
      async clearField(n) { st.cleared = (st.cleared || []).concat(n); return { ok: true, message: `입력칸 비우기 (DEL ${n}회)` } },
      async hideKeyboard() { st.keys.push('hideKeyboard'); return { ok: true, message: '키보드 닫음 (ESC)' } },
      async shell(c) { st.shell.push(c); return { ok: true, out: '' } },
      async network(on) { st.net = on; return { ok: true } },
      async launch() { st.running = true; st.launches++; return { ok: true } },
      async stop() { st.running = false; return { ok: true } },
      async clearData() { return { ok: true } },
      async appRunning() { return { ok: true, running: st.running } },
      async audioPlaying(pkg, o) { st.audioOpts = o; return { ok: true, playing: st.playing } },
      async currentActivity() { return { ok: true, pkg: 'net.app', activity: 'net.app.MainActivity' } },
      async screenshot() { st.screenshots++; return { ok: true, buf: Buffer.from('PNG') } },
      async screenSize() { return { ok: true, width: 1000, height: 2000 } },
      async locate(sel) { return { ok: true, x: 500, y: 1000 } },
      async tapAt() { return { ok: true } },
      async swipe() { return { ok: true } },
      async scrollFind(sel) { return d.waitFor(sel) },
      async notifications() { return { ok: true } },
      async permission(pkg, perm, grant, o) { st.perm = { perm, grant, o }; return { ok: true } },
      async overlay() { return { ok: true } },
      async location() { return { ok: true } },
    }
    return d
  }

  const screens = {
    consent: ['전화번호 수집 동의', '동의하기', '앱 종료'],
    login: ['이메일 로그인', '로그인'],
    main: ['채널 test1', 'PTT'],
    receiving: ['채널 test1', '수신중'],
  }

  ;(async () => {
    const evidence = []
    const asks = []
    let answers = []
    const mk = (roleDevs, extra = {}) => {
      const roles = {}
      for (const [k, dev] of Object.entries(roleDevs)) roles[k] = { driver: dev, pkg: 'net.app', account: { id: `qa_${k}`, password: 'pw' }, variantId: 'free', ...(extra.roleExtra || {}) }
      return createRunner({
        roles,
        scenarios: extra.scenarios,
        procedures: extra.procedures || {},
        options: { settleMs: 0, pollMs: 10, ...extra.options },
        hooks: {
          evidence: async (id, dev, file, data) => { evidence.push(`${id}/${file}`); return `${id}/${file}` },
          ask: async req => { asks.push(req); return answers.shift() || { result: 'Pass' } },
          logcat: { mark: dev => roleDevs[dev].st.logs.length, slice: (dev, m) => roleDevs[dev].st.logs.slice(m) },
          installApk: extra.installApk,
          progress: extra.progress,
        },
      })
    }
    const procedures = {
      '권한 동의 통과': [{ dev: '$dev', do: 'tap', sel: { text: '동의하기' } }],
      '로그인': [{ dev: '$dev', do: 'type', value: '$account.id' }, { dev: '$dev', do: 'tap', sel: { text: '로그인' } }],
    }
    const scenarios = new Map(Object.entries({
      PASS_1: { id: 'PASS_1', roles: ['A'], pre: [{ use: '권한 동의 통과', dev: 'A' }], steps: [{ dev: 'A', expect: 'visible', sel: { text: '이메일 로그인' } }], teardown: [] },
      FAIL_1: {
        id: 'FAIL_1', roles: ['A'], pre: [],
        steps: [{ dev: 'A', do: 'network', on: false }, { dev: 'A', expect: 'visible', sel: { text: '없는 문구' }, timeout: 10 }],
        teardown: [{ dev: 'A', do: 'adb', cmd: 'echo teardown' }],
      },
      PRE_FAIL: { id: 'PRE_FAIL', roles: ['A'], pre: [{ dev: 'A', do: 'tap', sel: { text: '없는 버튼' }, timeout: 10 }], steps: [{ dev: 'A', do: 'stop' }], teardown: [] },
      TWO_DEV: {
        id: 'TWO_DEV', roles: ['A', 'B'], pre: [],
        steps: [{ parallel: [{ dev: 'B', do: 'longPress', sel: { text: 'PTT' }, ms: 10 }, [{ dev: 'A', do: 'sleep', ms: 5 }, { dev: 'A', expect: 'visible', sel: { text: '채널 test1' } }]] }, { dev: 'B', expect: 'audioPlaying', timeout: 50 }],
        teardown: [],
      },
      ADMIN_ONLY: { id: 'ADMIN_ONLY', roles: ['A'], variants: ['admin'], steps: [{ dev: 'A', do: 'stop' }], pre: [], teardown: [] },
      NO_ACCOUNT: { id: 'NO_ACCOUNT', roles: ['A'], pre: [{ dev: 'A', do: 'type', value: '$account.phone' }], steps: [{ dev: 'A', do: 'stop' }], teardown: [] },
      CRASH: { id: 'CRASH', roles: ['A'], pre: [], steps: [{ dev: 'A', do: 'tap', sel: { text: '동의하기' } }], teardown: [] },
      SEMI: { id: 'SEMI', mode: 'semi', roles: ['A'], pre: [], steps: [{ do: 'prompt', message: '관리자 페이지에서 재시작 요청을 보내 주세요' }, { dev: 'A', expect: 'appRunning' }], teardown: [] },
      RAND: { id: 'RAND', roles: ['A'], pre: [], steps: [{ do: 'random', name: 'pw', prefix: 'qa', len: 6 }, { dev: 'A', do: 'type', value: '$var.pw' }], teardown: [] },
      SKIP_IF: { id: 'SKIP_IF', roles: ['A'], pre: [], steps: [{ unless: { text: '없는 메뉴' }, dev: 'A', then: [{ do: 'skip', message: '이 계정에는 메뉴 권한이 없습니다' }] }, { dev: 'A', do: 'stop' }], teardown: [{ dev: 'A', do: 'launch' }] },
      COUNT: { id: 'COUNT', roles: ['A'], pre: [], steps: [{ dev: 'A', expect: 'count', sel: { class: 'Button' }, op: '>=', value: 3 }], teardown: [] },
      DISAPPEAR: { id: 'DISAPPEAR', roles: ['A'], pre: [], steps: [{ dev: 'A', do: 'tap', sel: { text: '동의하기' } }, { dev: 'A', expect: 'disappears', sel: { text: '동의하기' } }, { dev: 'A', expect: 'disappears', sel: { text: '로그인' }, timeout: 10 }], teardown: [] },
      SAVE: {
        id: 'SAVE', roles: ['A', 'B'], pre: [],
        steps: [{ dev: 'A', do: 'save', name: 'ch', sel: { textMatches: '^채널 ' }, match: '^채널 (.+)$' }, { dev: 'B', expect: 'visible', sel: { text: '채널 $var.ch' } }],
        teardown: [],
      },
      SAVE_MISS: { id: 'SAVE_MISS', roles: ['A'], pre: [], steps: [{ dev: 'A', do: 'save', name: 'x', sel: { text: 'PTT' }, match: '^\d+$' }], teardown: [] },
    }))

    // ── 일반 실행 ──
    const A = fakeDevice('A', { screens, start: 'consent', transitions: { 동의하기: 'login' } })
    const B = fakeDevice('B', { screens, start: 'main' })
    const r1 = await mk({ A, B }, { scenarios, procedures }).run({ items: [
      { id: 'PASS_1', title: '동의 후 로그인 화면' },
      { id: 'FAIL_1', title: '없는 문구' },
      { id: 'PRE_FAIL' },
      { id: 'IOS_1', platform: 'iOS' },
      { id: 'ADMIN_ONLY' },
      { id: 'NO_ACCOUNT' },
      { id: 'UNSCRIPTED', title: '진동이 울린다', expected: '진동이 1회 울린다' },
    ] })
    const by = id => r1.items.find(i => i.id === id)
    assert.strictEqual(by('PASS_1').status, 'Pass', JSON.stringify(by('PASS_1')))
    assert.strictEqual(A.st.taps[0], '동의하기', '공통 절차로 동의하기를 눌렀다')
    assert.strictEqual(by('FAIL_1').status, 'Fail')
    assert.ok(by('FAIL_1').reason.includes('없는 문구'), by('FAIL_1').reason)
    assert.ok(by('FAIL_1').evidence.includes('FAIL_1/A-screen.png') && by('FAIL_1').evidence.includes('FAIL_1/A-screen.xml'), '실패 증거')
    assert.ok(A.st.shell.includes('echo teardown'), '실패해도 teardown 은 돈다')
    assert.strictEqual(A.st.net, true, '시나리오가 끈 네트워크를 되돌린다')
    assert.ok(by('FAIL_1').notes.some(n => n.includes('네트워크를 다시 켰습니다')))
    assert.strictEqual(by('PRE_FAIL').status, 'Blocked')
    assert.ok(by('PRE_FAIL').reason.startsWith('사전 조건 실패'))
    assert.strictEqual(by('IOS_1').status, 'Skipped')
    assert.strictEqual(by('ADMIN_ONLY').status, 'Skipped', '이 타입 대상 아님')
    assert.strictEqual(by('NO_ACCOUNT').status, 'Blocked')
    assert.ok(/계정|값이 없습니다/.test(by('NO_ACCOUNT').reason), by('NO_ACCOUNT').reason)
    assert.strictEqual(by('UNSCRIPTED').status, 'Pass', '시나리오 없는 항목은 사람 판정 (기본 응답 Pass)')
    assert.strictEqual(by('UNSCRIPTED').mode, 'manual')
    assert.strictEqual(A.st.launches, 1, '시나리오 없는 항목은 판정 전에 앱을 앞으로 띄운다 (시나리오 있는 항목은 띄우지 않는다)')
    {
      const A3 = fakeDevice('A', { screens, start: 'main' })
      A3.launch = async () => ({ ok: false, message: '실행 실패' })
      const r = await mk({ A: A3 }, { scenarios: new Map() }).run({ items: [{ id: 'U2', expected: '보인다' }] })
      assert.strictEqual(r.items[0].status, 'Pass', '앱을 못 띄워도 사람 판정은 진행한다')
      assert.ok(r.items[0].notes.some(n => n.includes('앞으로 띄우지 못했습니다')))
      const A4 = fakeDevice('A', { screens, start: 'main' })
      await mk({ A: A4 }, { scenarios: new Map(), options: { launchUnscripted: false } }).run({ items: [{ id: 'U3' }] })
      assert.strictEqual(A4.st.launches, 0, 'launchUnscripted: false 면 띄우지 않는다')
    }

    // ── 기준표 적용 체크 · 실행 방식 ──
    {
      const A2 = fakeDevice('A', { screens, start: 'consent', transitions: { 동의하기: 'login' } })
      const sc2 = new Map([...scenarios,
        ['INTERVENE', { id: 'INTERVENE', roles: ['A'], pre: [], steps: [{ dev: 'A', expect: 'appRunning' }], teardown: [] }],
        ['JUDGE', { id: 'JUDGE', roles: ['A'], pre: [], steps: [{ dev: 'A', expect: 'appRunning' }], teardown: [] }],
      ])
      const before = asks.length
      const r = await mk({ A: A2 }, { scenarios: sc2, options: { appColumn: 'AOS 무료' } }).run({ items: [
        { id: 'NOT_MINE', targets: ['AOS 단체 관리자', 'iOS 단체 관리자'] },
        { id: 'NA', targets: ['AOS 무료'], execMode: '해당 없음' },
        { id: 'INTERVENE', targets: ['AOS 무료'], execMode: '개입', humanTask: '담당자에게 공지 등록 요청' },
        { id: 'JUDGE', targets: ['AOS 무료'], execMode: '사람 판정', expected: '소리가 커진다' },
        { id: 'MANUAL_T', targets: ['AOS 무료'], execMode: '수동', humanTask: '블루투스 이어폰 연결', expected: '이어폰으로 들린다' },
        { id: 'UNKNOWN_T', targets: null, title: '대상 정보 없음' },
      ] })
      const b2 = id => r.items.find(i => i.id === id)
      assert.strictEqual(b2('NOT_MINE').status, 'Skipped', '적용 체크가 없는 앱은 건너뛴다')
      assert.ok(b2('NOT_MINE').reason.includes('AOS 무료'))
      assert.strictEqual(b2('NA').status, 'Skipped')
      assert.strictEqual(b2('INTERVENE').status, 'Pass')
      assert.strictEqual(b2('JUDGE').status, 'Pass')
      assert.strictEqual(b2('UNKNOWN_T').status, 'Pass', '적용 정보가 없으면 거르지 않는다 (사람 판정)')
      const got = asks.slice(before)
      assert.deepStrictEqual(got.map(a => a.kind), ['prompt', 'ask', 'ask', 'ask'], JSON.stringify(got))
      assert.ok(got[0].message.includes('담당자에게 공지 등록 요청'), '개입: 사람이 할 일을 먼저 띄운다')
      assert.ok(got[1].message.includes('소리가 커진다'), '사람 판정: 조작 뒤 기대 결과로 묻는다')
      assert.ok(got[2].message.includes('블루투스 이어폰 연결') && got[2].message.includes('이어폰으로 들린다'), '수동: 할 일 + 기대 결과')
    }
    const unscriptedAsk = asks.find(a => a.itemId === 'UNSCRIPTED')
    assert.ok(unscriptedAsk && unscriptedAsk.message.includes('진동이 1회') && unscriptedAsk.detail.expected === '진동이 1회 울린다', '체크리스트 문구를 보여 준다')
    assert.ok(!JSON.stringify(r1).includes('"pw"'), '비밀번호가 결과에 남지 않는다')

    // optional 단계: 없으면 건너뛰고 다음 단계로
    const optSc = new Map([['OPT', { id: 'OPT', roles: ['A'], pre: [], steps: [
      { dev: 'A', do: 'tap', sel: { text: '알림 허용' }, timeout: 10, optional: true },
      { dev: 'A', expect: 'visible', sel: { text: 'PTT' } },
    ], teardown: [] }]])
    const rOpt = await mk({ A: fakeDevice('A', { screens, start: 'main' }) }, { scenarios: optSc }).run({ items: [{ id: 'OPT' }] })
    assert.strictEqual(rOpt.items[0].status, 'Pass', JSON.stringify(rOpt.items[0]))
    assert.ok(rOpt.items[0].steps[0].message.startsWith('건너뜀'))

    // ── 다중 기기·병렬·오디오, 기기 부족, 크래시, 반자동, 개수 ──
    const A2 = fakeDevice('A', { screens, start: 'main', crashOnTap: '' })
    const B2 = fakeDevice('B', { screens, start: 'main' })
    const r2 = await mk({ A: A2, B: B2 }, { scenarios, procedures }).run({ items: [{ id: 'TWO_DEV' }, { id: 'COUNT' }] })
    // disappears — 조작 뒤 사라지면 통과, 남아 있으면 실패
    const rDis = await mk({ A: fakeDevice('A', { screens, start: 'consent', transitions: { 동의하기: 'login' } }) }, { scenarios, procedures }).run({ items: [{ id: 'DISAPPEAR' }] })
    assert.strictEqual(rDis.items[0].status, 'Fail', '남아 있는 요소는 실패')
    assert.ok(rDis.items[0].steps.some(st => /사라짐: text="동의하기"/.test(st.message || '')), '사라진 요소는 통과')
    // save — A 화면에서 읽은 채널명을 B 판정에 쓴다. 정규식이 안 맞으면 실패
    const rSave = await mk({ A: fakeDevice('A', { screens, start: 'main' }), B: fakeDevice('B', { screens, start: 'main' }) }, { scenarios, procedures }).run({ items: [{ id: 'SAVE' }, { id: 'SAVE_MISS' }] })
    assert.deepStrictEqual(rSave.items.map(i => i.status), ['Pass', 'Fail'], 'save 로 저장한 값을 다른 기기 판정에 쓴다')
    assert.ok(rSave.items[0].steps.some(st => /\$var\.ch = test1/.test(st.message || '')), '저장 값이 기록에 남는다')
    assert.strictEqual(r2.items[0].status, 'Pass', JSON.stringify(r2.items[0]))
    assert.deepStrictEqual(B2.st.taps, ['PTT'])
    assert.strictEqual(r2.items[1].status, 'Fail', '버튼 2개 < 3')
    assert.ok(r2.items[1].reason.includes('2개'))
    const r3 = await mk({ A: fakeDevice('A', { screens, start: 'main' }) }, { scenarios }).run({ items: [{ id: 'TWO_DEV' }] })
    assert.strictEqual(r3.items[0].status, 'Blocked')
    assert.ok(r3.items[0].reason.includes('기기 부족'))
    const AC = fakeDevice('A', { screens, start: 'consent', transitions: { 동의하기: 'login' }, crashOnTap: '동의하기' })
    const r4 = await mk({ A: AC }, { scenarios }).run({ items: [{ id: 'CRASH' }] })
    assert.strictEqual(r4.items[0].status, 'Fail', '단계는 통과해도 크래시면 Fail')
    assert.ok(r4.items[0].reason.startsWith('크래시'), r4.items[0].reason)
    assert.ok(r4.items[0].evidence.some(e => e.endsWith('A-logcat.txt')), '로그 저장')
    answers = [{ action: 'continue' }]
    const r5 = await mk({ A: fakeDevice('A', { screens, start: 'main' }) }, { scenarios }).run({ items: [{ id: 'SEMI' }] })
    assert.strictEqual(r5.items[0].status, 'Pass')
    const RD = fakeDevice('A', { screens, start: 'main' })
    const rr = await mk({ A: RD }, { scenarios }).run({ items: [{ id: 'RAND' }] })
    assert.strictEqual(rr.items[0].status, 'Pass', rr.items[0].reason)
    assert.ok(/^qa[a-z0-9]{6}$/.test(RD.st.typed[0]), '임의 값이 입력된다: ' + RD.st.typed[0])
    assert.ok(!JSON.stringify(rr.items[0].steps).includes(RD.st.typed[0].slice(2)), '임의 값은 기록에 남지 않는다')
    const SKD = fakeDevice('A', { screens, start: 'main' })
    const rs = await mk({ A: SKD }, { scenarios }).run({ items: [{ id: 'SKIP_IF' }] })
    assert.strictEqual(rs.items[0].status, 'Skipped', 'skip 단계는 항목을 Skipped 로 끝낸다')
    assert.strictEqual(rs.items[0].reason, '이 계정에는 메뉴 권한이 없습니다')
    assert.ok(SKD.st.running && SKD.st.launches === 1, 'skip 뒤 남은 단계는 돌지 않고 teardown 은 돈다')
    answers = [{ action: 'block', note: '관리자 계정 없음' }]
    const r6 = await mk({ A: fakeDevice('A', { screens, start: 'main' }) }, { scenarios }).run({ items: [{ id: 'SEMI' }] })
    assert.strictEqual(r6.items[0].status, 'Blocked')
    assert.ok(r6.items[0].reason.includes('관리자 계정 없음'))
    answers = [{ result: 'Fail', note: '진동 없음' }]
    const r7 = await mk({ A: fakeDevice('A', { screens, start: 'main' }) }, { scenarios }).run({ items: [{ id: 'UNSCRIPTED', title: '진동' }] })
    assert.strictEqual(r7.items[0].status, 'Fail')
    assert.ok(r7.items[0].reason.includes('진동 없음'))

    // ── 중단: 현재 항목은 To do(중단됨), 나머지도 To do, teardown 은 돈다 ──
    answers = [{ action: 'stop' }]
    const AS = fakeDevice('A', { screens, start: 'main' })
    const stopSc = new Map([...scenarios, ['STOPPER', { id: 'STOPPER', roles: ['A'], pre: [], steps: [{ do: 'ask', message: '확인?' }], teardown: [{ dev: 'A', do: 'adb', cmd: 'echo cleanup' }] }]])
    const r8 = await mk({ A: AS }, { scenarios: stopSc }).run({ items: [{ id: 'STOPPER' }, { id: 'COUNT' }] })
    assert.strictEqual(r8.stopped, true)
    assert.deepStrictEqual(r8.items.map(i => [i.id, i.status, i.reason]), [['STOPPER', 'To do', '중단됨'], ['COUNT', 'To do', '중단됨']])
    assert.ok(AS.st.shell.includes('echo cleanup'), '중단돼도 teardown')

    // ── 중단: 긴 기다림(60초) 도중에도 바로 멈추고, 정리 단계의 기다림은 짧게 끊되 정리는 끝까지 ──
    {
      const SD = fakeDevice('A', { screens, start: 'main' })
      SD.waitFor = async (sel, { timeout = 10000, cancel } = {}) => {
        const until = Date.now() + timeout
        while (Date.now() < until) { if (cancel?.()) return { ok: false, canceled: true, message: '중단됨' }; await sleep(5) }
        return { ok: false, message: '시간 초과' }
      }
      const never = { dev: 'A', expect: 'visible', sel: { text: '안 나옴' }, timeout: 60000 }
      const slowSc = new Map([
        ['SLOW', { id: 'SLOW', roles: ['A'], pre: [], steps: [never], teardown: [{ dev: 'A', do: 'sleep', ms: 60000 }, { dev: 'A', do: 'adb', cmd: 'echo after' }, never] }],
        ['SLOW2', { id: 'SLOW2', roles: ['A'], pre: [], steps: [never], teardown: [] }],
      ])
      const sr = createRunner({ roles: { A: { driver: SD, pkg: 'net.app' } }, scenarios: slowSc, options: { settleMs: 0, pollMs: 10, stopCleanupMs: 50 }, hooks: {} })
      setTimeout(() => sr.stop(), 50)
      const t0 = Date.now()
      const so = await sr.run({ items: [{ id: 'SLOW' }, { id: 'SLOW2' }] })
      assert.ok(Date.now() - t0 < 2000, `중단이 기다림을 끊어야 함 (${Date.now() - t0}ms)`)
      assert.deepStrictEqual(so.items.map(i => [i.id, i.status, i.reason]), [['SLOW', 'To do', '중단됨'], ['SLOW2', 'To do', '중단됨']])
      assert.ok(SD.st.shell.includes('echo after'), '정리 단계는 기다림만 짧게 하고 계속 돈다')
    }
    // 레인: 중단 뒤 차례가 온 사람 확인은 띄우지 않는다 (띄우면 아무도 답하지 않아 실행이 안 끝난다)
    {
      let asked = 0
      const askSc = new Map([['ASK2', { id: 'ASK2', roles: ['A'], pre: [], steps: [{ do: 'ask', message: '확인?' }], teardown: [] }]])
      const lr = createLaneRunner({ roles: { A: { driver: fakeDevice('A', { screens, start: 'main' }), pkg: 'net.app', variantId: 'free' }, B: { driver: fakeDevice('B', { screens, start: 'main' }), pkg: 'net.app', variantId: 'free' } }, scenarios: askSc, options: { settleMs: 0, pollMs: 10 }, hooks: { ask: async () => { asked++; lr.stop(); return { action: 'stop' } } } })
      const lo = await lr.run({ items: [{ id: 'ASK2' }] })
      assert.strictEqual(asked, 1, '두 번째 레인의 질문은 띄우지 않음')
      assert.strictEqual(lo.stopped, true)
    }

    // ── 업데이트 테스트: 기존 설치 → before(스냅샷) → 업데이트 설치 → after(비교) ──
    const installs = []
    const AU = fakeDevice('A', { screens: { ...screens, history: ['기록 1', '기록 2', '설정'] }, start: 'history' })
    const updSc = new Map([
      ['U_BEFORE', { id: 'U_BEFORE', update: 'before', roles: ['A'], pre: [], steps: [{ dev: 'A', do: 'snapshot', name: '히스토리' }], teardown: [] }],
      ['U_AFTER', { id: 'U_AFTER', update: 'after', roles: ['A'], pre: [], steps: [{ dev: 'A', expect: 'sameAsSnapshot', name: '히스토리' }], teardown: [] }],
      ['U_NORMAL', { id: 'U_NORMAL', roles: ['A'], pre: [], steps: [{ dev: 'A', expect: 'visible', sel: { text: '설정' } }], teardown: [] }],
    ])
    const r9 = await mk({ A: AU }, {
      scenarios: updSc,
      installApk: async kind => {
        installs.push(kind)
        if (kind === 'update') AU.st.screen = 'history2'     // 업데이트 후 '기록 2' 가 사라진 상황
        return { ok: true, message: `${kind} 설치` }
      },
    }).run({ items: [{ id: 'U_BEFORE' }, { id: 'U_AFTER' }, { id: 'U_NORMAL' }], update: true })
    assert.deepStrictEqual(installs, ['base', 'update'], '기존 → 업데이트 순서')
    assert.deepStrictEqual(r9.items.map(i => [i.id, i.phase]), [['U_BEFORE', 'before'], ['U_AFTER', 'after'], ['U_NORMAL', 'after']])
    assert.strictEqual(r9.items[0].status, 'Pass')
    assert.strictEqual(r9.items[1].status, 'Fail', '업데이트 후 사라진 정보 → Fail')
    assert.ok(r9.items[1].reason.includes('기록 1') && r9.items[1].reason.includes('기록 2'), r9.items[1].reason)
    // 업데이트 설치 실패 → 이후 항목 Blocked
    const r10 = await mk({ A: fakeDevice('A', { screens, start: 'main' }) }, {
      scenarios: updSc, installApk: async kind => (kind === 'base' ? { ok: true } : { ok: false, message: 'INSTALL_FAILED_UPDATE_INCOMPATIBLE' }),
    }).run({ items: [{ id: 'U_BEFORE' }, { id: 'U_NORMAL' }], update: true })
    const after = r10.items.find(i => i.id === 'U_NORMAL')
    assert.strictEqual(after.status, 'Blocked')
    assert.ok(after.reason.includes('INSTALL_FAILED_UPDATE_INCOMPATIBLE'))

    // 조건부 단계: 보이면 then 실행, 안 보이면 건너뛰고 통과
    {
      const ifSc = new Map(Object.entries({
        IF_RUN: { id: 'IF_RUN', roles: ['A'], pre: [], steps: [{ if: { text: '이메일 로그인' }, dev: 'A', timeout: 10, then: [{ dev: 'A', do: 'tap', sel: { text: '로그인' } }] }, { dev: 'A', expect: 'visible', sel: { text: '채널 test1' } }], teardown: [] },
        IF_FAIL: { id: 'IF_FAIL', roles: ['A'], pre: [], steps: [{ if: { text: '이메일 로그인' }, dev: 'A', timeout: 10, then: [{ dev: 'A', do: 'tap', sel: { text: '없는 버튼' }, timeout: 10 }] }], teardown: [] },
      }))
      const IL = fakeDevice('A', { screens, start: 'login', transitions: { 로그인: 'main' } })
      const rIf = await mk({ A: IL }, { scenarios: ifSc, procedures }).run({ items: [{ id: 'IF_RUN' }] })
      assert.strictEqual(rIf.items[0].status, 'Pass', '로그인 화면이면 로그인하고 메인으로')
      assert.deepStrictEqual(IL.st.taps, ['로그인'])
      const IM = fakeDevice('A', { screens, start: 'main' })
      const rIf2 = await mk({ A: IM }, { scenarios: ifSc, procedures }).run({ items: [{ id: 'IF_RUN' }] })
      assert.strictEqual(rIf2.items[0].status, 'Pass', '이미 메인이면 건너뛴다')
      assert.deepStrictEqual(IM.st.taps, [], '조건이 안 맞으면 then 을 돌지 않는다')
      assert.ok(rIf2.items[0].steps.some(st => /조건 안 맞음/.test(st.message)))
      const rIf3 = await mk({ A: fakeDevice('A', { screens, start: 'login' }) }, { scenarios: ifSc, procedures }).run({ items: [{ id: 'IF_FAIL' }] })
      assert.strictEqual(rIf3.items[0].status, 'Fail', 'then 이 실패하면 단계 실패')
      // unless: 지금 안 보일 때만 / ifNoVar: 값이 없을 때만 — 값은 다음 항목에도 이어진다
      const unSc = new Map(Object.entries({
        UN: { id: 'UN', roles: ['A'], pre: [], steps: [{ unless: { text: '채널 test1' }, dev: 'A', then: [{ dev: 'A', do: 'tap', sel: { text: '로그인' } }] }, { dev: 'A', expect: 'visible', sel: { text: '채널 test1' } }], teardown: [] },
        NV1: { id: 'NV1', roles: ['A'], pre: [], steps: [{ ifNoVar: 'ch', then: [{ dev: 'A', do: 'tap', sel: { text: 'PTT' } }, { dev: 'A', do: 'save', name: 'ch', sel: { textMatches: '^채널 ' }, match: '^채널 (.+)$' }] }], teardown: [] },
        NV2: { id: 'NV2', roles: ['A'], pre: [], steps: [{ ifNoVar: 'ch', then: [{ dev: 'A', do: 'tap', sel: { text: 'PTT' } }] }, { dev: 'A', expect: 'visible', sel: { text: '채널 $var.ch' } }], teardown: [] },
      }))
      const UL = fakeDevice('A', { screens, start: 'login', transitions: { 로그인: 'main' } })
      const UM = fakeDevice('A', { screens, start: 'main' })
      assert.strictEqual((await mk({ A: UL }, { scenarios: unSc, procedures }).run({ items: [{ id: 'UN' }] })).items[0].status, 'Pass')
      assert.deepStrictEqual(UL.st.taps, ['로그인'], '안 보이면 then 실행')
      assert.strictEqual((await mk({ A: UM }, { scenarios: unSc, procedures }).run({ items: [{ id: 'UN' }] })).items[0].status, 'Pass')
      assert.deepStrictEqual(UM.st.taps, [], '보이면 건너뜀')
      const NV = fakeDevice('A', { screens, start: 'main' })
      const rNv = await mk({ A: NV }, { scenarios: unSc, procedures }).run({ items: [{ id: 'NV1' }, { id: 'NV2' }] })
      assert.deepStrictEqual(rNv.items.map(i => i.status), ['Pass', 'Pass'])
      assert.deepStrictEqual(NV.st.taps, ['PTT'], '값이 이미 있으면 다음 항목에서 다시 읽지 않는다')
    }

    // 한글 키보드: 영문이 자모로 들어가면 언어를 바꿔 다시 입력한다
    {
      const jamo = v => String(v).replace(/[a-z]/g, c => 'ㅁㅠㅊㅇㄷㄹㅎㅗㅑㅓㅏㅣㅡㅜㅐㅔㅂㄱㄴㅅㅕㅍㅈㅌㅛㅋ'['abcdefghijklmnopqrstuvwxyz'.indexOf(c)])
      const mkKb = switchOn => {
        const K = fakeDevice('A', { screens, start: 'main' })
        Object.assign(K.st, { field: '', hangul: true })
        K.tap = async () => ({ ok: true })
        K.type = async v => { K.st.field += K.st.hangul ? jamo(v) : v; return { ok: true, message: `텍스트 입력 (${String(v).length}자)` } }
        K.find = async () => ({ ok: true, node: { text: K.st.field, label: K.st.field } })
        K.shell = async c => {
          K.st.shell.push(c)
          if (/keyevent 123/.test(c)) K.st.field = ''
          if (c === `input ${switchOn}`) K.st.hangul = false
          return { ok: true, out: '' }
        }
        return K
      }
      const kbSc = new Map([['KB', { id: 'KB', roles: ['A'], pre: [], steps: [{ dev: 'A', do: 'type', sel: { class: 'EditText', index: 0 }, value: 'v55' }], teardown: [] }]])
      const K1 = mkKb('keyevent 204')
      const rk = await mk({ A: K1 }, { scenarios: kbSc, procedures }).run({ items: [{ id: 'KB' }] })
      assert.strictEqual(rk.items[0].status, 'Pass')
      assert.strictEqual(K1.st.field, 'v55', '언어 전환 키로 바로잡는다')
      assert.ok(!JSON.stringify(rk.items[0].steps).includes('v55'), '입력값은 기록에 남기지 않는다')
      const K2 = mkKb('keycombination 59 62')
      await mk({ A: K2 }, { scenarios: kbSc, procedures }).run({ items: [{ id: 'KB' }] })
      assert.strictEqual(K2.st.field, 'v55', '언어 전환 키가 안 먹으면 Shift+Space')
      const K3 = mkKb('없음')
      const rk3 = await mk({ A: K3 }, { scenarios: kbSc, procedures }).run({ items: [{ id: 'KB' }] })
      assert.strictEqual(rk3.items[0].status, 'Fail')
      assert.ok(/키보드를 영문으로/.test(rk3.items[0].reason))
    }

    // 기기별 동시 진행(레인): 1대 항목은 같은 타입 기기 모두에서, 2대 항목은 한 번만
    {
      const laneSc = new Map(Object.entries({
        L_ONE: { id: 'L_ONE', roles: ['A'], pre: [], steps: [{ dev: 'A', expect: 'visible', sel: { text: '채널 test1' } }], teardown: [] },
        L_DUO: { id: 'L_DUO', roles: ['A', 'B'], pre: [], steps: [{ dev: 'A', expect: 'visible', sel: { text: 'PTT' } }, { dev: 'B', expect: 'visible', sel: { text: '로그인' } }], teardown: [] },
        L_ASK: { id: 'L_ASK', mode: 'semi', roles: ['A'], pre: [], steps: [{ do: 'ask', message: '들리나요?' }], teardown: [] },
      }))
      const LA = fakeDevice('A', { screens, start: 'main' })
      const LB = fakeDevice('B', { screens, start: 'login' })   // B 에는 '채널 test1' 이 없다 → B 에서만 실패
      const LC = fakeDevice('C', { screens, start: 'main' })    // 다른 앱 타입 → 레인에서 빠진다
      const laneEv = []
      const laneAsks = []
      const laneProg = []
      let asking = 0
      const lr = createLaneRunner({
        roles: {
          A: { driver: LA, pkg: 'net.app', variantId: 'free' },
          B: { driver: LB, pkg: 'net.app', variantId: 'free' },
          C: { driver: LC, pkg: 'net.admin', variantId: 'admin' },
        },
        scenarios: laneSc,
        options: { settleMs: 0, pollMs: 10 },
        hooks: {
          evidence: async (id, dev, file) => { laneEv.push(`${id}/${dev}/${file}`); return file },
          ask: async req => {
            asking++
            assert.strictEqual(asking, 1, '사람 확인 창이 동시에 둘 뜨면 안 된다')
            laneAsks.push(req)
            await sleep(5)
            asking--
            return { result: 'Pass' }
          },
          progress: e => laneProg.push(e),
        },
      })
      assert.deepStrictEqual(lr.lanes, ['A', 'B'], '다른 앱 타입(C)은 레인에서 뺀다')
      const lo = await lr.run({ items: [{ id: 'L_ONE' }, { id: 'L_DUO' }, { id: 'L_ASK' }] })
      assert.deepStrictEqual(lo.items.map(i => i.id), ['L_ONE', 'L_DUO', 'L_ASK'], '결과는 원래 항목 순서')
      const one = lo.items[0]
      assert.strictEqual(one.status, 'Fail', '한 기기라도 실패하면 Fail')
      assert.deepStrictEqual(Object.fromEntries(Object.entries(one.lanes).map(([k, v]) => [k, v.status])), { A: 'Pass', B: 'Fail' })
      assert.ok(one.reason.startsWith('[역할 B 기기] Fail'), one.reason)
      assert.ok(laneEv.includes('L_ONE/B/B-screen.png'), `증거는 원래 역할 이름으로: ${laneEv.join(', ')}`)
      assert.ok(!laneEv.some(e => e.startsWith('L_ONE/A/')), 'Pass 한 레인은 증거가 없다')
      assert.strictEqual(lo.items[1].status, 'Pass', '2대 항목은 역할대로 한 번')
      assert.ok(!lo.items[1].lanes, '2대 항목은 레인 결과가 없다')
      assert.strictEqual(laneAsks.length, 2, '사람 판정 1대 항목은 기기마다 묻는다')
      assert.deepStrictEqual(laneAsks.map(a => a.lane).sort(), ['A', 'B'])
      assert.ok(laneAsks.every(a => a.message.startsWith(`[역할 ${a.lane} 기기]`)))
      assert.ok(laneProg.some(e => e.type === 'step' && e.lane === 'B' && e.dev === 'B'), '레인 B 의 단계는 역할 B 로 알린다')
      assert.deepStrictEqual(laneProg.find(e => e.type === 'phase' && e.phase === 'lanes'), { type: 'phase', phase: 'lanes', lanes: ['A', 'B'], total: 5, single: 2, rest: 1 })
      // 기기 하나뿐이면 기존 실행기와 같다
      const solo = await createLaneRunner({ roles: { A: { driver: fakeDevice('A', { screens, start: 'main' }), pkg: 'net.app', variantId: 'free' } }, scenarios: laneSc, options: { settleMs: 0, pollMs: 10 }, hooks: {} })
        .run({ items: [{ id: 'L_ONE' }] })
      assert.strictEqual(solo.items[0].status, 'Pass')
      assert.ok(!solo.items[0].lanes)
      // 중단: 레인 중에 멈추면 2대 항목은 To do
      const lr2 = createLaneRunner({ roles: { A: { driver: fakeDevice('A', { screens, start: 'main' }), pkg: 'net.app', variantId: 'free' }, B: { driver: fakeDevice('B', { screens, start: 'main' }), pkg: 'net.app', variantId: 'free' } }, scenarios: laneSc, options: { settleMs: 0, pollMs: 10 }, hooks: { ask: async () => { lr2.stop(); return { result: 'Pass' } } } })
      const ls = await lr2.run({ items: [{ id: 'L_ASK' }, { id: 'L_DUO' }] })
      assert.strictEqual(ls.stopped, true)
      assert.strictEqual(ls.items.find(i => i.id === 'L_DUO').status, 'To do')
    }

    // 숫자 뽑기
    assert.strictEqual(extractNumber('공용 사용자 4 / 50명'), 4)
    assert.strictEqual(extractNumber('공용 사용자 4 / 50명', '/\\s*(\\d+)'), 50)
    assert.strictEqual(extractNumber('참여자 (7)'), 7)
    assert.strictEqual(extractNumber('가입 신청 1,234건'), 1234)
    assert.strictEqual(extractNumber('-3도'), -3)
    assert.strictEqual(extractNumber('숫자 없음'), null)
    assert.strictEqual(extractNumber('참여자 (7)', '없는 (\\d+)'), null)
    assert.strictEqual(extractNumber(undefined), null)

    // number 판정 · type clear · hideKeyboard · permission reset · audio usage
    {
      const NS = fakeDevice('A', { screens: { users: ['공용 사용자 4 / 50명', '추가'], users5: ['공용 사용자 5 / 50명', '추가'], field: ['qa_old', '로그인'] }, start: 'users', transitions: { 추가: 'users5' } })
      const numSc = new Map(Object.entries({
        NUM: { id: 'NUM', roles: ['A'], pre: [], steps: [
          { dev: 'A', do: 'save', name: 'before', sel: { textContains: '공용 사용자' } },
          { dev: 'A', do: 'tap', sel: { text: '추가' } },
          { dev: 'A', expect: 'number', sel: { textContains: '공용 사용자' }, op: 'eq', var: 'before', delta: 1 },
          { dev: 'A', expect: 'number', sel: { textContains: '공용 사용자' }, match: '/\\s*(\\d+)', op: 'le', value: 50 },
        ], teardown: [] },
        NUM_FAIL: { id: 'NUM_FAIL', roles: ['A'], pre: [], steps: [{ dev: 'A', expect: 'number', sel: { textContains: '공용 사용자' }, op: 'gt', value: 10, timeout: 20 }], teardown: [] },
        NUM_NOVAR: { id: 'NUM_NOVAR', roles: ['A'], pre: [], steps: [{ dev: 'A', expect: 'number', sel: { textContains: '공용 사용자' }, op: 'eq', var: 'nothing' }], teardown: [] },
        MISC: { id: 'MISC', roles: ['A'], pre: [], steps: [
          { dev: 'A', do: 'type', sel: { text: '추가' }, value: '1', clear: true },
          { dev: 'A', do: 'type', value: '2', clear: true },
          { dev: 'A', do: 'hideKeyboard' },
          { dev: 'A', do: 'permission', perm: 'CAMERA', grant: false, reset: true },
          { dev: 'A', expect: 'audioSilent', usage: 'VOICE_COMMUNICATION', timeout: 10 },
        ], teardown: [] },
      }))
      const rn = await mk({ A: NS }, { scenarios: numSc }).run({ items: [{ id: 'NUM' }, { id: 'NUM_FAIL' }, { id: 'NUM_NOVAR' }, { id: 'MISC' }] })
      const bn = id => rn.items.find(i => i.id === id)
      assert.strictEqual(bn('NUM').status, 'Pass', JSON.stringify(bn('NUM')))
      assert.strictEqual(bn('NUM_FAIL').status, 'Fail')
      assert.ok(/숫자 5 — 기대 > 10/.test(bn('NUM_FAIL').reason), bn('NUM_FAIL').reason)
      assert.strictEqual(bn('NUM_NOVAR').status, 'Fail')
      assert.ok(/\$var\.nothing/.test(bn('NUM_NOVAR').reason))
      assert.strictEqual(bn('MISC').status, 'Pass', JSON.stringify(bn('MISC')))
      assert.deepStrictEqual(NS.st.cleared, [6, 30], 'clear: 칸 글자 수(2)+4, 칸을 모르면 30')
      assert.ok(NS.st.keys.includes('hideKeyboard'))
      assert.deepStrictEqual(NS.st.perm, { perm: 'CAMERA', grant: false, o: { reset: true } })
      assert.deepStrictEqual(NS.st.audioOpts, { usage: 'VOICE_COMMUNICATION' })
    }

    // 마이크(송신) · 알림 판정
    {
      const NF = fakeDevice('A', { screens: { main: ['보내기', 'PTT'] }, start: 'main' })
      Object.assign(NF.st, { mic: true, now: 1796977891000, notifs: [], reads: 0, nowCalls: 0, pushAt: 0, timeOk: true })
      const stale = { key: 'k-old', channel: 'chat_channel_v2', title: '지난 사람', text: '지난 메시지', bigText: null, when: null, postedMs: 1796970000000 }
      const fresh = () => ({ key: 'k-new', channel: 'chat_channel_v2', title: '홍길동', text: '새 메시지', bigText: null, when: null, postedMs: NF.st.timeOk ? NF.st.now + 500 : null })
      NF.micActive = async () => ({ ok: true, active: NF.st.mic, message: NF.st.mic ? '녹음 중' : '녹음 끝남' })
      NF.deviceNowMs = async () => { NF.st.nowCalls++; return NF.st.timeOk ? { ok: true, ms: NF.st.now } : { ok: false, message: 'date 실패' } }
      NF.notificationList = async () => {
        NF.st.reads++
        if (NF.st.pushAt && NF.st.reads === NF.st.pushAt) NF.st.notifs.push(fresh())
        return { ok: true, list: NF.st.notifs.slice() }
      }
      const baseTap = NF.tap
      NF.tap = async sel => { const r = await baseTap(sel); if (r.ok && r.node.label === '보내기') NF.st.notifs.push(fresh()); return r }
      const nfSc = new Map(Object.entries({
        MIC_ON: { id: 'MIC_ON', roles: ['A'], pre: [], steps: [{ dev: 'A', expect: 'micActive', timeout: 20 }], teardown: [] },
        MIC_STUCK: { id: 'MIC_STUCK', roles: ['A'], pre: [], steps: [{ dev: 'A', expect: 'micIdle', timeout: 20 }], teardown: [] },
        NOTI_NOW: { id: 'NOTI_NOW', roles: ['A'], pre: [], steps: [{ dev: 'A', expect: 'notification', channel: 'chat_channel', timeout: 20 }], teardown: [] },
        NOTI_STALE: { id: 'NOTI_STALE', roles: ['A'], pre: [], steps: [{ dev: 'A', expect: 'notification', channel: 'chat_channel', since: 'item', timeout: 20 }], teardown: [] },
        NOTI_ITEM: { id: 'NOTI_ITEM', roles: ['A'], pre: [], steps: [{ dev: 'A', do: 'tap', sel: { text: '보내기' } }, { dev: 'A', expect: 'notification', channel: 'chat_channel', textContains: '새', since: 'item', timeout: 20 }], teardown: [] },
        NONOTI: { id: 'NONOTI', roles: ['A'], pre: [], steps: [{ dev: 'A', expect: 'noNotification', channel: 'chat_channel', timeout: 20 }], teardown: [] },
      }))
      const nr = (ids, o = {}) => mk({ A: NF }, { scenarios: nfSc, options: { notifPollMs: 5, ...o } }).run({ items: ids.map(id => ({ id })) })
      const by = (r, id) => r.items.find(i => i.id === id)
      let r1 = await nr(['MIC_ON', 'MIC_STUCK'])
      assert.strictEqual(by(r1, 'MIC_ON').status, 'Pass', JSON.stringify(by(r1, 'MIC_ON')))
      assert.strictEqual(by(r1, 'MIC_STUCK').status, 'Fail')
      assert.ok(/송신이 끝나지 않음/.test(by(r1, 'MIC_STUCK').reason), by(r1, 'MIC_STUCK').reason)
      NF.st.mic = false
      r1 = await nr(['MIC_ON', 'MIC_STUCK'])
      assert.strictEqual(by(r1, 'MIC_ON').status, 'Fail')
      assert.ok(/송신 안 됨/.test(by(r1, 'MIC_ON').reason))
      assert.strictEqual(by(r1, 'MIC_STUCK').status, 'Pass')
      // 지난 알림만 있을 때: since 없으면 지금 떠 있는 것으로 통과, since:item 이면 Fail, noNotification 은 통과
      NF.st.notifs = [stale]
      const r2 = await nr(['NOTI_NOW', 'NOTI_STALE', 'NONOTI'])
      assert.strictEqual(by(r2, 'NOTI_NOW').status, 'Pass', JSON.stringify(by(r2, 'NOTI_NOW')))
      assert.ok(/지난 사람/.test(by(r2, 'NOTI_NOW').steps[0].message))
      assert.strictEqual(by(r2, 'NOTI_STALE').status, 'Fail')
      assert.ok(/알림이 오지 않았습니다 \(항목 시작 뒤\).*지금 이 앱 알림 1개/.test(by(r2, 'NOTI_STALE').reason), by(r2, 'NOTI_STALE').reason)
      assert.strictEqual(by(r2, 'NONOTI').status, 'Pass', JSON.stringify(by(r2, 'NONOTI')))
      // since:item — 항목 안에서 올라온 알림만 (시각 비교)
      NF.st.notifs = [stale]
      const calls0 = NF.st.nowCalls
      const r3 = await nr(['NOTI_NOW', 'NOTI_ITEM'])
      assert.strictEqual(by(r3, 'NOTI_ITEM').status, 'Pass', JSON.stringify(by(r3, 'NOTI_ITEM')))
      assert.ok(/홍길동 — 새 메시지/.test(by(r3, 'NOTI_ITEM').steps[1].message))
      assert.strictEqual(NF.st.nowCalls - calls0, 1, 'since:item 이 있는 항목만 시작 때 기기 시각을 읽는다')
      // 걸러 낼 글자가 항목 중 save 로 채워지는 $var 여도 시작 때 기준은 잡는다(기준엔 dev·pkg 만 필요)
      {
        NF.st.notifs = [stale]
        NF.st.screen = 'main'
        const vsc = new Map([['NOTI_VAR', { id: 'NOTI_VAR', roles: ['A'], pre: [], teardown: [], steps: [
          { dev: 'A', do: 'save', name: 'peerNick', sel: { text: '보내기' } },
          { dev: 'A', do: 'tap', sel: { text: '보내기' } },
          { dev: 'A', expect: 'notification', textContains: '$var.peerNick', since: 'item', timeout: 20 },
        ] }]])
        const vr = await mk({ A: NF }, { scenarios: vsc, options: { notifPollMs: 5 } }).run({ items: [{ id: 'NOTI_VAR' }] })
        // 올라온 알림 글자는 '새 메시지' 라 '보내기' 와 안 맞는다 — 기준을 못 잡았다는 실패가 아니라 "알림이 오지 않았습니다" 여야 한다
        assert.ok(!/알림 기준을 잡지 못했습니다/.test(vr.items[0].reason || ''), vr.items[0].reason)
        assert.ok(/알림이 오지 않았습니다 \(항목 시작 뒤\)/.test(vr.items[0].reason), vr.items[0].reason)
      }
      // 기기 시각을 못 읽으면 key 로 가린다
      NF.st.notifs = [stale]
      NF.st.timeOk = false
      const r4 = await nr(['NOTI_ITEM', 'NOTI_STALE'])
      assert.strictEqual(by(r4, 'NOTI_ITEM').status, 'Pass', JSON.stringify(by(r4, 'NOTI_ITEM')))
      assert.strictEqual(by(r4, 'NOTI_STALE').status, 'Fail')
      NF.st.timeOk = true
      // noNotification: 기다리는 동안 새로 뜨면 Fail (기준을 잡은 뒤 두 번째 읽기에서 올라옴)
      NF.st.notifs = [stale]
      NF.st.reads = 0
      NF.st.pushAt = 2
      const r5 = await nr(['NONOTI'])
      assert.strictEqual(r5.items[0].status, 'Fail', JSON.stringify(r5.items[0]))
      assert.ok(/뜨면 안 되는 알림이 떴습니다.*홍길동/.test(r5.items[0].reason), r5.items[0].reason)
      NF.st.pushAt = 0
      // 알림 목록을 못 읽으면 noNotification 도 통과시키지 않는다
      NF.notificationList = async () => ({ ok: false, message: 'Permission Denial', list: [] })
      const r6 = await nr(['NONOTI', 'NOTI_NOW'])
      assert.strictEqual(by(r6, 'NONOTI').status, 'Fail')
      assert.ok(/기준 시점을 잡지 못했습니다|판정할 수 없습니다/.test(by(r6, 'NONOTI').reason), by(r6, 'NONOTI').reason)
      assert.ok(/알림 목록을 읽지 못했습니다: Permission Denial/.test(by(r6, 'NOTI_NOW').reason), by(r6, 'NOTI_NOW').reason)
      assert.ok(/since:item/.test(describeStep({ dev: 'A', expect: 'notification', channel: 'chat', since: 'item' })))
    }

    // 앱 로그 판정 (expect:'log') · 여럿 중 하나 (expect:'any')
    {
      // 지침 §6.6 줄 모양 — threadtime 머리 + flutter 태그
      const L = msg => `12-14 15:29:01.123  4321  4388 I flutter : ${msg}`
      const LG = fakeDevice('A', { screens: { main: ['보내기', '수신', '저장실패'] }, start: 'main' })
      const pushOn = { 보내기: [L('[EffectSound] sendStart'), L('[EffectSound] EffectSoundType.silence')], 수신: [L('[AudioSave] 수신 스트림 시작 (key=ch1_3, senderName=테스터)'), L('[AudioOutputFfi] start(16000, 1) → 0')], 저장실패: [L('[AudioSave] ⚠️ stale 버퍼 정리')] }
      const lgTap = LG.tap
      LG.tap = async sel => { const r = await lgTap(sel); if (r.ok) LG.st.logs.push(...(pushOn[r.node.label] || [])); return r }
      const rules = { events: { sendStart: '\\[EffectSound\\] sendStart', rxStart: '\\[AudioSave\\] 수신 스트림 시작', play: '\\[AudioOutputFfi\\] start\\(', stale: 'stale 버퍼 정리' }, ignore: ['EffectSoundType\\.silence'] }
      const tap = t => ({ dev: 'A', do: 'tap', sel: { text: t } })
      const sc1 = (id, steps) => [id, { id, roles: ['A'], pre: [], steps, teardown: [] }]
      const lgSc = new Map([
        sc1('EV', [tap('보내기'), { dev: 'A', expect: 'log', event: 'sendStart', timeout: 20 }]),
        sc1('OLD', [{ dev: 'A', expect: 'log', match: 'OLD_LINE', timeout: 20 }]),
        sc1('ITEM', [tap('보내기'), tap('수신'), { dev: 'A', expect: 'log', event: 'sendStart', since: 'item', timeout: 20 }]),
        sc1('ACT', [tap('보내기'), tap('수신'), { dev: 'A', expect: 'log', event: 'sendStart', timeout: 20 }]),
        sc1('SLEEP', [tap('보내기'), { dev: 'A', do: 'sleep', ms: 1 }, { dev: 'A', expect: 'log', event: 'sendStart', timeout: 20 }]),
        sc1('STEP', [tap('보내기'), { dev: 'A', expect: 'log', event: 'sendStart', since: 'step', timeout: 20 }]),
        sc1('CNT2', [tap('보내기'), tap('보내기'), { dev: 'A', expect: 'log', event: 'sendStart', since: 'item', count: 2, timeout: 20 }]),
        sc1('CNT3', [tap('보내기'), tap('보내기'), { dev: 'A', expect: 'log', event: 'sendStart', since: 'item', count: 3, timeout: 20 }]),
        sc1('ABS_OK', [tap('수신'), { dev: 'A', expect: 'log', event: 'stale', absent: true, timeout: 20 }]),
        sc1('ABS_BAD', [tap('저장실패'), { dev: 'A', expect: 'log', event: 'stale', absent: true, timeout: 20 }]),
        sc1('ABS_EMPTY', [{ dev: 'A', expect: 'log', event: 'stale', absent: true, since: 'step', timeout: 20 }]),
        sc1('SILENCE', [tap('보내기'), { dev: 'A', expect: 'log', match: 'EffectSoundType\\.silence', timeout: 20 }]),
        sc1('UNKNOWN', [{ dev: 'A', expect: 'log', event: 'nope', timeout: 20 }]),
        sc1('LATE', [{ dev: 'A', expect: 'log', match: 'LATE_LINE', since: 'step', timeout: 3000 }]),
        sc1('ANY_LOG', [tap('수신'), { dev: 'A', expect: 'any', timeout: 20, of: [{ expect: 'audioPlaying' }, { expect: 'log', event: 'rxStart' }] }]),
        sc1('ANY_NONE', [tap('보내기'), { dev: 'A', expect: 'any', timeout: 20, of: [{ expect: 'audioPlaying' }, { expect: 'log', event: 'rxStart' }] }]),
      ])
      LG.st.logs.push(L('OLD_LINE before item'), L('[EffectSound] sendStart'))
      const lr = (ids, roleExtra = { log: rules }) => mk({ A: LG }, { scenarios: lgSc, roleExtra }).run({ items: ids.map(id => ({ id })) })
      const by = (r, id) => r.items.find(i => i.id === id)
      const r1 = await lr(['EV', 'OLD', 'ITEM', 'ACT', 'SLEEP', 'STEP', 'CNT2', 'CNT3', 'ABS_OK', 'ABS_BAD', 'ABS_EMPTY', 'SILENCE', 'UNKNOWN'])
      const st = id => by(r1, id).status
      assert.strictEqual(st('EV'), 'Pass', JSON.stringify(by(r1, 'EV')))
      assert.ok(/로그 1건\(이벤트 sendStart, 직전 동작 뒤\): .*\[EffectSound\] sendStart/.test(by(r1, 'EV').steps[1].message), by(r1, 'EV').steps[1].message)
      assert.strictEqual(st('OLD'), 'Fail', '항목 시작 전 줄은 보지 않는다')
      assert.ok(/로그가 나오지 않았습니다\(\/OLD_LINE\/, 직전 동작 뒤\) — 0건/.test(by(r1, 'OLD').reason), by(r1, 'OLD').reason)
      assert.strictEqual(st('ITEM'), 'Pass', 'since:item 은 뒤 동작과 상관없이 항목 시작부터')
      assert.strictEqual(st('ACT'), 'Fail', 'since:action 은 직전 동작(수신) 뒤만 — 그 전 보내기 줄은 안 본다')
      assert.strictEqual(st('SLEEP'), 'Pass', 'sleep 은 직전 동작 표시를 바꾸지 않는다')
      assert.strictEqual(st('STEP'), 'Fail', 'since:step 은 이 판정 시작 뒤에 온 줄만')
      assert.strictEqual(st('CNT2'), 'Pass', JSON.stringify(by(r1, 'CNT2')))
      assert.strictEqual(st('CNT3'), 'Fail')
      assert.ok(/3건 이상.*— 2건/.test(by(r1, 'CNT3').reason), by(r1, 'CNT3').reason)
      assert.strictEqual(st('ABS_OK'), 'Pass')
      assert.ok(/로그 없음\(이벤트 stale/.test(by(r1, 'ABS_OK').steps[1].message))
      assert.strictEqual(st('ABS_BAD'), 'Fail')
      assert.ok(/나오면 안 되는 로그가 나왔습니다\(이벤트 stale.*stale 버퍼 정리/.test(by(r1, 'ABS_BAD').reason), by(r1, 'ABS_BAD').reason)
      assert.ok(by(r1, 'ABS_BAD').evidence.some(e => e.endsWith('A-logcat.txt')), '실패면 구간 logcat 을 증거로')
      // 구간이 통째로 비면(logcat 수집 끊김) absent 도 통과가 아니라 판정 불가 → Fail
      assert.strictEqual(st('ABS_EMPTY'), 'Fail')
      assert.ok(/구간 logcat 이 비어 판정할 수 없습니다/.test(by(r1, 'ABS_EMPTY').reason), by(r1, 'ABS_EMPTY').reason)
      assert.strictEqual(st('SILENCE'), 'Fail', '앱의 logIgnore(무음 효과음)는 판정에서 뺀다')
      assert.strictEqual(st('UNKNOWN'), 'Fail')
      assert.ok(/이 앱에 없는 로그 이벤트: nope \(있는 것: sendStart/.test(by(r1, 'UNKNOWN').reason), by(r1, 'UNKNOWN').reason)
      // 사전이 없는 앱
      const r0 = await lr(['EV'], {})
      assert.ok(/로그 이벤트 사전이 없습니다/.test(r0.items[0].reason), r0.items[0].reason)
      // 기다리는 동안 늦게 들어온 줄
      setTimeout(() => LG.st.logs.push(L('LATE_LINE')), 40)
      const r2 = await lr(['LATE'])
      assert.strictEqual(r2.items[0].status, 'Pass', JSON.stringify(r2.items[0]))
      // any: 재생 감지는 아니지만 수신 로그로 통과 / 둘 다 아니면 Fail
      LG.st.playing = false
      const r3 = await lr(['ANY_LOG', 'ANY_NONE'])
      assert.strictEqual(by(r3, 'ANY_LOG').status, 'Pass', JSON.stringify(by(r3, 'ANY_LOG')))
      assert.ok(/하나 맞음 — .*log.*로그 1건/.test(by(r3, 'ANY_LOG').steps[1].message), by(r3, 'ANY_LOG').steps[1].message)
      assert.strictEqual(by(r3, 'ANY_NONE').status, 'Fail')
      assert.ok(/어느 것도 맞지 않았습니다 — .*소리를 내지 않습니다.*로그가 나오지 않았습니다/.test(by(r3, 'ANY_NONE').reason), by(r3, 'ANY_NONE').reason)
      LG.st.playing = true
      const r4 = await lr(['ANY_NONE'])
      assert.strictEqual(r4.items[0].status, 'Pass', '재생 감지로도 통과')
      // logcat 훅이 없으면 판정하지 않는다
      const noHook = createRunner({ roles: { A: { driver: LG, pkg: 'net.app', variantId: 'free', log: rules } }, scenarios: lgSc, options: { settleMs: 0, pollMs: 10 } })
      const r5 = await noHook.run({ items: [{ id: 'EV' }] })
      assert.ok(/logcat 을 받을 수 없어/.test(r5.items[0].reason), r5.items[0].reason)

      // 순수 함수
      const rule = logRuleOf({ event: 'rxStart' }, rules)
      assert.ok(rule.ok && rule.what === '이벤트 rxStart')
      assert.strictEqual(logRuleOf({ match: '(' }, rules).ok, false)
      assert.strictEqual(logRuleOf({ match: 'x' }).ok, true, '사전 없이 match 는 된다')
      const lines = [L('[AudioSave] 수신 스트림 시작 (key=a)'), '', L('[AudioSave] 수신 스트림 종료 (key=a)'), L('[AudioSave] 수신 스트림 시작 (key=b)')]
      assert.strictEqual(matchLogLines(lines, rule.re, rule.ignore).length, 2)
      assert.strictEqual(matchLogLines([L('[EffectSound] EffectSoundType.silence')], /EffectSound/, [/EffectSoundType\.silence/]).length, 0)
      assert.strictEqual(logStartMark('item', { itemMarks: { A: 3 }, actionMarks: { A: 7 } }, 'A', 9), 3)
      assert.strictEqual(logStartMark('action', { itemMarks: { A: 3 }, actionMarks: { A: 7 } }, 'A', 9), 7)
      assert.strictEqual(logStartMark('action', { itemMarks: { A: 3 }, actionMarks: {} }, 'A', 9), 3, '동작이 아직 없으면 항목 시작')
      assert.strictEqual(logStartMark(undefined, { itemMarks: { A: 0 } }, 'A'), 0, '0 도 올바른 표시')
      assert.strictEqual(logStartMark('step', {}, 'A', 9), 9)
      assert.strictEqual(logStartMark('item', { itemMarks: {} }, 'B'), null)
      assert.ok(/이벤트:rxStart 없어야 함/.test(describeStep({ dev: 'A', expect: 'log', event: 'rxStart', absent: true })))
      assert.ok(/audioPlaying \| log:rxStart/.test(describeStep({ dev: 'A', expect: 'any', of: [{ expect: 'audioPlaying' }, { expect: 'log', event: 'rxStart' }] })))
    }

    // adb 가 끝내 기기를 못 찾은 실패는 Fail 이 아니라 Blocked(환경)
    {
      const DC = fakeDevice('A', { screens, start: 'main' })
      DC.tap = async () => ({ ok: false, message: "기기 연결 끊김: adb: device 'R3C' not found" })
      const dcSc = new Map([['DC', { id: 'DC', roles: ['A'], pre: [], steps: [{ dev: 'A', do: 'tap', sel: { text: 'PTT' } }], teardown: [] }]])
      const rd = await mk({ A: DC }, { scenarios: dcSc }).run({ items: [{ id: 'DC' }] })
      assert.strictEqual(rd.items[0].status, 'Blocked', JSON.stringify(rd.items[0]))
      assert.ok(rd.items[0].reason.startsWith('환경 문제(기기 연결 끊김)'), rd.items[0].reason)
    }

    // 증거 XML: 배정된 계정 값과 •●* 칸, random 값은 가리고 저장한다
    {
      const MX = fakeDevice('A', { screens, start: 'main' })
      MX.dump = async () => ({ ok: true, xml: '<hierarchy><node text="qa_A" bounds="[0,0][1,1]" /><node text="●●●●" bounds="[0,0][1,1]" /><node text="채널 test1" bounds="[0,0][1,1]" /></hierarchy>', nodes: [] })
      const saved = {}
      const mxSc = new Map([['MX', { id: 'MX', roles: ['A'], pre: [], steps: [{ do: 'random', name: 'np', len: 6 }, { dev: 'A', expect: 'visible', sel: { text: '없음' }, timeout: 10 }], teardown: [] }]])
      const rm = await createRunner({
        roles: { A: { driver: MX, pkg: 'net.app', account: { id: 'qa_A', password: 'pw1234' } } }, scenarios: mxSc,
        options: { settleMs: 0, pollMs: 10 },
        hooks: { evidence: async (id, dev, file, data) => { saved[file] = data; return file } },
      }).run({ items: [{ id: 'MX' }] })
      assert.strictEqual(rm.items[0].status, 'Fail')
      assert.ok(saved['A-screen.xml'], '화면 구조 증거 저장')
      assert.ok(!saved['A-screen.xml'].includes('qa_A') && !saved['A-screen.xml'].includes('●'), saved['A-screen.xml'])
      assert.ok(saved['A-screen.xml'].includes('채널 test1') && saved['A-screen.xml'].includes('(가림)'))
      assert.deepStrictEqual(secretValues({ A: { account: { id: 'x1', n: 5, o: null } }, B: {} }, ['r1']), ['x1', '5', 'r1'])
    }

    // 결과 종류: blockKind / skipKind / hold
    {
      assert.strictEqual(by('PRE_FAIL').blockKind, 'pre')
      assert.strictEqual(by('NO_ACCOUNT').blockKind, 'env', '계정 값이 없어 사전 조건이 실패하면 환경')
      assert.strictEqual(by('IOS_1').skipKind, 'na')
      assert.strictEqual(by('ADMIN_ONLY').skipKind, 'na')
      assert.strictEqual(by('PASS_1').blockKind, undefined)
      assert.strictEqual(r3.items[0].blockKind, 'env', '기기 부족')
      assert.strictEqual(rs.items[0].skipKind, 'step', 'skip 단계')
      assert.strictEqual(r6.items[0].blockKind, 'app', '사람이 진행 불가')
      assert.strictEqual(after.blockKind, 'env', 'APK 설치 실패')
      const kSc = new Map([
        ['TOOL', { id: 'TOOL', roles: ['A'], pre: [{ use: '없는 절차', dev: 'A' }], steps: [{ dev: 'A', do: 'stop' }], teardown: [] }],
        ['ACC_STEP', { id: 'ACC_STEP', roles: ['A'], pre: [], steps: [{ dev: 'A', do: 'type', value: '$account.phone' }], teardown: [] }],
        ['ASKK', { id: 'ASKK', roles: ['A'], pre: [], steps: [{ do: 'ask', message: '들리나요?' }], teardown: [] }],
      ])
      answers = [{ result: 'Blocked', note: '서버 점검 중' }, { result: 'Skipped' }, { result: 'Hold', note: '소리 크기 애매' }, { result: 'Hold' }]
      const rk = await mk({ A: fakeDevice('A', { screens, start: 'main' }) }, { scenarios: kSc }).run({ items: [{ id: 'TOOL' }, { id: 'ACC_STEP' }, { id: 'ASKK' }, { id: 'ASKK' }, { id: 'ASKK' }, { id: 'ASKK' }] })
      assert.deepStrictEqual(rk.items.map(i => [i.status, i.blockKind || i.skipKind || (i.hold ? 'hold' : '')]),
        [['Blocked', 'tool'], ['Blocked', 'env'], ['Blocked', 'app'], ['Skipped', 'human'], ['To do', 'hold'], ['To do', 'hold']], JSON.stringify(rk.items.map(i => i.reason)))
      assert.ok(rk.items[0].reason.startsWith('실행 오류'))
      assert.strictEqual(rk.items[4].reason, '확인 필요: 소리 크기 애매')
      assert.strictEqual(rk.items[5].reason, '확인 필요')
      assert.strictEqual(rk.stopped, false, '확인 필요는 실행을 멈추지 않는다')
      // 레인 합치기: 고른(가장 나쁜) 레인의 종류만
      const m1 = mergeLaneResults('X', { A: { status: 'Skipped', skipKind: 'na' }, B: { status: 'Blocked', blockKind: 'env', reason: '연결 끊김' } })
      assert.strictEqual(m1.status, 'Blocked')
      assert.strictEqual(m1.blockKind, 'env')
      assert.strictEqual(m1.skipKind, undefined)
      assert.deepStrictEqual(m1.lanes.A, { status: 'Skipped', reason: '', durationMs: 0, skipKind: 'na' })
      const m2 = mergeLaneResults('X', { A: { status: 'To do', hold: true, reason: '확인 필요' }, B: { status: 'Pass' } })
      assert.strictEqual(m2.hold, true)
      const m3 = mergeLaneResults('X', { A: { status: 'To do', hold: true }, B: { status: 'Fail', reason: 'x' } })
      assert.strictEqual(m3.hold, undefined, '실패한 레인이 고르면 확인 필요 표시는 없다')
    }

    // exclusive: 공용 데이터를 바꾸는 항목은 레인에 넣지 않는다
    assert.strictEqual(isSingleDevice({ roles: ['A'] }), true)
    assert.strictEqual(isSingleDevice({ roles: ['A'], exclusive: true }), false)
    assert.strictEqual(isSingleDevice({ roles: ['A'], exclusive: false }), true)
    {
      const exSc = new Map([['EX', { id: 'EX', roles: ['A'], exclusive: true, pre: [], steps: [{ dev: 'A', expect: 'visible', sel: { text: 'PTT' } }], teardown: [] }]])
      const EA = fakeDevice('A', { screens, start: 'main' })
      const EB = fakeDevice('B', { screens, start: 'main' })
      const prog = []
      const lo = await createLaneRunner({ roles: { A: { driver: EA, pkg: 'net.app', variantId: 'free' }, B: { driver: EB, pkg: 'net.app', variantId: 'free' } }, scenarios: exSc, options: { settleMs: 0, pollMs: 10 }, hooks: { progress: e => prog.push(e) } })
        .run({ items: [{ id: 'EX' }] })
      assert.strictEqual(lo.items[0].status, 'Pass')
      assert.ok(!lo.items[0].lanes, 'exclusive 항목은 한 번만 (레인 결과 없음)')
      assert.ok(prog.some(e => e.type === 'phase' && e.phase === 'lanes' && e.single === 0 && e.rest === 1))
    }

    // 기기 상태 되돌리기: 처음 바꾸기 전 상태를 읽어 두고 teardown 뒤에도 다르면 되돌린다
    {
      const SD = fakeDevice('A', { screens, start: 'main' })
      const state = { 'android.permission.CAMERA': true, 'android.permission.RECORD_AUDIO': null, overlay: 'default', location: false }
      const calls = []
      SD.permissionState = async (pkg, perm) => {
        const full = perm.includes('.') ? perm : `android.permission.${perm}`
        return state[full] === null ? { ok: false, message: '읽기 실패' } : { ok: true, value: state[full] }
      }
      SD.permission = async (pkg, perm, grant, o) => { calls.push(`perm ${perm} ${grant}${o?.reset ? ' reset' : ''}`); state[`android.permission.${perm}`] = grant; return { ok: true } }
      SD.overlayState = async () => ({ ok: true, value: state.overlay })
      SD.overlay = async (pkg, allow) => { calls.push(`overlay ${allow}`); state.overlay = allow ? 'allow' : 'deny'; return { ok: true } }
      SD.setOverlayMode = async (pkg, mode) => { calls.push(`overlayMode ${mode}`); state.overlay = mode; return { ok: true } }
      SD.locationState = async () => ({ ok: true, value: state.location })
      SD.location = async on => { calls.push(`location ${on}`); state.location = on; return { ok: true } }
      const stSc = new Map([['ST', { id: 'ST', roles: ['A'], pre: [], steps: [
        { dev: 'A', do: 'permission', perm: 'CAMERA', grant: false },
        { dev: 'A', do: 'permission', perm: 'CAMERA', grant: false, reset: true },
        { dev: 'A', do: 'permission', perm: 'RECORD_AUDIO', grant: true },
        { dev: 'A', do: 'overlay', allow: true },
        { dev: 'A', do: 'location', on: true },
        { dev: 'A', expect: 'visible', sel: { text: '없음' }, timeout: 10 },
      ], teardown: [{ dev: 'A', do: 'overlay', allow: false }, { dev: 'A', do: 'location', on: false }] }]])
      const rst = await mk({ A: SD }, { scenarios: stSc }).run({ items: [{ id: 'ST' }] })
      const it = rst.items[0]
      assert.strictEqual(it.status, 'Fail')
      assert.deepStrictEqual(calls, [
        'perm CAMERA false', 'perm CAMERA false reset', 'perm RECORD_AUDIO true', 'overlay true', 'location true',
        'overlay false', 'location false',
        'perm CAMERA true', 'overlayMode default',
      ], '실패해도 원래 값으로: 위치는 teardown 이 되돌렸으니 그대로, 오버레이는 deny 가 아니라 원래(default)로')
      assert.strictEqual(state['android.permission.CAMERA'], true)
      assert.ok(it.notes.some(n => /CAMERA 을\(를\) 원래대로\(true\)/.test(n)), it.notes.join(' | '))
      assert.ok(it.notes.some(n => /RECORD_AUDIO: 바꾸기 전 상태를 읽지 못해/.test(n)), it.notes.join(' | '))
      // 원래 거부였던 권한을 허용했다면 되돌릴 때는 거부 + 다시 묻기 초기화
      state['android.permission.CAMERA'] = false
      calls.length = 0
      const s2 = new Map([['S2', { id: 'S2', roles: ['A'], pre: [], steps: [{ dev: 'A', do: 'permission', perm: 'CAMERA', grant: true }], teardown: [] }]])
      await mk({ A: SD }, { scenarios: s2 }).run({ items: [{ id: 'S2' }] })
      assert.deepStrictEqual(calls, ['perm CAMERA true', 'perm CAMERA false reset'])
      // 리뷰 지적: teardown 이 정한 값은 되돌리지 않는다 (teardown 에서 처음 바꾼 권한도, 본문에서 바꾼 뒤 teardown 이 다시 정한 권한도)
      state['android.permission.CAMERA'] = false
      state['android.permission.RECORD_AUDIO'] = false
      calls.length = 0
      const s3 = new Map([['S3', { id: 'S3', roles: ['A'], pre: [], steps: [{ dev: 'A', do: 'permission', perm: 'CAMERA', grant: false }],
        teardown: [{ dev: 'A', do: 'permission', perm: 'CAMERA', grant: true }, { dev: 'A', do: 'permission', perm: 'RECORD_AUDIO', grant: true }] }]])
      await mk({ A: SD }, { scenarios: s3 }).run({ items: [{ id: 'S3' }] })
      assert.deepStrictEqual(calls, ['perm CAMERA false', 'perm CAMERA true', 'perm RECORD_AUDIO true'], 'teardown 의 허용이 마지막')
      // 앱 데이터 삭제 뒤에는 그 전에 읽은 권한 상태를 버리고, 그 앱 권한은 이 항목에서 되돌리지 않는다
      state['android.permission.CAMERA'] = true
      calls.length = 0
      const s4 = new Map([['S4', { id: 'S4', roles: ['A'], pre: [], steps: [
        { dev: 'A', do: 'permission', perm: 'CAMERA', grant: false },
        { dev: 'A', do: 'clearData' },
        { dev: 'A', do: 'permission', perm: 'CAMERA', grant: true },
      ], teardown: [] }]])
      const prevClear = SD.clearData
      SD.clearData = async () => { state['android.permission.CAMERA'] = false; return { ok: true } }
      await mk({ A: SD }, { scenarios: s4 }).run({ items: [{ id: 'S4' }] })
      SD.clearData = prevClear
      assert.deepStrictEqual(calls, ['perm CAMERA false', 'perm CAMERA true'], '앱 데이터를 지운 항목은 그 앱 권한을 되돌리지 않는다')
    }

    // 통과 뒤 안정 확인(settle) · 자동 미확인 기대(unverified)
    {
      const scr = { ...screens, popup: ['채널 test1', '로그아웃 후 재시도', '확인'] }
      const OK_STEPS = [{ dev: 'A', expect: 'visible', sel: { text: '채널 test1' } }]
      const sc = (id, extra = {}) => [id, { id, roles: ['A'], pre: [], steps: OK_STEPS, teardown: [], ...extra }]
      const SS = new Map([
        sc('PLAIN'),
        sc('ST_CRASH', { settle: 400 }),
        sc('ST_FG', { settle: 400 }),
        sc('ST_FG_OK', { settle: 400, allowBackground: true }),
        sc('ST_OUT', { settle: 100 }),
        sc('ST_APP'),
        sc('ST_OFF', { settle: 0 }),
        sc('ST_STOP', { settle: 5000 }),
        sc('ST_QUIET', { settle: 100 }),
        sc('UV', { unverified: ['소리 들림', '상대 기기 수신 표시'], covers: '화면 표시' }),
        sc('UV_FAILSTEP', { unverified: ['소리 들림'], steps: [{ dev: 'A', expect: 'visible', sel: { text: '없음' }, timeout: 10 }] }),
      ])
      const fgDevice = (seq) => {
        const d = fakeDevice('A', { screens: scr, start: 'main' })
        d.st.fgReads = 0
        d.currentActivity = async () => { const p = typeof seq === 'function' ? seq(d.st.fgReads++) : 'net.app'; return { ok: true, pkg: p, activity: `${p}/.Main` } }
        return d
      }
      const steps = r => r.steps.filter(x => x.part === 'settle')
      const o = { stablePollMs: 20 }

      // 기본은 끔 — 시나리오 settle 도 앱 기본값도 없으면 안정 확인을 하지 않는다 (기존 실행이 느려지지 않게)
      const D0 = fgDevice(() => 'com.sec.android.app.launcher')
      const t0 = Date.now()
      const r0 = await mk({ A: D0 }, { scenarios: SS, options: o }).run({ items: [{ id: 'PLAIN' }] })
      assert.strictEqual(r0.items[0].status, 'Pass', JSON.stringify(r0.items[0]))
      assert.strictEqual(steps(r0.items[0]).length, 0, '기본은 안정 확인 없음')
      assert.strictEqual(D0.st.fgReads, 0, '앞 화면도 읽지 않는다')
      assert.ok(Date.now() - t0 < 1000)

      // ① 크래시: 통과 뒤에 FATAL EXCEPTION 이 찍히면 Fail, 사유가 겹치지 않는다
      const D1 = fgDevice()
      setTimeout(() => D1.st.logs.push('E AndroidRuntime: FATAL EXCEPTION: main', 'E AndroidRuntime: Process: net.app, PID: 1'), 60)
      const r1 = await mk({ A: D1 }, { scenarios: SS, options: o }).run({ items: [{ id: 'ST_CRASH' }] })
      assert.strictEqual(r1.items[0].status, 'Fail')
      assert.ok(/^통과 뒤 \d+초 안에 크래시: .*FATAL EXCEPTION.*\(역할 A\)$/.test(r1.items[0].reason), r1.items[0].reason)
      assert.ok(!r1.items[0].reason.includes(' / '), '끝의 크래시 확인이 같은 크래시를 다시 붙이지 않는다')
      assert.ok(r1.items[0].evidence.some(e => e.endsWith('A-logcat.txt')) && r1.items[0].evidence.some(e => e.endsWith('A-screen.png')))
      // 본 절차 중에 이미 난 크래시는 "통과 뒤" 가 아니라 기존 크래시 사유로
      const D1b = fakeDevice('A', { screens: scr, start: 'consent', transitions: { '동의하기': 'main' }, crashOnTap: '동의하기' })
      const r1b = await mk({ A: D1b }, { scenarios: new Map([sc('ST_PRE', { settle: 100, steps: [{ dev: 'A', do: 'tap', sel: { text: '동의하기' } }, ...OK_STEPS] })]), options: o })
        .run({ items: [{ id: 'ST_PRE' }] })
      assert.strictEqual(r1b.items[0].status, 'Fail')
      assert.ok(/^크래시: /.test(r1b.items[0].reason), r1b.items[0].reason)
      assert.ok(steps(r1b.items[0])[0].ok, '절차 중 크래시는 안정 확인의 실패로 세지 않는다')

      // ② 앞 화면 이탈: 확인 중 런처가 앞으로 오면 Fail / allowBackground 면 통과 / 시작부터 밖이면 보지 않음
      const leave = n => (n < 2 ? 'net.app' : 'com.sec.android.app.launcher')
      const r2 = await mk({ A: fgDevice(leave) }, { scenarios: SS, options: o }).run({ items: [{ id: 'ST_FG' }] })
      assert.strictEqual(r2.items[0].status, 'Fail')
      assert.ok(/^통과 뒤 \d+초 안에 앱이 앞 화면에서 벗어났습니다\(역할 A, 지금: com\.sec\.android\.app\.launcher/.test(r2.items[0].reason), r2.items[0].reason)
      const D2b = fgDevice(leave)
      const r2b = await mk({ A: D2b }, { scenarios: SS, options: o }).run({ items: [{ id: 'ST_FG_OK' }] })
      assert.strictEqual(r2b.items[0].status, 'Pass')
      assert.strictEqual(D2b.st.fgReads, 0, 'allowBackground 면 앞 화면을 읽지 않는다')
      const r2c = await mk({ A: fgDevice(() => 'com.sec.android.app.launcher') }, { scenarios: SS, options: o }).run({ items: [{ id: 'ST_OUT' }] })
      assert.strictEqual(r2c.items[0].status, 'Pass', '시나리오가 일부러 앱 밖으로 나간 채 끝난 항목')
      assert.ok(/확인 시작 때 앞 화면이 com\.sec\.android\.app\.launcher — 앱 이탈은 보지 않음/.test(steps(r2c.items[0])[0].message), steps(r2c.items[0])[0].message)

      // ③ 오류 팝업: 앱 기본값(settleMs·errorPopups)으로 켜고, 시나리오 settle:0 이면 끈다
      const STABLE = { roleExtra: { stable: { settleMs: 400, errorPopups: [{ textContains: '로그아웃 후 재시도' }] } } }
      const D3 = fgDevice()
      setTimeout(() => { D3.st.screen = 'popup' }, 60)
      const r3 = await mk({ A: D3 }, { scenarios: SS, options: o, ...STABLE }).run({ items: [{ id: 'ST_APP' }] })
      assert.strictEqual(r3.items[0].status, 'Fail')
      assert.ok(/^통과 뒤 \d+초 안에 오류 팝업이 떴습니다\(역할 A\): "로그아웃 후 재시도"/.test(r3.items[0].reason), r3.items[0].reason)
      const D3b = fgDevice()
      D3b.st.screen = 'popup'
      const r3b = await mk({ A: D3b }, { scenarios: SS, options: o, ...STABLE }).run({ items: [{ id: 'ST_OFF' }] })
      assert.strictEqual(r3b.items[0].status, 'Pass', 'settle:0 은 앱 기본값을 끈다')
      assert.strictEqual(steps(r3b.items[0]).length, 0)
      const r3c = await mk({ A: fgDevice() }, { scenarios: SS, options: o, ...STABLE }).run({ items: [{ id: 'ST_QUIET' }] })
      assert.strictEqual(r3c.items[0].status, 'Pass')
      assert.ok(/0초 동안 크래시·앱 이탈·오류 팝업 없음|1초 동안 크래시·앱 이탈·오류 팝업 없음/.test(steps(r3c.items[0])[0].message), steps(r3c.items[0])[0].message)

      // ④ 중단: 안정 확인 기다림 도중에도 바로 멈춘다
      const R4 = mk({ A: fgDevice() }, { scenarios: SS, options: o })
      const t4 = Date.now()
      setTimeout(() => R4.stop(), 80)
      const r4 = await R4.run({ items: [{ id: 'ST_STOP' }, { id: 'PLAIN' }] })
      assert.strictEqual(r4.items[0].status, 'To do')
      assert.strictEqual(r4.items[0].reason, '중단됨')
      assert.strictEqual(r4.items[1].reason, '중단됨')
      assert.ok(Date.now() - t4 < 2000, `안정 확인 5초를 다 기다리지 않는다 (${Date.now() - t4}ms)`)

      // ⑤ 자동 미확인 기대 → 사람에게 묻는다: 답대로 Pass / Fail / 확인 필요
      asks.length = 0
      answers = [{ result: 'Pass' }, { result: 'Fail', note: '소리 안 남' }, { result: 'Hold', note: '이어폰 없음' }]
      const r5 = await mk({ A: fgDevice() }, { scenarios: SS, options: o }).run({ items: [{ id: 'UV', expected: '수신음이 들린다' }, { id: 'UV' }, { id: 'UV' }, { id: 'UV_FAILSTEP' }] })
      assert.deepStrictEqual(r5.items.map(x => x.status), ['Pass', 'Fail', 'To do', 'Fail'])
      assert.strictEqual(asks.length, 3, '본 절차가 실패한 항목은 묻지 않는다')
      assert.ok(/자동으로 확인하지 못한 기대.*\n- 소리 들림\n- 상대 기기 수신 표시/s.test(asks[0].message), asks[0].message)
      assert.strictEqual(asks[0].detail.expected, '수신음이 들린다', '체크리스트 기대 결과도 함께 보인다')
      assert.ok(r5.items[0].steps.some(x => x.part === 'unverified' && x.ok))
      assert.strictEqual(r5.items[1].reason, '사람 판정 Fail — 소리 안 남')
      assert.strictEqual(r5.items[2].hold, true)
      assert.strictEqual(r5.items[2].reason, '확인 필요: 이어폰 없음')

      // 본 절차에 ask 가 있는 항목은 따로 다시 묻지 않는다 / 기준표 "사람 판정" 이면 자동 질문에 목록을 덧붙인다
      asks.length = 0
      answers = [{ result: 'Pass' }, { result: 'Pass' }]
      const SJ = new Map([sc('UV_ASK', { unverified: ['소리 들림'], steps: [...OK_STEPS, { do: 'ask', message: '소리가 들립니까?' }] }), sc('UV_JUDGE', { unverified: ['소리 들림'] })])
      const r5b = await mk({ A: fgDevice() }, { scenarios: SJ, options: o }).run({ items: [{ id: 'UV_ASK' }, { id: 'UV_JUDGE', execMode: '사람 판정', expected: '들린다' }] })
      assert.deepStrictEqual(r5b.items.map(x => x.status), ['Pass', 'Pass'])
      assert.strictEqual(asks.length, 2, JSON.stringify(asks.map(a => a.message)))
      assert.strictEqual(asks[0].message, '소리가 들립니까?')
      assert.ok(/기대 결과: 들린다\n자동으로 확인하지 못한 기대:\n- 소리 들림/.test(asks[1].message), asks[1].message)

      // ⑥ 물을 수 없으면(ask 훅 없음) 확인 필요(hold) — 시트에는 쓰지 않는다
      const D6 = fgDevice()
      const r6 = await createRunner({ roles: { A: { driver: D6, pkg: 'net.app', variantId: 'free' } }, scenarios: SS, options: { settleMs: 0, pollMs: 10 }, hooks: {} })
        .run({ items: [{ id: 'UV' }] })
      assert.strictEqual(r6.items[0].status, 'To do')
      assert.strictEqual(r6.items[0].hold, true)
      assert.strictEqual(r6.items[0].reason, '확인 필요: 자동 미확인 — 소리 들림, 상대 기기 수신 표시')
      assert.ok(r6.items[0].steps.some(x => x.part === 'unverified' && /확인 필요로 남김/.test(x.message)))
      // askUnverified:false 옵션도 같다 (무인 실행)
      const r6b = await mk({ A: fgDevice() }, { scenarios: SS, options: { ...o, askUnverified: false } }).run({ items: [{ id: 'UV' }] })
      assert.strictEqual(r6b.items[0].hold, true)
      // 본 절차 중 크래시가 있으면 묻지 않고 Fail — 확인 필요(To do)로 덮이지 않는다 (물을 수 있든 없든)
      for (const optX of [{}, { askUnverified: false }]) {
        asks.length = 0
        const DC = fgDevice()
        DC.st.screen = 'main'
        const dcGet = DC.waitFor
        let crashed = false
        DC.waitFor = async sel => { if (!crashed) { crashed = true; DC.st.logs.push('E AndroidRuntime: FATAL EXCEPTION: main', 'E AndroidRuntime: Process: net.app, PID: 1') } return dcGet(sel) }
        const rc = await mk({ A: DC }, { scenarios: SS, options: { ...o, ...optX } }).run({ items: [{ id: 'UV' }] })
        assert.strictEqual(rc.items[0].status, 'Fail', JSON.stringify(rc.items[0]))
        assert.ok(/^크래시: /.test(rc.items[0].reason), rc.items[0].reason)
        assert.ok(!rc.items[0].hold)
        assert.strictEqual(asks.length, 0, '이미 죽은 항목은 사람에게 묻지 않는다')
        assert.ok(rc.items[0].evidence.some(e => e.endsWith('A-logcat.txt')))
      }
      // 본 절차의 ask 에서 확인 필요(Hold)로 답했어도 크래시가 있으면 Fail 로 덮는다 (중단 To do 는 그대로)
      {
        answers = [{ result: 'Hold', note: '모름' }]
        const DH = fgDevice()
        const dhGet = DH.waitFor
        let crashed = false
        DH.waitFor = async sel => { if (!crashed) { crashed = true; DH.st.logs.push('E AndroidRuntime: FATAL EXCEPTION: main', 'E AndroidRuntime: Process: net.app, PID: 1') } return dhGet(sel) }
        const rh = await mk({ A: DH }, { scenarios: new Map([sc('HOLD_CRASH', { steps: [...OK_STEPS, { do: 'ask', message: '보입니까?' }] })]), options: o }).run({ items: [{ id: 'HOLD_CRASH' }] })
        assert.strictEqual(rh.items[0].status, 'Fail', JSON.stringify(rh.items[0]))
        assert.ok(/^크래시: .* \/ 확인 필요: 모름$/.test(rh.items[0].reason), rh.items[0].reason)
        assert.ok(!rh.items[0].hold)
      }

      // ⑦ 레인: 기기마다 묻고, 한 기기라도 확인 필요면 합친 결과도 확인 필요
      const LA = fgDevice(), LB = fgDevice()
      const laneAsks = []
      const lane = createLaneRunner({
        roles: { A: { driver: LA, pkg: 'net.app', variantId: 'free' }, B: { driver: LB, pkg: 'net.app', variantId: 'free' } },
        scenarios: SS, options: { settleMs: 0, pollMs: 10 },
        hooks: { ask: async req => { laneAsks.push(req.lane); return req.lane === 'B' ? { result: 'Hold', note: '' } : { result: 'Pass' } } },
      })
      const r7 = await lane.run({ items: [{ id: 'UV' }] })
      assert.deepStrictEqual(laneAsks.sort(), ['A', 'B'])
      assert.strictEqual(r7.items[0].status, 'To do')
      assert.strictEqual(r7.items[0].hold, true)
      assert.deepStrictEqual(Object.fromEntries(Object.entries(r7.items[0].lanes).map(([k, v]) => [k, v.status])), { A: 'Pass', B: 'To do' })
    }

    // 항목 시작 전 화면이 잠들어 있으면 다시 깨운다
    {
      const WD = fakeDevice('A', { screens, start: 'main' })
      const seq = [{ ok: true, awake: false, state: 'Asleep' }, { ok: true, awake: true, state: 'Awake' }]
      WD.isAwake = async () => seq.shift() || { ok: true, awake: true, state: 'Awake' }
      const wr = await mk({ A: WD }, { scenarios }).run({ items: [{ id: 'COUNT' }, { id: 'COUNT' }] })
      assert.ok(wr.items[0].notes.some(n => /화면이 꺼져 있어\(Asleep\) 다시 깨웠습니다/.test(n)), wr.items[0].notes.join(' | '))
      assert.ok(!wr.items[1].notes.some(n => /다시 깨웠습니다/.test(n)))
      assert.strictEqual(WD.st.keys.filter(k => k === 'screenOn').length, 2, '실행 시작 때 한 번 + 잠든 항목 앞에서 한 번')
    }
    assert.strictEqual(isEnvFailure('기기 연결 끊김: x'), true)
    assert.strictEqual(isEnvFailure('변수 $account.phone 의 값이 없습니다'), true)
    assert.strictEqual(isEnvFailure('변수 $var.ch 의 값이 없습니다'), false, '저장값이 없는 것은 시나리오 문제')
    assert.strictEqual(isEnvFailure('요소 없음: text="확인"'), false)

    // 크래시 판별
    assert.strictEqual(detectCrash(['I foo', 'E AndroidRuntime: FATAL EXCEPTION: main', 'E AndroidRuntime: Process: other.app, PID: 2'], 'net.app'), '', '다른 앱 크래시는 무시')
    assert.ok(detectCrash(['E ActivityManager: ANR in net.app (net.app/.Main)'], 'net.app').startsWith('ANR'))
    assert.strictEqual(describeStep({ dev: 'A', do: 'type', value: 'secret' }).includes('secret'), false, '입력 값은 표시하지 않는다')

    console.log('qa-runner 자가진단 통과 — 판정·증거·teardown·다중 기기·사람 판정·중단·크래시·통과 뒤 안정 확인·자동 미확인 기대·업데이트 테스트')
  })().catch(e => { console.error('자가진단 실패:', e); process.exit(1) })
}
