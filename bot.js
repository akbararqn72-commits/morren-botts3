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
      const { version }
