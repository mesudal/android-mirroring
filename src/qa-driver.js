// QA 자동화 — 기기 1대 제어 드라이버 (ADB 기반).
// 화면 구조를 떠서 요소를 찾고, 탭·입력·대기·기기 상태 변경을 한다.
//
// 규약: 모든 메서드는 예외를 던지지 않고 `{ ok, message, ... }` 를 돌려준다.
// 같은 기기로 가는 adb 명령은 큐로 순서를 보장한다(드라이버 인스턴스 = 기기 1대).
// 서로 다른 기기는 드라이버가 따로라 병렬로 돈다.
//
// Electron 의존이 없다. adb 경로는 호출하는 쪽이 `resolveBin()` 으로 구해 넘긴다.

const childProcess = require('child_process')
const qx = require('./qa-xml')

const KEY = {
  back: 4, home: 3, recent: 187, screenOff: 223, screenOn: 224,
  volumeUp: 24, volumeDown: 25, enter: 66, del: 67, menu: 82, power: 26,
  // esc: 키보드만 닫는다 — back(4) 은 입력칸이 있는 바텀시트·화면까지 닫아 입력값을 날린다
  esc: 111, moveEnd: 123,
}

// adb 순간 끊김(USB 재연결 등). 이 문구면 잠깐 쉬고 같은 명령을 다시 보낸다.
const DISCONNECT_RE = /device (?:'[^']*' )?not found|device offline|no devices\/emulators found/i
// 다시 보내도 끊겨 있으면 메시지 앞에 붙인다 — 실행기가 이 표식을 보고 Fail 이 아니라 Blocked(환경)로 판정한다
const DISCONNECT_TAG = '기기 연결 끊김'
const isDisconnectMessage = msg => String(msg || '').includes(DISCONNECT_TAG)

const PKG_RE = /^[A-Za-z][\w.]*$/
const PERM_RE = /^[A-Za-z][\w.]*$/
const sleep = ms => new Promise(r => setTimeout(r, ms))

// `input text` 에 넘길 인자를 만든다. ASCII 만 되고(한글은 주입되지 않는다),
// 공백은 %s 로 바꿔야 하며, 기기 셸이 해석하지 않게 작은따옴표로 감싼다.
function inputTextArg(value) {
  const s = String(value)
  if (!/^[\x20-\x7e]*$/.test(s)) return null
  return "'" + s.replace(/'/g, `'\\''`).replace(/ /g, '%s') + "'"
}

// `dumpsys audio` 출력에서 지정 PID 들이 재생 중(state:started)인 플레이어가 있는지.
// 줄 예: "AudioPlaybackConfiguration piid:95 ... u/pid:10041/2378 state:started attr:AudioAttributes: usage=USAGE_MEDIA ..."
// usage 를 주면('VOICE_COMMUNICATION' 또는 'USAGE_VOICE_COMMUNICATION') 그 용도의 플레이어만 센다 —
// 앱이 주기적으로 내는 무음 효과음(USAGE_MEDIA 등)을 무전 수신으로 잘못 읽지 않게. 없으면 용도와 무관하다.
function hasStartedPlayer(dump, pids, usage) {
  const set = new Set(pids.map(String))
  // 'media' · 'MEDIA' · 'USAGE_MEDIA' 모두 같은 뜻 — 덤프는 대문자(usage=USAGE_MEDIA)라 맞춰 준다
  const u = String(usage || '').toUpperCase()
  const want = usage ? 'usage=' + (u.startsWith('USAGE_') ? u : 'USAGE_' + u) : ''
  return String(dump).split('\n').some(line => {
    if (!/state:started/.test(line)) return false
    if (want && !new RegExp(want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Z_])').test(line)) return false
    const m = /u\/pid:\d+\/(\d+)/.exec(line)
    return !!m && set.has(m[1])
  })
}

// `dumpsys input_method` 에서 키보드가 떠 있는지. 모르면 null.
// 줄 예: "  mInputShown=true" (InputMethodManagerService). 실기기 미확인 — 버전에 따라 이름이 다를 수 있다.
function parseInputShown(out) {
  const m = /\bmInputShown=(true|false)\b/.exec(String(out || ''))
  return m ? m[1] === 'true' : null
}

// `dumpsys package <pkg>` 에서 권한 허용 여부. 런타임 권한 구역(runtime permissions:)을 먼저 보고, 없으면 전체에서.
// 줄 예: "      android.permission.CAMERA: granted=true, flags=[ USER_SET ]". 모르면 null. (실기기 미확인)
function parsePermissionGranted(out, perm) {
  const all = String(out || '')
  const esc = String(perm).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?:^|\\s)${esc}: granted=(true|false)`)
  const at = all.indexOf('runtime permissions:')
  const m = (at >= 0 && re.exec(all.slice(at))) || re.exec(all)
  return m ? m[1] === 'true' : null
}

// `appops get <pkg> <OP>` 의 모드. "SYSTEM_ALERT_WINDOW: allow; time=…" → 'allow'. "No operations." 는 기본값 → 'default'.
// 모르면 null. (실기기 미확인)
function parseAppOpMode(out, op) {
  const s = String(out || '')
  const m = new RegExp(`\\b${op}: (allow|deny|ignore|default|foreground)\\b`).exec(s)
  if (m) return m[1]
  return /No operations/i.test(s) ? 'default' : null
}

// `dumpsys power` 의 mWakefulness (Awake / Asleep / Dozing / Dreaming). 모르면 null. (실기기 미확인)
function parseWakefulness(out) {
  const m = /\bmWakefulness=(\w+)/.exec(String(out || ''))
  return m ? m[1] : null
}

// "topResumedActivity=ActivityRecord{c130e3a u0 com.app/.Main t7}" → { pkg, activity }
function parseResumed(out) {
  const m = /\bu\d+\s+([\w.]+)\/([\w.$]+)/.exec(String(out))
  if (!m) return null
  const activity = m[2].startsWith('.') ? m[1] + m[2] : m[2]
  return { pkg: m[1], activity }
}

// dumpsys 가 내용 대신 오류를 낸 경우(권한 거부·서비스 없음)와 빈 출력. 오류면 메시지, 아니면 ''.
// 오류 문구는 맨 앞 몇 줄만 본다 — 정상 출력 본문(알림 글자 등)에 같은 낱말이 섞여도 오판하지 않게.
function dumpsysError(out, what) {
  const s = String(out ?? '')
  if (!s.trim()) return `${what} 출력이 비어 있습니다`
  const head = s.split(/\r?\n/).slice(0, 5).join('\n')
  const m = /(Permission Denial[^\n]*|java\.lang\.SecurityException[^\n]*|Can't find service[^\n]*)/i.exec(head)
  return m ? `${what} 를 읽지 못했습니다: ${m[1].trim().slice(0, 160)}` : ''
}

// ── 마이크(송신) 판정 — `dumpsys audio` 의 녹음 상태 ─────────────────────
// 실측(SM-G781N / Android 13 / 단체 사용자 1.0.14, 2026-12-15, 녹음하지 않는 상태): ① 상태 구역은 비어 있고
// ("RecordActivityMonitor dump time: 오전 10:02:15" 다음 빈 줄 → 바로 이벤트 로그), ③ 이벤트만 있다. 이벤트 줄 실제 모양:
//   "12-11 14:56:43:580 rec update riid:6911 uid:10330 session:7041 src:MIC not silenced pack:net.zerotalk.user"
//   "12-11 14:56:57:431 rec stop riid:6911 uid:10330 session:7041 src:MIC not silenced pack:net.zerotalk.user"
// 제로톡 송신 세션은 대부분 rec start 없이 rec update 로 시작한다(24세션 중 start 4) — update 도 녹음 중으로 본다.
// 무음 여부는 "silenced:true" 가 아니라 " silenced " / " not silenced " 낱말이다(AOSP RecordingEvent.toString).
// 녹음하는 동안(PTT 송신 중, 같은 기기 실측)의 ① 상태 구역 — "active" 뒤에 물음표가 붙고 riid 줄은 들여쓰기가 없다:
//   "riid 8975; active? true"
//   "  session:9681 -- source client=MIC, dev=1ch 48000Hz ENCODING_PCM_16BIT -- uid:10330 -- patch:1184 -- pack:net.zerotalk.user -- format client=… -- silenced:false -- effects client=, dev="
//   송신을 끄면 구역이 다시 비고 이벤트에 rec stop 이 남는다.
// 가정한 형식 (AOSP RecordingActivityMonitor + QA 자동화 지침 §6.5 "rec start ... src:MIC ... pack:<pkg>"):
//   ① 지금 상태 구역 ("RecordActivityMonitor dump time: …" 아래)
//        "  riid 23; active true"
//        "    session:1234 -- source client=MIC -- uid:10300 -- patch:(…) -- pack:net.zerotalk.user -- silenced:false"
//   ② 예전 형식: "Active recording configurations:" 아래 "  session:… pack:<pkg> …" 줄 (빈 줄까지)
//   ③ 이벤트 로그 (오래된 것부터)
//        "12-11 17:31:31:415 rec start riid:23 uid:10300 session:1234 src:MIC pack:net.zerotalk.user"
//        "12-11 17:31:35:002 rec stop riid:23 uid:10300 session:1234 src:MIC pack:net.zerotalk.user"
// 판정: ① 이 있으면 그것이 지금 상태다(그 패키지 riid 중 active true 가 있나) → 없으면 ② → 없으면 ③ 에서
//   그 패키지 세션(riid, 없으면 session)마다 마지막 이벤트가 start/update/unmute 인 것이 있나.
//   silenced:true(개인정보 보호로 무음 처리된 녹음)는 송신이 아니므로 사용 안 함으로 본다.
// 결과: { ok, active, via: 'state'|'configs'|'events'|'none', message }
function parseMicActive(out, pkg) {
  const err = dumpsysError(out, 'dumpsys audio')
  if (err) return { ok: false, message: err }
  const lines = String(out).split(/\r?\n/)
  const packOf = l => { const m = /\bpack:([\w.]+)/.exec(l); return m ? m[1] : '' }
  const silenced = l => /\bsilenced:true\b/.test(l)
  // ① 상태 구역: "riid N; active X" 다음 몇 줄 안의 pack:
  let stateAny = false, stateSeen = false, stateActive = false
  // ② 예전 형식 구역
  let cfgSeen = false, cfgActive = false, inCfg = false
  // ③ 이벤트
  const lastEv = new Map()   // 세션 id → 마지막 이벤트
  const pkgOf = new Map()    // 세션 id → 패키지
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    const st = /^\s*riid\s+(-?\d+);\s*active\??\s+(true|false)\b/i.exec(l)   // 실기기는 "active? true" (물음표)
    if (st) {
      stateAny = true
      for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
        if (/^\s*riid\s+-?\d+;/i.test(lines[j]) || !lines[j].trim()) break
        if (packOf(lines[j]) === pkg) { stateSeen = true; if (st[2].toLowerCase() === 'true' && !silenced(lines[j])) stateActive = true; break }
      }
      continue
    }
    if (/recording configurations?\s*:/i.test(l)) { inCfg = true; continue }
    if (inCfg) {
      if (!l.trim()) { inCfg = false; continue }
      if (packOf(l) === pkg) { cfgSeen = true; if (!silenced(l)) cfgActive = true }
      continue
    }
    const ev = /\brec (start|stop|update|release|mute|unmute)\b/.exec(l)
    if (ev) {
      const riid = /\briid:(-?\d+)/.exec(l)
      const ses = /\bsession:(-?\d+)/.exec(l)
      const id = riid && riid[1] !== '-1' ? 'r' + riid[1] : ses ? 's' + ses[1] : null
      if (!id) continue
      const p = packOf(l)
      if (p) pkgOf.set(id, p)
      // "… src:MIC silenced pack:…" (not 없이) = 개인정보 보호로 무음 처리된 녹음 → 송신 아님
      const muted = /(?:^|\s)silenced(?:\s|$)/.test(l) && !/\bnot silenced\b/.test(l)
      lastEv.set(id, muted && ev[1] !== 'stop' && ev[1] !== 'release' ? 'silenced' : ev[1])
    }
  }
  if (stateAny) {
    return { ok: true, active: stateActive, via: 'state', message: stateActive ? `${pkg} 녹음 중 (현재 녹음 상태)` : `${pkg} 녹음 안 함 (현재 녹음 상태${stateSeen ? ' — 멈춤·무음' : '에 없음'})` }
  }
  if (cfgSeen) return { ok: true, active: cfgActive, via: 'configs', message: `${pkg} ${cfgActive ? '녹음 중' : '녹음 무음 처리됨'} (녹음 설정 목록)` }
  const mine = [...lastEv.entries()].filter(([id]) => pkgOf.get(id) === pkg)
  if (mine.length) {
    const on = mine.some(([, e]) => e === 'start' || e === 'update' || e === 'unmute')
    return { ok: true, active: on, via: 'events', message: `${pkg} ${on ? '녹음 중' : '녹음 끝남'} (녹음 이벤트 ${mine.length}세션)` }
  }
  return { ok: true, active: false, via: 'none', message: `${pkg} 녹음 기록 없음` }
}

// ── 알림 — `dumpsys notification --noredact` ─────────────────────────
// 지금 떠 있는 알림만 본다: "Notification List:" 부터 보관 기록(Archive/mArchive)·스누즈 구역 전까지.
// 전체에서 pkg= 를 세면 지나간 기록이 섞여 오판한다(지침 §6.4 — 활성 0 인데 1 로 읽음).
// 실측(SM-G781N / Android 13 / 단체 사용자 1.0.14, 2026-12-15): 아래 형식 그대로다. 레코드 머리줄은 4칸, extras 값은 16칸 들여쓰기,
//   구역 머리줄은 2칸("  TimeoutPendingIntent:" · "  NotificationReminder :" · "  mArchive=Archive (0 notifications)" · "  Snoozed notifications:").
//   제로톡 채널: chat_channel_v2(채팅 알림, 묶음이면 android.textLines=CharSequence[] (N) 다음 줄마다 "[0] 이름: 음성 메시지"),
//   zerotalk_channel_v2(ZeroTalk 알림), zerotalk_foreground(상주 알림 — 커스텀 뷰라 android.title=null · android.text=null).
//   값이 없는 키는 "android.subText=null" 처럼 괄호 없이 찍힌다(→ null). 다른 앱은 SpannableString (…) 도 쓴다.
//   줄바꿈이 든 글자가 어떻게 찍히는지는 아직 실측하지 못했다(아래 이어 읽기는 가정).
// 형식 (AOSP NotificationRecord.dump + 지침 §6.4):
//   "    NotificationRecord(0x0e5e5b0f: pkg=net.zerotalk.user user=UserHandle{0} id=1001 tag=null importance=4 key=0|net.zerotalk.user|1001|null|10300: Notification(channel=chat_channel_v2 …))"
//   "      key=0|net.zerotalk.user|1001|null|10300"
//   "      when=1796977891000"
//   "        android.title=String (홍길동)"
//   "        android.text=String (안녕하세요)"
//   "      mCreationTimeMs=1796977891415(2026-12-11 17:31:31.415+0900)"   ← 괄호 뒤는 있을 수도 없을 수도
//   "      mUpdateTimeMs=1796977891415"
// 알림이 하나도 없으면 "Notification List:" 머리줄 자체가 없다(AOSP 는 개수 > 0 일 때만 찍는다) → 빈 목록.
// 결과: { ok, list: [{ key, channel, title, text, bigText, lines, when, postedMs }], message? }
//   lines = android.textLines 의 줄 배열(묶음 알림 — 없으면 null). textContains·textMatches 는 text·bigText·lines 를 다 본다.
//   postedMs = mUpdateTimeMs·mCreationTimeMs 중 늦은 값 (같은 key 로 다시 올린 알림은 update 가 바뀐다). 없으면 null.
function parseActiveNotifs(out, pkg) {
  const err = dumpsysError(out, 'dumpsys notification')
  if (err) return { ok: false, message: err, list: [] }
  const s = String(out)
  const at = s.indexOf('Notification List:')
  if (at < 0) {
    return /mArchive|NotificationRecord|Notification listeners|Lights List|mSoundNotificationKey|ranking/i.test(s)
      ? { ok: true, list: [], message: '떠 있는 알림 없음' }
      : { ok: false, list: [], message: 'dumpsys notification 형식을 알아보지 못했습니다' }
  }
  const lines = s.slice(at + 'Notification List:'.length).split(/\r?\n/)
  // 구역 끝 머리줄은 구역 들여쓰기(딱 2칸, AOSP dumpImpl 의 "  mArchive=" 등)만 본다 — 레코드 안 줄(4칸 이상)·알림 글자의 이어지는 줄(보통 0칸)로 잘리지 않게 (실기기 미확인)
  const END = /^ {2}(mArchive\b|Archive\b|Notification archive|Snoozed notifications|Lights List:|mSoundNotificationKey=|TimeoutPendingIntent:|NotificationReminder\b)/i
  const RECORD = /^\s*NotificationRecord\(/
  // extras 값은 줄바꿈이 든 글자면 여러 줄로 찍힌다(실기기 미확인 — --noredact 가 CharSequence 를 그대로 찍는다고 가정):
  //   "        android.text=String (첫 줄" / "Archive 둘째 줄)" / "        android.reduced.images=Boolean (true)"
  // 값은 다음 키 줄(들여쓴 "이름=" · 닫는 "}")이 나올 때까지 잇고, 마지막 ")" 를 뗀다.
  // 이어지는 줄이 구역 끝·레코드 머리줄처럼 보여도 앞 줄이 ")" 로 끝나지 않았으면 값의 일부로 본다.
  const VAL = /^\s*android\.([\w.]+)=[\w.$]+(?:\[\])? \((.*)$/   // 타입: String · SpannableString · CharSequence[] …
  const KEYLINE = /^\s+(?:android\.[\w.]+=|[A-Za-z][\w.]*=|\}\s*$)/
  const recs = []
  let cur = null
  let val = null
  const closeVal = () => {
    if (!val) return
    let v = val.parts.join('\n').replace(/\s+$/, '')
    if (v.endsWith(')')) v = v.slice(0, -1)
    else { const first = val.parts[0].replace(/\s+$/, ''); v = first.endsWith(')') ? first.slice(0, -1) : v }
    if (!(val.name in cur.extras)) { cur.extras[val.name] = v; cur.rawExtras[val.name] = val.parts.slice() }
    val = null
  }
  for (const l of lines) {
    if (val) {
      const last = val.parts[val.parts.length - 1].replace(/\s+$/, '')
      if (KEYLINE.test(l) || (last.endsWith(')') && (END.test(l) || RECORD.test(l) || !l.trim()))) closeVal()
      else { val.parts.push(l); continue }
    }
    if (END.test(l)) break
    if (RECORD.test(l)) { cur = { head: l, body: [], extras: {}, rawExtras: {} }; recs.push(cur); continue }
    if (!cur) continue
    const m = VAL.exec(l)
    if (m) { val = { name: m[1], parts: [m[2]] }; continue }
    cur.body.push(l)
  }
  closeVal()
  const num = (body, name) => { const m = new RegExp(`^\\s*${name}=(\\d{10,})`, 'm').exec(body); return m ? Number(m[1]) : null }
  const list = []
  for (const rec of recs) {
    const head = rec.head
    const pm = /\bpkg=([\w.]+)/.exec(head)
    if (!pm || pm[1] !== pkg) continue
    const body = rec.body.join('\n')
    const extra = (_, name) => (name in rec.extras ? rec.extras[name] : null)
    const keyLine = /^\s*key=(\S+)\s*$/m.exec(body)
    const keyHead = /\bkey=(\S+?):\s/.exec(head)
    const ch = /Notification\(channel=([^\s)]+)/.exec(head) || /mId='([^']+)'/.exec(body) || /^\s*channel=([^\s,)]+)/m.exec(body)
    const created = num(body, 'mCreationTimeMs')
    const updated = num(body, 'mUpdateTimeMs')
    const times = [created, updated].filter(v => v !== null)
    // "android.textLines=CharSequence[] (2)" 다음 줄들 "  [0] 이름: 글" — 괄호 값이 아니라 다음 줄에 하나씩 찍힌다
    const tl = rec.rawExtras.textLines
    // 한 항목에 줄바꿈이 있으면 "[n]" 없는 다음 줄이 이어진다(가정, 실기기 미확인) — 앞 항목에 붙인다
    let lines = null
    if (tl) {
      lines = []
      for (const x of tl.slice(1)) {
        const m = /^\s*\[\d+\]\s?(.*)$/.exec(x)
        if (m) lines.push(m[1])
        else if (lines.length) lines[lines.length - 1] += '\n' + x
      }
    }
    list.push({
      key: keyLine ? keyLine[1] : keyHead ? keyHead[1] : head.trim(),
      channel: ch ? ch[1] : '',
      title: extra(body, 'title'),
      text: extra(body, 'text'),
      bigText: extra(body, 'bigText'),
      lines: lines && lines.length ? lines : null,
      when: num(body, 'when'),
      postedMs: times.length ? Math.max(...times) : null,
    })
  }
  return { ok: true, list }
}

// 알림 거르기. filter: { channel?(앞부분 일치), titleContains?, textContains?, textMatches?(정규식) }
// base(기준 시점, 없으면 지금 떠 있는 것 전부): { nowMs?, keys? } —
//   올린 시각을 알면 nowMs 이후 것만, 모르면 기준 때 없던 key 만. 둘 다 판단할 수 없는 알림은 뺀다.
function filterNotifs(list, filter = {}, base = null) {
  const re = filter.textMatches ? new RegExp(filter.textMatches) : null
  const keys = base && Array.isArray(base.keys) ? new Set(base.keys) : null
  return (list || []).filter(n => {
    if (filter.channel && !(n.channel === filter.channel || String(n.channel || '').startsWith(filter.channel))) return false
    if (filter.titleContains && !String(n.title ?? '').includes(filter.titleContains)) return false
    const texts = [n.text, n.bigText, ...(Array.isArray(n.lines) ? n.lines : [])].filter(t => t !== null && t !== undefined).map(String)
    if (filter.textContains && !texts.some(t => t.includes(filter.textContains))) return false
    if (re && !texts.some(t => re.test(t))) return false
    if (base) {
      if (base.nowMs !== null && base.nowMs !== undefined && n.postedMs !== null && n.postedMs !== undefined) return n.postedMs >= base.nowMs
      if (keys) return !keys.has(n.key)
      return false
    }
    return true
  })
}

// `date +%s%3N` 출력 → 기기 시각(ms). 밀리초를 모르는 date(toybox 옛 버전)는 "%3N" 을 그대로 찍으므로 초 × 1000.
function parseDeviceNowMs(out) {
  const m = /^\s*(\d{10})(\d{3})?(?!\d)/.exec(String(out ?? ''))
  return m ? Number(m[1]) * 1000 + (m[2] ? Number(m[2]) : 0) : null
}

// opts: { adb: () => 경로 | 경로 문자열, serial, log?: (msg) => void,
//         execFile?: 자가진단용 가짜, retryDelayMs?: 끊김 재시도 간격(기본 1500), retries?: 기본 3 }
function createDriver(opts) {
  const execFile = opts.execFile || childProcess.execFile
  const retryDelayMs = opts.retryDelayMs ?? 1500
  const retries = opts.retries ?? 3
  const serial = opts.serial
  const adbOf = () => (typeof opts.adb === 'function' ? opts.adb() : opts.adb)
  const log = opts.log || (() => {})
  let tail = Promise.resolve()
  let sdkCache = null
  let netBefore = null   // network('off') 직전 상태 — 되돌릴 때 원래 켜져 있던 것만 켠다

  // 기기별 직렬 큐. 앞 작업이 실패해도 뒤 작업은 돈다.
  function enqueue(fn) {
    const run = tail.then(fn, fn)
    tail = run.then(() => {}, () => {})
    return run
  }

  // adb 한 번 실행. binary=true 면 out 이 Buffer.
  function execOnce(args, { timeout, binary }) {
    return new Promise(resolve => {
      const adb = adbOf()
      // 경로가 비면 execFile 이 동기 예외를 던진다 — 규약대로 결과 객체로 바꾼다
      if (!adb) { resolve({ ok: false, message: 'adb 를 찾지 못했습니다', out: binary ? Buffer.alloc(0) : '' }); return }
      if (!serial) { resolve({ ok: false, message: '기기가 지정되지 않았습니다', out: binary ? Buffer.alloc(0) : '' }); return }
      try {
        execFile(adb, ['-s', serial, ...args],
          { timeout, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, windowsHide: true },
          (err, stdout, stderr) => {
            const errText = (stderr ? stderr.toString('utf8') : '').trim()
            if (err) {
              const why = err.killed ? `시간 초과(${timeout}ms)` : (errText || err.message)
              const outText = (stdout || '').toString('utf8')
              // 끊김 판단은 실패했을 때만 — 성공한 명령의 출력(logcat 등)에 같은 문구가 있을 수 있다
              // (err.message 에는 보낸 명령 글자가 섞여 있어 보지 않는다)
              const gone = !err.killed && DISCONNECT_RE.test(`${errText}\n${outText.split('\n')[0]}`)
              resolve({ ok: false, message: why, out: binary ? stdout : outText, disconnected: gone })
              return
            }
            resolve({ ok: true, message: errText, out: binary ? stdout : stdout.toString('utf8') })
          })
      } catch (e) {
        resolve({ ok: false, message: e.message, out: binary ? Buffer.alloc(0) : '' })
      }
    })
  }

  // USB 가 잠깐 끊기면("device not found" 등) 잠깐 쉬고 같은 명령을 최대 retries 번 다시 보낸다.
  // 끝내 끊겨 있으면 메시지 앞에 DISCONNECT_TAG 를 붙인다(실행기가 Blocked 로 판정).
  function exec(args, { timeout = 15000, binary = false } = {}) {
    return enqueue(async () => {
      let r = await execOnce(args, { timeout, binary })
      for (let i = 0; i < retries && !r.ok && r.disconnected; i++) {
        log(`[${serial}] adb 연결 끊김 — ${retryDelayMs}ms 뒤 다시 시도 (${i + 1}/${retries}): ${r.message}`)
        await sleep(retryDelayMs)
        r = await execOnce(args, { timeout, binary })
      }
      if (!r.ok && r.disconnected) r = { ...r, message: `${DISCONNECT_TAG}: ${r.message}` }
      delete r.disconnected
      return r
    })
  }

  const shell = (cmd, o) => exec(['shell', cmd], o)

  async function sdk() {
    if (sdkCache) return sdkCache
    const r = await shell('getprop ro.build.version.sdk')
    const n = parseInt(r.out, 10)
    if (r.ok && n > 0) sdkCache = n
    return n || 0
  }

  // ── 화면 구조 ────────────────────────────────────────────────
  // 1) exec-out 으로 표준 출력에 바로 받는다  2) 안 되면 파일로 떠서 읽는다.
  // "could not get idle state" 는 화면이 움직이는 중이라는 뜻이라 잠깐 쉬고 다시 뜬다.
  // windows: true 면 활성 창만이 아니라 모든 창(--windows)을 뜬다 — 다른 앱 위에 뜬 플로팅 창,
  //   상태바 알림 등. 시스템 창(내비게이션 바 "뒤로" 등)도 섞이므로 셀렉터의 anyWindow 로만 켠다.
  async function dump({ windows = false } = {}) {
    let last = ''
    const args = ['exec-out', 'uiautomator', 'dump', ...(windows ? ['--windows'] : []), '/dev/tty']
    for (let i = 0; i < 3; i++) {
      const r = await exec(args, { timeout: 20000 })
      const xml = qx.stripDumpTail(r.out)
      if (xml) return dumpResult(xml)
      last = (String(r.out).trim() || r.message || '').split('\n')[0]
      if (!/idle state/i.test(last)) break
      await sleep(500)
    }
    const f = await shell(`uiautomator dump${windows ? ' --windows' : ''} /sdcard/window_dump.xml`, { timeout: 20000 })
    if (f.ok && /dumped to/i.test(f.out)) {
      const c = await exec(['exec-out', 'cat', '/sdcard/window_dump.xml'])
      const xml = qx.stripDumpTail(c.out)
      if (xml) return dumpResult(xml)
    }
    return { ok: false, message: `화면 구조를 얻지 못했습니다: ${last || f.message || '출력 없음'}` }
  }

  function dumpResult(xml) {
    const nodes = qx.parseXml(xml)
    return { ok: true, xml, nodes, screen: qx.screenOf(nodes) }
  }

  // 물리 해상도. 덤프의 최상위 bounds 는 시스템 바를 뺀 크기일 수 있어 xy 셀렉터에는 이쪽을 쓴다.
  async function screenSize() {
    const r = await shell('wm size')
    const m = /Override size:\s*(\d+)x(\d+)/.exec(r.out) || /Physical size:\s*(\d+)x(\d+)/.exec(r.out)
    if (!m) return { ok: false, message: `해상도를 읽지 못했습니다: ${r.message || r.out}` }
    return { ok: true, width: +m[1], height: +m[2] }
  }

  // ── 요소 찾기 ────────────────────────────────────────────────
  async function find(sel) {
    const bad = qx.selectorError(sel)
    if (bad) return { ok: false, message: bad }
    const d = await dump({ windows: !!sel.anyWindow })
    if (!d.ok) return d
    const node = qx.find(d.nodes, sel)
    if (!node) return { ok: false, message: `요소 없음: ${qx.describeSelector(sel)}`, nodes: d.nodes, xml: d.xml }
    return { ok: true, node, nodes: d.nodes, xml: d.xml }
  }

  // 기다리는 함수들은 cancel() 이 true 면 바로 { canceled: true } 로 끝난다 — 실행기가 넘겨 준다.
  // 없으면 QA [중단] 이 20초짜리 대기가 끝날 때까지 먹히지 않는다.
  const CANCELED = () => ({ ok: false, canceled: true, message: '중단됨' })

  // 나타날 때까지 덤프를 반복한다. 덤프 한 번이 1~2초라 interval 은 덤프 사이 쉬는 시간이다.
  async function waitFor(sel, { timeout = 10000, interval = 500, cancel } = {}) {
    const bad = qx.selectorError(sel)
    if (bad) return { ok: false, message: bad }
    const until = Date.now() + timeout
    let last
    for (;;) {
      last = await find(sel)
      if (last.ok) return last
      if (cancel?.()) return CANCELED()
      if (Date.now() + interval >= until) break
      await sleep(interval)
    }
    // 기기가 끊겨서 못 찾은 것은 "안 나타남" 으로 바꾸지 않는다 (실행기가 환경 문제로 판정해야 한다)
    if (isDisconnectMessage(last.message)) return { ...last, ok: false }
    return { ...last, ok: false, message: `${timeout}ms 안에 나타나지 않음: ${qx.describeSelector(sel)}` }
  }

  // 지정 시간 동안 한 번도 보이지 않으면 통과. 덤프 자체가 실패하면 판정 불가로 실패 처리한다.
  async function waitGone(sel, { timeout = 3000, interval = 500, cancel } = {}) {
    const bad = qx.selectorError(sel)
    if (bad) return { ok: false, message: bad }
    const until = Date.now() + timeout
    for (;;) {
      const d = await dump({ windows: !!sel.anyWindow })
      if (!d.ok) return d
      if (qx.find(d.nodes, sel)) {
        return { ok: false, message: `보이면 안 되는 요소가 있음: ${qx.describeSelector(sel)}`, nodes: d.nodes, xml: d.xml }
      }
      if (cancel?.()) return CANCELED()
      if (Date.now() + interval >= until) return { ok: true, message: '' }
      await sleep(interval)
    }
  }

  // 사라질 때까지 기다린다 (waitGone 은 "그동안 한 번도 안 보임" 이라 조작 직후의 사라짐 확인에는 못 쓴다).
  // 덤프가 계속 실패하면 판정 불가로 실패 처리한다.
  async function waitDisappear(sel, { timeout = 10000, interval = 500, cancel } = {}) {
    const bad = qx.selectorError(sel)
    if (bad) return { ok: false, message: bad }
    const until = Date.now() + timeout
    let last = null
    for (;;) {
      const d = await dump({ windows: !!sel.anyWindow })
      if (d.ok && !qx.find(d.nodes, sel)) return { ok: true, message: '' }
      last = d
      if (cancel?.()) return CANCELED()
      if (Date.now() + interval >= until) break
      await sleep(interval)
    }
    if (!last.ok) return last
    return { ok: false, message: `${timeout}ms 안에 사라지지 않음: ${qx.describeSelector(sel)}`, nodes: last.nodes, xml: last.xml }
  }

  // 셀렉터 → 좌표. xy 는 덤프 없이 해상도만으로 계산한다(타이밍 항목용).
  async function locate(sel, waitOpts) {
    const bad = qx.selectorError(sel)
    if (bad) return { ok: false, message: bad }
    if (sel.xy) {
      const sz = await screenSize()
      if (!sz.ok) return sz
      return { ok: true, ...qx.resolvePoint([], sel, sz) }
    }
    const r = await waitFor(sel, waitOpts)
    if (!r.ok) return r
    return { ok: true, ...qx.pointOf(r.node, sel), node: r.node, nodes: r.nodes }
  }

  // 누르기 직전 확인: 실제로 누를 노드(at 으로 바깥을 누르면 그 위치의 노드)가 금지 버튼이면 거부한다.
  // 시나리오 검증은 적힌 글자만 보므로, index·class·at 으로 우회해 누르는 경우를 여기서 막는다.
  function forbiddenTarget(p, sel) {
    if (qx.isForbiddenNode(p.node)) return p.node.label
    if (Array.isArray(sel?.at) && p.nodes) {
      const hit = qx.hitTest(p.nodes, p.x, p.y)
      if (qx.isForbiddenNode(hit)) return hit.label
    }
    return ''
  }
  const forbiddenResult = label => ({ ok: false, forbidden: true, message: `금지 버튼이라 누르지 않습니다: "${String(label).split('\n')[0]}" — 실제로 발송되거나 계정이 풀리는 버튼은 시나리오에서 prompt 로 사람에게 맡기세요` })

  // 화면 끝까지 쓸어 내리며(또는 올리며) 찾는다. 쓸어도 화면이 그대로면 끝에 닿은 것이다.
  async function scrollFind(sel, { maxSwipes = 8, direction = 'down' } = {}) {
    const bad = qx.selectorError(sel)
    if (bad) return { ok: false, message: bad }
    let prev = null
    for (let i = 0; i <= maxSwipes; i++) {
      const d = await dump()
      if (!d.ok) return d
      const node = qx.find(d.nodes, sel)
      if (node) return { ok: true, node, nodes: d.nodes, xml: d.xml }
      if (d.xml === prev || !d.screen) break
      prev = d.xml
      const { width: w, height: h } = d.screen
      const [from, to] = direction === 'up' ? [0.3, 0.7] : [0.7, 0.3]
      await swipe(w / 2, h * from, w / 2, h * to, 300)
      await sleep(400)
    }
    return { ok: false, message: `스크롤해도 찾지 못함: ${qx.describeSelector(sel)}` }
  }

  // ── 동작 ─────────────────────────────────────────────────────
  const px = v => Math.round(Number(v))
  const done = (r, message) => (r.ok ? { ok: true, message } : { ok: false, message: r.message || r.out })

  async function tapAt(x, y) {
    return done(await shell(`input tap ${px(x)} ${px(y)}`), `탭 (${px(x)}, ${px(y)})`)
  }

  async function swipe(x1, y1, x2, y2, ms = 300) {
    return done(await shell(`input swipe ${px(x1)} ${px(y1)} ${px(x2)} ${px(y2)} ${px(ms)}`,
      { timeout: px(ms) + 15000 }), '스와이프')
  }

  async function tap(sel, waitOpts) {
    const p = await locate(sel, waitOpts)
    if (!p.ok) return p
    const bad = forbiddenTarget(p, sel)
    if (bad) return forbiddenResult(bad)
    const r = await tapAt(p.x, p.y)
    return r.ok ? { ...r, x: p.x, y: p.y, node: p.node } : r
  }

  // 길게 누르기 / 누르고 말하기. 제자리 스와이프로 누른 채 유지한다.
  async function longPressAt(x, y, ms = 1000) {
    return done(await shell(`input swipe ${px(x)} ${px(y)} ${px(x)} ${px(y)} ${px(ms)}`,
      { timeout: px(ms) + 15000 }), `길게 누름 ${px(ms)}ms (${px(x)}, ${px(y)})`)
  }

  async function longPress(sel, ms = 1000, waitOpts) {
    const p = await locate(sel, waitOpts)
    if (!p.ok) return p
    const bad = forbiddenTarget(p, sel)
    if (bad) return forbiddenResult(bad)
    const r = await longPressAt(p.x, p.y, ms)
    return r.ok ? { ...r, x: p.x, y: p.y, node: p.node } : r
  }

  // 텍스트 입력. 값은 메시지에 싣지 않는다(비밀번호가 로그·리포트에 남지 않게).
  async function type(value) {
    const arg = inputTextArg(value)
    if (arg === null) return { ok: false, message: 'input text 는 ASCII 만 입력할 수 있습니다 (한글 불가)' }
    return done(await shell(`input text ${arg}`), `텍스트 입력 (${String(value).length}자)`)
  }

  // 입력칸 비우기 — 커서를 끝으로(MOVE_END) 옮긴 뒤 DEL 을 n 번. 셸 호출 한 번으로 보낸다.
  async function clearField(n = 30) {
    const count = Math.max(1, Math.min(200, Math.round(Number(n) || 30)))
    return done(await shell(`input keyevent ${KEY.moveEnd} ${Array(count).fill(KEY.del).join(' ')}`), `입력칸 비우기 (DEL ${count}회)`)
  }

  // 키보드가 떠 있을 때만 ESC 로 닫는다. back 은 바텀시트·입력 화면까지 닫으므로 쓰지 않는다.
  // 떠 있지 않거나 상태를 못 읽으면 아무것도 하지 않고 성공. (실기기 미확인)
  async function hideKeyboard() {
    const r = await shell('dumpsys input_method')
    if (!r.ok) return { ok: false, message: `키보드 상태를 읽지 못했습니다: ${r.message}` }
    const shown = parseInputShown(r.out)
    if (shown !== true) return { ok: true, message: shown === false ? '키보드가 이미 닫혀 있음' : '키보드 상태를 알 수 없어 그대로 둠' }
    return done(await shell(`input keyevent ${KEY.esc}`), '키보드 닫음 (ESC)')
  }

  async function key(code) {
    const n = typeof code === 'string' && KEY[code] !== undefined ? KEY[code] : parseInt(code, 10)
    if (!Number.isInteger(n) || n < 0) return { ok: false, message: `모르는 키: ${code}` }
    return done(await shell(`input keyevent ${n}`), `키 ${n}`)
  }

  async function screenshot() {
    const r = await exec(['exec-out', 'screencap', '-p'], { timeout: 20000, binary: true })
    const buf = r.out
    if (!Buffer.isBuffer(buf) || buf.length < 8 || buf.subarray(1, 4).toString() !== 'PNG') {
      return { ok: false, message: r.message || '캡처 결과가 PNG 가 아닙니다' }
    }
    return { ok: true, buf }
  }

  // ── 앱 ───────────────────────────────────────────────────────
  const badPkg = pkg => (PKG_RE.test(String(pkg || '')) ? null : { ok: false, message: `패키지명이 올바르지 않습니다: ${pkg}` })

  async function launch(pkg) {
    const bad = badPkg(pkg); if (bad) return bad
    const r = await shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`)
    if (!r.ok || /No activities found|monkey aborted/i.test(r.out)) {
      return { ok: false, message: `앱을 실행하지 못했습니다: ${pkg}` }
    }
    return { ok: true, message: `${pkg} 실행` }
  }

  async function stop(pkg) {
    const bad = badPkg(pkg); if (bad) return bad
    return done(await shell(`am force-stop ${pkg}`), `${pkg} 종료`)
  }

  async function clearData(pkg) {
    const bad = badPkg(pkg); if (bad) return bad
    const r = await shell(`pm clear ${pkg}`)
    return r.ok && /Success/.test(r.out)
      ? { ok: true, message: `${pkg} 데이터 삭제` }
      : { ok: false, message: `데이터 삭제 실패: ${(r.out || r.message).trim()}` }
  }

  // 프로세스 생존 확인. pidof 는 없으면 종료코드 1 을 내므로 실패를 "없음"으로 읽는다.
  async function pids(pkg) {
    const bad = badPkg(pkg); if (bad) return []
    const r = await shell(`pidof ${pkg}`)
    return String(r.out).trim().split(/\s+/).filter(s => /^\d+$/.test(s))
  }

  async function appRunning(pkg) {
    const bad = badPkg(pkg); if (bad) return bad
    const list = await pids(pkg)
    return { ok: true, running: list.length > 0, pids: list }
  }

  async function currentActivity() {
    // 잠금화면이 앞에 있으면(SM-G781N / Android 13 실측 2026-12-15) topResumedActivity 줄이 아예 없고
    // "  ResumedActivity: ActivityRecord{… u0 net.zerotalk.user/….MainActivity} t293}" 만 찍힌다 — 둘 다 본다
    const r = await shell("dumpsys activity activities | grep -m1 -E 'topResumedActivity|mResumedActivity|^ *ResumedActivity:'")
    const a = parseResumed(r.out)
    // locked = 잠금화면이 가리고 있어 "ResumedActivity:" 줄로만 읽은 것(잠금 뒤 앱) — 화면 판정(activity)은 통과시키지 않고,
    //   통과 뒤 안정 확인은 앱 이탈로 보지 않는다
    const locked = !!a && !/topResumedActivity|mResumedActivity/.test(r.out)
    return a ? { ok: true, ...a, locked } : { ok: false, message: '현재 화면을 읽지 못했습니다' }
  }

  // "소리가 들린다"의 간접 판정 — 앱 프로세스가 재생 중인 플레이어를 갖고 있는가.
  // usage: 'VOICE_COMMUNICATION' 처럼 그 용도의 플레이어만 볼 때 (실기기 미확인 — 앱이 쓰는 usage 는 dumpsys audio 로 확인)
  async function audioPlaying(pkg, { usage } = {}) {
    const bad = badPkg(pkg); if (bad) return bad
    const list = await pids(pkg)
    if (!list.length) return { ok: true, playing: false }
    const r = await shell('dumpsys audio', { timeout: 20000 })
    if (!r.ok) return { ok: false, message: `오디오 상태를 읽지 못했습니다: ${r.message}` }
    return { ok: true, playing: hasStartedPlayer(r.out, list, usage) }
  }

  // "송신했다"의 간접 판정 — 앱이 지금 마이크로 녹음 중인가 (dumpsys audio 녹음 상태 — 녹음 안 할 때 형식은 실측, 녹음 중 모양은 미확인)
  async function micActive(pkg) {
    const bad = badPkg(pkg); if (bad) return bad
    const r = await shell('dumpsys audio', { timeout: 20000 })
    if (!r.ok) return { ok: false, message: `오디오 상태를 읽지 못했습니다: ${r.message}` }
    return parseMicActive(String(r.out).trim() ? r.out : r.message, pkg)
  }

  // 지금 떠 있는 그 앱의 알림 목록 (보관 기록 제외, 형식은 SM-G781N 실측). notifications() 는 알림창 열기·닫기다.
  async function notificationList(pkg) {
    const bad = badPkg(pkg); if (bad) return { ...bad, list: [] }
    const r = await shell('dumpsys notification --noredact', { timeout: 20000 })
    if (!r.ok) return { ok: false, message: `알림 목록을 읽지 못했습니다: ${r.message}`, list: [] }
    return parseActiveNotifs(String(r.out).trim() ? r.out : r.message, pkg)
  }

  // 기기 시각(ms) — 알림을 올린 시각(mCreationTimeMs 등, 기기 시계)과 비교하려고 PC 시계가 아니라 기기 시계를 읽는다
  async function deviceNowMs() {
    const r = await shell('date +%s%3N')
    const ms = r.ok ? parseDeviceNowMs(r.out) : null
    return ms === null ? { ok: false, message: r.ok ? `기기 시각을 읽지 못했습니다: ${String(r.out).trim().slice(0, 40)}` : r.message } : { ok: true, ms }
  }

  // ── 기기 상태 ────────────────────────────────────────────────
  // 네트워크 끊기 = 와이파이 + 모바일 데이터 차단. 비행기 모드 명령은 Android 11 이상만
  // 되므로(대상에 Android 10 이 있다) 버전과 무관한 이 방식을 쓴다.
  // 무선 디버깅(ip:port)으로 붙은 기기는 와이파이를 끄면 adb 가 끊겨 되돌릴 수 없으므로 거부한다.
  async function network(on) {
    if (!on && /^[\d.]+:\d+$|^\[.*\]:\d+$|_adb-tls-connect/.test(serial)) {
      return { ok: false, message: '무선(ADB over Wi-Fi) 연결 기기는 네트워크를 끊을 수 없습니다. USB 로 연결해 주세요' }
    }
    if (!on) {
      const w = await shell('settings get global wifi_on')
      const m = await shell('settings get global mobile_data')
      netBefore = { wifi: String(w.out).trim() !== '0', data: String(m.out).trim() !== '0' }
      const a = await shell('svc wifi disable')
      const b = await shell('svc data disable')
      return a.ok && b.ok ? { ok: true, message: '네트워크 차단' } : { ok: false, message: a.message || b.message }
    }
    const before = netBefore || { wifi: true, data: true }
    const a = before.wifi ? await shell('svc wifi enable') : { ok: true }
    const b = before.data ? await shell('svc data enable') : { ok: true }
    if (a.ok && b.ok) netBefore = null
    return a.ok && b.ok ? { ok: true, message: '네트워크 복구' } : { ok: false, message: a.message || b.message }
  }

  // reset: true (거부할 때만) — revoke 뒤 "다시 묻지 않음" 표시(user-set·user-fixed)까지 지워 앱이 권한 창을 다시 띄우게 한다.
  // revoke 만 하면 앱이 권한 창을 다시 못 띄우는 기기가 있다. (실기기 미확인)
  async function permission(pkg, perm, grant, { reset = false } = {}) {
    const bad = badPkg(pkg); if (bad) return bad
    if (!PERM_RE.test(String(perm || ''))) return { ok: false, message: `권한 이름이 올바르지 않습니다: ${perm}` }
    const full = perm.includes('.') ? perm : `android.permission.${perm}`
    // pm 은 실패해도 종료코드 0 일 수 있어 출력으로 판정한다
    const failed = r => { const out = (r.out + ' ' + r.message).trim(); return !r.ok || /Exception|Error|not a changeable/i.test(out) ? out.split('\n')[0] || '실패' : '' }
    const r = await shell(`pm ${grant ? 'grant' : 'revoke'} ${pkg} ${full}`)
    const e = failed(r)
    if (e) return { ok: false, message: e }
    if (!grant && reset) {
      const c = await shell(`pm clear-permission-flags ${pkg} ${full} user-set user-fixed`)
      const ce = failed(c)
      if (ce) return { ok: false, message: `${full} 거부는 됐지만 "다시 묻지 않음" 초기화 실패: ${ce}` }
      return { ok: true, message: `${full} 거부 + 다시 묻기 초기화` }
    }
    return { ok: true, message: `${full} ${grant ? '허용' : '거부'}` }
  }

  // ── 상태 읽기 (항목이 바꾼 상태를 되돌리려고 바꾸기 전에 읽는다 — qa-runner restoreDeviceState) ──
  // 모두 { ok, value } 를 돌려준다. 실기기 미확인.
  async function permissionState(pkg, perm) {
    const bad = badPkg(pkg); if (bad) return bad
    if (!PERM_RE.test(String(perm || ''))) return { ok: false, message: `권한 이름이 올바르지 않습니다: ${perm}` }
    const full = perm.includes('.') ? perm : `android.permission.${perm}`
    const r = await shell(`dumpsys package ${pkg}`)
    const v = r.ok ? parsePermissionGranted(r.out, full) : null
    return v === null ? { ok: false, message: r.ok ? `${full} 상태를 찾지 못했습니다` : r.message } : { ok: true, value: v }
  }

  async function overlayState(pkg) {
    const bad = badPkg(pkg); if (bad) return bad
    const r = await shell(`appops get ${pkg} SYSTEM_ALERT_WINDOW`)
    const v = r.ok ? parseAppOpMode(r.out, 'SYSTEM_ALERT_WINDOW') : null
    return v === null ? { ok: false, message: r.ok ? '다른 앱 위에 표시 상태를 읽지 못했습니다' : r.message } : { ok: true, value: v }
  }

  // 되돌리기용: 읽어 둔 모드(default 포함) 그대로 넣는다
  async function setOverlayMode(pkg, mode) {
    const bad = badPkg(pkg); if (bad) return bad
    if (!['allow', 'deny', 'ignore', 'default', 'foreground'].includes(mode)) return { ok: false, message: `모르는 모드: ${mode}` }
    return done(await shell(`appops set ${pkg} SYSTEM_ALERT_WINDOW ${mode}`), `다른 앱 위에 표시 ${mode}`)
  }

  async function locationState() {
    if ((await sdk()) >= 30) {
      const r = await shell('cmd location is-location-enabled')
      const t = String(r.out).trim()
      return r.ok && /^(true|false)$/.test(t) ? { ok: true, value: t === 'true' } : { ok: false, message: r.message || `위치 상태를 읽지 못했습니다: ${t}` }
    }
    const r = await shell('settings get secure location_mode')
    const n = parseInt(String(r.out).trim(), 10)
    return r.ok && Number.isInteger(n) ? { ok: true, value: n !== 0 } : { ok: false, message: r.message || '위치 상태를 읽지 못했습니다' }
  }

  // 화면이 깨어 있는지 (dumpsys power 의 mWakefulness)
  async function isAwake() {
    const r = await shell('dumpsys power | grep mWakefulness=')
    const state = parseWakefulness(r.out)
    return state ? { ok: true, awake: state === 'Awake', state } : { ok: false, message: r.message || '화면 상태를 읽지 못했습니다' }
  }

  // 다른 앱 위에 표시
  async function overlay(pkg, allow) {
    const bad = badPkg(pkg); if (bad) return bad
    return done(await shell(`appops set ${pkg} SYSTEM_ALERT_WINDOW ${allow ? 'allow' : 'deny'}`),
      `다른 앱 위에 표시 ${allow ? '허용' : '거부'}`)
  }

  // 배터리 최적화 제외
  async function batteryWhitelist(pkg, add) {
    const bad = badPkg(pkg); if (bad) return bad
    return done(await shell(`dumpsys deviceidle whitelist ${add ? '+' : '-'}${pkg}`),
      `배터리 최적화 ${add ? '제외' : '적용'}`)
  }

  // 위치 서비스. Android 11(SDK 30) 이상은 cmd location, 그 이하는 secure 설정.
  async function location(on) {
    const cmd = (await sdk()) >= 30
      ? `cmd location set-location-enabled ${on ? 'true' : 'false'}`
      : `settings put secure location_mode ${on ? 3 : 0}`
    return done(await shell(cmd), `위치 서비스 ${on ? '켜기' : '끄기'}`)
  }

  async function notifications(open) {
    return done(await shell(`cmd statusbar ${open ? 'expand-notifications' : 'collapse'}`),
      `알림창 ${open ? '열기' : '닫기'}`)
  }

  return {
    serial, exec, shell, sdk,
    dump, screenSize, find, waitFor, waitGone, waitDisappear, locate, scrollFind,
    tap, tapAt, longPress, longPressAt, swipe, type, key, clearField, hideKeyboard, screenshot,
    launch, stop, clearData, appRunning, currentActivity, audioPlaying, micActive, notificationList, deviceNowMs,
    network, permission, overlay, batteryWhitelist, location, notifications,
    permissionState, overlayState, setOverlayMode, locationState, isAwake,
    log,
  }
}

module.exports = { createDriver, KEY, inputTextArg, hasStartedPlayer, parseMicActive, parseActiveNotifs, filterNotifs, parseDeviceNowMs, dumpsysError, parseResumed, parseInputShown, parsePermissionGranted, parseAppOpMode, parseWakefulness, DISCONNECT_TAG, isDisconnectMessage }

// ── 자가진단 (순수 함수만. 기기가 필요한 부분은 여기서 다루지 않는다) ─────────
if (require.main === module) {
  const assert = require('assert')

  // input text 인자: 공백 → %s, 작은따옴표 이스케이프, 한글 거부
  assert.strictEqual(inputTextArg('abc'), "'abc'")
  assert.strictEqual(inputTextArg('a b c'), "'a%sb%sc'")
  assert.strictEqual(inputTextArg("it's"), `'it'\\''s'`)
  assert.strictEqual(inputTextArg('p@ss$1;rm -rf'), "'p@ss$1;rm%s-rf'", '셸 메타문자는 따옴표 안에 갇힌다')
  assert.strictEqual(inputTextArg(''), "''")
  assert.strictEqual(inputTextArg(1234), "'1234'")
  assert.strictEqual(inputTextArg('한글'), null)
  assert.strictEqual(inputTextArg('a\nb'), null, '제어문자 거부')

  // 재생 중 판정: 해당 PID 의 state:started 줄만 센다
  const AUDIO = [
    '  AudioPlaybackConfiguration piid:95 deviceId:2 type:android.media.SoundPool u/pid:10041/2378 state:idle attr:x',
    '  AudioPlaybackConfiguration piid:103 deviceId:2 type:android.media.AudioTrack u/pid:10300/29072 state:started attr:x',
    '  AudioPlaybackConfiguration piid:111 deviceId:2 type:android.media.MediaPlayer u/pid:10301/555 state:paused attr:x',
  ].join('\n')
  assert.strictEqual(hasStartedPlayer(AUDIO, ['29072']), true)
  assert.strictEqual(hasStartedPlayer(AUDIO, ['2378']), false)
  assert.strictEqual(hasStartedPlayer(AUDIO, ['555', '2378']), false)
  assert.strictEqual(hasStartedPlayer(AUDIO, [2378, 29072]), true)
  assert.strictEqual(hasStartedPlayer('', ['1']), false)
  assert.strictEqual(hasStartedPlayer(AUDIO, []), false)
  // usage 거름: 같은 앱이 USAGE_MEDIA(무음 효과음)와 USAGE_VOICE_COMMUNICATION(무전)을 섞어 낼 때
  const MIXED = [
    '  AudioPlaybackConfiguration piid:201 deviceId:2 type:android.media.SoundPool u/pid:10300/29072 state:started attr:AudioAttributes: usage=USAGE_MEDIA content=CONTENT_TYPE_SONIFICATION flags=0x800',
    '  AudioPlaybackConfiguration piid:202 deviceId:2 type:android.media.AudioTrack u/pid:10300/29072 state:idle attr:AudioAttributes: usage=USAGE_VOICE_COMMUNICATION content=CONTENT_TYPE_SPEECH flags=0x0',
    '  AudioPlaybackConfiguration piid:203 deviceId:2 type:android.media.AudioTrack u/pid:10300/29072 state:started attr:AudioAttributes: usage=USAGE_VOICE_COMMUNICATION_SIGNALLING content=CONTENT_TYPE_SPEECH flags=0x0',
  ].join('\n')
  assert.strictEqual(hasStartedPlayer(MIXED, ['29072']), true, 'usage 없으면 기존대로 아무 용도나')
  assert.strictEqual(hasStartedPlayer(MIXED, ['29072'], 'VOICE_COMMUNICATION'), false, '무전 용도 플레이어는 멈춰 있다 (SIGNALLING 은 다른 용도)')
  assert.strictEqual(hasStartedPlayer(MIXED, ['29072'], 'USAGE_MEDIA'), true)
  assert.strictEqual(hasStartedPlayer(MIXED, ['29072'], 'media'), true, '소문자도 같은 용도')
  assert.strictEqual(hasStartedPlayer(MIXED.replace('state:idle', 'state:started'), ['29072'], 'VOICE_COMMUNICATION'), true)

  // 마이크(송신) — 이벤트 로그만 있는 출력: 패키지별 세션의 마지막 이벤트
  const ZT = 'net.zerotalk.user'
  const REC_EVENTS = [
    'RecordActivityMonitor dump time: 5:31:40 PM',
    '',
    '',
    'recording activity received by AudioService (from 12-11 17:20:01:000):',
    '12-11 17:20:01:120 rec start riid:21 uid:10300 session:1201 src:MIC pack:net.zerotalk.user',
    '12-11 17:20:04:300 rec stop riid:21 uid:10300 session:1201 src:MIC pack:net.zerotalk.user',
    '12-11 17:31:31:415 rec start riid:23 uid:10300 session:1234 src:MIC pack:net.zerotalk.user',
    '12-11 17:31:32:000 rec start riid:30 uid:10111 session:1300 src:VOICE_RECOGNITION pack:com.samsung.android.bixby.agent',
  ].join('\n')
  assert.deepStrictEqual(parseMicActive(REC_EVENTS, ZT).active, true, '마지막 세션이 start')
  assert.strictEqual(parseMicActive(REC_EVENTS, ZT).via, 'events')
  const REC_ENDED = REC_EVENTS + '\n12-11 17:31:35:002 rec stop riid:23 uid:10300 session:1234 src:MIC pack:net.zerotalk.user'
  assert.strictEqual(parseMicActive(REC_ENDED, ZT).active, false, '끝난 세션')
  assert.strictEqual(parseMicActive(REC_ENDED, 'com.samsung.android.bixby.agent').active, true, '다른 앱의 녹음은 그 앱만')
  assert.strictEqual(parseMicActive(REC_ENDED + '\n12-11 17:31:36:000 rec release riid:23 uid:10300 session:1234 src:MIC', ZT).active, false, 'pack 없는 release 도 riid 로 이어 본다')
  assert.deepStrictEqual(parseMicActive(REC_EVENTS, 'net.zerotalk.free'), { ok: true, active: false, via: 'none', message: 'net.zerotalk.free 녹음 기록 없음' })
  // 실측 모양(SM-G781N / Android 13, 2026-12-15): 상태 구역이 비고, 세션이 rec update 로 시작, "not silenced" 낱말
  const REC_REAL = [
    'RecordActivityMonitor dump time: 오전 10:02:15',
    '',
    '',
    'Audio event log: recording activity received by AudioService',
    '12-11 14:56:43:580 rec update riid:6911 uid:10330 session:7041 src:MIC not silenced pack:net.zerotalk.user',
    '12-11 14:56:57:431 rec stop riid:6911 uid:10330 session:7041 src:MIC not silenced pack:net.zerotalk.user',
    '12-11 16:07:24:881 rec start riid:7647 uid:10234 session:7633 src:VOICE_RECOGNITION not silenced pack:com.google.android.googlequicksearchbox',
    '12-11 16:07:26:830 rec stop riid:7647 uid:10234 session:7633 src:VOICE_RECOGNITION not silenced pack:com.google.android.googlequicksearchbox',
    '12-14 17:28:50:089 rec start riid:8927 uid:10330 session:9633 src:MIC not silenced pack:net.zerotalk.user',
    '12-14 17:28:55:679 rec stop riid:8927 uid:10330 session:9633 src:MIC not silenced pack:net.zerotalk.user',
  ].join('\n')
  assert.deepStrictEqual(parseMicActive(REC_REAL, ZT), { ok: true, active: false, via: 'events', message: 'net.zerotalk.user 녹음 끝남 (녹음 이벤트 2세션)' })
  // 송신 중 실측: 상태 구역 "riid N; active? true" (물음표) — 이벤트보다 먼저 본다
  const REC_REAL_STATE = REC_REAL.replace('RecordActivityMonitor dump time: 오전 10:02:15\n',
    'RecordActivityMonitor dump time: 오전 10:10:12\nriid 8975; active? true\n  session:9681 -- source client=MIC, dev=1ch 48000Hz ENCODING_PCM_16BIT -- uid:10330 -- patch:1184 -- pack:net.zerotalk.user -- format client=1ch 48000Hz ENCODING_PCM_16BIT, dev=1ch 48000Hz ENCODING_PCM_16BIT -- silenced:false -- effects client=, dev=\n')
  assert.deepStrictEqual([parseMicActive(REC_REAL_STATE, ZT).active, parseMicActive(REC_REAL_STATE, ZT).via], [true, 'state'])
  assert.strictEqual(parseMicActive(REC_REAL_STATE.replace('silenced:false', 'silenced:true'), ZT).active, false)
  const REC_REAL_ON = REC_REAL + '\n12-15 10:10:00:000 rec update riid:9001 uid:10330 session:9700 src:MIC not silenced pack:net.zerotalk.user'
  assert.strictEqual(parseMicActive(REC_REAL_ON, ZT).active, true, 'rec update 로 시작한 세션도 녹음 중')
  assert.strictEqual(parseMicActive(REC_REAL_ON.replace(/src:MIC not silenced pack:net.zerotalk.user$/, 'src:MIC silenced pack:net.zerotalk.user'), ZT).active, false, '"silenced" 낱말 = 무음 처리 → 송신 아님')
  // 상태 구역이 있으면 그것이 지금 상태다 (이벤트 로그가 잘려 stop 이 없어도)
  const REC_STATE = [
    'RecordActivityMonitor dump time: 5:31:40 PM',
    '  riid 23; active false',
    '    session:1234 -- source client=MIC -- uid:10300 -- patch:(1) -- pack:net.zerotalk.user -- silenced:false',
    '  riid 30; active true',
    '    session:1300 -- source client=VOICE_RECOGNITION -- uid:10111 -- patch:(2) -- pack:com.samsung.android.bixby.agent -- silenced:false',
    '',
    '12-11 17:31:31:415 rec start riid:23 uid:10300 session:1234 src:MIC pack:net.zerotalk.user',
  ].join('\n')
  assert.strictEqual(parseMicActive(REC_STATE, ZT).active, false, '상태 구역이 이벤트보다 먼저')
  assert.strictEqual(parseMicActive(REC_STATE, ZT).via, 'state')
  assert.strictEqual(parseMicActive(REC_STATE.replace('riid 23; active false', 'riid 23; active true'), ZT).active, true)
  assert.strictEqual(parseMicActive(REC_STATE.replace('riid 23; active false', 'riid 23; active true').replace('net.zerotalk.user -- silenced:false', 'net.zerotalk.user -- silenced:true'), ZT).active, false, '무음 처리된 녹음은 송신 아님')
  assert.strictEqual(parseMicActive(REC_STATE, 'com.samsung.android.bixby.agent').active, true)
  // 예전 형식: 녹음 설정 목록
  assert.strictEqual(parseMicActive('Active recording configurations:\n  session:77 -- source:MIC -- uid:10300 -- pack:net.zerotalk.user\n\nother', ZT).active, true)
  assert.strictEqual(parseMicActive('Active recording configurations:\n  session:78 -- uid:10111 -- pack:com.other\n', ZT).active, false)
  // 오류·빈 출력
  assert.strictEqual(parseMicActive('', ZT).ok, false)
  const denied = parseMicActive('Permission Denial: can\'t dump AudioService from from pid=1234, uid=2000 due to missing android.permission.DUMP permission', ZT)
  assert.ok(!denied.ok && /Permission Denial/.test(denied.message), denied.message)
  assert.ok(!parseMicActive("Can't find service: audio", ZT).ok)

  // 알림: Notification List ~ Archive 구간의 그 패키지 것만
  const NOTIF = [
    'Current Notification Manager state:',
    '  Notification List:',
    '    NotificationRecord(0x0e5e5b0f: pkg=net.zerotalk.user user=UserHandle{0} id=1001 tag=null importance=4 key=0|net.zerotalk.user|1001|null|10300: Notification(channel=chat_channel_v2 shortcut=null contentView=null vibrate=null sound=null defaults=0x0 flags=0x10 color=0x00000000 vis=PRIVATE))',
    '      uid=10300 userId=0',
    '      opPkg=net.zerotalk.user',
    '      key=0|net.zerotalk.user|1001|null|10300',
    '      when=1796977891000',
    '      extras={',
    '        android.title=String (홍길동)',
    '        android.text=String (오늘 회의 (3시) 변경)',
    '        android.reduced.images=Boolean (true)',
    '      }',
    "      mChannel=NotificationChannel{mId='chat_channel_v2', mName=채팅, mImportance=4}",
    '      mCreationTimeMs=1796977891415(2026-12-11 17:31:31.415+0900)',
    '      mUpdateTimeMs=1796977891415',
    '    NotificationRecord(0x01aa0001: pkg=com.kakao.talk user=UserHandle{0} id=2 tag=null importance=4 key=0|com.kakao.talk|2|null|10200: Notification(channel=quiet_new_message shortcut=null))',
    '      key=0|com.kakao.talk|2|null|10200',
    '        android.title=String (다른 앱)',
    '      mCreationTimeMs=1796977899000',
    '    NotificationRecord(0x0f3b6a1c: pkg=net.zerotalk.user user=UserHandle{0} id=1 tag=null importance=2 key=0|net.zerotalk.user|1|null|10300: Notification(channel=zerotalk_foreground shortcut=null flags=0x62))',
    '      key=0|net.zerotalk.user|1|null|10300',
    '        android.title=String (제로톡)',
    '        android.text=String (무전 대기 중)',
    '      mCreationTimeMs=1796970000000',
    '  ',
    '  mSoundNotificationKey=null',
    '  mArchive=Archive (50 notifications)',
    '    StatusBarNotification(pkg=net.zerotalk.user user=UserHandle{0} id=1002 tag=null key=0|net.zerotalk.user|1002|null|10300: Notification(channel=chat_channel_v2))',
    '    NotificationRecord(0x0aaaaaaa: pkg=net.zerotalk.user user=UserHandle{0} id=1003 tag=null importance=4 key=0|net.zerotalk.user|1003|null|10300: Notification(channel=chat_channel_v2))',
    '        android.title=String (지난 알림)',
  ].join('\n')
  const pn = parseActiveNotifs(NOTIF, ZT)
  assert.strictEqual(pn.ok, true)
  assert.strictEqual(pn.list.length, 2, '다른 앱·보관 기록은 뺀다')
  assert.deepStrictEqual(pn.list[0], {
    key: '0|net.zerotalk.user|1001|null|10300', channel: 'chat_channel_v2', title: '홍길동', text: '오늘 회의 (3시) 변경',
    bigText: null, lines: null, when: 1796977891000, postedMs: 1796977891415,
  })
  assert.strictEqual(pn.list[1].channel, 'zerotalk_foreground')
  assert.ok(!pn.list.some(n => n.title === '지난 알림'))
  assert.strictEqual(parseActiveNotifs(NOTIF, 'com.kakao.talk').list[0].title, '다른 앱')
  // "Archive" 라는 글자가 알림 본문에 있어도 구간이 잘리지 않는다
  assert.strictEqual(parseActiveNotifs(NOTIF.replace('오늘 회의 (3시) 변경', 'Archive 정리 완료'), ZT).list.length, 2)
  // 줄바꿈이 든 글자: 여러 줄로 찍혀도 값을 잇고, 이어지는 줄이 "Archive …" 여도 구간이 잘리지 않는다 (실기기 미확인 형식)
  const MULTI = NOTIF
    .replace('        android.text=String (오늘 회의 (3시) 변경)', '        android.text=String (첫 줄\nArchive 둘째 줄)\n        android.bigText=String (긴 글 :)\nSnoozed notifications 아님\n\n셋째 (끝))')
  const pm2 = parseActiveNotifs(MULTI, ZT)
  assert.strictEqual(pm2.list.length, 2, JSON.stringify(pm2.list))
  assert.strictEqual(pm2.list[0].text, '첫 줄\nArchive 둘째 줄')
  assert.strictEqual(pm2.list[0].bigText, '긴 글 :)\nSnoozed notifications 아님\n\n셋째 (끝)')
  assert.strictEqual(pm2.list[0].title, '홍길동')
  assert.strictEqual(pm2.list[0].postedMs, 1796977891415)
  assert.strictEqual(pm2.list[1].text, '무전 대기 중', '뒤 레코드도 남는다')
  assert.strictEqual(filterNotifs(pm2.list, { textContains: '둘째' }).length, 1)
  // 실측 모양(SM-G781N / Android 13, 2026-12-15 — 글자만 바꿈): 16칸 extras, null 값, 묶음 textLines, 상주 알림 null 제목, 2칸 구역 머리줄
  const REAL = [
    'Current Notification Manager state:',
    '  Notification List:',
    '    NotificationRecord(0x0ab2c853: pkg=net.zerotalk.user user=UserHandle{0} id=221950257 tag=null importance=4 key=0|net.zerotalk.user|221950257|null|10330: Notification(channel=chat_channel_v2 shortcut=null contentView=null vibrate=null sound=null defaults=0x0 flags=0x10 color=0xff1f6feb vis=PRIVATE))',
    '      uid=10330 userId=0',
    '      key=0|net.zerotalk.user|221950257|null|10330',
    '      notification=',
    '            when=1797236917958',
    '            extras={',
    '                android.title=String (테스트채널)',
    '                android.reduced.images=Boolean (true)',
    '                android.textLines=CharSequence[] (2)',
    '                  [0] 가나다: 음성 메시지',
    '                  [1] 라마바: 안녕',
    '                android.subText=null',
    '                android.text=String (새 메시지 2개)',
    '                android.infoText=null',
    '                android.title.big=String (테스트채널)',
    '            }',
    '      mCreationTimeMs=1797236917959(2026-12-14 17:28:37.959+0900)',
    '      mUpdateTimeMs=1797236917959(2026-12-14 17:28:37.959+0900)',
    "      effectiveNotificationChannel=NotificationChannel{mId='chat_channel_v2', mName=채팅 알림, mImportance=4}",
    '    NotificationRecord(0x060ccbf9: pkg=net.zerotalk.user user=UserHandle{0} id=11 tag=null importance=2 key=0|net.zerotalk.user|11|null|10330: Notification(channel=zerotalk_foreground shortcut=null))',
    '      key=0|net.zerotalk.user|11|null|10330',
    '            when=1797236952791',
    '            extras={',
    '                android.title=null',
    '                android.subText=null',
    '                android.text=null',
    '                android.progress=Integer (0)',
    '            }',
    '      mCreationTimeMs=1797236952792(2026-12-14 17:29:12.792+0900)',
    '',
    '  TimeoutPendingIntent:',
    '    None',
    '',
    '  NotificationReminder :',
    '      EnableReminder = false',
    '  mSoundNotificationKey=null',
    '  mArchive=Archive (0 notifications)',
    '',
    '  Snoozed notifications:',
  ].join('\n')
  const pr = parseActiveNotifs(REAL, ZT)
  assert.strictEqual(pr.list.length, 2, JSON.stringify(pr.list))
  assert.deepStrictEqual(pr.list[0], {
    key: '0|net.zerotalk.user|221950257|null|10330', channel: 'chat_channel_v2', title: '테스트채널', text: '새 메시지 2개',
    bigText: null, lines: ['가나다: 음성 메시지', '라마바: 안녕'], when: 1797236917958, postedMs: 1797236917959,
  })
  assert.deepStrictEqual([pr.list[1].channel, pr.list[1].title, pr.list[1].text, pr.list[1].lines], ['zerotalk_foreground', null, null, null])
  assert.strictEqual(filterNotifs(pr.list, { textContains: '음성 메시지' }).length, 1, '묶음 줄도 본다')
  assert.strictEqual(filterNotifs(pr.list, { channel: 'chat_channel', textMatches: '^라마바:' }).length, 1)
  const prMulti = parseActiveNotifs(REAL.replace('                  [0] 가나다: 음성 메시지', '                  [0] 가나다: 첫 줄\n둘째 줄'), ZT)
  assert.deepStrictEqual(prMulti.list[0].lines, ['가나다: 첫 줄\n둘째 줄', '라마바: 안녕'], '[n] 없는 줄은 앞 항목에 이어 붙인다')
  // 알림이 하나도 없으면 머리줄이 없다 → 빈 목록 (오류 아님)
  assert.deepStrictEqual(parseActiveNotifs('Current Notification Manager state:\n  mSoundNotificationKey=null\n  mArchive=Archive (3 notifications)\n', ZT), { ok: true, list: [], message: '떠 있는 알림 없음' })
  assert.strictEqual(parseActiveNotifs('', ZT).ok, false)
  assert.strictEqual(parseActiveNotifs('뭔가 다른 출력', ZT).ok, false)
  const nd = parseActiveNotifs('Permission Denial: can\'t dump NotificationManager from pid=1, uid=2000', ZT)
  assert.ok(!nd.ok && /Permission Denial/.test(nd.message))
  // 거르기
  assert.deepStrictEqual(filterNotifs(pn.list, { channel: 'chat_channel' }).map(n => n.key), ['0|net.zerotalk.user|1001|null|10300'], '채널은 앞부분 일치')
  assert.strictEqual(filterNotifs(pn.list, { titleContains: '홍길' }).length, 1)
  assert.strictEqual(filterNotifs(pn.list, { textContains: '무전' }).length, 1)
  assert.strictEqual(filterNotifs(pn.list, { textMatches: '\\(\\d시\\)' }).length, 1)
  assert.strictEqual(filterNotifs(pn.list, { channel: 'chat', textContains: '무전' }).length, 0, '조건은 모두 맞아야')
  assert.strictEqual(filterNotifs(pn.list, {}, { nowMs: 1796977890000 }).length, 1, '기준 시각 이후 올린 것만')
  assert.strictEqual(filterNotifs(pn.list, {}, { nowMs: 1796977900000 }).length, 0)
  const noTime = pn.list.map(n => ({ ...n, postedMs: null }))
  assert.strictEqual(filterNotifs(noTime, {}, { nowMs: 1796977890000, keys: ['0|net.zerotalk.user|1|null|10300'] }).length, 1, '시각을 모르면 기준 때 없던 key')
  assert.strictEqual(filterNotifs(noTime, {}, { nowMs: 1796977890000 }).length, 0, '둘 다 모르면 새 알림으로 치지 않는다')
  // 기기 시각
  assert.strictEqual(parseDeviceNowMs('1796977891415\n'), 1796977891415)
  assert.strictEqual(parseDeviceNowMs('1796977891%3N'), 1796977891000, '밀리초 모르는 date')
  assert.strictEqual(parseDeviceNowMs('1796977891'), 1796977891000)
  assert.strictEqual(parseDeviceNowMs('date: bad format'), null)
  assert.strictEqual(parseDeviceNowMs(''), null)

  // 키보드 표시 여부
  assert.strictEqual(parseInputShown('  mServedView=x\n  mInputShown=true\n  mShowRequested=true'), true)
  assert.strictEqual(parseInputShown('  mInputShown=false'), false)
  assert.strictEqual(parseInputShown('nothing'), null)
  assert.strictEqual(parseInputShown(undefined), null)
  // 상태 읽기 파서
  const PKG_DUMP = [
    'Packages:', '  Package [net.app] (abc):', '    install permissions:',
    '      android.permission.INTERNET: granted=true',
    '      android.permission.CAMERA: granted=true',
    '    User 0: ceDataInode=1 installed=true', '      runtime permissions:',
    '        android.permission.CAMERA: granted=false, flags=[ USER_SET ]',
    '        android.permission.RECORD_AUDIO: granted=true, flags=[ USER_SET ]',
  ].join('\n')
  assert.strictEqual(parsePermissionGranted(PKG_DUMP, 'android.permission.CAMERA'), false, '런타임 구역이 먼저')
  assert.strictEqual(parsePermissionGranted(PKG_DUMP, 'android.permission.RECORD_AUDIO'), true)
  assert.strictEqual(parsePermissionGranted(PKG_DUMP, 'android.permission.INTERNET'), true, '런타임 구역에 없으면 전체에서')
  assert.strictEqual(parsePermissionGranted(PKG_DUMP, 'android.permission.AUDIO'), null, '이름 일부만 같은 것은 아니다')
  assert.strictEqual(parsePermissionGranted('', 'android.permission.CAMERA'), null)
  assert.strictEqual(parseAppOpMode('SYSTEM_ALERT_WINDOW: allow; time=+1h2m ago', 'SYSTEM_ALERT_WINDOW'), 'allow')
  assert.strictEqual(parseAppOpMode('SYSTEM_ALERT_WINDOW: default', 'SYSTEM_ALERT_WINDOW'), 'default')
  assert.strictEqual(parseAppOpMode('No operations.', 'SYSTEM_ALERT_WINDOW'), 'default')
  assert.strictEqual(parseAppOpMode('Error: Unknown package', 'SYSTEM_ALERT_WINDOW'), null)
  assert.strictEqual(parseWakefulness('Power Manager State:\n  mWakefulness=Asleep\n  mWakefulnessChanging=false'), 'Asleep')
  assert.strictEqual(parseWakefulness('  mWakefulness=Awake'), 'Awake')
  assert.strictEqual(parseWakefulness(''), null)

  assert.strictEqual(KEY.esc, 111)
  assert.strictEqual(KEY.moveEnd, 123)

  // 현재 Activity 파싱
  assert.deepStrictEqual(
    parseResumed('    topResumedActivity=ActivityRecord{bc8781 u0 net.zerotalk.free/.flutter_truckuser.MainActivity} t19}'),
    { pkg: 'net.zerotalk.free', activity: 'net.zerotalk.free.flutter_truckuser.MainActivity' })
  assert.deepStrictEqual(
    parseResumed('mResumedActivity: ActivityRecord{1 u0 net.zerotalk.admin/net.zerotalk.truckadmin.ui.splash.SplashActivity t7}'),
    { pkg: 'net.zerotalk.admin', activity: 'net.zerotalk.truckadmin.ui.splash.SplashActivity' })
  assert.strictEqual(parseResumed(''), null)

  // 큐: 같은 드라이버의 명령은 넣은 순서대로 끝난다. 없는 adb 로도 예외 없이 { ok:false }.
  const d = createDriver({ adb: 'adb-가-없는-경로', serial: 'x' })
  const order = []
  Promise.all([
    d.shell('a').then(r => { order.push(1); return r }),
    d.shell('b').then(r => { order.push(2); return r }),
    d.type('한글').then(r => { order.push('type'); return r }),
    d.tap({ 오타: 1 }),
    d.launch('bad pkg; rm'),
    d.key('nope'),
  ]).then(([a, b, t, sel, pkg, k]) => {
    assert.strictEqual(a.ok, false)
    assert.strictEqual(b.ok, false)
    assert.deepStrictEqual(order.filter(n => typeof n === 'number'), [1, 2])
    assert.strictEqual(t.ok, false)
    assert.ok(/ASCII/.test(t.message))
    assert.ok(/모르는 셀렉터 키/.test(sel.message))
    assert.ok(/패키지명/.test(pkg.message), '패키지명 검증으로 셸 주입을 막는다')
    assert.ok(/모르는 키/.test(k.message))
    assert.strictEqual(KEY.back, 4)
    assert.strictEqual(KEY.recent, 187)
  }).then(async () => {
    // 가짜 adb: 정해 둔 응답을 차례로 돌려준다. 응답 = { err?, stdout?, stderr? }
    const fakeAdb = (script, calls) => (bin, args, o, cb) => {
      calls.push(args.slice(2).join(' '))
      const s = script.length > 1 ? script.shift() : script[0]
      setImmediate(() => cb(s.err ? Object.assign(new Error(s.err), { killed: !!s.killed }) : null, Buffer.from(s.stdout || ''), Buffer.from(s.stderr || '')))
    }
    const lost = { err: 'Command failed', stderr: "adb: device 'R3C' not found" }
    // 순간 끊김 → 다시 붙으면 성공
    {
      const calls = []
      const dd = createDriver({ adb: 'adb', serial: 'R3C', retryDelayMs: 1, execFile: fakeAdb([lost, { err: 'x', stderr: 'error: device offline' }, { stdout: 'ok' }], calls) })
      const r = await dd.shell('echo')
      assert.strictEqual(r.ok, true, JSON.stringify(r))
      assert.strictEqual(calls.length, 3, '끊김 2번 뒤 세 번째에 성공')
    }
    // 끝내 끊겨 있으면 표식을 붙인다 (첫 시도 + 재시도 3번)
    {
      const calls = []
      const dd = createDriver({ adb: 'adb', serial: 'R3C', retryDelayMs: 1, execFile: fakeAdb([{ err: 'x', stderr: 'error: no devices/emulators found' }], calls) })
      const r = await dd.shell('echo')
      assert.strictEqual(r.ok, false)
      assert.ok(isDisconnectMessage(r.message) && r.message.startsWith(DISCONNECT_TAG), r.message)
      assert.strictEqual(calls.length, 4)
      // waitFor 는 끊김을 "안 나타남" 으로 덮지 않는다
      const w = await dd.waitFor({ text: '확인' }, { timeout: 1, interval: 1 })
      assert.ok(isDisconnectMessage(w.message), w.message)
    }
    // 끊김이 아닌 실패·성공 출력 속 같은 문구는 다시 보내지 않는다
    {
      const calls = []
      const dd = createDriver({ adb: 'adb', serial: 'R3C', retryDelayMs: 1, execFile: fakeAdb([{ err: 'x', stderr: 'Error: Unknown command' }], calls) })
      const r = await dd.shell('bad')
      assert.ok(!isDisconnectMessage(r.message))
      assert.strictEqual(calls.length, 1)
      const calls2 = []
      const d2 = createDriver({ adb: 'adb', serial: 'R3C', retryDelayMs: 1, execFile: fakeAdb([{ stdout: 'log: device offline' }], calls2) })
      assert.strictEqual((await d2.shell('logcat -d')).ok, true)
      assert.strictEqual(calls2.length, 1)
      const calls3 = []
      const d3 = createDriver({ adb: 'adb', serial: 'R3C', retryDelayMs: 1, execFile: fakeAdb([{ err: 'x', killed: true }], calls3) })
      assert.ok(/시간 초과/.test((await d3.shell('sleep')).message))
      assert.strictEqual(calls3.length, 1, '시간 초과는 다시 보내지 않는다')
    }
    // hideKeyboard: 떠 있을 때만 ESC / clearField: 셸 한 번 / permission reset
    {
      const calls = []
      const dd = createDriver({ adb: 'adb', serial: 'S', execFile: fakeAdb([{ stdout: 'mInputShown=true' }, { stdout: '' }, { stdout: 'mInputShown=false' }, { stdout: '' }], calls) })
      assert.ok((await dd.hideKeyboard()).ok)
      assert.ok((await dd.hideKeyboard()).ok)
      assert.ok((await dd.clearField(3)).ok)
      assert.deepStrictEqual(calls, ['shell dumpsys input_method', 'shell input keyevent 111', 'shell dumpsys input_method', 'shell input keyevent 123 67 67 67'])
      const pc = []
      const dp = createDriver({ adb: 'adb', serial: 'S', execFile: fakeAdb([{ stdout: '' }], pc) })
      assert.ok((await dp.permission('net.app', 'CAMERA', false, { reset: true })).ok)
      assert.ok((await dp.permission('net.app', 'CAMERA', true, { reset: true })).ok)
      assert.deepStrictEqual(pc, ['shell pm revoke net.app android.permission.CAMERA',
        'shell pm clear-permission-flags net.app android.permission.CAMERA user-set user-fixed',
        'shell pm grant net.app android.permission.CAMERA'])
      // 상태 읽기·되돌리기 명령
      const sc = []
      const ds = createDriver({ adb: 'adb', serial: 'S', execFile: fakeAdb([{ stdout: 'SYSTEM_ALERT_WINDOW: deny; time=+1s' }, { stdout: '' }, { stdout: '  mWakefulness=Dozing' }, { stdout: '33' }, { stdout: 'true' }], sc) })
      assert.deepStrictEqual(await ds.overlayState('net.app'), { ok: true, value: 'deny' })
      assert.ok((await ds.setOverlayMode('net.app', 'default')).ok)
      assert.ok(!(await ds.setOverlayMode('net.app', 'x; rm')).ok, '모드는 정해진 값만')
      assert.deepStrictEqual(await ds.isAwake(), { ok: true, awake: false, state: 'Dozing' })
      assert.deepStrictEqual(await ds.locationState(), { ok: true, value: true })
      assert.deepStrictEqual(sc, ['shell appops get net.app SYSTEM_ALERT_WINDOW', 'shell appops set net.app SYSTEM_ALERT_WINDOW default',
        'shell dumpsys power | grep mWakefulness=', 'shell getprop ro.build.version.sdk', 'shell cmd location is-location-enabled'])
    }
    // 마이크·알림·기기 시각: 보내는 명령과 stderr 로 온 권한 오류
    {
      const mc = []
      const dm = createDriver({ adb: 'adb', serial: 'S', execFile: fakeAdb([
        { stdout: '12-11 17:31:31:415 rec start riid:23 uid:10300 session:1234 src:MIC pack:net.app' },
        { stdout: '', stderr: "Permission Denial: can't dump NotificationManager" },
        { stdout: '1796977891%3N' },
      ], mc) })
      assert.deepStrictEqual((await dm.micActive('net.app')).active, true)
      const nl = await dm.notificationList('net.app')
      assert.ok(!nl.ok && /Permission Denial/.test(nl.message) && Array.isArray(nl.list), JSON.stringify(nl))
      assert.deepStrictEqual(await dm.deviceNowMs(), { ok: true, ms: 1796977891000 })
      assert.ok(!(await dm.micActive('x; rm')).ok)
      assert.deepStrictEqual(mc, ['shell dumpsys audio', 'shell dumpsys notification --noredact', 'shell date +%s%3N'])
    }
    // 금지 버튼: 글자로 찾았든 index 로 찾았든 누르지 않는다. at 으로 바깥을 눌러도 그 위치를 본다
    {
      const XML = `<?xml version='1.0' ?><hierarchy rotation="0">` +
        '<node text="" content-desc="" class="android.view.View" package="p" bounds="[0,0][1000,2000]" />' +
        '<node text="" content-desc="채널 1" class="android.view.View" package="p" bounds="[100,500][300,600]" />' +
        '<node text="" content-desc="긴급알림" class="android.widget.Button" package="p" clickable="true" bounds="[100,300][300,400]" />' +
        '<node text="" content-desc="확인" class="android.widget.Button" package="p" clickable="true" bounds="[100,800][300,900]" />' +
        '<node text="인증번호*" content-desc="" class="android.widget.EditText" package="p" clickable="true" bounds="[100,1000][300,1100]" />' +
        '</hierarchy>'
      const calls = []
      const dd = createDriver({ adb: 'adb', serial: 'S', execFile: (bin, args, o, cb) => {
        calls.push(args.slice(2).join(' '))
        setImmediate(() => cb(null, Buffer.from(args.includes('uiautomator') ? XML : ''), Buffer.from('')))
      } })
      const f1 = await dd.tap({ class: 'Button', index: 0 }, { timeout: 1 })
      assert.ok(f1.forbidden && /금지 버튼/.test(f1.message), JSON.stringify(f1))
      const f2 = await dd.tap({ text: '채널 1', at: [0.5, -1.5] }, { timeout: 1 })
      assert.ok(f2.forbidden, 'at 으로 바깥(긴급알림 위치)을 눌러도 막는다')
      const f3 = await dd.longPress({ desc: '긴급알림' }, 100, { timeout: 1 })
      assert.ok(f3.forbidden)
      assert.ok(!calls.some(c => /input (tap|swipe)/.test(c)), '금지 버튼은 한 번도 누르지 않았다')
      const ok = await dd.tap({ text: '확인' }, { timeout: 1 })
      assert.ok(ok.ok && calls.some(c => c === 'shell input tap 200 850'), JSON.stringify(ok))
      const field = await dd.tap({ class: 'EditText', index: 0 }, { timeout: 1 })
      assert.ok(field.ok && calls.some(c => c === 'shell input tap 200 1050'), '"인증번호*" 입력란은 누를 수 있다 ' + JSON.stringify(field))
    }
    console.log('qa-driver 자가진단 통과')
  }).catch(e => { console.error(e); process.exit(1) })
}
