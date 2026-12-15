// QA 대상 앱 목록. 앱 하나에 타입(변형) 여러 개, 타입마다 패키지 하나다.
// 새 앱을 QA 대상으로 넣으려면 QA_APPS 에 항목을 추가하면 된다 — 좌측 메뉴의 앱 선택 창과
// QA 탭이 이 목록을 그대로 그린다. 시나리오는 앱 id + 타입 id 로 대상을 가리킨다.
// 순수 데이터·로직이라 단독 실행된다 (`node src/qa-apps.js` = 자가진단).

const qx = require('./qa-xml')

const QA_APPS = [
  {
    id: 'zerotalk',
    name: '제로톡',
    variants: [
      // sheetColumn = QA 기준표 "적용 앱" 칸에 쓰는 앱 이름(예전 형식에서는 적용 체크 열 이름). 체크리스트 항목이 이 타입에 해당하는지를 이 열로 본다.
      { id: 'free', name: '무료용', pkg: 'net.zerotalk.free', sheetColumn: 'AOS 무료' },
      { id: 'user', name: '단체용 사용자', pkg: 'net.zerotalk.user', sheetColumn: 'AOS 단체 사용자' },
      { id: 'admin', name: '단체용 관리자', pkg: 'net.zerotalk.admin', sheetColumn: 'AOS 단체 관리자' },
    ],
    // 앱 로그 이벤트 사전 — 시나리오의 { expect:'log', event:'rxStart' } 가 이 이름으로 정규식을 찾는다.
    // 외부 QA 지침 §6.6 logcat 태그·이벤트 타임라인의 정규식을 그대로 옮겼다(flutter 로그). 타입별로 다르면
    // variants[].logEvents 로 같은 이름을 덮어쓴다. 로그 줄 전체(threadtime 머리 포함)에 맞춘다.
    // 배포 빌드에서는 쓸 수 없다: 단체 사용자 1.0.14(60) 배포본은 앱 로그를 남기지 않는다(SM-G781N 실측 2026-12-15 —
    //   송신 24세션이 있던 구간에 앱 프로세스 줄이 GC 경고 4줄뿐, 아래 문구 0건). 지침의 문구는 dev 빌드 기준이다.
    //   dev APK(앱 선택 창의 업데이트 테스트용 APK)로 돌릴 때만 맞는지 확인할 수 있다 — 아직 확인하지 않았다.
    //   특히 sendStart/sendEnd 는 지침 표가 "[EffectSound] EffectSoundType.receiveStart" 꼴도 함께 보여 주므로
    //   실제 줄에 "EffectSoundType." 이 끼어 있으면 맞지 않는다 — 그때는 receiveSound 처럼 고친다.
    logEvents: {
      sendStart: '\\[EffectSound\\] sendStart',                 // 송신 시작 효과음
      sendEnd: '\\[EffectSound\\] sendEnd',                     // 송신 종료 효과음
      receiveSound: '\\[EffectSound\\] (?:EffectSoundType\\.)?receiveStart',   // 수신 시작 효과음 (실제 재생 신호의 하나)
      rxStart: '\\[AudioSave\\] 수신 스트림 시작',               // 수신 스트림 시작
      rxEnd: '\\[AudioSave\\] 수신 스트림 종료',                 // 수신 스트림 종료
      play: '\\[AudioOutputFfi\\] start\\(',                   // 재생 시작 (start(16000, 1) → 0)
      saved: '\\[CODEC\\] 수신 저장',                            // 수신 음성 파일 저장(opus)
      db: '\\[HistoryNotifier\\] DB 삽입 완료',                  // 히스토리 저장
      stale: 'stale 버퍼 정리',                                  // 저장 누락 신호 (1:1 비정상 종료 등)
      saveFail: '수신 음성 저장 실패',                           // 저장 실패
      pathNotFound: 'PathNotFoundException',                    // 저장 실패 원인(키에 '/' 포함 의심)
      pttTail: '\\[PttTalkSession\\] 반납 꼬리 캡처',            // 토글 송신 종료
      ttsRequest: 'Synthesize\\] request = [^ ]+',              // 삼성 TTS 요청(언어) — 다른 프로세스 로그
      googleTts: 'GoogleTTSServiceImpl.*Synthesis request',     // 구글 TTS 요청 (입퇴장 1사이클당 2건)
    },
    // 로그 판정에서 늘 빼는 줄: 3초마다 찍히는 무음 효과음(들리는 소리 아님), adb 가 남긴 AndroidRuntime START 줄
    logIgnore: ['EffectSoundType\\.silence', 'AndroidRuntime: >>>>>> START .*uid 2000'],
    // 통과 뒤 안정 확인(외부 QA 지침 §7.1 "기대 결과 직후 같은 흐름 30초 안에 진행을 막으면 Fail") —
    // 본 절차가 통과한 뒤 settleMs 동안 크래시·앱 이탈·아래 오류 팝업을 지켜본다. 0 이면 끔(기본).
    // 켜면 항목마다 그만큼 길어지므로 실기기에서 오탐·시간을 확인한 뒤 정한다. 시나리오 "settle" 이 이 값을 덮는다.
    settleMs: 0,
    // 통과 뒤에 보이면 실패인 팝업 — 지침 판단 사례 LCA_007(로그인 직후 "로그아웃 후 재시도" 팝업 → Fail).
    // 실기기 미확인: 팝업 문구가 content-desc 로 이 글자를 담는지는 아직 덤프로 확인하지 않았다.
    // "서버 연결에 실패했습니다" 같은 문구는 네트워크 차단 항목에서 기대 결과라 넣지 않는다.
    errorPopups: [{ textContains: '로그아웃 후 재시도' }],
  },
]

const ID_RE = /^[a-z][a-z0-9-]*$/
const PKG_RE = /^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/

// 목록이 올바른지. 문제가 없으면 [], 있으면 사유 문자열 배열.
function validateApps(apps) {
  const errors = []
  const appIds = new Set()
  const pkgs = new Set()
  if (!Array.isArray(apps) || !apps.length) return ['앱 목록이 비어 있습니다']
  for (const app of apps) {
    const where = `앱 ${app?.id || '?'}`
    if (!app || !ID_RE.test(app.id || '')) { errors.push(`${where}: id 형식 오류`); continue }
    if (appIds.has(app.id)) errors.push(`${where}: id 중복`)
    appIds.add(app.id)
    if (!app.name) errors.push(`${where}: 이름 없음`)
    if (!Array.isArray(app.variants) || !app.variants.length) { errors.push(`${where}: 타입 없음`); continue }
    const variantIds = new Set()
    for (const v of app.variants) {
      const vw = `${where}/${v?.id || '?'}`
      if (!v || !ID_RE.test(v.id || '')) { errors.push(`${vw}: id 형식 오류`); continue }
      if (variantIds.has(v.id)) errors.push(`${vw}: id 중복`)
      variantIds.add(v.id)
      if (!v.name) errors.push(`${vw}: 이름 없음`)
      if (!PKG_RE.test(v.pkg || '')) errors.push(`${vw}: 패키지명 형식 오류`)
      else if (pkgs.has(v.pkg)) errors.push(`${vw}: 패키지 ${v.pkg} 가 다른 타입과 겹침`)
      pkgs.add(v.pkg)
      if (v.sheetColumn !== undefined && !/^(AOS|iOS)\s+\S/.test(String(v.sheetColumn))) errors.push(`${vw}: sheetColumn 은 "AOS 무료" 처럼 플랫폼 + 타입입니다`)
      errors.push(...logRuleErrors(v, vw))
      errors.push(...stableRuleErrors(v, vw))
    }
    errors.push(...logRuleErrors(app, where))
    errors.push(...stableRuleErrors(app, where))
  }
  return errors
}

const LOG_EVENT_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/

// logEvents / logIgnore 형식 검사 — 정규식이 컴파일되는지까지
function logRuleErrors(o, where) {
  const errors = []
  const re = (src, what) => {
    if (typeof src !== 'string' || !src) { errors.push(`${where}: ${what} 는 빈 칸이 아닌 정규식 글자입니다`); return }
    try { new RegExp(src) } catch (e) { errors.push(`${where}: ${what} 정규식 오류: ${e.message}`) }
  }
  if (o.logEvents !== undefined) {
    if (!o.logEvents || typeof o.logEvents !== 'object' || Array.isArray(o.logEvents)) errors.push(`${where}: logEvents 는 { 이름: 정규식 } 객체입니다`)
    else for (const [name, src] of Object.entries(o.logEvents)) {
      if (!LOG_EVENT_NAME_RE.test(name)) errors.push(`${where}: 로그 이벤트 이름 "${name}" 형식 오류(영문으로 시작, 영문·숫자·_)`)
      re(src, `logEvents.${name}`)
    }
  }
  if (o.logIgnore !== undefined) {
    if (!Array.isArray(o.logIgnore)) errors.push(`${where}: logIgnore 는 정규식 배열입니다`)
    else o.logIgnore.forEach((src, i) => re(src, `logIgnore[${i}]`))
  }
  return errors
}

// settleMs / errorPopups 형식 검사 — 팝업은 qa-xml 셀렉터(좌표 xy 는 안 됨)
function stableRuleErrors(o, where) {
  const errors = []
  if (o.settleMs !== undefined && !(typeof o.settleMs === 'number' && Number.isFinite(o.settleMs) && o.settleMs >= 0 && o.settleMs <= 60000)) errors.push(`${where}: settleMs 는 0~60000 사이 ms 숫자입니다`)
  if (o.errorPopups !== undefined) {
    if (!Array.isArray(o.errorPopups)) errors.push(`${where}: errorPopups 는 셀렉터 배열입니다`)
    else o.errorPopups.forEach((sel, i) => {
      const e = sel && typeof sel === 'object' ? (sel.xy !== undefined ? '좌표(xy)는 쓸 수 없습니다' : qx.selectorError(sel)) : '셀렉터 객체가 아닙니다'
      if (e) errors.push(`${where}: errorPopups[${i}] ${e}`)
    })
  }
  return errors
}

// 이 앱·타입의 통과 뒤 안정 확인 규칙: { settleMs, errorPopups } — settleMs 는 타입 값이 앱 값을 덮고, 팝업은 합친다
function stableRulesFor(appId, variantId, apps = QA_APPS) {
  const app = findApp(appId, apps)
  const v = app?.variants.find(x => x.id === variantId)
  return {
    settleMs: v?.settleMs ?? app?.settleMs ?? 0,
    errorPopups: [...(app?.errorPopups || []), ...(v?.errorPopups || [])],
  }
}

// 이 앱·타입의 로그 규칙: { events: { 이름: 정규식 }, ignore: [정규식] } — 타입 것이 앱 것을 덮는다
function logRulesFor(appId, variantId, apps = QA_APPS) {
  const app = findApp(appId, apps)
  const v = app?.variants.find(x => x.id === variantId)
  return {
    events: { ...(app?.logEvents || {}), ...(v?.logEvents || {}) },
    ignore: [...(app?.logIgnore || []), ...(v?.logIgnore || [])],
  }
}

// 시나리오 검증용: 이 앱의 어느 타입에서든 쓸 수 있는 이벤트 이름 전부
function logEventNames(appId, apps = QA_APPS) {
  const app = findApp(appId, apps)
  if (!app) return []
  const names = new Set(Object.keys(app.logEvents || {}))
  for (const v of app.variants) for (const k of Object.keys(v.logEvents || {})) names.add(k)
  return [...names]
}

function findApp(appId, apps = QA_APPS) {
  return apps.find(app => app.id === appId) || null
}

function findVariant(appId, variantId, apps = QA_APPS) {
  return findApp(appId, apps)?.variants.find(v => v.id === variantId) || null
}

// 패키지명 → { app, variant }. 목록에 없으면 null.
function variantOfPackage(pkg, apps = QA_APPS) {
  for (const app of apps) {
    const variant = app.variants.find(v => v.pkg === pkg)
    if (variant) return { app, variant }
  }
  return null
}

// `dumpsys package <pkg>` 출력에서 그 패키지의 버전. 설치돼 있지 않으면 null.
// 출력에는 다른 패키지 정보(공유 라이브러리 등)도 섞이므로 `Package [<pkg>]` 블록 안에서만 읽는다.
// 주의: `dumpsys package --user 0 <pkg>` 는 패키지 인자를 무시하고 전체를 쏟아낸다 (SM-G986N 실측).
function parsePackageVersion(dump, pkg) {
  const all = String(dump || '')
  const head = all.indexOf(`Package [${pkg}]`)
  if (head < 0) return null
  const rest = all.slice(head + 1)
  const next = rest.search(/\n\s*Package \[/)
  const s = next < 0 ? rest : rest.slice(0, next)
  const code = /versionCode=(\d+)/.exec(s)
  if (!code) return null
  const name = /versionName=(\S+)/.exec(s)
  const updated = /lastUpdateTime=([^\r\n]+)/.exec(s)
  return { versionCode: Number(code[1]), versionName: name ? name[1] : '', lastUpdate: updated ? updated[1].trim() : '' }
}

module.exports = { QA_APPS, validateApps, findApp, findVariant, variantOfPackage, parsePackageVersion, logRulesFor, logEventNames, stableRulesFor }

// ── 자가진단 ────────────────────────────────────────────────────
if (require.main === module) {
  const assert = require('assert')

  // 실제 목록은 언제나 올바라야 한다 — 새 앱을 추가하다 실수하면 여기서 걸린다
  assert.deepStrictEqual(validateApps(QA_APPS), [])

  // 제로톡 3타입
  const zt = findApp('zerotalk')
  assert.strictEqual(zt.name, '제로톡')
  assert.deepStrictEqual(zt.variants.map(v => v.id), ['free', 'user', 'admin'])
  assert.strictEqual(findVariant('zerotalk', 'admin').pkg, 'net.zerotalk.admin')
  assert.strictEqual(findVariant('zerotalk', 'nope'), null)
  assert.strictEqual(findVariant('nope', 'free'), null)
  assert.deepStrictEqual(zt.variants.map(v => v.sheetColumn), ['AOS 무료', 'AOS 단체 사용자', 'AOS 단체 관리자'], '기준표 적용 체크 열과 맞춘다')
  assert.ok(validateApps([{ id: 'x', name: 'x', variants: [{ id: 'a', name: 'a', pkg: 'a.b', sheetColumn: '무료' }] }]).length, 'sheetColumn 형식')

  // 패키지 → 앱·타입
  assert.strictEqual(variantOfPackage('net.zerotalk.user').variant.name, '단체용 사용자')
  assert.strictEqual(variantOfPackage('net.zerotalk.remiadmin'), null, '목록에 없는 패키지')

  // 검증: 흔한 실수들
  assert.ok(validateApps([]).length)
  assert.ok(validateApps([{ id: 'Bad', name: 'x', variants: [{ id: 'a', name: 'a', pkg: 'a.b' }] }]).length, '대문자 id')
  assert.ok(validateApps([{ id: 'x', name: 'x', variants: [] }]).length, '타입 없음')
  assert.ok(validateApps([{ id: 'x', name: 'x', variants: [{ id: 'a', name: 'a', pkg: 'nodot' }] }]).length, '패키지 형식')
  assert.ok(validateApps([
    { id: 'x', name: 'x', variants: [{ id: 'a', name: 'a', pkg: 'a.b' }] },
    { id: 'y', name: 'y', variants: [{ id: 'a', name: 'a', pkg: 'a.b' }] },
  ]).some(e => /겹침/.test(e)), '앱 사이 패키지 중복')
  assert.ok(validateApps([
    { id: 'x', name: 'x', variants: [{ id: 'a', name: 'a', pkg: 'a.b' }] },
    { id: 'x', name: 'x2', variants: [{ id: 'b', name: 'b', pkg: 'a.c' }] },
  ]).some(e => /id 중복/.test(e)), '앱 id 중복')
  // 다른 앱을 추가해도 되는 모양
  assert.deepStrictEqual(validateApps([...QA_APPS,
    { id: 'other-app', name: '다른 앱', variants: [{ id: 'main', name: '기본', pkg: 'com.example.other' }] }]), [])

  // 버전 파싱 (SM-G986N 실측 출력 형태)
  const DUMP = [
    'Packages:',
    '  Package [net.zerotalk.free] (a1b2c3):',
    '    versionCode=55 minSdk=26 targetSdk=36',
    '    versionName=1.0.9',
    '    lastUpdateTime=2026-11-10 14:45:15',
  ].join('\n')
  assert.deepStrictEqual(parsePackageVersion(DUMP, 'net.zerotalk.free'),
    { versionCode: 55, versionName: '1.0.9', lastUpdate: '2026-11-10 14:45:15' })
  assert.strictEqual(parsePackageVersion(DUMP, 'net.zerotalk.user'), null, '다른 패키지 블록을 읽으면 안 된다')
  assert.strictEqual(parsePackageVersion('', 'a.b'), null, '설치 안 됨')
  assert.strictEqual(parsePackageVersion('Unable to find package: no.such.pkg', 'no.such.pkg'), null)
  // 앞에 다른 패키지 블록이 있어도 대상 블록만 읽는다
  const MIXED = [
    'Libraries:', '  Package [com.other] (1):', '    versionCode=999', '    versionName=9.9',
    '  Package [net.zerotalk.user] (2):', '    versionCode=51 minSdk=26', '    versionName=1.2.12',
    '    lastUpdateTime=2026-11-11 11:30:36', '  Package [com.after] (3):', '    versionCode=1',
  ].join('\n')
  assert.deepStrictEqual(parsePackageVersion(MIXED, 'net.zerotalk.user'),
    { versionCode: 51, versionName: '1.2.12', lastUpdate: '2026-11-11 11:30:36' })

  // 로그 이벤트 사전 — 지침 §6.6 줄 모양(threadtime + flutter 태그)으로 맞는지
  const rules = logRulesFor('zerotalk', 'free')
  const ev = n => new RegExp(rules.events[n])
  const L = (msg) => `12-14 15:29:01.123  4321  4388 I flutter : ${msg}`
  assert.ok(ev('rxStart').test(L('[AudioSave] 수신 스트림 시작 (key=ch1_17, senderName=테스터)')))
  assert.ok(ev('rxEnd').test(L('[AudioSave] 수신 스트림 종료 (key=ch1_17, senderName=테스터)')))
  assert.ok(!ev('rxStart').test(L('[AudioSave] 수신 스트림 종료 (key=ch1_17)')), '시작/종료를 섞지 않는다')
  assert.ok(ev('play').test(L('[AudioOutputFfi] start(16000, 1) → 0')))
  assert.ok(ev('stale').test(L('[AudioSave] ⚠️ stale 버퍼 정리')))
  assert.ok(ev('saveFail').test(L('[AudioSave] 수신 음성 저장 실패: PathNotFoundException: Cannot open file')))
  assert.ok(ev('pathNotFound').test(L('[AudioSave] 수신 음성 저장 실패: PathNotFoundException: Cannot open file')))
  assert.ok(ev('saved').test(L('[CODEC] 수신 저장(opus) receive_1734157741.opus')))
  assert.ok(ev('db').test(L('[HistoryNotifier] DB 삽입 완료 seq=12')))
  assert.ok(ev('sendStart').test(L('[EffectSound] sendStart')) && ev('sendEnd').test(L('[EffectSound] sendEnd')))
  assert.ok(ev('receiveSound').test(L('[EffectSound] EffectSoundType.receiveStart')) && ev('receiveSound').test(L('[EffectSound] receiveStart')))
  assert.ok(ev('ttsRequest').test('12-14 15:30:02.001  1000  1200 I SamsungTTS: [Synthesize] request = ko-KR-default'))
  assert.ok(new RegExp(rules.ignore[0]).test(L('[EffectSound] EffectSoundType.silence')), '무음 효과음은 뺀다')
  assert.ok(logEventNames('zerotalk').includes('rxStart'))
  assert.deepStrictEqual(logEventNames('nope'), [])
  assert.deepStrictEqual(logRulesFor('nope', 'x'), { events: {}, ignore: [] })
  // 타입 것이 앱 것을 덮는다
  const APPS2 = [{ id: 'x', name: 'x', logEvents: { a: 'A', b: 'B' }, variants: [{ id: 'v', name: 'v', pkg: 'a.b', logEvents: { b: 'BB', c: 'C' } }] }]
  assert.deepStrictEqual(validateApps(APPS2), [])
  assert.deepStrictEqual(logRulesFor('x', 'v', APPS2).events, { a: 'A', b: 'BB', c: 'C' })
  assert.deepStrictEqual(logEventNames('x', APPS2).sort(), ['a', 'b', 'c'])
  // 정규식·이름 오류
  assert.ok(validateApps([{ id: 'x', name: 'x', logEvents: { bad: '(' }, variants: [{ id: 'v', name: 'v', pkg: 'a.b' }] }]).some(e => /정규식 오류/.test(e)))
  assert.ok(validateApps([{ id: 'x', name: 'x', logEvents: { '1x': 'a' }, variants: [{ id: 'v', name: 'v', pkg: 'a.b' }] }]).some(e => /이름/.test(e)))
  assert.ok(validateApps([{ id: 'x', name: 'x', logIgnore: 'a', variants: [{ id: 'v', name: 'v', pkg: 'a.b' }] }]).some(e => /logIgnore/.test(e)))

  // 통과 뒤 안정 확인 규칙
  const zs = stableRulesFor('zerotalk', 'user')
  assert.strictEqual(zs.settleMs, 0, '제로톡은 실기기 확인 전까지 끔')
  assert.ok(zs.errorPopups.some(s => s.textContains === '로그아웃 후 재시도'), '지침 LCA_007 팝업')
  assert.deepStrictEqual(stableRulesFor('nope', 'x'), { settleMs: 0, errorPopups: [] }, '모르는 앱은 끔')
  const APPS3 = [{ id: 'x', name: 'x', settleMs: 5000, errorPopups: [{ text: 'A' }], variants: [{ id: 'v', name: 'v', pkg: 'a.b', settleMs: 8000, errorPopups: [{ textContains: 'B' }] }, { id: 'w', name: 'w', pkg: 'a.c' }] }]
  assert.deepStrictEqual(validateApps(APPS3), [])
  assert.deepStrictEqual(stableRulesFor('x', 'v', APPS3), { settleMs: 8000, errorPopups: [{ text: 'A' }, { textContains: 'B' }] })
  assert.strictEqual(stableRulesFor('x', 'w', APPS3).settleMs, 5000, '타입 값이 없으면 앱 값')
  assert.ok(validateApps([{ id: 'x', name: 'x', settleMs: -1, variants: [{ id: 'v', name: 'v', pkg: 'a.b' }] }]).some(e => /settleMs/.test(e)))
  assert.ok(validateApps([{ id: 'x', name: 'x', errorPopups: [{ nope: 1 }], variants: [{ id: 'v', name: 'v', pkg: 'a.b' }] }]).some(e => /errorPopups\[0\]/.test(e)))
  assert.ok(validateApps([{ id: 'x', name: 'x', errorPopups: [{ xy: [0.5, 0.5] }], variants: [{ id: 'v', name: 'v', pkg: 'a.b' }] }]).some(e => /좌표/.test(e)))
  assert.ok(validateApps([{ id: 'x', name: 'x', errorPopups: 'a', variants: [{ id: 'v', name: 'v', pkg: 'a.b' }] }]).some(e => /셀렉터 배열/.test(e)))

  console.log(`qa-apps 자가진단 통과 — 앱 ${QA_APPS.length}개, 타입 ${QA_APPS.reduce((n, a) => n + a.variants.length, 0)}개`)
}
