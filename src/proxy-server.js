/**
 * ProxyServer – HTTP/HTTPS MITM 프록시 서버
 * HTTP 요청은 직접 중계, HTTPS는 CONNECT 터널을 가로채서 동적 인증서로 복호화
 */
const http = require('http')
const https = require('https')
const net = require('net')
const tls = require('tls')
const { URL } = require('url')

class ProxyServer {
  /**
   * @param {import('./cert-manager')} certManager
   * @param {function} onPacket – 캡처된 패킷 콜백 (packetObj)
   */
  constructor(certManager, onPacket, { onBlocked } = {}) {
    this.certManager = certManager
    this.onPacket = onPacket || (() => {})
    this.onBlocked = onBlocked || (() => {})
    this.server = null
    this.packetId = 0
    // 접속을 허용할 기기 IP. 비어 있으면 이 PC 자신만 쓸 수 있다.
    // 프록시는 기기가 닿아야 해서 0.0.0.0 으로 열지만, 그대로 두면 같은 망의 누구나 이 PC 를
    // 프록시로 쓸 수 있고 그 트래픽이 패킷 목록에 섞인다 — "기기 프록시 설정" 한 기기만 받는다.
    this.allowed = new Set()
    this.blockedAt = new Map()   // IP → 마지막 알림 시각 (같은 IP 알림을 1분에 한 번만)
  }

  setAllowed(ips) {
    this.allowed = new Set([...ips].map(normalizeIp).filter(Boolean))
  }

  start(port = 8888) {
    return new Promise((resolve, reject) => {
      this.server = http.createServer(this._handleHttp.bind(this))
      // 요청을 읽기 전, 연결 단계에서 거른다 — HTTP 와 HTTPS(CONNECT) 둘 다 여기를 지난다
      this.server.on('connection', socket => {
        const ip = normalizeIp(socket.remoteAddress)
        if (isAllowedClient(ip, this.allowed)) return
        const now = Date.now()
        if (now - (this.blockedAt.get(ip) || 0) > 60000) {
          this.blockedAt.set(ip, now)
          this.onBlocked(ip)
        }
        socket.destroy()
      })
      this.server.on('connect', this._handleConnect.bind(this))
      this.server.on('error', reject)
      this.server.listen(port, '0.0.0.0', () => {
        console.log(`[proxy] HTTP/HTTPS MITM 프록시 시작됨 — 포트 ${port}`)
        resolve(port)
      })
    })
  }

  stop() {
    return new Promise(resolve => {
      if (this.server) {
        this.server.close(() => {
          console.log('[proxy] 프록시 서버 중지됨')
          this.server = null
          resolve()
        })
      } else {
        resolve()
      }
    })
  }

  /** HTTP (비암호화) 요청 중계 */
  _handleHttp(clientReq, clientRes) {
    const id = ++this.packetId
    const startTime = Date.now()

    let url
    try {
      url = new URL(clientReq.url)
    } catch {
      clientRes.writeHead(400)
      clientRes.end('Bad Request')
      return
    }

    const options = {
      hostname: url.hostname,
      port: url.port || 80,
      path: url.pathname + url.search,
      method: clientReq.method,
      headers: { ...clientReq.headers },
    }
    delete options.headers['proxy-connection']

    const reqBodyChunks = []
    clientReq.on('data', chunk => reqBodyChunks.push(chunk))

    clientReq.on('end', () => {
      const reqBody = Buffer.concat(reqBodyChunks)
      const proxyReq = http.request(options, proxyRes => {
        const resBodyChunks = []
        proxyRes.on('data', chunk => resBodyChunks.push(chunk))
        proxyRes.on('end', () => {
          const resBody = Buffer.concat(resBodyChunks)
          clientRes.writeHead(proxyRes.statusCode, proxyRes.headers)
          clientRes.end(resBody)

          this.onPacket({
            id,
            protocol: 'HTTP',
            method: clientReq.method,
            host: url.hostname,
            path: url.pathname + url.search,
            url: clientReq.url,
            statusCode: proxyRes.statusCode,
            requestHeaders: clientReq.headers,
            responseHeaders: proxyRes.headers,
            requestBody: this._safeBody(reqBody, clientReq.headers['content-type']),
            responseBody: this._safeBody(resBody, proxyRes.headers['content-type']),
            requestSize: reqBody.length,
            responseSize: resBody.length,
            duration: Date.now() - startTime,
            timestamp: startTime,
          })
        })
      })
      proxyReq.on('error', err => {
        clientRes.writeHead(502)
        clientRes.end('Bad Gateway: ' + err.message)
      })
      proxyReq.end(reqBody)
    })
  }

  /** HTTPS CONNECT 터널 – MITM 가로채기 */
  _handleConnect(clientReq, clientSocket, head) {
    const [hostname, port] = clientReq.url.split(':')
    const targetPort = parseInt(port) || 443

    // 클라이언트에게 터널 수립 OK 응답
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')

    // 호스트별 동적 인증서로 TLS 서버 생성
    const { key, cert } = this.certManager.getCertForHost(hostname)
    const tlsServer = new tls.TLSSocket(clientSocket, {
      isServer: true,
      key,
      cert,
    })

    // TLS 핸드셰이크 성공 후 HTTP 파싱
    tlsServer.on('error', () => tlsServer.destroy())

    // TLS 소켓 위에 임시 HTTP 서버를 올려서 요청 파싱
    const fakeServer = http.createServer()
    fakeServer.emit('connection', tlsServer)

    fakeServer.on('request', (req, res) => {
      const id = ++this.packetId
      const startTime = Date.now()
      const fullUrl = `https://${hostname}${req.url}`

      const options = {
        hostname,
        port: targetPort,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: hostname },
        rejectUnauthorized: false,
      }

      const reqBodyChunks = []
      req.on('data', chunk => reqBodyChunks.push(chunk))

      req.on('end', () => {
        const reqBody = Buffer.concat(reqBodyChunks)

        const proxyReq = https.request(options, proxyRes => {
          const resBodyChunks = []
          proxyRes.on('data', chunk => resBodyChunks.push(chunk))
          proxyRes.on('end', () => {
            const resBody = Buffer.concat(resBodyChunks)

            // Content-Encoding 처리 (gzip 등은 그대로 전달)
            const resHeaders = { ...proxyRes.headers }
            res.writeHead(proxyRes.statusCode, resHeaders)
            res.end(resBody)

            this.onPacket({
              id,
              protocol: 'HTTPS',
              method: req.method,
              host: hostname,
              path: req.url,
              url: fullUrl,
              statusCode: proxyRes.statusCode,
              requestHeaders: req.headers,
              responseHeaders: proxyRes.headers,
              requestBody: this._safeBody(reqBody, req.headers['content-type']),
              responseBody: this._safeBody(resBody, proxyRes.headers['content-type']),
              requestSize: reqBody.length,
              responseSize: resBody.length,
              duration: Date.now() - startTime,
              timestamp: startTime,
            })
          })
        })

        proxyReq.on('error', err => {
          try {
            res.writeHead(502)
            res.end('Bad Gateway: ' + err.message)
          } catch {}
        })
        proxyReq.end(reqBody)
      })
    })
  }

  /** Body를 안전하게 문자열로 변환 (바이너리면 크기만 표시) */
  _safeBody(buf, contentType) {
    if (!buf || buf.length === 0) return ''
    if (buf.length > 512 * 1024) return `[바이너리 데이터 ${(buf.length / 1024).toFixed(1)} KB]`

    const ct = (contentType || '').toLowerCase()
    if (ct.includes('text') || ct.includes('json') || ct.includes('xml') ||
        ct.includes('html') || ct.includes('javascript') || ct.includes('form')) {
      try { return buf.toString('utf8') } catch { }
    }
    return `[바이너리 데이터 ${(buf.length / 1024).toFixed(1)} KB]`
  }
}

// ── 접속 허용 판별 (순수 함수 — 자가진단 대상) ─────────────────────
// "::ffff:192.168.0.5" 같은 IPv4 매핑 주소를 IPv4 로, IPv6 루프백을 127.0.0.1 로 맞춘다
function normalizeIp(addr) {
  const s = String(addr || '').trim()
  if (!s) return ''
  if (s === '::1') return '127.0.0.1'
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(s)
  return m ? m[1] : s
}

// 이 PC 자신(루프백)은 늘 허용, 그 밖에는 허용 목록에 있는 기기만
function isAllowedClient(ip, allowed) {
  const a = normalizeIp(ip)
  if (!a) return false
  if (a === '127.0.0.1' || a.startsWith('127.')) return true
  return allowed.has(a)
}

// `adb shell ip -o -4 addr show` 출력에서 Wi-Fi IPv4 (wlan 우선, 없으면 루프백이 아닌 첫 주소)
function parseDeviceIpv4(output) {
  const rows = [...String(output || '').matchAll(/^\d+:\s+(\S+)\s+inet\s+(\d+\.\d+\.\d+\.\d+)\//gm)]
    .map(m => ({ iface: m[1], ip: m[2] }))
    .filter(r => !r.ip.startsWith('127.'))
  return (rows.find(r => /^wlan/.test(r.iface)) || rows[0] || {}).ip || ''
}

const ipToInt = ip => ip.split('.').reduce((n, p) => (n << 8) + Number(p), 0) >>> 0

// 기기와 같은 망(서브넷)에 있는 PC 주소를 고른다. 없으면 첫 IPv4 (VPN·가상 어댑터가 먼저 잡히는 것을 피하려고)
//   interfaces: os.networkInterfaces() 형태
function pickPcIpFor(deviceIp, interfaces) {
  const list = Object.values(interfaces || {}).flat()
    .filter(n => n && (n.family === 'IPv4' || n.family === 4) && !n.internal)
  if (deviceIp) {
    const d = ipToInt(deviceIp)
    const same = list.find(n => n.netmask && ((ipToInt(n.address) & ipToInt(n.netmask)) >>> 0) === ((d & ipToInt(n.netmask)) >>> 0))
    if (same) return same.address
  }
  return list[0]?.address || '127.0.0.1'
}

module.exports = ProxyServer
module.exports.normalizeIp = normalizeIp
module.exports.isAllowedClient = isAllowedClient
module.exports.parseDeviceIpv4 = parseDeviceIpv4
module.exports.pickPcIpFor = pickPcIpFor

// ── 자가진단 ────────────────────────────────────────────────────
if (require.main === module) {
  const assert = require('assert')
  assert.strictEqual(normalizeIp('::ffff:192.168.0.5'), '192.168.0.5')
  assert.strictEqual(normalizeIp('::1'), '127.0.0.1')
  assert.strictEqual(normalizeIp(undefined), '')

  const allowed = new Set(['192.168.0.21'])
  assert.strictEqual(isAllowedClient('::ffff:192.168.0.21', allowed), true, '허용한 기기')
  assert.strictEqual(isAllowedClient('192.168.0.99', allowed), false, '같은 망의 다른 PC·기기는 막는다')
  assert.strictEqual(isAllowedClient('127.0.0.1', new Set()), true, '이 PC 자신은 허용')
  assert.strictEqual(isAllowedClient('::1', new Set()), true)
  assert.strictEqual(isAllowedClient('', allowed), false)

  // 실제 기기 출력 형태 (ip -o -4 addr show)
  const IP_OUT = [
    '1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever preferred_lft forever',
    '24: rmnet_data0    inet 10.150.3.7/30 scope global rmnet_data0\\       valid_lft forever',
    '31: wlan0    inet 192.168.0.21/24 brd 192.168.0.255 scope global wlan0\\       valid_lft forever',
  ].join('\n')
  assert.strictEqual(parseDeviceIpv4(IP_OUT), '192.168.0.21', 'wlan 을 우선한다 (모바일 데이터 주소가 아니라)')
  assert.strictEqual(parseDeviceIpv4(IP_OUT.split('\n').slice(0, 2).join('\n')), '10.150.3.7', 'wlan 이 없으면 첫 주소')
  assert.strictEqual(parseDeviceIpv4(''), '')

  const ifs = {
    'VirtualBox Host-Only': [{ family: 'IPv4', address: '192.168.56.1', netmask: '255.255.255.0', internal: false }],
    '이더넷': [{ family: 'IPv4', address: '192.168.0.10', netmask: '255.255.255.0', internal: false }],
    'Loopback': [{ family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true }],
  }
  assert.strictEqual(pickPcIpFor('192.168.0.21', ifs), '192.168.0.10', '기기와 같은 서브넷의 PC 주소')
  assert.strictEqual(pickPcIpFor('10.0.0.5', ifs), '192.168.56.1', '같은 서브넷이 없으면 첫 주소')
  assert.strictEqual(pickPcIpFor('', {}), '127.0.0.1')

  // 허용 목록을 넣을 때도 주소를 정규화한다
  const p = new ProxyServer(null, null)
  p.setAllowed(['::ffff:192.168.0.21'])
  assert.ok(p.allowed.has('192.168.0.21'), '허용 목록도 정규화한다')

  console.log('proxy-server 자가진단 통과 — 접속 허용·기기 IP·PC 주소 고르기')
}
