import express from 'express'
import { makeWASocket, DisconnectReason, useMultiFileAuthState, fetchLatestWaWebVersion } from '@whiskeysockets/baileys'
import fs from 'fs'
import fsPromises from 'fs/promises'
import QRCode from 'qrcode'
import { getLinkPreview } from 'link-preview-js'
import axios from 'axios'
import path from 'path'

const AUTH_DIR = path.join(process.cwd(), 'auth_info')

const app = express()
const PORT = 3000
app.use(express.json())

function checkIP(req, res, next) {
    
    const allowedIPs = ['::1', '36.82.179.77', '103.175.207.122']
    const allowedIPsDev = ['::1', '127.0.0.1', '36.82.179.77', '103.175.207.122']
    let ip = req.ip

    if (ip.startsWith('::ffff:')) {
        ip = ip.replace('::ffff:', '')
    }

    if (!allowedIPsDev.includes(ip)) {
        return res.status(403).json({ message: 'Forbidden: IP not allowed. your ip: ' + ip })
    }
    next()
}

let sock = null
let latestQR = null                // string QR (raw)
let isStarting = false             // lock agar tidak double start
const authPath = 'auth_info'       // folder session

let reconnectAttempts = 0          // penghitung backoff
let versionRejectAttempts = 0      // penghitung khusus HTTP 405
let reconnectTimer = null          // hanya boleh ada satu jadwal reconnect
let socketGeneration = 0           // penanda socket aktif, event socket lama diabaikan
let pendingCleanup = null          // promise cleanup socket lama
let cachedVersion = null           // cache versi WA Web
let versionFetchedAt = 0

const RECONNECT_BASE_DELAY_MS = 2000
const RECONNECT_MAX_DELAY_MS = 60000
const MAX_VERSION_REJECT_ATTEMPTS = 5
const VERSION_CACHE_MS = 6 * 60 * 60 * 1000

// Helper: cek koneksi
const isConnected = () => !!(sock && sock.user)

// Helper: versi WA Web terbaru, di-cache supaya tidak fetch setiap reconnect
async function getWaVersion(force = false) {
  const now = Date.now()
  if (!force && cachedVersion && now - versionFetchedAt < VERSION_CACHE_MS) {
    return cachedVersion
  }

  try {
    const result = await fetchLatestWaWebVersion()
    if (result?.isLatest && Array.isArray(result.version)) {
      cachedVersion = result.version
      versionFetchedAt = now
      console.log('✅ Versi WA Web:', cachedVersion.join('.'))
      return cachedVersion
    }
    console.warn('⚠️  Gagal mengambil versi WA Web terbaru:', result?.error?.message || result?.error)
  } catch (err) {
    console.warn('⚠️  Gagal mengambil versi WA Web terbaru:', err?.message || err)
  }

  // pakai cache terakhir; kalau tidak ada, biarkan Baileys memakai versi bawaannya
  return cachedVersion || null
}

// Helper: bersihkan socket lama supaya tidak ada websocket/listener ganda
async function destroySocket(target) {
  if (!target) return
  for (const event of ['connection.update', 'creds.update', 'messages.upsert']) {
    try {
      target.ev?.removeAllListeners(event)
    } catch {}
  }
  try {
    await target.destroy()
  } catch (err) {
    console.warn('⚠️  Gagal membersihkan socket lama:', err?.message || err)
  }
}

// Helper: jadwalkan reconnect (hanya satu yang boleh berjalan)
function scheduleReconnect(delayMs, forceVersionRefresh = false) {
  if (reconnectTimer) return
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    startSock({ forceVersionRefresh }).catch(err => {
      console.error('❌ Gagal reconnect:', err?.message || err)
    })
  }, delayMs)
}

// Helper: backoff eksponensial dengan batas maksimum
function nextReconnectDelay() {
  const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempts, RECONNECT_MAX_DELAY_MS)
  reconnectAttempts += 1
  return delay
}

// Helper: sesi yang tidak bisa dipulihkan otomatis (kredensial TIDAK dihapus)
function isFatalDisconnect(statusCode) {
  return [
    DisconnectReason.loggedOut,           // 401
    DisconnectReason.forbidden,           // 403
    DisconnectReason.multideviceMismatch, // 411
    DisconnectReason.badSession,          // 500
    DisconnectReason.connectionReplaced,  // 440
  ].includes(statusCode)
}

// Helper: start socket (dengan lock)
async function startSock({ forceVersionRefresh = false } = {}) {
  if (isStarting) return
  isStarting = true
  const generation = ++socketGeneration
  let newSock = null
  try {
    // pastikan socket lama benar-benar berhenti sebelum membuat yang baru
    if (pendingCleanup) {
      await pendingCleanup
      pendingCleanup = null
    }
    if (sock) {
      const oldSock = sock
      sock = null
      await destroySocket(oldSock)
    }

    const { state, saveCreds } = await useMultiFileAuthState(authPath)
    const version = await getWaVersion(forceVersionRefresh)

    const socketConfig = {
      auth: state,
      printQRInTerminal: false, // kita handle QR via endpoint
      syncFullHistory: false,
    }
    // jangan set version: undefined, karena akan menimpa default Baileys
    if (version) socketConfig.version = version

    newSock = makeWASocket(socketConfig)
    sock = newSock

    // simpan kredensial setiap update
    newSock.ev.on('creds.update', saveCreds)

    // event koneksi
    newSock.ev.on('connection.update', async (update) => {
      if (generation !== socketGeneration) return // event dari socket lama, abaikan
      const { connection, lastDisconnect, qr } = update

      if (qr) {
        latestQR = qr
        console.log('✅ QR tersedia. Ambil via GET /v1/login')
      }

      if (connection === 'open') {
        reconnectAttempts = 0
        versionRejectAttempts = 0
        latestQR = null
        console.log('✅ Tersambung ke WhatsApp sebagai', newSock.user?.id)
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode ?? lastDisconnect?.error?.statusCode
        const shouldReconnect = !isFatalDisconnect(statusCode)
        console.log('⚠️  Koneksi ditutup. statusCode:', statusCode, 'reconnect?', shouldReconnect)

        if (sock === newSock) sock = null
        pendingCleanup = destroySocket(newSock)

        if (!shouldReconnect) {
          // sesi tidak valid / diambil alih perangkat lain: berhenti, kredensial tetap disimpan
          latestQR = null
          reconnectAttempts = 0
          versionRejectAttempts = 0
          return
        }

        if (statusCode === DisconnectReason.restartRequired) {
          // normal setelah pairing, reconnect langsung
          scheduleReconnect(0)
          return
        }

        if (statusCode === 405) {
          // server menolak versi/protokol: refresh versi lalu coba lagi dengan backoff
          if (versionRejectAttempts >= MAX_VERSION_REJECT_ATTEMPTS) {
            console.error('❌ HTTP 405 berulang setelah', versionRejectAttempts, 'percobaan. Reconnect otomatis dihentikan.')
            latestQR = null
            reconnectAttempts = 0
            versionRejectAttempts = 0
            return
          }
          versionRejectAttempts += 1
          const delay = nextReconnectDelay()
          console.log('🔄 Refresh versi WA Web, coba lagi dalam', delay, 'ms')
          scheduleReconnect(delay, true)
          return
        }

        // timeout / jaringan / server: reconnect dengan backoff
        const delay = nextReconnectDelay()
        console.log('🔄 Reconnect dalam', delay, 'ms')
        scheduleReconnect(delay)
      }
    })

    // event pesan (opsional)
    newSock.ev.on('messages.upsert', ({ messages }) => {
      if (generation !== socketGeneration) return
      console.log('📩 Pesan masuk:', messages?.[0]?.key?.remoteJid, messages?.[0]?.message?.conversation || Object.keys(messages?.[0]?.message || {}))
    })
  } catch (err) {
    console.error('❌ Gagal startSock:', err)
    // jika gagal inisialisasi, kosongkan sock supaya bisa dicoba lagi
    sock = null
    if (newSock) await destroySocket(newSock)
    throw err
  } finally {
    isStarting = false
  }
}

// start saat boot
try {
  await startSock()
} catch (err) {
  console.error('❌ Gagal start socket saat boot:', err?.message || err)
}

// ====== ROUTES ======

// GET QR / status login
app.get('/v1/login', checkIP, async (req, res) => {
  try {
    // kalau belum ada socket atau belum connected, pastikan sudah dipanggil start
    if (!sock && !isStarting) {
      await startSock()
    }

    if (isConnected()) {
      return res.json({
        status: 'connected',
        user: sock.user, // { id, name? }
        message: 'Sudah terhubung ke WhatsApp',
      })
    }

    if (latestQR) {
      const dataUrl = await QRCode.toDataURL(latestQR, { errorCorrectionLevel: 'M' })
      return res.json({
        status: 'scan_qr',
        qr: dataUrl, // data:image/png;base64,...
        message: 'Silakan scan QR untuk login',
      })
    }

    // belum ada QR, biasanya sebentar lagi muncul
    return res.json({
      status: 'pending',
      message: 'QR belum tersedia. Coba lagi sebentar.',
    })
  } catch (err) {
    console.error('❌ /v1/login error:', err)
    res.status(500).json({ error: 'Gagal menyiapkan login', details: err.message })
  }
})

// LOGOUT bersih
app.get('/v1/logout', checkIP, async (req, res) => {
  try {
    // 0) hentikan reconnect tertunda & abaikan event dari socket yang sedang logout
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    reconnectAttempts = 0
    versionRejectAttempts = 0
    socketGeneration += 1

    // 1) logout dari sisi Baileys (akan invalidasi session)
    if (sock) {
      const currentSock = sock
      sock = null
      try {
        await currentSock.logout()
      } catch (e) {
        // kalau sudah ter-logout, abaikan
        console.warn('⚠️ sock.logout() warning:', e?.message || e)
      }
      // tutup koneksi websocket & bersihkan listener
      await destroySocket(currentSock)
    }

    // 2) hapus folder kredensial (aman karena sudah logout)
    if (fs.existsSync(authPath)) {
      await fsPromises.rm(authPath, { recursive: true, force: true })
    }

    // 3) reset state
    latestQR = null

    res.json({ status: 'ok', message: 'Berhasil logout & hapus session' })
  } catch (err) {
    console.error('❌ Gagal logout:', err)
    res.status(500).json({ error: 'Gagal logout', details: err.message })
  }
})

// (Opsional) status ringkas
app.get('/v1/status', checkIP, async (req, res) => {
  const user = sock?.user || {}
  const state = sock?.ws?.readyState === 1 ? 'open' : 'closed'

  res.json({
    connected: isConnected(),
    hasQR: !!latestQR,
    state,
    user: {
      id: user.id || null,
      name: user.name || null,
      platform: user.platform || 'WhatsApp Web',
    },
    battery: sock?.user?.battery ?? sock?.ws?.battery ?? null,
    isCharging: sock?.user?.plugged ?? false,
    lastSync: new Date().toISOString(),
  })
})

app.post('/v1/send', checkIP, async (req, res) => {
  if (!sock) {
    return res.status(500).json({ error: 'WhatsApp belum terhubung' })
  }

  const { number, message } = req.body
  if (!number || !message) {
    return res.status(400).json({ error: 'number dan message wajib diisi' })
  }

  try {
    // 1️⃣ normalisasi nomor
    const pn = number
      .replace(/\D/g, '')
      .replace(/^0/, '62')

    const jidGuess = `${pn}@s.whatsapp.net`

    // 2️⃣ resolve ke WhatsApp (LID-safe)
    const [result] = await sock.onWhatsApp(jidGuess)

    if (!result || !result.exists) {
      return res.status(404).json({
        error: 'Nomor tidak terdaftar di WhatsApp',
      })
    }

    const targetJid = result.jid // ⬅️ bisa LID atau PN

    // 3️⃣ kirim pesan
    await sock.sendMessage(targetJid, { text: message })

    res.json({
      status: 'Pesan dikirim',
      to: pn,
      jid: targetJid,
    })
  } catch (err) {
    console.error('❌ Gagal kirim:', err)
    res.status(500).json({
      error: 'Gagal mengirim pesan',
      details: err.message,
    })
  }
})


app.post('/v1/send-embeded-link-preview', checkIP, async (req, res) => {
  if (!sock) return res.status(500).json({ error: 'WhatsApp belum terhubung' })

  const { number, message, link } = req.body
  if (!number || !message || !link) {
    return res.status(400).json({ error: 'Parameter number, message, dan link wajib diisi' })
  }

  const jid = number.includes('@s.whatsapp.net') ? number : `${number}@s.whatsapp.net`

  try {
    const preview = await getLinkPreview(link)
    const previewText = `${message}\n\n${link}`

    await sock.sendMessage(jid, {
      text: previewText,
      matchedText: link,
      title: preview.title || "Hello World",
      description: preview.description || "Hello World Descriptions",
      previewType: 0,
    })

    res.json({ status: 'Pesan dengan custom link preview dikirim', to: number })
  } catch (err) {
    console.error('❌ Gagal generate preview:', err)
    res.status(500).json({ error: 'Gagal mengambil data preview atau mengirim pesan' })
  }
})


app.post('/v1/send-contact', checkIP, async (req, res) => {
  if (!sock) return res.status(500).json({ error: 'WhatsApp belum terhubung' })

  const { number, contactPhone, displayName } = req.body
  if (!number || !contactPhone || !displayName) {
    return res.status(400).json({ error: 'Parameter number, contactPhone dan displayName wajib diisi' })
  }

  const jid = number.includes('@s.whatsapp.net') ? number : `${number}@s.whatsapp.net`

  try {

    const vcard = 'BEGIN:VCARD\n'
            + 'VERSION:3.0\n' 
            + `FN:${displayName}\n`
            + `ORG:${displayName};\n`
            + `TEL;type=CELL;type=VOICE;waid=${contactPhone}:+${contactPhone}\n`
            + 'END:VCARD'

    await sock.sendMessage(jid, {
      contacts: { 
          displayName: `${displayName}`, 
          contacts: [{ vcard }] 
      }
    })

    res.json({ status: 'Contact dikirim ', to: number })
  } catch (err) {
    console.error('❌ Gagal generate preview:', err)
    res.status(500).json({ error: 'Gagal mengambil data preview atau mengirim pesan' })
  }
})

// JEKSOED => 120363233349826887@g.us
// Jeksoed x Iboot => 120363402323191557@g.us
// Testing => 6285867738032-1527264404@g.us

app.post('/v1/group/send', checkIP, async (req, res) => {
  if (!sock || !sock.user)
    return res.status(500).json({ error: 'WhatsApp belum terhubung' })

  const { number, message, imagelink } = req.body
  const jid = number.endsWith('@g.us') ? number : `${number}@g.us`

  try {
    if (imagelink && imagelink.startsWith('http')) {
      const response = await axios.get(imagelink, {
        responseType: 'arraybuffer',
        validateStatus: () => true
      })

      if (response.status !== 200) {
        await sock.sendMessage(jid, {
          text: (message || '') + '\nGambar tidak ter-load'
        })

        return res.status(400).json({
          error: `Gagal mengunduh gambar (${response.status})`
        })
      }

      const buffer = Buffer.from(response.data)

      await sock.sendMessage(jid, {
        image: buffer,
        caption: message || ''
      })
    } else {
      await sock.sendMessage(jid, { text: message })
    }

    res.json({ status: '✅ Pesan dikirim', to: jid })
  } catch (err) {
    console.error('❌ Error:', err)
    res.status(500).json({
      error: 'Gagal mengirim pesan',
      details: err.message
    })
  }
})


app.post('/v1/send-image', checkIP, async (req, res) => {
  if (!sock) return res.status(500).json({ error: 'WhatsApp belum terhubung' })

  const { number, message, imagelink } = req.body
  const jid = number.includes('@s.whatsapp.net') ? number : `${number}@s.whatsapp.net`

  const response = await axios.get(imagelink, { responseType: 'arraybuffer', validateStatus: () => true })
  const buffer = Buffer.from(response.data, 'binary')

  try {
    await sock.sendMessage(jid, { image: buffer, caption: message || '' })
    res.json({ status: 'Pesan dikirim', to: number })
  } catch (err) {
    console.error('❌ Gagal kirim:', err)
    res.status(500).json({ error: 'Gagal mengirim pesan' })
  }
})

app.listen(PORT, () => {
  console.log(`🚀 Server berjalan di http://localhost:${PORT}`)
})

app.post('/v1/destroy', checkIP, async (req, res) => {
  try {
    console.log('⚠️ Memulai proses destroy WhatsApp session...')

    // 1. Hentikan socket WhatsApp
    if (sock) {
      try {
        sock.ev.removeAllListeners()
        sock.end(undefined)
      } catch (err) {
        console.error('Gagal menutup socket:', err.message)
      }

      sock = null
    }

    // 2. Reset state koneksi
    isStarting = false
    latestQR = null

    // 3. Hapus seluruh authentication data
    await fs.rm(AUTH_DIR, {
      recursive: true,
      force: true,
    })

    console.log('✅ WhatsApp authentication berhasil dihapus.')

    return res.json({
      status: 'success',
      message: 'WhatsApp session berhasil dihapus. Silakan login ulang menggunakan QR Code.',
    })

  } catch (err) {
    console.error('❌ /v1/destroy error:', err)

    return res.status(500).json({
      status: 'error',
      message: 'Gagal menghapus WhatsApp session.',
      details: err.message,
    })
  }
})