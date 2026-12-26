const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DEFAULT_CONFIG = {
  botName: process.env.BOT_NAME || 'MORREN BOT',
  prefix: process.env.PREFIX || '.',
  ownerNumber: (process.env.OWNER_NUMBER || '6285768114184').replace(/\D/g, ''),
  ownerName: process.env.OWNER_NAME || 'Owner Morren',
  mode: process.env.BOT_MODE || 'public', // 'public' | 'self'
  maintenance: false,
  autoRead: false,
  welcomeDefault: true,
  antiLinkDefault: false,
  packName: 'Morren Bot',
  authorName: 'MORREN',
  autoStart: process.env.AUTO_START === 'true',
  premiumKey: process.env.PREMIUM_KEY || 'Morrenbot-premium-key',
  ownerKey: process.env.OWNER_KEY || 'Morrenbot-owner-key',
  premiumPrice: 'Rp 30.000',
  ownerPrice: 'Rp 70.000',
};

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      return { ...DEFAULT_CONFIG, ...saved };
    }
  } catch (err) {
    console.error('[CONFIG] Gagal membaca config.json:', err.message);
  }
  saveConfig(DEFAULT_CONFIG);
  return { ...DEFAULT_CONFIG };
}

function saveConfig(newConfig) {
  try {
    const merged = { ...DEFAULT_CONFIG, ...newConfig };
    if (merged.ownerNumber) {
      merged.ownerNumber = String(merged.ownerNumber).replace(/\D/g, '');
    }
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2), 'utf8');
    return merged;
  } catch (err) {
    console.error('[CONFIG] Gagal menyimpan config.json:', err.message);
    return newConfig;
  }
}

module.exports = { loadConfig, saveConfig, DEFAULT_CONFIG, CONFIG_PATH };
