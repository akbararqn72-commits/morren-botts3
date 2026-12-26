const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  generateWAMessageFromContent,
  proto,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');

const { loadConfig, saveConfig } = require('../config');
const registry = require('./registry');
const { loadDB, getUser, getGroup, addXP, recordCommand, saveDB } = require('./store');

const AUTH_DIR = path.join(__dirname, '..', 'auth_info');

class MorrenBotManager extends EventEmitter {
  constructor() {
    super();
    this.sock = null;
    this.status = 'disconnected';
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.pairingPhone = null;
    this.connectedUser = null;
    this.config = loadConfig();
    this.logs = [];
    this.startedAt = null;
    this.shouldReconnect = true;
    this.loginMode = 'qr';
    this.isStopping = false;
  }

  log(level, message) {
    const entry = {
      time: new Date().toLocaleTimeString('id-ID', { hour12: false }),
      level,
      message,
    };
    this.logs.push(entry);
    if (this.logs.length > 250) this.logs.shift();
    console.log(`[${entry.time}] [${level.toUpperCase()}] ${message}`);
    this.emit('log', entry);
  }

  getState() {
    const db = loadDB();
    return {
      status: this.status,
      qrDataUrl: this.qrDataUrl,
      pairingCode: this.pairingCode,
      pairingPhone: this.pairingPhone,
      connectedUser: this.connectedUser,
      loginMode: this.loginMode,
      config: this.config,
      startedAt: this.startedAt,
      uptimeSec: this.startedAt ? Math.floor((Date.now() - this.startedAt) / 1000) : 0,
      totalCommands: registry.getAll().length,
      categoryCounts: registry.countByCategory(),
      totalExecutions: db.stats.totalCommands || 0,
      totalUsers: Object.keys(db.users).length,
      totalGroups: Object.keys(db.groups).length,
      logs: this.logs.slice(-80),
    };
  }

  emitState() {
    this.emit('state', this.getState());
  }

  updateConfig(partial) {
    this.config = saveConfig({ ...this.config, ...partial });
    this.log('info', `Konfigurasi diperbarui: prefix="${this.config.prefix}", mode="${this.config.mode}", nama="${this.config.botName}"`);
    this.emitState();
    return this.config;
  }

  clearAuthSession() {
    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.pairingPhone = null;
    this.connectedUser = null;
    this.log('warn', 'Sesi WhatsApp (auth_info) telah dihapus.');
    this.emitState();
  }

  /**
   * Kirim pesan menu interaktif (tombol list bottom-sheet seperti di video contoh)
   */
  async sendInteractiveList(from, { title, body, footer, buttonText, sections }, quoted) {
    const payload = {
      title: buttonText || 'Pilih Menu',
      sections,
    };

    const msg = generateWAMessageFromContent(
      from,
      {
        viewOnceMessage: {
          message: {
            messageContextInfo: {
              deviceListMetadata: {},
              deviceListMetadataVersion: 2,
            },
            interactiveMessage: proto.Message.InteractiveMessage.create({
              header: proto.Message.InteractiveMessage.Header.create({
                title: title || this.config.botName,
                subtitle: '',
                hasMediaAttachment: false,
              }),
              body: proto.Message.InteractiveMessage.Body.create({
                text: body || '',
              }),
              footer: proto.Message.InteractiveMessage.Footer.create({
                text: footer || this.config.botName,
              }),
              nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
                buttons: [
                  {
                    name: 'single_select',
                    buttonParamsJson: JSON.stringify(payload),
                  },
                ],
              }),
            }),
          },
        },
      },
      { quoted }
    );

    await this.sock.relayMessage(from, msg.message, { messageId: msg.key.id });
    return msg;
  }

  async start({ mode = 'qr', phoneNumber = '' } = {}) {
    if (this.status === 'connected' || this.status === 'connecting') {
      this.log('warn', 'Bot sudah berjalan atau sedang menghubungkan.');
      return;
    }

    this.loginMode = mode === 'pairing' ? 'pairing' : 'qr';
    this.pairingPhone = phoneNumber ? phoneNumber.replace(/\D/g, '') : null;
    this.pairingCode = null;
    this.qrDataUrl = null;
    this.shouldReconnect = true;
    this.isStopping = false;

    if (!fs.existsSync(AUTH_DIR)) {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    }

    this.status = 'connecting';
    this.emitState();
    this.log('info', `Memulai ${this.config.botName} (mode login: ${this.loginMode.toUpperCase()})...`);

    try {
      const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
      const { version } = await fetchLatestBaileysVersion();
      this.log('info', `Menggunakan protokol WhatsApp v${version.join('.')}`);

      const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: this.loginMode === 'qr',
        auth: state,
        browser: ['Morren Bot', 'Chrome', '124.0.0'],
        syncFullHistory: false,
        markOnlineOnConnect: true,
      });

      this.sock = sock;

      if (this.loginMode === 'pairing' && !sock.authState.creds.registered) {
        if (!this.pairingPhone || this.pairingPhone.length < 9) {
          this.log('error', 'Nomor telepon tidak valid untuk Pairing Code! Contoh: 6281234567890');
          this.status = 'disconnected';
          this.emitState();
          return;
        }
        setTimeout(async () => {
          try {
            if (!this.sock || this.sock.authState.creds.registered) return;
            const rawCode = await sock.requestPairingCode(this.pairingPhone);
            const formatted = rawCode?.match(/.{1,4}/g)?.join('-') || rawCode;
            this.pairingCode = formatted;
            this.status = 'pairing';
            this.log('success', `Kode Pairing untuk ${this.pairingPhone}: ${formatted}`);
            this.emitState();
          } catch (err) {
            this.log('error', `Gagal meminta kode pairing: ${err.message}`);
            this.emitState();
          }
        }, 2500);
      }

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr && this.loginMode === 'qr') {
          try {
            this.qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
            this.status = 'qr';
            this.pairingCode = null;
            this.log('info', 'QR Code siap! Silakan scan dari WhatsApp > Perangkat tertaut.');
            this.emitState();
          } catch (e) {
            this.log('error', `Gagal render QR Code: ${e.message}`);
          }
        }

        if (connection === 'open') {
          this.status = 'connected';
          this.qrDataUrl = null;
          this.pairingCode = null;
          this.startedAt = Date.now();
          this.connectedUser = {
            id: sock.user?.id || '',
            name: sock.user?.name || this.config.botName,
            number: (sock.user?.id || '').split(':')[0].split('@')[0],
          };
          this.log('success', `${this.config.botName} terhubung sebagai ${this.connectedUser.number} (${this.connectedUser.name})!`);
          this.emitState();
        }

        if (connection === 'close') {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const loggedOut = statusCode === DisconnectReason.loggedOut;
          this.log('warn', `Koneksi terputus (kode: ${statusCode || 'unknown'}, loggedOut: ${loggedOut})`);

          this.sock = null;
          this.connectedUser = null;
          this.qrDataUrl = null;

          if (this.isStopping || !this.shouldReconnect) {
            this.status = 'disconnected';
            this.emitState();
            return;
          }

          if (loggedOut) {
            this.clearAuthSession();
            this.status = 'disconnected';
            this.log('error', 'Perangkat keluar (Logged Out). Hapus sesi selesai — silakan scan QR / Pairing lagi.');
            this.emitState();
            return;
          }

          this.status = 'connecting';
          this.emitState();
          setTimeout(() => {
            if (this.shouldReconnect && !this.isStopping) {
              this.start({ mode: this.loginMode, phoneNumber: this.pairingPhone || '' });
            }
          }, 3000);
        }
      });

      sock.ev.on('group-participants.update', async (ev) => {
        try {
          const g = getGroup(ev.id);
          if (!g.welcome) return;
          if (ev.action === 'add') {
            for (const p of ev.participants) {
              const num = p.split('@')[0];
              await sock.sendMessage(ev.id, {
                text: `╭─── •「 SELAMAT DATANG 」• ───╮\n│  Hai @${num}! 👋\n│  Selamat bergabung di grup!\n│  Ketik ${this.config.prefix}menu untuk lihat fitur.\n╰───────────────────────╯`,
                mentions: [p],
              });
            }
          } else if (ev.action === 'remove') {
            for (const p of ev.participants) {
              const num = p.split('@')[0];
              await sock.sendMessage(ev.id, {
                text: `👋 Sampai jumpa @${num}!`,
                mentions: [p],
              });
            }
          }
        } catch (err) {
          this.log('error', `Error welcome grup: ${err.message}`);
        }
      });

      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        for (const msg of messages) {
          if (!msg.message) continue;
          if (msg.key.remoteJid === 'status@broadcast') continue;
          await this.handleMessage(sock, msg).catch((err) => {
            this.log('error', `Error handleMessage: ${err.message}`);
          });
        }
      });
    } catch (err) {
      this.status = 'disconnected';
      this.log('error', `Gagal menjalankan bot: ${err.message}`);
      this.emitState();
    }
  }

  async stop() {
    this.isStopping = true;
    this.shouldReconnect = false;
    if (this.sock) {
      try { this.sock.end(new Error('Stopped from Web Dashboard')); } catch (_) {}
      this.sock = null;
    }
    this.status = 'disconnected';
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.connectedUser = null;
    this.log('warn', 'Bot dihentikan dari Web Dashboard.');
    this.emitState();
  }

  async restart() {
    this.log('info', 'Merestart bot...');
    await this.stop();
    setTimeout(() => {
      this.start({ mode: this.loginMode, phoneNumber: this.pairingPhone || '' });
    }, 1500);
  }

  async logout() {
    this.isStopping = true;
    this.shouldReconnect = false;
    if (this.sock) {
      try { await this.sock.logout(); } catch (_) {}
      this.sock = null;
    }
    this.clearAuthSession();
    this.status = 'disconnected';
    this.log('warn', 'Berhasil logout dari WhatsApp.');
    this.emitState();
  }

  /**
   * Ambil teks pesan biasa ATAU id pilihan dari tombol List interaktif (single_select)
   */
  extractText(message) {
    if (!message) return '';
    const inner = message.ephemeralMessage?.message || message.viewOnceMessage?.message || message;

    // Respons dari Interactive NativeFlow single_select ("Pilih Tema" / "Pilih Kategori")
    if (inner.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson) {
      try {
        const parsed = JSON.parse(inner.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
        if (parsed.id) return parsed.id;
      } catch (_) {}
    }

    // Respons dari listMessage klasik
    if (inner.listResponseMessage?.singleSelectReply?.selectedRowId) {
      return inner.listResponseMessage.singleSelectReply.selectedRowId;
    }

    // Respons dari buttonsMessage
    if (inner.buttonsResponseMessage?.selectedButtonId) {
      return inner.buttonsResponseMessage.selectedButtonId;
    }

    return (
      inner.conversation ||
      inner.extendedTextMessage?.text ||
      inner.imageMessage?.caption ||
      inner.videoMessage?.caption ||
      inner.documentMessage?.caption ||
      ''
    );
  }

  async handleMessage(sock, msg) {
    const startProcess = performance.now();
    const from = msg.key.remoteJid;
    const isGroup = from.endsWith('@g.us');
    const sender = isGroup ? msg.key.participant : msg.key.fromMe ? sock.user?.id : from;
    const senderNum = (sender || '').split(':')[0].split('@')[0];
    const ownerNum = (this.config.ownerNumber || '').replace(/\D/g, '');
    const botNum = (sock.user?.id || '').split(':')[0].split('@')[0];
    const isOwner = msg.key.fromMe || senderNum === ownerNum || senderNum === botNum;
    const body = this.extractText(msg.message).trim();
    const prefix = this.config.prefix || '.';

    if (this.config.autoRead && !msg.key.fromMe) {
      sock.readMessages([msg.key]).catch(() => {});
    }

    const user = getUser(sender);
    if (msg.pushName && msg.pushName !== user.name) {
      user.name = msg.pushName;
      saveDB();
    }

    // Anti-link check di grup
    if (isGroup && !msg.key.fromMe && body) {
      const gData = getGroup(from);
      if (gData.antilink && /chat\.whatsapp\.com\/[A-Za-z0-9]+/i.test(body)) {
        try {
          const meta = await sock.groupMetadata(from);
          const participant = meta.participants.find((p) => p.id === sender);
          const isSenderAdmin = participant?.admin === 'admin' || participant?.admin === 'superadmin';
          if (!isSenderAdmin && !isOwner) {
            await sock.sendMessage(from, { delete: msg.key });
            await sock.sendMessage(from, {
              text: `🚫 @${senderNum}, dilarang mengirim link grup WhatsApp di sini!`,
              mentions: [sender],
            });
            return;
          }
        } catch (_) {}
      }
    }

    // Cek jika pengirim sedang AFK lalu kembali aktif
    if (user.afk && !msg.key.fromMe) {
      const cmdCheck = body.startsWith(prefix) ? body.slice(prefix.length).trim().split(/\s+/)[0].toLowerCase() : '';
      if (cmdCheck !== 'afk') {
        const diffSec = Math.max(1, Math.floor((Date.now() - user.afk.since) / 1000));
        const m = Math.floor(diffSec / 60);
        const s = diffSec % 60;
        const dur = m > 0 ? `${m} menit ${s} detik` : `${s} detik`;
        const oldReason = user.afk.reason;
        delete user.afk;
        saveDB();
        sock.sendMessage(from, { text: `Selamat datang kembali, *${msg.pushName || senderNum}*. Kamu AFK selama *${dur}* (${oldReason}).` }, { quoted: msg }).catch(() => {});
      }
    }

    // Cek jika pesan me-mention atau reply user yang sedang AFK
    if (isGroup && !msg.key.fromMe) {
      const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
      const quotedSender = msg.message?.extendedTextMessage?.contextInfo?.participant;
      const targets = [...new Set([...mentioned, ...(quotedSender ? [quotedSender] : [])])];
      for (const tid of targets) {
        if (tid === sender) continue;
        const tu = getUser(tid);
        if (tu.afk) {
          const diffSec = Math.max(1, Math.floor((Date.now() - tu.afk.since) / 1000));
          const m = Math.floor(diffSec / 60);
          const s = diffSec % 60;
          const dur = m > 0 ? `${m} menit ${s} detik` : `${s} detik`;
          sock.sendMessage(from, { text: `@${tid.split('@')[0]} sedang AFK (${dur} lalu).\nAlasan: ${tu.afk.reason}`, mentions: [tid] }, { quoted: msg }).catch(() => {});
          break;
        }
      }
    }

    if (!body.startsWith(prefix)) return;

    const withoutPrefix = body.slice(prefix.length).trim();
    if (!withoutPrefix) return;

    const firstSpace = withoutPrefix.indexOf(' ');
    const cmdName = (firstSpace === -1 ? withoutPrefix : withoutPrefix.slice(0, firstSpace)).toLowerCase();
    const text = firstSpace === -1 ? '' : withoutPrefix.slice(firstSpace + 1).trim();
    const args = text ? text.split(/\s+/) : [];

    if (this.config.mode === 'self' && !isOwner) return;
    if (this.config.maintenance && !isOwner) {
      await sock.sendMessage(from, { text: '🔧 Bot sedang maintenance sebentar. Coba lagi nanti ya!' }, { quoted: msg });
      return;
    }
    if (user.banned && !isOwner) {
      await sock.sendMessage(from, { text: '⛔ Nomor kamu dibanned dari bot ini.' }, { quoted: msg });
      return;
    }

    if (isGroup && !isOwner) {
      const gData = getGroup(from);
      if (gData.mute && cmdName !== 'unmute' && cmdName !== 'menu' && cmdName !== 'ping') return;
    }

    const cmd = registry.get(cmdName);
    if (!cmd) return;

    const userTier = isOwner || user.tier === 'owner'
      ? 'owner'
      : (user.premium || user.tier === 'premium')
        ? 'premium'
        : 'free';

    const requiredTier = cmd.tier || (cmd.ownerOnly ? 'owner' : 'free');
    if (requiredTier === 'owner' && userTier !== 'owner') {
      await sock.sendMessage(
        from,
        { text: `Fitur ini khusus *Owner* (${this.config.ownerPrice || 'Rp 70.000'} — buka semua fitur).\nBeli key di WA: https://wa.me/6285768114184\nAtau ketik *${prefix}claimkey <kode>* jika sudah punya key.` },
        { quoted: msg }
      );
      return;
    }
    if (requiredTier === 'premium' && userTier === 'free') {
      await sock.sendMessage(
        from,
        { text: `Fitur ini khusus *Premium* (${this.config.premiumPrice || 'Rp 30.000'}).\nBeli key di WA: https://wa.me/6285768114184\nAtau ketik *${prefix}claimkey <kode>* jika sudah punya key.` },
        { quoted: msg }
      );
      return;
    }

    if (cmd.groupOnly && !isGroup) {
      await sock.sendMessage(from, { text: '👥 Fitur ini hanya bisa dipakai di dalam *grup*!' }, { quoted: msg });
      return;
    }

    let groupMeta = null;
    let isAdmin = false;
    let isBotAdmin = false;

    if (isGroup && (cmd.adminOnly || cmd.botAdminOnly || cmd.category === 'GRUP')) {
      try {
        groupMeta = await sock.groupMetadata(from);
        const senderP = groupMeta.participants.find((p) => p.id === sender);
        const botP = groupMeta.participants.find((p) => p.id.split(':')[0].split('@')[0] === botNum);
        isAdmin = senderP?.admin === 'admin' || senderP?.admin === 'superadmin' || isOwner;
        isBotAdmin = botP?.admin === 'admin' || botP?.admin === 'superadmin';
      } catch (_) {}
    }

    if (cmd.adminOnly && !isAdmin) {
      await sock.sendMessage(from, { text: '🛡️ Fitur ini khusus *Admin Grup*!' }, { quoted: msg });
      return;
    }

    if (cmd.botAdminOnly && !isBotAdmin) {
      await sock.sendMessage(from, { text: '⚠️ Jadikan *Morren Bot* sebagai Admin Grup dulu ya!' }, { quoted: msg });
      return;
    }

    const ctx = {
      sock,
      msg,
      from,
      sender,
      senderNum,
      senderName: msg.pushName || senderNum,
      isGroup,
      isOwner: userTier === 'owner',
      userTier,
      isAdmin,
      isBotAdmin,
      groupMeta,
      prefix,
      cmdName,
      args,
      text,
      config: this.config,
      manager: this,
      registry,
      receivedAt: msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now(),
      processStart: startProcess,
      reply: (replyText, extra = {}) =>
        sock.sendMessage(from, { text: String(replyText), ...extra }, { quoted: msg }),
      replySticker: (webpBuffer) =>
        sock.sendMessage(from, { sticker: webpBuffer }, { quoted: msg }),
      replyImage: (imageBuffer, caption = '') =>
        sock.sendMessage(from, { image: imageBuffer, caption }, { quoted: msg }),
      replyAudio: (audioBuffer, ptt = false) =>
        sock.sendMessage(from, { audio: audioBuffer, mimetype: 'audio/mpeg', ptt }, { quoted: msg }),
      sendList: (opts) => this.sendInteractiveList(from, opts, msg),
      downloadMedia: async (targetMsg = msg) => {
        const quoted = targetMsg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
        const msgObj = quoted ? { key: targetMsg.key, message: quoted } : targetMsg;
        return downloadMediaMessage(msgObj, 'buffer', {}, { logger: pino({ level: 'silent' }) });
      },
      getMentioned: () =>
        msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [],
      getQuotedSender: () =>
        msg.message?.extendedTextMessage?.contextInfo?.participant || null,
      getQuotedText: () => {
        const q = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
        return this.extractText(q);
      },
    };

    this.log('cmd', `${senderNum} → ${prefix}${cmd.name}${text ? ' ' + text.slice(0, 40) : ''}`);
    recordCommand(cmd.category, sender);
    addXP(sender, 5);

    // Reaksi otomatis: ⏳ saat memproses, ✅ saat selesai, ❌ jika error
    try {
      await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });
    } catch (_) {}

    try {
      await cmd.run(ctx);
      try {
        await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
      } catch (_) {}
      this.emitState();
    } catch (err) {
      try {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
      } catch (_) {}
      this.log('error', `Gagal menjalankan ${prefix}${cmd.name}: ${err.message}`);
      await ctx.reply(`❌ Terjadi error saat menjalankan ${prefix}${cmd.name}:\n${err.message}`);
    }
  }
}

module.exports = new MorrenBotManager();
