// QA 시나리오 실행기 — 체크리스트 항목을 차례로 돌려 Pass / Fail / Blocked / Skipped 를 낸다.
// 기기 조작은 드라이버(qa-driver.js)에, 파일 저장·사람 응답·APK 설치는 hooks 로 바깥(main.js)에 맡긴다.
// 그래서 Electron 없이 가짜 기기로 자가진단할 수 있다 (`node src/qa-runner.js`).
//
// 판정 규칙
//   - iOS 전용 항목 → Skipped
//   - 시나리오가 이 앱 타입 대상이 아님(variants) → Skipped
//   - 필요한 역할의 기기가 배정되지 않음 → Blocked (기기 부족)
//   - 사전 조건(pre) 실패 → Blocked
//   - 본 절차(steps) 실패 → Fail. 실패 순간의 스크린샷·화면 구조를 남긴다
//   - 실행 중 앱이 죽음(logcat 의 FATAL EXCEPTION / ANR) → Fail (크래시)
//   - teardown 은 성공·실패·중단과 상관없이 항상 돈다. 시나리오가 끈 네트워크는 그래도 켜져 있지 않으면 되돌린다
//   - 시나리오가 없는 항목은 체크리스트 문구를 띄워 사람이 판정한다 (끄면 To do)
//
// 업데이트 테스트 (run({ update: true }))
//   기존 버전 설치 → update:'before'|'both' 시나리오 → 업데이트 설치(데이터 유지) → 나머지 전부
//   'before' 단계에서 snapshot 으로 저장한 화면 글자를 'after' 단계의 sameAsSnapshot 이 비교한다.

const qx = require('./qa-xml')
const { expandSteps, bindStep } = require('./qa-scenario')
const { isIosOnly, appliesTo, execKind } = require('./qa-checklist')

const DEFAULT_TIMEOUT = { visible: 10000, gone: 3000, poll: 5000 }
const ACTION_SETTLE_MS = 300     // 동작 뒤 화면이 바뀔 틈. 판정 단계는 어차피 기다리며 다시 본다
const STOP_CLEANUP_WAIT_MS = 3000   // 중단 뒤 정리(teardown) 단계의 기다림 하나당 상한

class StopRun extends Error {}           // 사용자가 전체 실행을 멈췄다
class ItemBlocked extends Error {}       // 사람이 이 항목을 Blocked 로 판정했다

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
  if (step.name) parts.push(step.name)
  return parts.filter(Boolean).join(' ')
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
  const opts = { manualForUnscripted: true, launchUnscripted: true, settleMs: ACTION_SETTLE_MS, pollMs: 700, stopCleanupMs: STOP_CLEANUP_WAIT_MS, ...options }
  const progress = e => { try { hooks.progress?.(e) } catch { } }
  let stopped = false
  let inTeardown = false   // teardown 중에는 멈춤 요청이 와도 끝까지 돌린다 (되돌리기를 반만 하면 기기가 이상한 상태로 남는다)
  const runVars = {}       // $var.<이름> — save 로 저장, 실행 전체에서 이어진다
  const snapshots = {}     // 이름 → { dev, labels } — 업데이트 전 단계에서 저장해 후 단계에서 비교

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
  async function poll(cond, timeout) {
    const until = Date.now() + timeout
    const cancel = stopCancel()
    let last
    for (;;) {
      checkStop()
      last = await cond()
      if (last.done || cancel()) return last
      if (Date.now() + opts.pollMs > until) return last
      await sleep(opts.pollMs)
    }
  }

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

    // 기기를 쓰지 않는 단계
    if (name === 'sleep') { await wait(s.ms); return { ok: true, message: `${s.ms}ms 대기` } }
    if (name === 'prompt' || name === 'ask') return ask(s, ctx)
    if (name === 'skip') { ctx.skipped = s.message; throw new ItemBlocked('__skip__') }
    if (name === 'random') {
      const abc = 'abcdefghijkmnpqrstuvwxyz23456789'
      let v = String(s.prefix || '')
      for (let i = 0; i < (s.len || 8); i++) v += abc[Math.floor(Math.random() * abc.length)]
      ctx.vars[s.name] = v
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
          if (s.sel) { const t = await d.tap(s.sel, waitOpts); if (!t.ok) { r = t; break } await sleep(opts.settleMs) }
          r = await d.type(s.value)
          if (r.ok && s.sel && /[A-Za-z]/.test(String(s.value))) r = await retypeIfHangul(d, s, r)
          break
        }
        case 'key': r = await d.key(s.key); break
        case 'launch': r = await d.launch(s.pkg || pkg); break
        case 'stop': r = await d.stop(s.pkg || pkg); break
        case 'clearData': r = await d.clearData(s.pkg || pkg); break
        case 'adb': { const x = await d.shell(s.cmd); r = x.ok ? { ok: true, message: `adb: ${s.cmd}` } : x; break }
        case 'network':
          r = await d.network(s.on)
          if (r.ok) { if (s.on) delete ctx.netOff[s.dev]; else ctx.netOff[s.dev] = true }
          break
        case 'screenOff': r = await d.key('screenOff'); break
        case 'screenOn': r = await d.key('screenOn'); break
        case 'openNotifications': r = await d.notifications(true); break
        case 'closeNotifications': r = await d.notifications(false); break
        case 'permission': r = await d.permission(s.pkg || pkg, s.perm, s.grant); break
        case 'overlay': r = await d.overlay(s.pkg || pkg, s.allow); break
        case 'location': r = await d.location(s.on); break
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
          return { done: a.ok && a.activity.includes(s.contains), a }
        }, s.timeout ?? DEFAULT_TIMEOUT.poll)
        return r.done ? { ok: true, message: `화면: ${r.a.activity}` } : { ok: false, message: `화면이 ${s.contains} 가 아닙니다 (지금: ${r.a?.activity || '알 수 없음'})` }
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
          const a = await d.audioPlaying(s.pkg || pkg)
          return { done: a.ok && a.playing === want, a }
        }, s.timeout ?? DEFAULT_TIMEOUT.poll)
        return r.done ? { ok: true, message: want ? '소리 재생 중' : '소리 없음' }
          : { ok: false, message: want ? '앱이 소리를 내지 않습니다 (재생 중인 오디오 없음)' : '앱이 아직 소리를 내고 있습니다' }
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
      if (a.action === 'block') throw new ItemBlocked(a.note ? `진행 불가: ${a.note}` : '진행할 수 없다고 응답했습니다')
      return { ok: true, message: '확인 후 계속' }
    }
    ctx.answerNote = a.note || ''
    if (a.result === 'Pass') return { ok: true, message: a.note ? `사람 판정 Pass — ${a.note}` : '사람 판정 Pass' }
    if (a.result === 'Blocked') throw new ItemBlocked(a.note || '사람 판정 Blocked')
    if (a.result === 'Skipped') { ctx.skipped = a.note || '사람이 건너뜀'; throw new ItemBlocked('__skip__') }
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

  // 실패 순간의 증거: 쓰인 역할 기기마다 스크린샷과 화면 구조
  async function captureEvidence(item, roleList, res) {
    if (!hooks.evidence) return
    for (const dev of roleList) {
      const r = roles[dev]
      if (!r) continue
      try {
        const shot = await r.driver.screenshot()
        if (shot.ok) { const p = await hooks.evidence(item.id, dev, `${dev}-screen.png`, shot.buf); if (p) res.evidence.push(p) }
        const dump = await r.driver.dump()
        if (dump.ok) { const p = await hooks.evidence(item.id, dev, `${dev}-screen.xml`, dump.xml); if (p) res.evidence.push(p) }
      } catch (e) { res.notes.push(`증거 저장 실패(${dev}): ${e.message}`) }
    }
  }

  async function runItem(item, phase) {
    const started = Date.now()
    const res = {
      id: item.id, title: item.title || '', phase, status: 'To do', reason: '', mode: '',
      startedAt: new Date(started).toISOString(), durationMs: 0, steps: [], evidence: [], notes: [],
    }
    const done = (status, reason = '') => {
      res.status = status
      res.reason = reason
      res.durationMs = Date.now() - started
      progress({ type: 'item-end', itemId: item.id, phase, status, reason, evidence: [...res.evidence] })   // evidence: 실행 중 결과 화면용
      return res
    }
    progress({ type: 'item-start', itemId: item.id, phase, title: item.title })

    if (isIosOnly(item)) return done('Skipped', 'iOS 전용 항목')
    // 기준표 적용 체크: 이 앱(역할 A 의 타입)에서 테스트하는 항목이 아니면 건너뛴다
    if (appliesTo(item, opts.appColumn) === false) return done('Skipped', `${opts.appColumn} 적용 대상이 아닌 항목`)
    const kind = execKind(item)
    if (kind === 'na') return done('Skipped', '실행 방식: 해당 없음')
    const dut = roles.A
    const sc0 = scenarios.get(item.id)
    let sc = sc0
    if (!sc) {
      if (!opts.manualForUnscripted) return done('To do', '시나리오 없음')
      // 시나리오가 없는 항목: 체크리스트 문구를 보여 주고 사람이 판정한다
      sc = { id: item.id, mode: 'manual', roles: ['A'], pre: [], steps: [], teardown: [] }
    }
    res.mode = sc0 ? (sc.mode || 'auto') : 'manual'
    if (sc.variants && dut?.variantId && !sc.variants.includes(dut.variantId)) return done('Skipped', `이 앱 타입(${dut.variantId}) 대상 항목이 아닙니다`)
    const missing = (sc.roles || ['A']).filter(r => !roles[r])
    if (missing.length) return done('Blocked', `기기 부족: 역할 ${missing.join('·')} 에 기기가 배정되지 않았습니다`)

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
      item, log: res.steps, vars: runVars, netOff: {}, answerNote: '', skipped: '',
      accounts: Object.fromEntries(Object.entries(roles).map(([k, v]) => [k, v.account])),
      pkgs: Object.fromEntries(Object.entries(roles).map(([k, v]) => [k, v.pkg])),
    }
    const marks = {}
    for (const dev of usedRoles) { try { marks[dev] = hooks.logcat?.mark(dev) } catch { } }

    let status = 'Pass'
    let reason = ''
    let evidenceTaken = false
    try {
      const pre = expandSteps(sc.pre || [], procedures)
      const preR = await runSeq(pre, ctx, 'pre')
      if (!preR.ok) {
        status = 'Blocked'
        reason = `사전 조건 실패: ${preR.message}`
      } else {
        let steps = expandSteps(sc.steps || [], procedures)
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
          steps = [...steps, { do: 'ask', message: lines.join('\n') }]
        }
        const r = await runSeq(steps, ctx, 'steps')
        if (!r.ok) { status = 'Fail'; reason = r.message }
      }
      if (status !== 'Pass') { await captureEvidence(item, usedRoles, res); evidenceTaken = true }
    } catch (e) {
      if (e instanceof StopRun) { status = 'To do'; reason = '중단됨' }
      else if (e instanceof ItemBlocked) {
        if (e.message === '__skip__') { status = 'Skipped'; reason = ctx.skipped } else { status = 'Blocked'; reason = e.message }
      } else { status = 'Blocked'; reason = `실행 오류: ${e.message}` }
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
      } catch (e) { res.notes.push(`정리 단계 오류: ${e.message}`) }
      inTeardown = false
    }

    // 크래시 확인 + 로그 저장
    for (const dev of usedRoles) {
      let lines = []
      try { lines = hooks.logcat?.slice(dev, marks[dev]) || [] } catch { }
      const crash = dev === 'A' || roles[dev]?.pkg ? detectCrash(lines, roles[dev]?.pkg || '') : ''
      if (crash && status !== 'To do') {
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
    return done(status, reason)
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
    const markRest = (list, phase, status, reason) => {
      for (const it of list) if (!results.some(r => r.id === it.id && r.phase === phase)) results.push({ id: it.id, title: it.title || '', phase, status, reason, mode: '', durationMs: 0, steps: [], evidence: [], notes: [] })
    }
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
      markRest(beforeItems, 'before', 'Blocked', `기존 버전 설치 실패: ${base.message}`)
      markRest(afterItems, 'after', 'Blocked', `기존 버전 설치 실패: ${base.message}`)
      return { items: results, stopped, message: base.message }
    }
    progress({ type: 'phase', phase: 'before', message: base.message })
    await runList(beforeItems, 'before')
    if (stopped) { markRest(afterItems, 'after', 'To do', '중단됨'); return { items: results, stopped } }

    progress({ type: 'phase', phase: 'install-update' })
    const upd = await hooks.installApk('update')
    if (!upd.ok) {
      markRest(afterItems, 'after', 'Blocked', `업데이트 설치 실패: ${upd.message}`)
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

function isSingleDevice(sc) {
  if (!sc || sc.mode === 'manual' || sc.update) return false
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
  return {
    ...w,
    id,
    status: w.status,
    reason,
    durationMs: Math.max(...entries.map(([, r]) => r.durationMs || 0)),
    steps: entries.flatMap(([lane, r]) => (r.steps || []).map(s => ({ ...s, label: `[역할 ${lane} 기기] ${s.label}` }))),
    evidence: entries.flatMap(([, r]) => r.evidence || []),
    notes: entries.flatMap(([lane, r]) => (r.notes || []).map(n => `[역할 ${lane} 기기] ${n}`)),
    lanes: Object.fromEntries(entries.map(([lane, r]) => [lane, { status: r.status, reason: r.reason || '', durationMs: r.durationMs || 0 }])),
  }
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

module.exports = { createRunner, createLaneRunner, isSingleDevice, mergeLaneResults, detectCrash, describeStep }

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
      async shell(c) { st.shell.push(c); return { ok: true, out: '' } },
      async network(on) { st.net = on; return { ok: true } },
      async launch() { st.running = true; st.launches++; return { ok: true } },
      async stop() { st.running = false; return { ok: true } },
      async clearData() { return { ok: true } },
      async appRunning() { return { ok: true, running: st.running } },
      async audioPlaying() { return { ok: true, playing: st.playing } },
      async currentActivity() { return { ok: true, pkg: 'net.app', activity: 'net.app.MainActivity' } },
      async screenshot() { st.screenshots++; return { ok: true, buf: Buffer.from('PNG') } },
      async screenSize() { return { ok: true, width: 1000, height: 2000 } },
      async locate(sel) { return { ok: true, x: 500, y: 1000 } },
      async tapAt() { return { ok: true } },
      async swipe() { return { ok: true } },
      async scrollFind(sel) { return d.waitFor(sel) },
      async notifications() { return { ok: true } },
      async permission() { return { ok: true } },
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
      for (const [k, dev] of Object.entries(roleDevs)) roles[k] = { driver: dev, pkg: 'net.app', account: { id: `qa_${k}`, password: 'pw' }, variantId: 'free' }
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

    // 크래시 판별
    assert.strictEqual(detectCrash(['I foo', 'E AndroidRuntime: FATAL EXCEPTION: main', 'E AndroidRuntime: Process: other.app, PID: 2'], 'net.app'), '', '다른 앱 크래시는 무시')
    assert.ok(detectCrash(['E ActivityManager: ANR in net.app (net.app/.Main)'], 'net.app').startsWith('ANR'))
    assert.strictEqual(describeStep({ dev: 'A', do: 'type', value: 'secret' }).includes('secret'), false, '입력 값은 표시하지 않는다')

    console.log('qa-runner 자가진단 통과 — 판정·증거·teardown·다중 기기·사람 판정·중단·크래시·업데이트 테스트')
  })().catch(e => { console.error('자가진단 실패:', e); process.exit(1) })
}
