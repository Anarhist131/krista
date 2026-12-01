// КРИСТА.NET · server.js v4.71
'use strict';

// ═══════════ ЗАВИСИМОСТИ ═══════════
const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const crypto = require('crypto');
const { createGzip, createDeflate } = require('zlib');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const { MongoClient } = require('mongodb');
const multer = require('multer');
const TelegramBot = require('node-telegram-bot-api');
const { Readable } = require('stream');

// ═══════════ КОНФИГУРАЦИЯ ═══════════
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) { console.error('JWT_SECRET не задан.'); process.exit(1); }
const MONGO_URI = process.env.MONGO_URI;
if (!MONGO_URI) { console.error('MONGO_URI не задан.'); process.exit(1); }
const DB_NAME = process.env.DB_NAME || 'krista';
const LOGIN_COOLDOWN = 24 * 60 * 60 * 1000;
const MAX_MSG_LEN = 2000;
const MAX_FILE_SIZE = 20 * 1024 * 1024;
const EDIT_WINDOW_MS = 48 * 60 * 60 * 1000;
const DELETE_WINDOW_MS = 48 * 60 * 60 * 1000; // НОВОЕ: окно на удаление через WS
const BASE_URL = process.env.BASE_URL || 'https://krista-4.onrender.com';
const SUPPORT_TG = 'prikin_1';
const ALLOWED_THEMES = ['sunset', 'classic', 'oldschool', 'watermelon'];
const ALLOWED_FRAMES = ['none', 'devil', 'star', 'sparkle', 'vine', 'flower'];
const ALLOWED_REACTIONS = ['yahoo', 'victory', 'tongue', 'sarcasm', 'cray2', 'facepalm'];
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const VERSION = '4.71';
const SLOW_QUERY_MS = 500; // порог медленного запроса

// ═══════════ STRUCTURED LOGGER ═══════════
const LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const LOG_LEVEL = process.env.LOG_LEVEL || 'info';
const logger = {
  _level: LOG_LEVELS[LOG_LEVEL] || 1,
  _fmt(level, msg, meta = {}) {
    const ts = new Date().toISOString();
    const m = meta && Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
    return `[${ts}] [${level.toUpperCase()}] ${msg}${m}`;
  },
  debug(msg, meta) { if (this._level <= 0) console.log(this._fmt('debug', msg, meta)); },
  info(msg, meta) { if (this._level <= 1) console.log(this._fmt('info', msg, meta)); },
  warn(msg, meta) { if (this._level <= 2) console.warn(this._fmt('warn', msg, meta)); },
  error(msg, meta) { if (this._level <= 3) console.error(this._fmt('error', msg, meta)); }
};

// ═══════════ LRU-КЭШ С TTL ═══════════
class TTLCache {
  constructor(maxSize = 500, defaultTTL = 60000) {
    this.maxSize = maxSize;
    this.defaultTTL = defaultTTL;
    this.store = new Map();
    this.hits = 0;
    this.misses = 0;
  }
  get(key) {
    const entry = this.store.get(key);
    if (!entry) { this.misses++; return undefined; }
    if (Date.now() > entry.exp) { this.store.delete(key); this.misses++; return undefined; }
    this.hits++;
    return entry.value;
  }
  set(key, value, ttl) {
    if (this.store.size >= this.maxSize && !this.store.has(key)) {
      const oldest = this.store.keys().next().value;
      this.store.delete(oldest);
    }
    this.store.set(key, { value, exp: Date.now() + (ttl || this.defaultTTL) });
  }
  del(key) { this.store.delete(key); }
  clear() { this.store.clear(); }
  stats() { return { size: this.store.size, hits: this.hits, misses: this.misses }; }
  cleanup() {
    const now = Date.now();
    for (const [k, v] of this.store) if (now > v.exp) this.store.delete(k);
  }
}
const cache = new TTLCache(500, 60000);
setInterval(() => cache.cleanup(), 30000);

// ═══════════ МЕТРИКИ (Prometheus-формат) ═══════════
const metrics = {
  requests: new Map(),       // method+path -> count
  errors: new Map(),         // method+path -> count
  latencies: [],             // последние 1000 замеров
  wsConnections: 0,
  wsMessagesIn: 0,
  wsMessagesOut: 0,
  dbQueries: 0,
  slowQueries: 0,
  cacheHits: 0,
  cacheMisses: 0,
  recordRequest(method, path, status, ms) {
    const key = `${method} ${path}`;
    this.requests.set(key, (this.requests.get(key) || 0) + 1);
    if (status >= 400) this.errors.set(key, (this.errors.get(key) || 0) + 1);
    this.latencies.push(ms);
    if (this.latencies.length > 1000) this.latencies.shift();
  },
  recordDBQuery(ms) {
    this.dbQueries++;
    if (ms > SLOW_QUERY_MS) this.slowQueries++;
  },
  percentile(p) {
    if (!this.latencies.length) return 0;
    const sorted = [...this.latencies].sort((a, b) => a - b);
    const idx = Math.ceil((p / 100) * sorted.length) - 1;
    return sorted[Math.max(0, idx)];
  },
  format() {
    const s = cache.stats();
    let out = '# HELP krista_requests_total Total HTTP requests\n';
    out += '# TYPE krista_requests_total counter\n';
    for (const [k, v] of this.requests) out += `krista_requests_total{endpoint="${k}"} ${v}\n`;
    out += '# HELP krista_errors_total Total HTTP errors\n';
    out += '# TYPE krista_errors_total counter\n';
    for (const [k, v] of this.errors) out += `krista_errors_total{endpoint="${k}"} ${v}\n`;
    out += `# HELP krista_ws_connections Current WebSocket connections\n`;
    out += `# TYPE krista_ws_connections gauge\n`;
    out += `krista_ws_connections ${this.wsConnections}\n`;
    out += `# HELP krista_ws_messages_in Total WS messages received\n`;
    out += `# TYPE krista_ws_messages_in counter\n`;
    out += `krista_ws_messages_in ${this.wsMessagesIn}\n`;
    out += `# HELP krista_ws_messages_out Total WS messages sent\n`;
    out += `# TYPE krista_ws_messages_out counter\n`;
    out += `krista_ws_messages_out ${this.wsMessagesOut}\n`;
    out += `# HELP krista_db_queries_total Total DB queries\n`;
    out += `# TYPE krista_db_queries_total counter\n`;
    out += `krista_db_queries_total ${this.dbQueries}\n`;
    out += `# HELP krista_db_slow_queries_total DB queries over ${SLOW_QUERY_MS}ms\n`;
    out += `# TYPE krista_db_slow_queries_total counter\n`;
    out += `krista_db_slow_queries_total ${this.slowQueries}\n`;
    out += `# HELP krista_cache_hits Cache hits\n`;
    out += `# TYPE krista_cache_hits counter\n`;
    out += `krista_cache_hits ${s.hits}\n`;
    out += `# HELP krista_cache_misses Cache misses\n`;
    out += `# TYPE krista_cache_misses counter\n`;
    out += `krista_cache_misses ${s.misses}\n`;
    out += `# HELP krista_cache_size Current cache size\n`;
    out += `# TYPE krista_cache_size gauge\n`;
    out += `krista_cache_size ${s.size}\n`;
    out += `# HELP krista_latency_ms Request latency\n`;
    out += `# TYPE krista_latency_ms summary\n`;
    out += `krista_latency_ms{quantile="0.5"} ${this.percentile(50).toFixed(1)}\n`;
    out += `krista_latency_ms{quantile="0.9"} ${this.percentile(90).toFixed(1)}\n`;
    out += `krista_latency_ms{quantile="0.99"} ${this.percentile(99).toFixed(1)}\n`;
    return out;
  }
};

// ═══════════ КОЛЛЕКЦИИ БД ═══════════
let usersCol, chatsCol, messagesCol, filesCol, countersCol, tgLinksCol, botSessionsCol, foldersCol, invitesCol, threadsCol, threadPostsCol;
const mongoClient = new MongoClient(MONGO_URI, {
  serverSelectionTimeoutMS: 15000,
  connectTimeoutMS: 15000,
  socketTimeoutMS: 45000,
  maxPoolSize: 10,
  minPoolSize: 2
});

// ═══════════ TELEGRAM BOT ═══════════
const TG_CHAT_ID = (process.env.TG_CHAT_ID || '').trim();
const TG_BOT_TOKEN = (process.env.TG_BOT_TOKEN || '').trim();
let tgBot = null;
let botUsername = 'krista_bot';

if (TG_BOT_TOKEN && TG_CHAT_ID) {
  try {
    tgBot = new TelegramBot(TG_BOT_TOKEN, { polling: true });
    tgBot.getMe().then(me => { botUsername = me.username; logger.info(`Bot: @${me.username}`); }).catch(e => logger.error('getMe:', { err: e.message }));
    tgBot.on('polling_error', e => logger.warn('TG polling err:', { err: e.message }));
    tgBot.on('message', async msg => { try { if (msg.chat.type === 'private') await handleBotPrivateMessage(msg); } catch (e) { logger.warn('TG msg:', { err: e.message }); } });
    tgBot.on('callback_query', async cb => { try { await handleCallback(cb); } catch (e) { logger.warn('TG cb:', { err: e.message }); try { tgBot.answerCallbackQuery(cb.id); } catch {} } });
  } catch (e) { logger.error('Telegram init:', { err: e.message }); }
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_SIZE } });

// ═══════════ ПОДКЛЮЧЕНИЕ К БД С RETRY ═══════════
async function connectDB() {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const t0 = Date.now();
    try {
      logger.info(`MongoDB: attempt ${attempt}/${maxAttempts}...`);
      await mongoClient.connect();
      const db = mongoClient.db(DB_NAME);
      usersCol = db.collection('users'); chatsCol = db.collection('chats'); messagesCol = db.collection('messages');
      filesCol = db.collection('files'); countersCol = db.collection('counters');
      tgLinksCol = db.collection('tg_links'); botSessionsCol = db.collection('bot_sessions');
      foldersCol = db.collection('folders'); invitesCol = db.collection('invites');
      threadsCol = db.collection('threads'); threadPostsCol = db.collection('thread_posts');

      await ensureIndexes();
      logger.info(`MongoDB connected in ${Date.now() - t0}ms`);
      await migrate();
      return;
    } catch (err) {
      logger.error(`MongoDB attempt ${attempt} failed: ${err.message}`);
      if (attempt >= maxAttempts) {
        logger.error('MongoDB: giving up');
        process.exit(1);
      }
      await new Promise(r => setTimeout(r, 3000 * attempt));
    }
  }
}

// ═══════════ ИНДЕКСЫ (оптимизированные) ═══════════
async function ensureIndexes() {
  const t0 = Date.now();
  try {
    await Promise.all([
      usersCol.createIndex({ login: 1 }, { unique: true, sparse: true }),
      usersCol.createIndex({ tgChatId: 1 }, { sparse: true }),
      usersCol.createIndex({ 'achievements.id': 1 }),
      chatsCol.createIndex({ login: 1 }, { unique: true, sparse: true }),
      chatsCol.createIndex({ members: 1 }),
      chatsCol.createIndex({ type: 1, isChannel: 1 }),
      messagesCol.createIndex({ chatId: 1, timestamp: -1 }),
      messagesCol.createIndex({ sender: 1, deleted: 1 }),
      messagesCol.createIndex({ chatId: 1, readBy: 1 }),
      messagesCol.createIndex({ fileId: 1 }, { sparse: true }),
      messagesCol.createIndex({ clientId: 1 }, { sparse: true }),
      filesCol.createIndex({ uploader: 1 }),
      filesCol.createIndex({ purpose: 1 }),
      foldersCol.createIndex({ owner: 1 }),
      foldersCol.createIndex({ owner: 1, system: 1, filter: 1 }, { unique: true, partialFilterExpression: { system: true } }),
      tgLinksCol.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      botSessionsCol.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      invitesCol.createIndex({ code: 1 }, { unique: true, sparse: true }),
      invitesCol.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      threadsCol.createIndex({ createdAt: -1 }),
      threadPostsCol.createIndex({ threadId: 1, createdAt: 1 })
    ]);
    logger.info(`Indexes ensured in ${Date.now() - t0}ms`);
  } catch (e) {
    logger.error('ensureIndexes failed:', { err: e.message });
  }
}

// ═══════════ МИГРАЦИИ ═══════════
async function migrate() {
  try {
    const f440 = await countersCol.findOne({ _id: 'fixed_users_v440' });
    if (!f440) {
      await usersCol.updateMany({}, { $set: { archivedChats: [], searchHistory: [], mutedChats: {}, achievements: [] } });
      await countersCol.updateOne({ _id: 'fixed_users_v440' }, { $set: { value: 1 } }, { upsert: true });
    }
    const f442 = await countersCol.findOne({ _id: 'fixed_users_v442' });
    if (!f442) {
      await usersCol.updateMany({ theme: { $exists: false } }, { $set: { theme: 'sunset' } });
      await usersCol.updateMany({ theme: { $in: ['win7', 'legacy'] } }, { $set: { theme: 'sunset' } });
      await countersCol.updateOne({ _id: 'fixed_users_v442' }, { $set: { value: 1 } }, { upsert: true });
    }
    const m463 = await countersCol.findOne({ _id: 'migrated_v463' });
    if (!m463) {
      await usersCol.updateMany({ theme: { $in: ['win7', 'legacy'] } }, { $set: { theme: 'sunset' } });
      await countersCol.updateOne({ _id: 'migrated_v463' }, { $set: { value: 1, date: new Date().toISOString() } }, { upsert: true });
    }
    const m464 = await countersCol.findOne({ _id: 'migrated_v464' });
    if (!m464) {
      await countersCol.updateOne({ _id: 'migrated_v464' }, { $set: { value: 1, date: new Date().toISOString() } }, { upsert: true });
    }
    const m468 = await countersCol.findOne({ _id: 'migrated_v468' });
    if (!m468) {
      await countersCol.updateOne({ _id: 'migrated_v468' }, { $set: { value: 1, date: new Date().toISOString() } }, { upsert: true });
    }
    const m471 = await countersCol.findOne({ _id: 'migrated_v471' });
    if (!m471) {
      // v4.71: добавляем поля по умолчанию для старых юзеров
      await usersCol.updateMany({ status: { $exists: false } }, { $set: { status: '' } });
      await usersCol.updateMany({ bannerFileId: { $exists: false } }, { $set: { bannerFileId: null } });
      await usersCol.updateMany({ featuredChannelId: { $exists: false } }, { $set: { featuredChannelId: null } });
      await usersCol.updateMany({ nicknameColor: { $exists: false } }, { $set: { nicknameColor: '#ff3b30' } });
      await countersCol.updateOne({ _id: 'migrated_v471' }, { $set: { value: 1, date: new Date().toISOString() } }, { upsert: true });
      logger.info('Migration v4.71 completed');
    }
  } catch (e) { logger.error('Миграция:', { err: e.message }); }
}

// ═══════════ УТИЛИТЫ ═══════════
const generateToken = (login, version = 0) => jwt.sign({ login, v: version }, JWT_SECRET, { expiresIn: '30d' });
const verifyToken = t => { try { return jwt.verify(t, JWT_SECRET); } catch { return null; } };
const escRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isValidClientId = id => typeof id === 'string' && /^[\w-]{1,64}$/.test(id);
const validColor = v => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
const sanitizeStringArray = (arr, max = 500, len = 64) => Array.isArray(arr) ? arr.filter(x => typeof x === 'string' && x.length > 0 && x.length <= len).slice(0, max) : null;
const sanitizeEmoji = v => typeof v === 'string' ? Array.from(v).slice(0, 8).join('').replace(/[<>&"']/g, '') : '';
const validFrame = v => ALLOWED_FRAMES.includes(v) ? v : 'none';
const moscowHour = () => (new Date().getUTCHours() + 3) % 24;

function validateLogin(login) {
  if (typeof login !== 'string') return 'Логин обязателен';
  if (login.length < 3 || login.length > 32) return 'Логин: 3-32 символа';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(login)) return 'Логин: только латиница, цифры, _ и -';
  return null;
}

async function nextNum() {
  const r = await countersCol.findOneAndUpdate({ _id: 'file_number' }, { $inc: { value: 1 } }, { upsert: true, returnDocument: 'after', includeResultMetadata: false });
  if (r && typeof r.value === 'number') return r.value;
  if (r && r.value && typeof r.value.value === 'number') return r.value.value;
  return 1;
}

async function unlockAchievement(login, achId) {
  if (!ACHIEVEMENTS[achId]) return null;
  try {
    const entry = { id: achId, unlockedAt: new Date().toISOString() };
    const r = await usersCol.updateOne({ login, 'achievements.id': { $ne: achId } }, { $push: { achievements: entry } });
    if (r.modifiedCount === 0) return null;
    sendToUser(login, { type: 'achievementUnlocked', payload: { id: achId, meta: ACHIEVEMENTS[achId], unlockedAt: entry.unlockedAt } });
    return entry;
  } catch (e) { logger.warn('ach:', { err: e.message }); return null; }
}

async function recordLoginDay(login) {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const u = await usersCol.findOne({ login }, { projection: { loginDays: 1 } });
    const days = u?.loginDays || [];
    if (days.includes(today)) return;
    days.push(today);
    const cutoff = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const recent = days.filter(d => d >= cutoff).sort();
    await usersCol.updateOne({ login }, { $set: { loginDays: recent } });
    let streak = 0, maxStreak = 0, prev = null;
    for (const d of recent) {
      const cur = new Date(d);
      if (prev) { const diff = (cur - prev) / 86400000; streak = diff === 1 ? streak + 1 : 1; }
      else streak = 1;
      maxStreak = Math.max(maxStreak, streak);
      prev = cur;
    }
    if (maxStreak >= 7) await unlockAchievement(login, 'veteran');
    if (maxStreak >= 30) await unlockAchievement(login, 'marathoner');
  } catch {}
}

// ═══════════ ДОСТИЖЕНИЯ ═══════════
const ACHIEVEMENTS = {
  first_message:{icon:'🎯',name:'Первое слово',desc:'Отправить первое сообщение'},
  chatter_100:{icon:'💬',name:'Болтун',desc:'100 сообщений'},
  chatter_1000:{icon:'📢',name:'Оратор',desc:'1000 сообщений'},
  first_group:{icon:'👥',name:'Создатель',desc:'Создать первую группу'},
  first_channel:{icon:'📡',name:'Вещатель',desc:'Создать первый канал'},
  theme_master:{icon:'🎨',name:'Эстет',desc:'Настроить тему'},
  popular:{icon:'🔥',name:'Популярный',desc:'10 реакций на своих'},
  night_owl:{icon:'🦉',name:'Полуночник',desc:'3-5 ночи'},
  curator:{icon:'📎',name:'Куратор',desc:'5 файлов'},
  lang_master:{icon:'🌐',name:'Языковед',desc:'Создать язык'},
  cipher_master:{icon:'🔒',name:'Шифровальщик',desc:'Язык-шифр'},
  veteran:{icon:'⭐',name:'Ветеран',desc:'7 дней подряд'},
  editor:{icon:'✏️',name:'Редактор',desc:'10 правок'},
  forwarder:{icon:'↪️',name:'Курьер',desc:'20 пересылок'},
  group_master:{icon:'🎪',name:'Клан',desc:'5 групп'},
  reaction_giver:{icon:'👍',name:'Реакционер',desc:'50 реакций'},
  emoji_lover:{icon:'😊',name:'Стикерхолик',desc:'50 колобков'},
  early_bird:{icon:'🌅',name:'Ранняя пташка',desc:'6-7 утра'},
  marathoner:{icon:'🏃',name:'Марафонец',desc:'30 дней подряд'},
  channel_admin:{icon:'📝',name:'Редактор канала',desc:'Пост через бота'},
  thread_creator:{icon:'🧵',name:'Тредмейкер',desc:'Создать первую тему'},
  thread_reply:{icon:'💬',name:'Собеседник',desc:'Ответить в тредсе'}
};

// ═══════════ ПУБЛИЧНЫЕ ПРОЕКЦИИ ═══════════
function pubUser(doc) {
  if (!doc) return null;
  return {
    login: doc.login, nickname: doc.nickname || doc.login,
    accentColor: doc.accentColor || '#ff3b30',
    nicknameColor: doc.nicknameColor || '#ff3b30',
    nicknameEmoji: doc.nicknameEmoji || '',
    avatarFileId: doc.avatarFileId || null,
    avatarFrame: validFrame(doc.avatarFrame),
    loginChangeableAt: doc.loginChangeableAt || null,
    tgChatId: !!doc.tgChatId, theme: doc.theme || 'sunset',
    bannerFileId: doc.bannerFileId || null, status: doc.status || '', featuredChannelId: doc.featuredChannelId || null,
    pinnedChats: doc.pinnedChats || [], archivedChats: doc.archivedChats || [],
    mutedChats: doc.mutedChats || {}, searchHistory: doc.searchHistory || [],
    achievements: doc.achievements || [],
    createdAt: doc.createdAt, lastSeen: doc.lastSeen
  };
}
function pubUserShort(doc) {
  if (!doc) return null;
  return {
    login: doc.login, nickname: doc.nickname || doc.login,
    nicknameColor: doc.nicknameColor || '#ff3b30',
    nicknameEmoji: doc.nicknameEmoji || '',
    avatarFileId: doc.avatarFileId || null,
    avatarFrame: validFrame(doc.avatarFrame),
    bannerFileId: doc.bannerFileId || null, status: doc.status || '', featuredChannelId: doc.featuredChannelId || null,
    online: isOnline(doc.login)
  };
}
const pubFile = f => f ? { id: f._id, name: f.name, size: f.size, mime: f.mime, kind: f.kind, purpose: f.purpose, uploadedAt: f.uploadedAt } : null;
function pubMessage(doc, filesMap, avatarMap) {
  if (!doc) return null;
  let file = null;
  if (doc.fileId && filesMap && filesMap[doc.fileId]) file = pubFile(filesMap[doc.fileId]);
  const s = (avatarMap && avatarMap[doc.sender]) || null;
  return {
    id: doc._id, clientId: doc.clientId || null, chatId: doc.chatId,
    sender: doc.sender, senderName: doc.senderName,
    senderAvatarFileId: s ? s.avatarFileId : null,
    senderNicknameColor: s ? s.nicknameColor : null,
    senderAvatarFrame: s ? validFrame(s.avatarFrame) : 'none',
    senderEmoji: doc.senderEmoji || '',
    type: doc.type || 'text', text: doc.text, file,
    reactions: doc.reactions || [], deliveredTo: doc.deliveredTo || [], readBy: doc.readBy || [],
    timestamp: doc.timestamp, editedAt: doc.editedAt || null, replyTo: doc.replyTo || null,
    forwardFrom: doc.forwardFrom || null, fromBot: !!doc.fromBot,
    deleted: doc.deleted ? 1 : 0
  };
}
async function getFilesMap(ids) {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return {};
  const files = await filesCol.find({ _id: { $in: uniq } }).toArray();
  const map = {}; files.forEach(f => { map[f._id] = f; }); return map;
}
async function getAvatarMap(logins) {
  const uniq = [...new Set(logins.filter(Boolean))];
  if (!uniq.length) return {};
  const users = await usersCol.find({ login: { $in: uniq } }).toArray();
  const map = {};
  users.forEach(u => { map[u.login] = { avatarFileId: u.avatarFileId || null, nicknameColor: u.nicknameColor || null, avatarFrame: validFrame(u.avatarFrame) }; });
  return map;
}
async function pubMessagesList(msgs) {
  const [fMap, aMap] = await Promise.all([getFilesMap(msgs.map(m => m.fileId)), getAvatarMap(msgs.map(m => m.sender))]);
  return msgs.map(m => pubMessage(m, fMap, aMap));
}

async function maybeDeleteFiles(fileIds) {
  const uniqueIds = [...new Set(fileIds.filter(Boolean))];
  if (!uniqueIds.length) return;
  const stillUsed = await messagesCol.distinct('fileId', { fileId: { $in: uniqueIds }, deleted: { $ne: true } });
  const toDelete = uniqueIds.filter(id => !stillUsed.includes(id));
  if (toDelete.length) await filesCol.deleteMany({ _id: { $in: toDelete }, purpose: 'file' }).catch(() => {});
}

async function updateChatLastMessage(chatId) {
  try {
    const last = await messagesCol.findOne({ chatId, deleted: { $ne: true } }, { sort: { timestamp: -1 } });
    if (last) {
      await chatsCol.updateOne({ _id: chatId }, { $set: { lastMessage: {
        _id: last._id, sender: last.sender, senderName: last.senderName,
        senderEmoji: last.senderEmoji || '', type: last.type, text: last.text,
        fileId: last.fileId || null, timestamp: last.timestamp, reactions: last.reactions || []
      } } });
    } else {
      await chatsCol.updateOne({ _id: chatId }, { $unset: { lastMessage: '' } });
    }
  } catch (e) { logger.warn('updateLastMessage:', { err: e.message }); }
}

// ═══════════ EXPRESS APP ═══════════
const app = express();
const server = http.createServer(app);
app.set('trust proxy', 1);
app.use(express.json({ limit: '512kb' }));

// Security headers (вместо helmet — вручную, без зависимости)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

// Gzip сжатие (вручную через zlib)
app.use((req, res, next) => {
  const accept = req.headers['accept-encoding'] || '';
  if (!accept.includes('gzip') || req.url.startsWith('/api/file/')) return next();
  const gzip = createGzip();
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);
  let wroteHeader = false;
  res.write = (chunk, enc, cb) => {
    if (!wroteHeader) {
      wroteHeader = true;
      res.setHeader('Content-Encoding', 'gzip');
      res.removeHeader('Content-Length');
    }
    return gzip.write(chunk, enc, cb);
  };
  res.end = (chunk, enc, cb) => {
    if (!wroteHeader && chunk) {
      wroteHeader = true;
      res.setHeader('Content-Encoding', 'gzip');
      res.removeHeader('Content-Length');
    }
    if (chunk) gzip.write(chunk, enc);
    gzip.end(cb);
  };
  gzip.pipe({
    write: (chunk) => originalWrite(chunk),
    end: () => originalEnd()
  });
  next();
});

// Статика с кэшем
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, p) => {
    if (!p.endsWith('.html')) {
      res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
    } else {
      res.setHeader('Cache-Control', 'no-store, must-revalidate');
    }
  }
}));

// Handler wrapper с метриками и slow-query detection
const h = fn => (req, res, next) => {
  const t0 = Date.now();
  Promise.resolve(fn(req, res, next)).catch(e => {
    logger.error('Handler error:', { method: req.method, path: req.path, err: e.message });
    if (!res.headersSent) res.status(500).json({ error: 'Ошибка сервера' });
  }).finally(() => {
    const ms = Date.now() - t0;
    metrics.recordRequest(req.method, req.path, res.statusCode, ms);
    if (ms > SLOW_QUERY_MS) {
      logger.warn('Slow request:', { method: req.method, path: req.path, ms });
    }
  });
};

// Middleware для подсчёта DB-запросов (обёртка над коллекциями)
function trackDB(col, method) {
  const orig = col[method].bind(col);
  return function(...args) {
    const t0 = Date.now();
    metrics.dbQueries++;
    return Promise.resolve(orig(...args)).then(r => {
      const ms = Date.now() - t0;
      if (ms > SLOW_QUERY_MS) metrics.slowQueries++;
      return r;
    });
  };
}

// ═══════════ AUTH MIDDLEWARE ═══════════
async function authMw(req, res, next) {
  let auth = req.headers.authorization;
  if ((!auth || !auth.startsWith('Bearer ')) && req.query.token) auth = 'Bearer ' + req.query.token;
  if (!auth || !auth.startsWith('Bearer ')) return res.status(401).json({ error: 'Требуется авторизация' });
  const dec = verifyToken(auth.slice(7));
  if (!dec) return res.status(401).json({ error: 'Неверный токен' });
  try {
    const u = await usersCol.findOne({ login: dec.login }, { projection: { tokenVersion: 1 } });
    if (!u || (u.tokenVersion || 0) !== (dec.v || 0)) return res.status(401).json({ error: 'Токен устарел' });
    req.userLogin = dec.login;
    next();
  } catch { res.status(500).json({ error: 'Ошибка' }); }
}
async function requireChatMember(req, res, next) {
  try {
    const chat = await chatsCol.findOne({ _id: req.params.chatId });
    if (!chat) return res.status(404).json({ error: 'Чат не найден' });
    if (!chat.members.includes(req.userLogin)) return res.status(403).json({ error: 'Нет доступа' });
    req.chat = chat; next();
  } catch { res.status(500).json({ error: 'Ошибка сервера' }); }
}
function requireChatAdmin(req, res, next) {
  const isAdmin = (req.chat.admins || []).includes(req.userLogin) || req.chat.owner === req.userLogin;
  if (!isAdmin) return res.status(403).json({ error: 'Только админ' });
  next();
}

// ═══════════ KOLOBOK (с кэшем) ═══════════
const KOLOBOK_CACHE = new Map();
const KOLOBOK_TTL = 24 * 60 * 60 * 1000;
app.get('/api/kolobok/:name', h(async (req, res) => {
  const name = String(req.params.name || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 40);
  if (!name) return res.status(400).send('bad name');
  const now = Date.now();
  const cached = KOLOBOK_CACHE.get(name);
  if (cached && now - cached.at < KOLOBOK_TTL) {
    res.setHeader('Content-Type', cached.type);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(cached.buf);
  }
  const url = `https://kolobok.us/smiles/standart/${name}.gif`;
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://kolobok.us/' } });
  if (!r.ok) return res.status(404).send('not found');
  const buf = Buffer.from(await r.arrayBuffer());
  const type = r.headers.get('content-type') || 'image/gif';
  KOLOBOK_CACHE.set(name, { buf, type, at: now });
  if (KOLOBOK_CACHE.size > 300) KOLOBOK_CACHE.delete(KOLOBOK_CACHE.keys().next().value);
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(buf);
}));

// ═══════════ RATE LIMITS ═══════════
const loginAttempts = new Map(), wsRate = new Map(), tgLinkAttempts = new Map(), startAttempts = new Map();
const registerAttempts = new Map(), uploadAttempts = new Map(), exportAttempts = new Map(), batchFwdAttempts = new Map();
const meUpdateAttempts = new Map(); // НОВОЕ: rate limit на /api/me PUT

function rateLimited(map, key, max, windowMs) {
  const now = Date.now();
  const r = map.get(key) || { count: 0, first: now };
  if (now - r.first > windowMs) { r.count = 0; r.first = now; }
  r.count++;
  map.set(key, r);
  return r.count > max;
}
function checkRate(login) {
  const now = Date.now();
  const cur = wsRate.get(login);
  if (!cur || now - cur.first > 3000) { wsRate.set(login, { count: 1, first: now }); return true; }
  if (cur.count >= 20) return false;
  cur.count++; return true;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of loginAttempts) if (now - v.first > 3600000) loginAttempts.delete(k);
  for (const [k, v] of wsRate) if (now - v.first > 60000) wsRate.delete(k);
  for (const [k, v] of tgLinkAttempts) if (now - v.first > 3600000) tgLinkAttempts.delete(k);
  for (const [k, v] of startAttempts) if (now - v.first > 3600000) startAttempts.delete(k);
  for (const [k, v] of registerAttempts) if (now - v.first > 3600000) registerAttempts.delete(k);
  for (const [k, v] of uploadAttempts) if (now - v.first > 60000) uploadAttempts.delete(k);
  for (const [k, v] of exportAttempts) if (now - v.first > 60000) exportAttempts.delete(k);
  for (const [k, v] of batchFwdAttempts) if (now - v.first > 60000) batchFwdAttempts.delete(k);
  for (const [k, v] of meUpdateAttempts) if (now - v.first > 60000) meUpdateAttempts.delete(k);
}, 300000);

// ═══════════ HEALTH CHECK ═══════════
app.get('/health', (req, res) => {
  const dbOk = mongoClient.topology?.isConnected?.() ?? false;
  const status = dbOk ? 'ok' : 'degraded';
  const code = dbOk ? 200 : 503;
  res.status(code).json({
    status, version: VERSION, uptime: process.uptime(),
    db: dbOk ? 'connected' : 'disconnected',
    ws: clients ? clients.size : 0,
    memory: process.memoryUsage().heapUsed / 1024 / 1024
  });
});

// ═══════════ METRICS (Prometheus) ═══════════
app.get('/metrics', (req, res) => {
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  res.send(metrics.format());
});

// ═══════════ AUTH ROUTES ═══════════
app.post('/api/register', h(async (req, res) => {
  const ip = req.ip || 'unknown';
  if (rateLimited(registerAttempts, ip, 5, 3600000)) return res.status(429).json({ error: 'Слишком много регистраций. Попробуйте позже.' });
  const { login, nickname, password, confirmPassword } = req.body || {};
  const err = validateLogin(login);
  if (err) return res.status(400).json({ error: err });
  if (!nickname || nickname.length < 1 || nickname.length > 30) return res.status(400).json({ error: 'Ник: 1-30 символов' });
  if (!password || password.length < 6) return res.status(400).json({ error: 'Пароль: минимум 6' });
  if (confirmPassword !== undefined && password !== confirmPassword) return res.status(400).json({ error: 'Пароли не совпадают' });
  if (await usersCol.findOne({ login: { $regex: new RegExp('^' + escRe(login) + '$', 'i') } })) return res.status(400).json({ error: 'Логин занят' });
  if (await chatsCol.findOne({ login: { $regex: new RegExp('^' + escRe(login) + '$', 'i') } })) return res.status(400).json({ error: 'Логин занят' });
  const now = new Date().toISOString();
  await usersCol.insertOne({
    login, password: await bcrypt.hash(password, 10), nickname: nickname.trim(),
    accentColor: '#ff3b30', nicknameColor: '#ff3b30', nicknameEmoji: '',
    avatarFileId: null, bannerFileId: null, featuredChannelId: null, status: '',
    tgChatId: null, loginChangeableAt: null,
    mutedUntil: null, dailyDigest: true, theme: 'sunset',
    pinnedChats: [], archivedChats: [], mutedChats: {}, searchHistory: [],
    achievements: [], loginDays: [now.slice(0, 10)], avatarFrame: 'none',
    tokenVersion: 0, createdAt: now, lastSeen: now
  });
  res.status(201).json({ success: true, login, nickname: nickname.trim(), token: generateToken(login, 0) });
}));

app.post('/api/login', h(async (req, res) => {
  const ip = req.ip || 'unknown';
  if (rateLimited(loginAttempts, ip, 15, 900000)) return res.status(429).json({ error: 'Слишком много попыток' });
  const { login, password } = req.body || {};
  if (!login || !password) return res.status(400).json({ error: 'Заполните поля' });
  const user = await usersCol.findOne({ login: { $regex: new RegExp('^' + escRe(login) + '$', 'i') } });
  if (!user || !(await bcrypt.compare(password, user.password))) {
    return res.status(401).json({ error: 'Неверные учётные данные' });
  }
  await usersCol.updateOne({ login: user.login }, { $set: { lastSeen: new Date().toISOString() } });
  await recordLoginDay(user.login);
  // Инвалидируем кэш профиля
  cache.del('user:' + user.login);
  res.json({ success: true, login: user.login, nickname: user.nickname, token: generateToken(user.login, user.tokenVersion || 0) });
}));

app.get('/api/me', authMw, h(async (req, res) => {
  // Кэш на 30 секунд
  const cached = cache.get('user:' + req.userLogin);
  if (cached) return res.json(cached);
  const user = await usersCol.findOne({ login: req.userLogin });
  if (!user) return res.status(404).json({ error: 'Не найден' });
  const pub = pubUser(user);
  cache.set('user:' + req.userLogin, pub, 30000);
  res.json(pub);
}));

app.put('/api/me', authMw, h(async (req, res) => {
  // Rate limit на смену данных (10 раз в минуту)
  if (rateLimited(meUpdateAttempts, req.userLogin, 10, 60000)) return res.status(429).json({ error: 'Слишком часто. Подождите минуту.' });
  const b = req.body || {};
  const user = await usersCol.findOne({ login: req.userLogin });
  if (!user) return res.status(404).json({ error: 'Не найден' });
  const up = {};
  let newLogin = null, bumpToken = false;
  if (b.newLogin && b.newLogin !== user.login) {
    const err = validateLogin(b.newLogin);
    if (err) return res.status(400).json({ error: err });
    if (user.loginChangeableAt && Date.now() < new Date(user.loginChangeableAt).getTime()) return res.status(429).json({ error: 'Логин можно менять раз в день' });
    if (!b.password || !(await bcrypt.compare(b.password, user.password))) {
      return res.status(401).json({ error: 'Неверный пароль' });
    }
    if (await usersCol.findOne({ login: { $regex: new RegExp('^' + escRe(b.newLogin) + '$', 'i') } })) return res.status(400).json({ error: 'Логин занят' });
    if (await chatsCol.findOne({ login: { $regex: new RegExp('^' + escRe(b.newLogin) + '$', 'i') } })) return res.status(400).json({ error: 'Логин занят' });
    newLogin = b.newLogin; up.login = b.newLogin; up.loginChangeableAt = new Date(Date.now() + LOGIN_COOLDOWN).toISOString(); bumpToken = true;
  }
  if (b.nickname !== undefined) { if (!b.nickname || b.nickname.length > 30) return res.status(400).json({ error: 'Ник: 1-30' }); up.nickname = b.nickname.trim(); }
  if (b.newPassword) {
    if (!b.password || !(await bcrypt.compare(b.password, user.password))) return res.status(401).json({ error: 'Неверный пароль' });
    if (b.newPassword.length < 6) return res.status(400).json({ error: 'Пароль: минимум 6' });
    up.password = await bcrypt.hash(b.newPassword, 10); bumpToken = true;
  }
  if (b.accentColor !== undefined) { if (!validColor(b.accentColor)) return res.status(400).json({ error: 'Неверный цвет' }); up.accentColor = b.accentColor; }
  if (b.nicknameColor !== undefined) { if (!validColor(b.nicknameColor)) return res.status(400).json({ error: 'Неверный цвет' }); up.nicknameColor = b.nicknameColor; }
  if (b.nicknameEmoji !== undefined) up.nicknameEmoji = sanitizeEmoji(b.nicknameEmoji);
  if (b.avatarFrame !== undefined) { if (!ALLOWED_FRAMES.includes(b.avatarFrame)) return res.status(400).json({ error: 'Неверная рамка' }); up.avatarFrame = b.avatarFrame; }
  if (b.avatarFileId !== undefined) {
    if (b.avatarFileId === null) up.avatarFileId = null;
    else { const f = await filesCol.findOne({ _id: b.avatarFileId, uploader: req.userLogin, purpose: 'avatar' }); if (!f) return res.status(400).json({ error: 'Файл не найден' }); up.avatarFileId = b.avatarFileId; }
  }
  if (b.status !== undefined) {
    if (typeof b.status !== 'string' || b.status.length > 60) return res.status(400).json({ error: 'Статус: до 60 символов' });
    up.status = b.status.trim().slice(0, 60);
  }
  if (b.bannerFileId !== undefined) {
    if (b.bannerFileId === null) up.bannerFileId = null;
    else { const f = await filesCol.findOne({ _id: b.bannerFileId, uploader: req.userLogin, purpose: 'banner' }); if (!f) return res.status(400).json({ error: 'Баннер не найден' }); up.bannerFileId = b.bannerFileId; }
  }
  if (b.featuredChannelId !== undefined) {
    if (b.featuredChannelId === null || b.featuredChannelId === '') up.featuredChannelId = null;
    else {
      const ch = await chatsCol.findOne({ _id: b.featuredChannelId, isChannel: true });
      if (!ch || (ch.owner !== req.userLogin && !(ch.admins || []).includes(req.userLogin))) return res.status(400).json({ error: 'Это не ваш канал' });
      up.featuredChannelId = b.featuredChannelId;
    }
  }
  if (b.dailyDigest !== undefined) up.dailyDigest = !!b.dailyDigest;
  if (b.pinnedChats !== undefined) { const v = sanitizeStringArray(b.pinnedChats); if (v) up.pinnedChats = v; }
  if (b.archivedChats !== undefined) { const v = sanitizeStringArray(b.archivedChats); if (v) up.archivedChats = v; }
  if (b.theme !== undefined && ALLOWED_THEMES.includes(b.theme)) {
    up.theme = b.theme;
    if (!(user.achievements || []).some(a => a.id === 'theme_master')) unlockAchievement(req.userLogin, 'theme_master');
  }
  if (!Object.keys(up).length) return res.json({ success: true });
  const newVersion = bumpToken ? (user.tokenVersion || 0) + 1 : (user.tokenVersion || 0);
  if (bumpToken) up.tokenVersion = newVersion;
  await usersCol.updateOne({ login: req.userLogin }, { $set: up });
  cache.del('user:' + req.userLogin);
  if (newLogin) {
    const old = req.userLogin;
    await Promise.all([
      chatsCol.updateMany({ members: old }, { $set: { 'members.$[el]': newLogin } }, { arrayFilters: [{ el: old }] }),
      chatsCol.updateMany({ admins: old }, { $set: { 'admins.$[el]': newLogin } }, { arrayFilters: [{ el: old }] }),
      chatsCol.updateMany({ owner: old }, { $set: { owner: newLogin } }),
      chatsCol.updateMany({ 'lastMessage.sender': old }, { $set: { 'lastMessage.sender': newLogin } }),
      messagesCol.updateMany({ sender: old }, { $set: { sender: newLogin } }),
      messagesCol.updateMany({ readBy: old }, { $set: { 'readBy.$[el]': newLogin } }, { arrayFilters: [{ el: old }] }),
      messagesCol.updateMany({ deliveredTo: old }, { $set: { 'deliveredTo.$[el]': newLogin } }, { arrayFilters: [{ el: old }] }),
      messagesCol.updateMany({ 'reactions.logins': old }, { $set: { 'reactions.$[r].logins.$[l]': newLogin } }, { arrayFilters: [{ 'r.logins': old }, { 'l': old }] }),
      foldersCol.updateMany({ owner: old }, { $set: { owner: newLogin } }),
      tgLinksCol.updateMany({ login: old }, { $set: { login: newLogin } }),
      invitesCol.updateMany({ createdBy: old }, { $set: { createdBy: newLogin } }),
      filesCol.updateMany({ uploader: old }, { $set: { uploader: newLogin } }),
      threadsCol.updateMany({ author: old }, { $set: { author: newLogin } }),
      threadPostsCol.updateMany({ author: old }, { $set: { author: newLogin } }),
      botSessionsCol.deleteMany({ 'data.login': old })
    ]);
    const oldSet = clients.get(old);
    if (oldSet) { clients.delete(old); clients.set(newLogin, oldSet); for (const ws of oldSet) ws.login = newLogin; }
    const fresh = await usersCol.findOne({ login: newLogin });
    cache.del('user:' + newLogin);
    broadcast({ type: 'userUpdated', payload: pubUserShort(fresh) });
    return res.json({ success: true, newLogin, newToken: generateToken(newLogin, newVersion) });
  }
  const fresh = await usersCol.findOne({ login: req.userLogin });
  cache.set('user:' + req.userLogin, pubUser(fresh), 30000);
  broadcast({ type: 'userUpdated', payload: pubUserShort(fresh) });
  if (bumpToken) return res.json({ success: true, newToken: generateToken(req.userLogin, newVersion) });
  res.json({ success: true });
}));

app.delete('/api/me', authMw, h(async (req, res) => {
  const login = req.userLogin;
  const { password } = req.body || {};
  if (!password) return res.status(400).json({ error: 'Введите пароль для подтверждения' });
  const u = await usersCol.findOne({ login }, { projection: { password: 1 } });
  if (!u || !(await bcrypt.compare(password, u.password))) return res.status(401).json({ error: 'Неверный пароль' });
  const myChats = await chatsCol.find({ members: login }).toArray();
  for (const chat of myChats) {
    if (chat.type === 'group' && chat.owner === login) { await messagesCol.deleteMany({ chatId: chat._id }); await chatsCol.deleteOne({ _id: chat._id }); }
    else if (chat.type === 'group') { await chatsCol.updateOne({ _id: chat._id }, { $pull: { members: login, admins: login } }); }
    else { await messagesCol.deleteMany({ chatId: chat._id }); await chatsCol.deleteOne({ _id: chat._id }); }
  }
  await filesCol.deleteMany({ uploader: login }).catch(() => {});
  await foldersCol.deleteMany({ owner: login });
  await usersCol.deleteOne({ login });
  cache.del('user:' + login);
  res.json({ success: true });
}));

app.post('/api/me/achievements/reset', authMw, h(async (req, res) => {
  await usersCol.updateOne({ login: req.userLogin }, { $set: { achievements: [] } });
  cache.del('user:' + req.userLogin);
  res.json({ success: true });
}));

app.post('/api/me/achievement/:id', authMw, h(async (req, res) => {
  const allowed = ['lang_master', 'cipher_master'];
  if (!allowed.includes(req.params.id)) return res.status(400).json({ error: 'Недоступно' });
  await unlockAchievement(req.userLogin, req.params.id);
  res.json({ success: true });
}));

app.get('/api/users/:login', authMw, h(async (req, res) => {
  const login = String(req.params.login || '').trim();
  if (!login) return res.status(400).json({ error: 'Логин обязателен' });
  // Кэш на 15 секунд
  const cached = cache.get('userpub:' + login);
  if (cached) return res.json(cached);
  const user = await usersCol.findOne({ login: { $regex: new RegExp('^' + escRe(login) + '$', 'i') } });
  if (!user) return res.status(404).json({ error: 'Не найден' });
  const pub = { ...pubUserShort(user), online: isOnline(user.login), lastSeen: user.lastSeen || null, achievements: user.achievements || [] };
  cache.set('userpub:' + login, pub, 15000);
  res.json(pub);
}));

app.get('/api/search', authMw, h(async (req, res) => {
  const q = String(req.query.q || '').trim().replace(/^@/, '');
  if (!q) return res.json({ users: [], chats: [] });
  const regex = new RegExp(escRe(q), 'i');
  const [users, groups] = await Promise.all([
    usersCol.find({ login: { $ne: req.userLogin }, $or: [{ login: regex }, { nickname: regex }] }).limit(15).toArray(),
    chatsCol.find({ type: 'group', $or: [{ login: regex }, { name: regex }], isPrivate: { $ne: true } }).limit(15).toArray()
  ]);
  res.json({
    users: users.map(pubUserShort),
    chats: groups.map(g => ({ id: g._id, login: g.login, name: g.name, isChannel: !!g.isChannel, membersCount: g.members.length, isPrivate: !!g.isPrivate, isMember: g.members.includes(req.userLogin), avatarFileId: g.avatarFileId || null }))
  });
}));

app.get('/api/search-history', authMw, h(async (req, res) => {
  const u = await usersCol.findOne({ login: req.userLogin });
  res.json((u?.searchHistory || []).slice(0, 30));
}));
app.post('/api/search-history', authMw, h(async (req, res) => {
  const { query, type, login, name, chatId } = req.body || {};
  const item = { query: String(query || '').slice(0, 100), type: String(type || '').slice(0, 20), login: String(login || '').slice(0, 32), name: String(name || '').slice(0, 80), chatId: chatId || null, at: new Date().toISOString() };
  const u = await usersCol.findOne({ login: req.userLogin });
  let hist = (u?.searchHistory || []).filter(h => !(h.login === item.login && h.chatId === item.chatId && h.query === item.query));
  hist.unshift(item); hist = hist.slice(0, 30);
  await usersCol.updateOne({ login: req.userLogin }, { $set: { searchHistory: hist } });
  res.json({ success: true });
}));
app.delete('/api/search-history', authMw, h(async (req, res) => { await usersCol.updateOne({ login: req.userLogin }, { $set: { searchHistory: [] } }); res.json({ success: true }); }));
app.delete('/api/search-history/:index', authMw, h(async (req, res) => {
  const idx = parseInt(req.params.index);
  const u = await usersCol.findOne({ login: req.userLogin });
  const hist = [...(u?.searchHistory || [])];
  if (idx >= 0 && idx < hist.length) hist.splice(idx, 1);
  await usersCol.updateOne({ login: req.userLogin }, { $set: { searchHistory: hist } });
  res.json({ success: true });
}));

app.get('/api/stats', authMw, h(async (req, res) => {
  // Кэш на 10 секунд
  const cached = cache.get('stats');
  if (cached) return res.json(cached);
  const [accounts, chats, channels, messages] = await Promise.all([
    usersCol.countDocuments({}),
    chatsCol.countDocuments({ type: 'group', isChannel: { $ne: true } }),
    chatsCol.countDocuments({ isChannel: true }),
    messagesCol.countDocuments({ deleted: { $ne: true } })
  ]);
  const result = { accounts, chats, channels, messages, online: clients.size };
  cache.set('stats', result, 10000);
  res.json(result);
}));
app.get('/api/achievements', authMw, h(async (req, res) => {
  const u = await usersCol.findOne({ login: req.userLogin });
  const unlocked = u?.achievements || [];
  const all = Object.entries(ACHIEVEMENTS).map(([id, meta]) => {
    const found = unlocked.find(a => a.id === id);
    return { id, icon: meta.icon, name: meta.name, desc: meta.desc, unlocked: !!found, unlockedAt: found?.unlockedAt || null };
  });
  res.json({ all, unlocked: unlocked.length, total: all.length });
}));

// ═══════════ FOLDERS ═══════════
const DEFAULT_FOLDERS = [
  { name: 'Непрочитанные', icon: '🔴', system: true, filter: 'unread', open: true, order: 0 },
  { name: 'Онлайн', icon: '🟢', system: true, filter: 'online', open: true, order: 1 },
  { name: 'Все чаты', icon: '🌸', system: true, filter: 'all', open: false, order: 99 }
];
async function ensureDefaultFolders(login) {
  for (const f of DEFAULT_FOLDERS) {
    try { await foldersCol.updateOne({ owner: login, system: true, filter: f.filter }, { $setOnInsert: { _id: uuidv4(), owner: login, name: f.name, icon: f.icon, system: true, filter: f.filter, open: !!f.open, order: f.order || 50, chatIds: [], createdAt: new Date().toISOString() } }, { upsert: true }); }
    catch (e) { if (e.code !== 11000) logger.warn('ensureDefaultFolders:', { err: e.message }); }
  }
}
const pubFolder = f => f ? { id: f._id, name: f.name, icon: f.icon, system: !!f.system, filter: f.filter || null, open: !!f.open, order: f.order || 0, chatIds: f.chatIds || [] } : null;

app.get('/api/folders', authMw, h(async (req, res) => {
  await ensureDefaultFolders(req.userLogin);
  const list = await foldersCol.find({ owner: req.userLogin }).sort({ order: 1, createdAt: 1 }).toArray();
  res.json(list.map(pubFolder));
}));
app.post('/api/folders', authMw, h(async (req, res) => {
  const { name, icon } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'Введите название' });
  const maxOrder = await foldersCol.find({ owner: req.userLogin, system: { $ne: true } }).sort({ order: -1 }).limit(1).toArray();
  const doc = { _id: uuidv4(), owner: req.userLogin, name: name.trim().slice(0, 30), icon: (icon || 'folder').trim().slice(0, 20), system: false, filter: null, open: true, order: (maxOrder[0]?.order || 10) + 1, chatIds: [], createdAt: new Date().toISOString() };
  await foldersCol.insertOne(doc);
  res.status(201).json(pubFolder(doc));
}));
app.put('/api/folders/:id', authMw, h(async (req, res) => {
  const f = await foldersCol.findOne({ _id: req.params.id, owner: req.userLogin });
  if (!f) return res.status(404).json({ error: 'Папка не найдена' });
  const up = {}; const b = req.body || {};
  if (b.name !== undefined) up.name = String(b.name).trim().slice(0, 30);
  if (b.icon !== undefined) up.icon = String(b.icon).trim().slice(0, 20);
  if (b.open !== undefined) up.open = !!b.open;
  if (b.order !== undefined) up.order = parseInt(b.order) || 0;
  if (Object.keys(up).length) await foldersCol.updateOne({ _id: f._id }, { $set: up });
  res.json(pubFolder(await foldersCol.findOne({ _id: f._id })));
}));
app.delete('/api/folders/:id', authMw, h(async (req, res) => {
  const f = await foldersCol.findOne({ _id: req.params.id, owner: req.userLogin });
  if (!f) return res.status(404).json({ error: 'Не найдена' });
  if (f.system) return res.status(400).json({ error: 'Системную нельзя' });
  await foldersCol.deleteOne({ _id: f._id });
  res.json({ success: true });
}));
app.post('/api/folders/:id/chats', authMw, h(async (req, res) => {
  const { chatId } = req.body || {};
  if (!chatId) return res.status(400).json({ error: 'chatId обязателен' });
  const f = await foldersCol.findOne({ _id: req.params.id, owner: req.userLogin });
  if (!f) return res.status(404).json({ error: 'Папка не найдена' });
  if (f.system) return res.status(400).json({ error: 'В системную нельзя' });
  await foldersCol.updateOne({ _id: f._id }, { $addToSet: { chatIds: chatId } });
  res.json({ success: true });
}));
app.delete('/api/folders/:id/chats/:chatId', authMw, h(async (req, res) => {
  const f = await foldersCol.findOne({ _id: req.params.id, owner: req.userLogin });
  if (!f) return res.status(404).json({ error: 'Папка не найдена' });
  await foldersCol.updateOne({ _id: f._id }, { $pull: { chatIds: req.params.chatId } });
  res.json({ success: true });
}));

// ВСТАВЛЯЙ СЕРВЕР ЧАСТЬ 2 СЮДА!!!
// ═══════════ CHATS ═══════════
app.post('/api/chats/:chatId/archive', authMw, h(async (req, res) => {
  const { archived } = req.body || {};
  if (archived) await usersCol.updateOne({ login: req.userLogin }, { $addToSet: { archivedChats: req.params.chatId } });
  else await usersCol.updateOne({ login: req.userLogin }, { $pull: { archivedChats: req.params.chatId } });
  res.json({ success: true, archived: !!archived });
}));

app.get('/api/chats', authMw, h(async (req, res) => {
  // Кэш на 15 секунд
  const cached = cache.get('chats:' + req.userLogin);
  if (cached) return res.json(cached);
  const me = await usersCol.findOne({ login: req.userLogin });
  if (!me) return res.status(404).json({ error: 'Не найден' });
  const myChats = await chatsCol.find({ members: req.userLogin }).toArray();
  const archived = me.archivedChats || [];
  const pinned = me.pinnedChats || [];
  const mutedChats = me.mutedChats || {};
  const chatIds = myChats.map(c => c._id);
  const unreadCounts = await messagesCol.aggregate([
    { $match: { chatId: { $in: chatIds }, sender: { $ne: req.userLogin }, deleted: { $ne: true }, readBy: { $ne: req.userLogin } } },
    { $group: { _id: '$chatId', count: { $sum: 1 } } }
  ]).toArray();
  const unreadByChat = {};
  unreadCounts.forEach(x => { unreadByChat[x._id] = x.count; });
  const lastMsgFileIds = myChats.map(c => c.lastMessage?.fileId).filter(Boolean);
  const lastMsgSenders = myChats.map(c => c.lastMessage?.sender).filter(Boolean);
  const dialogOtherLogins = myChats.filter(c => c.type !== 'group').map(c => c.members.find(u => u !== req.userLogin)).filter(Boolean);
  const [filesMap, avatarMap, dialogUsers] = await Promise.all([
    getFilesMap(lastMsgFileIds),
    getAvatarMap([...lastMsgSenders, ...dialogOtherLogins]),
    usersCol.find({ login: { $in: dialogOtherLogins } }).toArray()
  ]);
  const userByLogin = {};
  dialogUsers.forEach(u => { userByLogin[u.login] = u; });
  const now = Date.now();
  const result = myChats.map(chat => {
    const isGroup = chat.type === 'group';
    let title = chat.name, otherLogin = null, otherUser = null;
    if (!isGroup) {
      otherLogin = chat.members.find(u => u !== req.userLogin);
      otherUser = otherLogin ? userByLogin[otherLogin] : null;
      title = otherUser?.nickname || otherUser?.login || '???';
    }
    let pubLast = null;
    if (chat.lastMessage) {
      pubLast = pubMessage({
        _id: chat.lastMessage._id, chatId: chat._id,
        sender: chat.lastMessage.sender, senderName: chat.lastMessage.senderName,
        senderEmoji: chat.lastMessage.senderEmoji || '',
        type: chat.lastMessage.type, text: chat.lastMessage.text,
        fileId: chat.lastMessage.fileId, timestamp: chat.lastMessage.timestamp,
        reactions: chat.lastMessage.reactions || [], deleted: false
      }, filesMap, avatarMap);
    }
    const muteUntil = mutedChats[chat._id] || null;
    const isMuted = muteUntil && new Date(muteUntil).getTime() > now;
    return {
      id: chat._id, type: chat.type || 'dialog', isGroup, isChannel: !!chat.isChannel, isPrivate: !!chat.isPrivate,
      isAdmin: (chat.admins || []).includes(req.userLogin) || chat.owner === req.userLogin,
      name: title, login: chat.login || null, avatarFileId: chat.avatarFileId || null, membersCount: chat.members.length,
      otherLogin, otherUser: otherUser ? pubUserShort(otherUser) : null,
      lastMessage: pubLast,
      unreadCount: unreadByChat[chat._id] || 0, pinned: pinned.includes(chat._id), archived: archived.includes(chat._id),
      isMuted: !!isMuted, mutedUntil: isMuted ? muteUntil : null,
      updatedAt: chat.updatedAt || (chat.lastMessage?.timestamp) || chat._id
    };
  });
  result.sort((a, b) => { if (a.pinned !== b.pinned) return a.pinned ? -1 : 1; return new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0); });
  cache.set('chats:' + req.userLogin, result, 15000);
  res.json(result);
}));

app.post('/api/chats/:chatId/pin', authMw, h(async (req, res) => {
  const chatId = req.params.chatId;
  const chat = await chatsCol.findOne({ _id: chatId, members: req.userLogin });
  if (!chat) return res.status(404).json({ error: 'Не найдено' });
  const me = await usersCol.findOne({ login: req.userLogin });
  const pinned = me.pinnedChats || [];
  const isPinned = pinned.includes(chatId);
  if (isPinned) await usersCol.updateOne({ login: req.userLogin }, { $pull: { pinnedChats: chatId } });
  else { if (pinned.length >= 5) return res.status(400).json({ error: 'Максимум 5' }); await usersCol.updateOne({ login: req.userLogin }, { $addToSet: { pinnedChats: chatId } }); }
  cache.del('chats:' + req.userLogin);
  res.json({ success: true, pinned: !isPinned });
}));

app.post('/api/chats/:chatId/mute', authMw, h(async (req, res) => {
  const chatId = req.params.chatId;
  const chat = await chatsCol.findOne({ _id: chatId, members: req.userLogin });
  if (!chat) return res.status(404).json({ error: 'Не найдено' });
  const hours = parseInt(req.body?.hours) || 0;
  if (hours <= 0) { await usersCol.updateOne({ login: req.userLogin }, { $unset: { [`mutedChats.${chatId}`]: '' } }); cache.del('chats:' + req.userLogin); return res.json({ success: true, muted: false }); }
  if (hours > 8760) return res.status(400).json({ error: 'Слишком долго' });
  const until = new Date(Date.now() + hours * 3600000).toISOString();
  await usersCol.updateOne({ login: req.userLogin }, { $set: { [`mutedChats.${chatId}`]: until } });
  cache.del('chats:' + req.userLogin);
  res.json({ success: true, muted: true, until });
}));

app.post('/api/chats', authMw, h(async (req, res) => {
  const { login } = req.body || {};
  if (!login) return res.status(400).json({ error: 'Неверный логин' });
  if (login.toLowerCase() === req.userLogin.toLowerCase()) return res.status(400).json({ error: 'Нельзя добавить себя' });
  const other = await usersCol.findOne({ login: { $regex: new RegExp('^' + escRe(login) + '$', 'i') } });
  if (!other) return res.status(404).json({ error: 'Не найден' });
  const ex = await chatsCol.findOne({ type: 'dialog', members: { $all: [req.userLogin, other.login], $size: 2 } });
  if (ex) return res.json({ success: true, chatId: ex._id, existing: true });
  const id = uuidv4();
  const now = new Date().toISOString();
  await chatsCol.insertOne({ _id: id, type: 'dialog', members: [req.userLogin, other.login], admins: [], owner: null, createdAt: now, updatedAt: now });
  sendToUser(other.login, { type: 'chatCreated', payload: { chatId: id } });
  cache.del('chats:' + req.userLogin);
  cache.del('chats:' + other.login);
  res.status(201).json({ success: true, chatId: id });
}));

app.post('/api/groups', authMw, h(async (req, res) => {
  const { name, login, members, isPrivate, isChannel } = req.body || {};
  if (!name || name.trim().length < 1 || name.trim().length > 60) return res.status(400).json({ error: 'Название: 1-60' });
  const err = validateLogin(login);
  if (err) return res.status(400).json({ error: err });
  if (await chatsCol.findOne({ login: { $regex: new RegExp('^' + escRe(login) + '$', 'i') } })) return res.status(400).json({ error: 'Логин занят' });
  if (await usersCol.findOne({ login: { $regex: new RegExp('^' + escRe(login) + '$', 'i') } })) return res.status(400).json({ error: 'Логин занят' });
  const arr = Array.isArray(members) ? members : [];
  const uniq = [...new Set(arr.filter(u => typeof u === 'string' && u))];
  for (const u of uniq) if (!(await usersCol.findOne({ login: { $regex: new RegExp('^' + escRe(u) + '$', 'i') } }))) return res.status(404).json({ error: `Пользователь ${u} не найден` });
  const id = uuidv4();
  const allMembers = [...new Set([req.userLogin, ...uniq])];
  const now = new Date().toISOString();
  await chatsCol.insertOne({ _id: id, type: 'group', isChannel: !!isChannel, name: name.trim(), login, members: allMembers, admins: [req.userLogin], owner: req.userLogin, isPrivate: !!isPrivate, createdAt: now, updatedAt: now });
  if (isChannel) unlockAchievement(req.userLogin, 'first_channel');
  else unlockAchievement(req.userLogin, 'first_group');
  try { const cnt = await chatsCol.countDocuments({ type: 'group', isChannel: { $ne: true }, members: req.userLogin }); if (cnt >= 5) unlockAchievement(req.userLogin, 'group_master'); } catch {}
  const payload = { type: 'chatCreated', payload: { chatId: id } };
  allMembers.forEach(u => sendToUser(u, payload));
  cache.del('chats:' + req.userLogin);
  res.status(201).json({ success: true, chatId: id, login });
}));

app.get('/api/channel-card/:chatId', authMw, h(async (req, res) => {
  const ch = await chatsCol.findOne({ _id: req.params.chatId, isChannel: true });
  if (!ch) return res.status(404).json({ error: 'Канал не найден' });
  res.json({ id: ch._id, name: ch.name, login: ch.login || null, avatarFileId: ch.avatarFileId || null, membersCount: ch.members.length, isPrivate: !!ch.isPrivate, isMember: ch.members.includes(req.userLogin) });
}));

app.get('/api/chats/find/:login', authMw, h(async (req, res) => {
  const login = String(req.params.login || '').trim();
  const chat = await chatsCol.findOne({ type: 'group', login: { $regex: new RegExp('^' + escRe(login) + '$', 'i') } });
  if (!chat) return res.status(404).json({ error: 'Не найдено' });
  if (chat.isPrivate && !chat.members.includes(req.userLogin)) return res.status(403).json({ error: 'Приватный' });
  res.json({ id: chat._id, login: chat.login, name: chat.name, isChannel: !!chat.isChannel, membersCount: chat.members.length, isPrivate: !!chat.isPrivate, isMember: chat.members.includes(req.userLogin), avatarFileId: chat.avatarFileId || null });
}));

app.post('/api/chats/:chatId/join', authMw, h(async (req, res) => {
  const chat = await chatsCol.findOne({ _id: req.params.chatId });
  if (!chat) return res.status(404).json({ error: 'Не найдено' });
  if (chat.type !== 'group') return res.status(400).json({ error: 'Только для групп' });
  if (chat.members.includes(req.userLogin)) return res.json({ success: true });
  if (chat.isPrivate) return res.status(403).json({ error: 'Приватный' });
  await chatsCol.updateOne({ _id: chat._id }, { $push: { members: req.userLogin }, $set: { updatedAt: new Date().toISOString() } });
  const out = { type: 'memberAdded', payload: { chatId: chat._id, login: req.userLogin } };
  [...chat.members, req.userLogin].forEach(u => sendToUser(u, out));
  try { const cnt = await chatsCol.countDocuments({ type: 'group', isChannel: { $ne: true }, members: req.userLogin }); if (cnt >= 5) unlockAchievement(req.userLogin, 'group_master'); } catch {}
  cache.del('chats:' + req.userLogin);
  res.json({ success: true });
}));

app.post('/api/chats/:chatId/leave', authMw, h(async (req, res) => {
  const chat = await chatsCol.findOne({ _id: req.params.chatId });
  if (!chat) return res.status(404).json({ error: 'Не найдено' });
  if (chat.type !== 'group') return res.status(400).json({ error: 'Только для групп' });
  if (chat.owner === req.userLogin) return res.status(400).json({ error: 'Владелец не может выйти' });
  await chatsCol.updateOne({ _id: chat._id }, { $pull: { members: req.userLogin, admins: req.userLogin }, $set: { updatedAt: new Date().toISOString() } });
  const out = { type: 'memberRemoved', payload: { chatId: chat._id, login: req.userLogin } };
  chat.members.forEach(u => sendToUser(u, out));
  cache.del('chats:' + req.userLogin);
  res.json({ success: true });
}));

app.delete('/api/chats/:chatId', authMw, h(async (req, res) => {
  const chat = await chatsCol.findOne({ _id: req.params.chatId });
  if (!chat) return res.status(404).json({ error: 'Не найдено' });
  if (!chat.members.includes(req.userLogin)) return res.status(403).json({ error: 'Нет доступа' });
  if (chat.type === 'group' && chat.owner !== req.userLogin) return res.status(403).json({ error: 'Только владелец' });
  const msgs = await messagesCol.find({ chatId: chat._id }, { projection: { fileId: 1 } }).toArray();
  await messagesCol.deleteMany({ chatId: chat._id });
  await maybeDeleteFiles(msgs.map(m => m.fileId));
  await chatsCol.deleteOne({ _id: chat._id });
  await invitesCol.deleteMany({ chatId: chat._id });
  await foldersCol.updateMany({ owner: req.userLogin }, { $pull: { chatIds: chat._id } });
  const out = { type: 'chatDeleted', payload: { chatId: chat._id } };
  chat.members.forEach(u => sendToUser(u, out));
  chat.members.forEach(u => cache.del('chats:' + u));
  res.json({ success: true });
}));

app.delete('/api/chats/:chatId/messages', authMw, requireChatMember, h(async (req, res) => {
  const isAdmin = (req.chat.admins || []).includes(req.userLogin) || req.chat.owner === req.userLogin;
  if (req.chat.type !== 'dialog' && !isAdmin) return res.status(403).json({ error: 'Только админ' });
  const msgs = await messagesCol.find({ chatId: req.chat._id }, { projection: { fileId: 1 } }).toArray();
  await messagesCol.deleteMany({ chatId: req.chat._id });
  await maybeDeleteFiles(msgs.map(m => m.fileId));
  await chatsCol.updateOne({ _id: req.chat._id }, { $set: { updatedAt: new Date().toISOString() }, $unset: { lastMessage: '' } });
  const out = { type: 'chatCleared', payload: { chatId: req.chat._id } };
  req.chat.members.forEach(u => sendToUser(u, out));
  req.chat.members.forEach(u => cache.del('chats:' + u));
  res.json({ success: true });
}));

app.get('/api/chats/:chatId/search', authMw, requireChatMember, h(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q || q.length < 2) return res.json([]);
  const regex = new RegExp(escRe(q), 'i');
  const msgs = await messagesCol.find({ chatId: req.chat._id, deleted: { $ne: true }, text: regex }).sort({ timestamp: -1 }).limit(100).toArray();
  res.json(await pubMessagesList(msgs));
}));

app.get('/api/chats/:chatId/info', authMw, requireChatMember, h(async (req, res) => {
  const chat = req.chat;
  const [members, msgCount, fileCount] = await Promise.all([
    Promise.all(chat.members.map(async l => { const u = await usersCol.findOne({ login: l }); return u ? { ...pubUserShort(u), isAdmin: (chat.admins || []).includes(l), isOwner: chat.owner === l, online: isOnline(l) } : null; })),
    messagesCol.countDocuments({ chatId: chat._id, deleted: { $ne: true } }),
    messagesCol.countDocuments({ chatId: chat._id, deleted: { $ne: true }, fileId: { $ne: null } })
  ]);
  res.json({
    id: chat._id, type: chat.type || 'dialog', isChannel: !!chat.isChannel,
    members: chat.members, admins: chat.admins || [], owner: chat.owner || null,
    name: chat.name || null, login: chat.login || null, avatarFileId: chat.avatarFileId || null,
    isPrivate: !!chat.isPrivate, createdAt: chat.createdAt || null, updatedAt: chat.updatedAt || null,
    messagesCount: msgCount, filesCount: fileCount, membersInfo: members.filter(Boolean),
    isAdmin: (chat.admins || []).includes(req.userLogin) || chat.owner === req.userLogin,
    isOwner: chat.owner === req.userLogin
  });
}));

app.get('/api/chats/:chatId/export', authMw, requireChatMember, h(async (req, res) => {
  if (rateLimited(exportAttempts, req.userLogin, 5, 60000)) return res.status(429).json({ error: 'Слишком часто. Подождите минуту.' });
  const chat = req.chat;
  const msgs = await messagesCol.find({ chatId: chat._id, deleted: { $ne: true } }).sort({ timestamp: 1 }).toArray();
  const users = await usersCol.find({ login: { $in: [...new Set(msgs.map(m => m.sender))] } }).toArray();
  const uMap = {}; users.forEach(u => { uMap[u.login] = u.nickname || u.login; });
  const filesMap = await getFilesMap(msgs.map(m => m.fileId));
  const chatName = chat.type === 'group' ? chat.name : 'Диалог';
  const other = chat.type === 'dialog' ? chat.members.find(m => m !== req.userLogin) : null;
  let out = '\uFEFF═══════════════════════════════════════\n КРИСТА.NET · Экспорт чата\n═══════════════════════════════════════\n';
  out += `Чат:    ${chatName}${chat.login ? ' (@' + chat.login + ')' : ''}\n`;
  if (other) out += `С кем:  @${other}\n`;
  out += `Всего:  ${msgs.length} сообщений\nВыгружено: ${new Date().toLocaleString('ru-RU')}\n═══════════════════════════════════════\n\n`;
  let lastDate = '';
  for (const m of msgs) {
    const d = new Date(m.timestamp);
    const dateStr = d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'long', year: 'numeric' });
    if (dateStr !== lastDate) { out += `\n───── ${dateStr} ─────\n`; lastDate = dateStr; }
    const time = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    let body = '';
    if (m.type === 'file' && m.fileId) body = `[ФАЙЛ] ${filesMap[m.fileId]?.name || 'файл'}`;
    else body = m.text || '';
    if (m.forwardFrom) body = `[Переслано от ${m.forwardFrom.name}]\n${body}`;
    if (m.editedAt) body += '  (изменено)';
    out += `[${time}] ${uMap[m.sender] || m.sender} (@${m.sender}):\n${body}\n\n`;
  }
  out += '\n═══════════════════════════════════════\n Конец экспорта · Криста.Net\n═══════════════════════════════════════\n';
  const filename = `krista-${chatName.replace(/[^\wа-яА-ЯёЁ-]/g, '_').slice(0, 40)}-${new Date().toISOString().slice(0, 10)}.txt`;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.send(out);
}));

app.post('/api/chats/:chatId/invite', authMw, requireChatMember, requireChatAdmin, h(async (req, res) => {
  const code = crypto.randomBytes(12).toString('hex');
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS).toISOString();
  await invitesCol.insertOne({ _id: uuidv4(), code, chatId: req.chat._id, createdBy: req.userLogin, createdAt: new Date().toISOString(), expiresAt, uses: 0 });
  res.json({ success: true, code, link: `${BASE_URL}/?invite=${code}`, expiresAt });
}));

app.get('/api/invite/:code', authMw, h(async (req, res) => {
  const inv = await invitesCol.findOne({ code: req.params.code });
  if (!inv) return res.status(404).json({ error: 'Инвайт не найден' });
  if (new Date(inv.expiresAt).getTime() < Date.now()) return res.status(410).json({ error: 'Истёк' });
  const chat = await chatsCol.findOne({ _id: inv.chatId });
  if (!chat) return res.status(404).json({ error: 'Чат не найден' });
  if (!chat.members.includes(req.userLogin)) {
    await chatsCol.updateOne({ _id: chat._id }, { $push: { members: req.userLogin }, $set: { updatedAt: new Date().toISOString() } });
    await invitesCol.updateOne({ _id: inv._id }, { $inc: { uses: 1 } });
    const out = { type: 'memberAdded', payload: { chatId: chat._id, login: req.userLogin } };
    [...chat.members, req.userLogin].forEach(u => sendToUser(u, out));
    try { const cnt = await chatsCol.countDocuments({ type: 'group', isChannel: { $ne: true }, members: req.userLogin }); if (cnt >= 5) unlockAchievement(req.userLogin, 'group_master'); } catch {}
    cache.del('chats:' + req.userLogin);
  }
  res.json({ success: true, chatId: chat._id, name: chat.name });
}));

app.put('/api/chats/:chatId/name', authMw, requireChatMember, requireChatAdmin, h(async (req, res) => {
  const { name } = req.body || {};
  if (!name || name.trim().length < 1 || name.trim().length > 60) return res.status(400).json({ error: 'Название: 1-60' });
  await chatsCol.updateOne({ _id: req.chat._id }, { $set: { name: name.trim(), updatedAt: new Date().toISOString() } });
  const out = { type: 'chatRenamed', payload: { chatId: req.chat._id, name: name.trim() } };
  req.chat.members.forEach(u => sendToUser(u, out));
  req.chat.members.forEach(u => cache.del('chats:' + u));
  res.json({ success: true });
}));

app.put('/api/chats/:chatId/login', authMw, requireChatMember, requireChatAdmin, h(async (req, res) => {
  const { login } = req.body || {};
  const err = validateLogin(login);
  if (err) return res.status(400).json({ error: err });
  if (await chatsCol.findOne({ _id: { $ne: req.chat._id }, login: { $regex: new RegExp('^' + escRe(login) + '$', 'i') } })) return res.status(400).json({ error: 'Занят' });
  if (await usersCol.findOne({ login: { $regex: new RegExp('^' + escRe(login) + '$', 'i') } })) return res.status(400).json({ error: 'Занят' });
  await chatsCol.updateOne({ _id: req.chat._id }, { $set: { login, updatedAt: new Date().toISOString() } });
  res.json({ success: true, login });
}));

app.put('/api/chats/:chatId/flags', authMw, requireChatMember, h(async (req, res) => {
  if (req.chat.owner !== req.userLogin) return res.status(403).json({ error: 'Только владелец' });
  const { isPrivate } = req.body || {};
  const up = { updatedAt: new Date().toISOString() };
  if (isPrivate !== undefined) up.isPrivate = !!isPrivate;
  await chatsCol.updateOne({ _id: req.chat._id }, { $set: up });
  res.json({ success: true });
}));

app.delete('/api/chats/:chatId/avatar', authMw, requireChatMember, requireChatAdmin, h(async (req, res) => {
  if (req.chat.avatarFileId) await filesCol.deleteOne({ _id: req.chat.avatarFileId, purpose: 'group_avatar' }).catch(() => {});
  await chatsCol.updateOne({ _id: req.chat._id }, { $set: { avatarFileId: null, updatedAt: new Date().toISOString() } });
  const out = { type: 'chatAvatarChanged', payload: { chatId: req.chat._id, avatarFileId: null } };
  req.chat.members.forEach(u => sendToUser(u, out));
  res.json({ success: true });
}));

app.delete('/api/chats/:chatId/members/:login', authMw, requireChatMember, requireChatAdmin, h(async (req, res) => {
  const target = req.params.login;
  if (target === req.chat.owner) return res.status(400).json({ error: 'Владельца нельзя' });
  await chatsCol.updateOne({ _id: req.chat._id }, { $pull: { members: target, admins: target }, $set: { updatedAt: new Date().toISOString() } });
  const out = { type: 'memberRemoved', payload: { chatId: req.chat._id, login: target } };
  req.chat.members.forEach(u => sendToUser(u, out));
  res.json({ success: true });
}));

app.post('/api/chats/:chatId/members', authMw, requireChatMember, requireChatAdmin, h(async (req, res) => {
  const { login } = req.body || {};
  if (!login) return res.status(400).json({ error: 'Неверный логин' });
  if (req.chat.members.includes(login)) return res.status(400).json({ error: 'Уже участник' });
  const user = await usersCol.findOne({ login: { $regex: new RegExp('^' + escRe(login) + '$', 'i') } });
  if (!user) return res.status(404).json({ error: 'Не найден' });
  await chatsCol.updateOne({ _id: req.chat._id }, { $push: { members: user.login }, $set: { updatedAt: new Date().toISOString() } });
  const out = { type: 'memberAdded', payload: { chatId: req.chat._id, login: user.login, nickname: user.nickname } };
  [...req.chat.members, user.login].forEach(u => sendToUser(u, out));
  cache.del('chats:' + user.login);
  res.json({ success: true });
}));

app.put('/api/chats/:chatId/members/:login/admin', authMw, requireChatMember, requireChatAdmin, h(async (req, res) => {
  const target = req.params.login;
  if (target === req.chat.owner) return res.status(400).json({ error: 'Владельца нельзя снять' });
  const isAdmin = (req.chat.admins || []).includes(target);
  if (isAdmin) await chatsCol.updateOne({ _id: req.chat._id }, { $pull: { admins: target } });
  else await chatsCol.updateOne({ _id: req.chat._id }, { $addToSet: { admins: target } });
  const out = { type: 'adminChanged', payload: { chatId: req.chat._id, login: target, isAdmin: !isAdmin } };
  req.chat.members.forEach(u => sendToUser(u, out));
  res.json({ success: true, isAdmin: !isAdmin });
}));

// ═══════════ MESSAGES (с пагинацией) ═══════════
app.get('/api/chats/:chatId/messages', authMw, requireChatMember, h(async (req, res) => {
  // ПАГИНАЦИЯ: ?before=<id>&limit=<n>
  const limit = Math.min(parseInt(req.query.limit) || 100, 100);
  const before = req.query.before;
  const query = { chatId: req.chat._id, deleted: { $ne: true } };
  if (before) {
    const beforeMsg = await messagesCol.findOne({ _id: before });
    if (beforeMsg) query.timestamp = { $lt: beforeMsg.timestamp };
  }
  const msgs = await messagesCol.find(query).sort({ timestamp: -1 }).limit(limit).toArray();
  msgs.reverse();
  await usersCol.updateOne({ login: req.userLogin }, { $set: { lastSeen: new Date().toISOString() } });
  await markReadForUser(req.chat._id, req.userLogin, msgs);
  res.json(await pubMessagesList(msgs));
}));

async function markReadForUser(chatId, login, msgs) {
  try {
    const toUpdate = msgs.filter(m => m.sender !== login && !(m.readBy || []).includes(login));
    if (!toUpdate.length) return;
    const ids = toUpdate.map(m => m._id);
    await messagesCol.updateMany({ _id: { $in: ids } }, { $addToSet: { readBy: login, deliveredTo: login } });
    const bySender = {};
    toUpdate.forEach(m => { bySender[m.sender] = bySender[m.sender] || []; bySender[m.sender].push(m._id); });
    for (const sender in bySender) sendToUser(sender, { type: 'messagesRead', payload: { chatId, byLogin: login, messageIds: bySender[sender] } });
  } catch (e) { logger.warn('markRead:', { err: e.message }); }
}

app.post('/api/messages/batch-delete', authMw, h(async (req, res) => {
  const { messageIds } = req.body || {};
  if (!Array.isArray(messageIds) || !messageIds.length) return res.status(400).json({ error: 'Нужен массив' });
  if (messageIds.length > 100) return res.status(400).json({ error: 'Максимум 100' });
  const msgs = await messagesCol.find({ _id: { $in: messageIds } }).toArray();
  if (!msgs.length) return res.status(404).json({ error: 'Не найдены' });
  const chatIds = [...new Set(msgs.map(m => m.chatId))];
  const chatsMap = {};
  for (const cid of chatIds) chatsMap[cid] = await chatsCol.findOne({ _id: cid });
  const canDelete = [];
  for (const m of msgs) {
    const chat = chatsMap[m.chatId];
    if (!chat || !chat.members.includes(req.userLogin)) continue;
    const isAuthor = m.sender === req.userLogin;
    const isAdmin = chat.type === 'group' && ((chat.admins || []).includes(req.userLogin) || chat.owner === req.userLogin);
    if (isAuthor || isAdmin) canDelete.push(m._id);
  }
  if (!canDelete.length) return res.status(403).json({ error: 'Нет прав' });
  await messagesCol.updateMany({ _id: { $in: canDelete } }, { $set: { deleted: true } });
  await maybeDeleteFiles(msgs.filter(m => canDelete.includes(m._id)).map(m => m.fileId));
  const payloadByChat = {};
  msgs.forEach(m => { if (canDelete.includes(m._id)) { payloadByChat[m.chatId] = payloadByChat[m.chatId] || []; payloadByChat[m.chatId].push(m._id); } });
  for (const [chatId, ids] of Object.entries(payloadByChat)) {
    const chat = chatsMap[chatId];
    if (!chat) continue;
    if (chat.lastMessage && ids.includes(String(chat.lastMessage._id))) await updateChatLastMessage(chatId);
    const out = { type: 'messagesBatchDeleted', payload: { chatId, messageIds: ids } };
    chat.members.forEach(u => sendToUser(u, out));
    chat.members.forEach(u => cache.del('chats:' + u));
  }
  res.json({ success: true, deleted: canDelete.length });
}));

app.post('/api/messages/batch-forward', authMw, h(async (req, res) => {
  if (rateLimited(batchFwdAttempts, req.userLogin, 10, 60000)) return res.status(429).json({ error: 'Слишком часто' });
  const { messageIds, targetChatId } = req.body || {};
  if (!Array.isArray(messageIds) || !messageIds.length) return res.status(400).json({ error: 'Нужен массив' });
  if (!targetChatId) return res.status(400).json({ error: 'Нужен targetChatId' });
  if (messageIds.length > 50) return res.status(400).json({ error: 'Максимум 50' });
  const target = await chatsCol.findOne({ _id: targetChatId, members: req.userLogin });
  if (!target) return res.status(404).json({ error: 'Целевой чат не найден' });
  const msgs = await messagesCol.find({ _id: { $in: messageIds }, deleted: { $ne: true } }).sort({ timestamp: 1 }).toArray();
  if (!msgs.length) return res.status(404).json({ error: 'Сообщения не найдены' });
  const sent = [];
  for (const m of msgs) {
    const sourceChat = await chatsCol.findOne({ _id: m.chatId, members: req.userLogin });
    if (!sourceChat) continue;
    const fwd = { login: m.sender, name: m.senderName, messageId: m._id };
    const clientId = 'f_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
    const r = await processNewMessage(targetChatId, req.userLogin, m.text || '', clientId, null, m.fileId || null, fwd);
    if (r.message) sent.push(r.message);
    await new Promise(r => setTimeout(r, 40));
  }
  try { const count = await messagesCol.countDocuments({ sender: req.userLogin, 'forwardFrom.messageId': { $ne: null }, deleted: { $ne: true } }); if (count >= 20) unlockAchievement(req.userLogin, 'forwarder'); } catch {}
  res.json({ success: true, count: sent.length });
}));

app.get('/api/messages/:id', authMw, h(async (req, res) => {
  const msg = await messagesCol.findOne({ _id: req.params.id });
  if (!msg || msg.deleted) return res.status(404).json({ error: 'Сообщение не найдено' });
  const chat = await chatsCol.findOne({ _id: msg.chatId });
  if (!chat) return res.status(404).json({ error: 'Чат не найден' });
  const isMember = chat.members.includes(req.userLogin);
  if (!isMember) {
    return res.json({
      chatId: msg.chatId, isMember: false,
      isGroup: chat.type === 'group', isChannel: !!chat.isChannel, isPrivate: !!chat.isPrivate,
      message: null, preview: null, sender: null, senderName: null, timestamp: null, chatName: null, chatLogin: null
    });
  }
  const filesMap = await getFilesMap([msg.fileId]);
  const avatarMap = await getAvatarMap([msg.sender]);
  res.json({
    chatId: msg.chatId, chatName: chat.type === 'group' ? chat.name : null, chatLogin: chat.login || null,
    isGroup: chat.type === 'group', isChannel: !!chat.isChannel, isPrivate: !!chat.isPrivate, isMember: true,
    message: pubMessage(msg, filesMap, avatarMap),
    preview: (msg.text || '').slice(0, 200), sender: msg.sender, senderName: msg.senderName, timestamp: msg.timestamp
  });
}));

app.put('/api/messages/:id', authMw, h(async (req, res) => {
  const msg = await messagesCol.findOne({ _id: req.params.id });
  if (!msg) return res.status(404).json({ error: 'Не найдено' });
  if (msg.deleted) return res.status(400).json({ error: 'Удалено' });
  if (msg.sender !== req.userLogin) return res.status(403).json({ error: 'Только автор' });
  if (Date.now() - new Date(msg.timestamp).getTime() > EDIT_WINDOW_MS) return res.status(403).json({ error: 'Больше 48 часов' });
  if (msg.forwardFrom && msg.forwardFrom.login) return res.status(400).json({ error: 'Нельзя редактировать пересланные' });
  const b = req.body || {};
  const up = { editedAt: new Date().toISOString() };
  if (b.text !== undefined) { const t = String(b.text || '').trim(); if (t.length > MAX_MSG_LEN) return res.status(400).json({ error: 'Слишком длинное' }); up.text = t; }
  if (b.removeFile === true) { if (msg.fileId) await maybeDeleteFiles([msg.fileId]); up.fileId = null; up.type = 'text'; }
  else if (b.fileId) {
    const f = await filesCol.findOne({ _id: b.fileId });
    if (!f) return res.status(404).json({ error: 'Файл не найден' });
    if (f.uploader !== req.userLogin) return res.status(403).json({ error: 'Только свой' });
    if (msg.fileId && msg.fileId !== b.fileId) await maybeDeleteFiles([msg.fileId]);
    up.fileId = b.fileId; up.type = 'file';
  }
  const finalText = up.text !== undefined ? up.text : (msg.text || '');
  const finalFileId = up.fileId !== undefined ? up.fileId : msg.fileId;
  if (!finalText && !finalFileId) return res.status(400).json({ error: 'Пустое' });
  await messagesCol.updateOne({ _id: msg._id }, { $set: up });
  try { const n = await messagesCol.countDocuments({ sender: req.userLogin, editedAt: { $ne: null } }); if (n >= 10) unlockAchievement(req.userLogin, 'editor'); } catch {}
  const fresh = await messagesCol.findOne({ _id: msg._id });
  const filesMap = await getFilesMap([fresh.fileId]);
  const avatarMap = await getAvatarMap([fresh.sender]);
  const pub = pubMessage(fresh, filesMap, avatarMap);
  const chat = await chatsCol.findOne({ _id: fresh.chatId });
  if (chat) {
    if (chat.lastMessage?._id === fresh._id) {
      await chatsCol.updateOne({ _id: chat._id }, { $set: { 'lastMessage.text': fresh.text, 'lastMessage.fileId': fresh.fileId, 'lastMessage.type': fresh.type } });
    }
    const out = { type: 'messageEdited', payload: { messageId: fresh._id, chatId: fresh.chatId, text: fresh.text, file: pub.file, editedAt: fresh.editedAt } };
    chat.members.forEach(u => sendToUser(u, out));
    chat.members.forEach(u => cache.del('chats:' + u));
  }
  res.json({ success: true, message: pub, text: fresh.text, file: pub.file, editedAt: fresh.editedAt });
}));

async function processNewMessage(chatId, sender, text, clientId, replyTo, fileId, forwardFrom) {
  if (!chatId) return { error: 'Нет чата', code: 400 };
  if (clientId && !isValidClientId(clientId)) return { error: 'Неверный clientId', code: 400 };
  const t = (text || '').trim();
  if (!t && !fileId) return { error: 'Пустое', code: 400 };
  if (t.length > MAX_MSG_LEN) return { error: 'Слишком длинное', code: 400 };
  const chat = await chatsCol.findOne({ _id: chatId });
  if (!chat) return { error: 'Чат не найден', code: 404 };
  if (!chat.members.includes(sender)) return { error: 'Нет доступа', code: 403 };
  if (chat.isChannel && !(chat.admins || []).includes(sender) && chat.owner !== sender) return { error: 'Только админы', code: 403 };
  const user = await usersCol.findOne({ login: sender });
  if (!user) return { error: 'Не найден', code: 404 };
  if (fileId) {
    const ownFile = await filesCol.findOne({ _id: fileId, uploader: sender });
    if (!ownFile) {
      let allowed = false;
      if (forwardFrom && forwardFrom.messageId) {
        const srcMsg = await messagesCol.findOne({ _id: forwardFrom.messageId, fileId, deleted: { $ne: true } });
        if (srcMsg) {
          const srcChat = await chatsCol.findOne({ _id: srcMsg.chatId, members: sender });
          if (srcChat) allowed = true;
        }
      }
      if (!allowed) return { error: 'Нет доступа к файлу', code: 403 };
    }
  }
  const msgId = clientId || uuidv4();
  if (clientId) {
    const dup = await messagesCol.findOne({ _id: msgId });
    if (dup) {
      if (dup.chatId !== chatId || dup.sender !== sender) return { error: 'Неверный clientId', code: 400 };
      return { message: pubMessage(dup, await getFilesMap([dup.fileId]), await getAvatarMap([dup.sender])), duplicate: true };
    }
  }
  let validReply = null;
  if (replyTo) { const p = await messagesCol.findOne({ _id: replyTo, chatId, deleted: { $ne: true } }); if (p) validReply = p._id; }
  let validForward = null;
  if (forwardFrom && forwardFrom.login) {
    validForward = {
      login: String(forwardFrom.login).slice(0, 64),
      name: String(forwardFrom.name || forwardFrom.login).slice(0, 64),
      messageId: forwardFrom.messageId ? String(forwardFrom.messageId).slice(0, 64) : null
    };
  }
  const deliveredTo = chat.members.filter(u => u !== sender && isOnline(u));
  const timestamp = new Date().toISOString();
  const doc = {
    _id: msgId, clientId: clientId || null, chatId, sender,
    senderName: user.nickname || user.login, senderEmoji: user.nicknameEmoji || '',
    type: fileId ? 'file' : 'text', text: t, fileId: fileId || null,
    reactions: [], deliveredTo, readBy: [], timestamp, replyTo: validReply,
    forwardFrom: validForward, editedAt: null, deleted: false
  };
  await messagesCol.insertOne(doc);
  const lastSnap = { _id: msgId, sender, senderName: doc.senderName, senderEmoji: doc.senderEmoji, type: doc.type, text: t, fileId: fileId || null, timestamp, reactions: [] };
  await chatsCol.updateOne({ _id: chatId }, { $set: { updatedAt: timestamp, lastMessage: lastSnap } });
  await usersCol.updateOne({ login: sender }, { $set: { lastSeen: timestamp } });
  try {
    const msgCount = await messagesCol.countDocuments({ sender, deleted: { $ne: true } });
    if (msgCount >= 1) unlockAchievement(sender, 'first_message');
    if (msgCount >= 100) unlockAchievement(sender, 'chatter_100');
    if (msgCount >= 1000) unlockAchievement(sender, 'chatter_1000');
    const h = moscowHour();
    if (h >= 3 && h < 5) unlockAchievement(sender, 'night_owl');
    if (h >= 6 && h < 7) unlockAchievement(sender, 'early_bird');
    if (fileId) { const n = await filesCol.countDocuments({ uploader: sender, purpose: 'file' }); if (n >= 5) unlockAchievement(sender, 'curator'); }
    if (t && /\[[a-z0-9_]+\]/.test(t)) {
      const K = ['yes','yes2','yes3','yes4','victory','yahoo','yu','umnik','umnik2','to_clue','whistle','whistle2','whistle3','wink3','tongue','sarcasm','facepalm','sorry2','cray2','to_take_umbrage',
                 'snoozer_likelinux_man','zomby','likeopera_man','moderator','connie_xmas-moose','connie_escapejar','connie_pizza-1',
                 'LaieA_050','Laie_94','Laie_73','Laie_75B','Laie_3','JC-ROFL','JC_domowhack','JC-LOL','bomb','drinks','kiss3'];
      if (K.some(k => t.includes(`[${k}]`))) {
        const n = await messagesCol.countDocuments({ sender, text: { $regex: /\[[a-z0-9_]+\]/ }, deleted: { $ne: true } });
        if (n >= 50) unlockAchievement(sender, 'emoji_lover');
      }
    }
  } catch {}
  const filesMap = await getFilesMap([fileId]);
  const avatarMap = { [sender]: { avatarFileId: user.avatarFileId || null, nicknameColor: user.nicknameColor || null, avatarFrame: validFrame(user.avatarFrame) } };
  const pub = pubMessage(doc, filesMap, avatarMap);
  const out = { type: 'newMessage', payload: pub };
  chat.members.forEach(u => sendToUser(u, out));
  notifyChat(chat, sender, pub);
  chat.members.forEach(u => cache.del('chats:' + u));
  return { message: pub };
}

async function toggleReaction(messageId, emoji, login) {
  if (!ALLOWED_REACTIONS.includes(emoji)) return { error: 'Недопустимая' };
  for (let attempt = 0; attempt < 3; attempt++) {
    const msg = await messagesCol.findOne({ _id: messageId, deleted: { $ne: true } });
    if (!msg) return { error: 'Не найдено' };
    const chat = await chatsCol.findOne({ _id: msg.chatId });
    if (!chat || !chat.members.includes(login)) return { error: 'Нет доступа' };
    const reactions = (msg.reactions || []).map(r => ({ emoji: r.emoji, logins: [...r.logins] }));
    let idx = reactions.findIndex(r => r.emoji === emoji);
    if (idx === -1) reactions.push({ emoji, logins: [login] });
    else {
      const l = reactions[idx].logins;
      if (l.includes(login)) { reactions[idx].logins = l.filter(x => x !== login); if (!reactions[idx].logins.length) reactions.splice(idx, 1); }
      else reactions[idx].logins.push(login);
    }
    const filter = msg.reactions === undefined ? { _id: messageId, reactions: { $exists: false } } : { _id: messageId, reactions: msg.reactions };
    const result = await messagesCol.updateOne(filter, { $set: { reactions } });
    if (result.matchedCount === 1) {
      try {
        const allMsgs = await messagesCol.find({ sender: msg.sender, deleted: { $ne: true } }, { projection: { reactions: 1 } }).toArray();
        const total = allMsgs.reduce((s, m) => s + (m.reactions || []).reduce((s2, r) => s2 + r.logins.length, 0), 0);
        if (total >= 10) unlockAchievement(msg.sender, 'popular');
        const allRx = await messagesCol.find({ 'reactions.logins': login }, { projection: { reactions: 1 } }).toArray();
        let my = 0;
        allRx.forEach(m => m.reactions.forEach(r => { if (r.logins.includes(login)) my++; }));
        if (my >= 50) unlockAchievement(login, 'reaction_giver');
      } catch {}
      if (chat.lastMessage?._id === messageId) await chatsCol.updateOne({ _id: chat._id }, { $set: { 'lastMessage.reactions': reactions } });
      const filesMap = await getFilesMap([msg.fileId]);
      const avatarMap = await getAvatarMap([msg.sender]);
      const fresh = await messagesCol.findOne({ _id: messageId });
      const pub = pubMessage(fresh, filesMap, avatarMap);
      const out = { type: 'messageReaction', payload: pub };
      chat.members.forEach(u => sendToUser(u, out));
      chat.members.forEach(u => cache.del('chats:' + u));
      return { success: true };
    }
    await new Promise(r => setTimeout(r, 20));
  }
  return { error: 'Попробуйте ещё раз' };
}

// ═══════════ UPLOAD ═══════════
function guessKind(mime) { if (!mime) return 'doc'; if (mime.startsWith('image/')) return 'image'; if (mime.startsWith('audio/')) return 'audio'; if (mime.startsWith('video/')) return 'video'; return 'doc'; }
function buildCaption({ num, cat, uploader, nick, chatName, size, mime, filename }) {
  const lines = [`#${String(num).padStart(4, '0')} · #${cat}`, `@${uploader}${nick && nick !== uploader ? ' · ' + nick : ''}`];
  if (chatName) lines.push(chatName);
  const s = !size ? '0 Б' : size < 1024 ? size + ' Б' : size < 1048576 ? (size / 1024).toFixed(1) + ' КБ' : (size / 1048576).toFixed(2) + ' МБ';
  lines.push(`${s} · ${mime || 'unknown'}`, filename);
  return lines.join('\n');
}
async function sendTG(buffer, filename, mimetype, caption) {
  const stream = Readable.from(buffer);
  const msg = await tgBot.sendDocument(TG_CHAT_ID, stream, { caption }, { filename, contentType: mimetype || 'application/octet-stream' });
  const fileId = msg.document?.file_id || msg.video?.file_id || msg.audio?.file_id || msg.voice?.file_id || msg.animation?.file_id || (msg.photo?.[msg.photo.length - 1]?.file_id);
  if (!fileId) throw new Error('Telegram без file_id');
  return fileId;
}

app.post('/api/upload', authMw, (req, res, next) => {
  if (rateLimited(uploadAttempts, req.userLogin, 20, 60000)) return res.status(429).json({ error: 'Слишком часто. Подождите минуту.' });
  upload.single('file')(req, res, err => {
    if (err) { if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Файл больше 20 МБ' }); return res.status(400).json({ error: 'Ошибка загрузки' }); }
    next();
  });
}, h(async (req, res) => {
  if (!tgBot) return res.status(503).json({ error: 'Загрузка недоступна' });
  if (!req.file) return res.status(400).json({ error: 'Файл не получен' });
  const { chatId, clientId, replyTo, purpose } = req.body || {};
  let { originalname } = req.file;
  const { mimetype, size, buffer } = req.file;
  try { const d = Buffer.from(originalname, 'latin1').toString('utf8'); if (d && !d.includes('\uFFFD')) originalname = d; } catch {}
  const user = await usersCol.findOne({ login: req.userLogin });
  if (!user) return res.status(404).json({ error: 'Не найден' });
  const num = await nextNum();
  const wrapSend = async (fname, mt, cap) => {
    try { return await sendTG(buffer, fname, mt, cap); }
    catch (e) { const m = e.response?.body?.description || e.message; res.status(502).json({ error: 'Telegram: ' + m }); return null; }
  };
  if (purpose === 'avatar') {
    const filename = `avatar-${req.userLogin}.jpg`;
    const tgFileId = await wrapSend(filename, mimetype, buildCaption({ num, cat: 'avatar', uploader: req.userLogin, nick: user.nickname, size, mime: mimetype, filename }));
    if (!tgFileId) return;
    const fileId = uuidv4();
    await filesCol.insertOne({ _id: fileId, tgFileId, name: filename, size, mime: mimetype, kind: 'image', uploader: req.userLogin, purpose: 'avatar', uploadedAt: new Date().toISOString() });
    if (user.avatarFileId && user.avatarFileId !== fileId) await filesCol.deleteOne({ _id: user.avatarFileId, purpose: 'avatar' }).catch(() => {});
    await usersCol.updateOne({ login: req.userLogin }, { $set: { avatarFileId: fileId } });
    cache.del('user:' + req.userLogin);
    return res.json({ success: true, fileId });
  }
  if (purpose === 'banner') {
    const filename = `banner-${req.userLogin}.jpg`;
    const tgFileId = await wrapSend(filename, mimetype, buildCaption({ num, cat: 'banner', uploader: req.userLogin, nick: user.nickname, size, mime: mimetype, filename }));
    if (!tgFileId) return;
    const fileId = uuidv4();
    await filesCol.insertOne({ _id: fileId, tgFileId, name: filename, size, mime: mimetype, kind: 'image', uploader: req.userLogin, purpose: 'banner', uploadedAt: new Date().toISOString() });
    if (user.bannerFileId && user.bannerFileId !== fileId) await filesCol.deleteOne({ _id: user.bannerFileId, purpose: 'banner' }).catch(() => {});
    await usersCol.updateOne({ login: req.userLogin }, { $set: { bannerFileId: fileId } });
    cache.del('user:' + req.userLogin);
    const freshB = await usersCol.findOne({ login: req.userLogin });
    broadcast({ type: 'userUpdated', payload: pubUserShort(freshB) });
    return res.json({ success: true, fileId });
  }
  if (purpose === 'group_avatar') {
    if (!chatId) return res.status(400).json({ error: 'Нет чата' });
    const chat = await chatsCol.findOne({ _id: chatId });
    if (!chat) return res.status(404).json({ error: 'Чат не найден' });
    if (!((chat.admins || []).includes(req.userLogin) || chat.owner === req.userLogin)) return res.status(403).json({ error: 'Только админ' });
    const filename = `group-${chatId.slice(0, 8)}.jpg`;
    const tgFileId = await wrapSend(filename, mimetype, buildCaption({ num, cat: 'group_avatar', uploader: req.userLogin, nick: user.nickname, chatName: chat.name, size, mime: mimetype, filename }));
    if (!tgFileId) return;
    const fileId = uuidv4();
    await filesCol.insertOne({ _id: fileId, tgFileId, name: filename, size, mime: mimetype, kind: 'image', uploader: req.userLogin, purpose: 'group_avatar', uploadedAt: new Date().toISOString() });
    if (chat.avatarFileId && chat.avatarFileId !== fileId) await filesCol.deleteOne({ _id: chat.avatarFileId, purpose: 'group_avatar' }).catch(() => {});
    await chatsCol.updateOne({ _id: chat._id }, { $set: { avatarFileId: fileId, updatedAt: new Date().toISOString() } });
    const out = { type: 'chatAvatarChanged', payload: { chatId: chat._id, avatarFileId: fileId } };
    chat.members.forEach(u => sendToUser(u, out));
    chat.members.forEach(u => cache.del('chats:' + u));
    return res.json({ success: true, fileId });
  }
  if (purpose === 'wallpaper') {
    const filename = originalname || `wallpaper-${num}.jpg`;
    const tgFileId = await wrapSend(filename, mimetype, buildCaption({ num, cat: 'wallpaper', uploader: req.userLogin, nick: user.nickname, size, mime: mimetype, filename }));
    if (!tgFileId) return;
    const fileId = uuidv4();
    await filesCol.insertOne({ _id: fileId, tgFileId, name: filename, size, mime: mimetype, kind: 'image', uploader: req.userLogin, purpose, uploadedAt: new Date().toISOString() });
    return res.json({ success: true, fileId, name: filename });
  }
  if (purpose === 'edit_file') {
    const filename = originalname || `edit-${num}`;
    const tgFileId = await wrapSend(filename, mimetype, buildCaption({ num, cat: 'file', uploader: req.userLogin, nick: user.nickname, size, mime: mimetype, filename }));
    if (!tgFileId) return;
    const fileId = uuidv4();
    await filesCol.insertOne({ _id: fileId, tgFileId, name: filename, size, mime: mimetype, kind: guessKind(mimetype), uploader: req.userLogin, purpose: 'file', uploadedAt: new Date().toISOString() });
    return res.json({ success: true, fileId, name: filename, size, mime: mimetype, kind: guessKind(mimetype) });
  }
  if (!chatId) return res.status(400).json({ error: 'Нет чата' });
  const chat = await chatsCol.findOne({ _id: chatId });
  if (!chat) return res.status(404).json({ error: 'Чат не найден' });
  if (!chat.members.includes(req.userLogin)) return res.status(403).json({ error: 'Нет доступа' });
  const chatName = chat.type === 'group' ? (chat.name + (chat.login ? ' · @' + chat.login : '')) : null;
  const tgFileId = await wrapSend(originalname, mimetype, buildCaption({ num, cat: 'file', uploader: req.userLogin, nick: user.nickname, chatName, size, mime: mimetype, filename: originalname }));
  if (!tgFileId) return;
  const fileId = uuidv4();
  await filesCol.insertOne({ _id: fileId, tgFileId, name: originalname, size, mime: mimetype, kind: guessKind(mimetype), uploader: req.userLogin, purpose: 'file', uploadedAt: new Date().toISOString() });
  const r = await processNewMessage(chatId, req.userLogin, '', clientId, replyTo, fileId, null);
  if (r.error) return res.status(500).json({ error: r.error });
  res.status(201).json(r.message);
}));

app.get('/api/file/:fileId', authMw, h(async (req, res) => {
  if (!tgBot) return res.status(503).json({ error: 'Недоступно' });
  const f = await filesCol.findOne({ _id: req.params.fileId });
  if (!f) return res.status(404).json({ error: 'Файл не найден' });
  if (f.purpose === 'file') {
    const msgChats = await messagesCol.distinct('chatId', { fileId: f._id });
    const accessible = await chatsCol.findOne({ _id: { $in: msgChats }, members: req.userLogin });
    if (!accessible) return res.status(403).json({ error: 'Нет доступа' });
  } else if (f.purpose === 'wallpaper' || f.purpose === 'edit_file') {
    if (f.uploader !== req.userLogin) return res.status(403).json({ error: 'Нет доступа' });
  }
  let url;
  try { url = await tgBot.getFileLink(f.tgFileId); } catch { return res.status(404).json({ error: 'Файл недоступен' }); }
  const r = await fetch(url);
  if (!r.ok) return res.status(502).json({ error: 'Telegram недоступен' });
  const ct = f.mime || r.headers.get('content-type') || 'application/octet-stream';
  const isMedia = /^(image|audio|video)\//.test(ct);
  res.setHeader('Content-Type', ct);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `${isMedia ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name || 'file')}`);
  const cl = r.headers.get('content-length'); if (cl) res.setHeader('Content-Length', cl);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  Readable.fromWeb(r.body).pipe(res);
}));

// ═══════════ TELEGRAM BOT ═══════════
app.post('/api/tg/link', authMw, h(async (req, res) => {
  if (!tgBot) return res.status(503).json({ error: 'Telegram недоступен' });
  if (rateLimited(tgLinkAttempts, req.userLogin, 10, 3600000)) return res.status(429).json({ error: 'Слишком часто' });
  const code = crypto.randomBytes(16).toString('hex');
  const expiresAt = new Date(Date.now() + 600000).toISOString();
  await tgLinksCol.deleteMany({ login: req.userLogin });
  await tgLinksCol.insertOne({ login: req.userLogin, code, expiresAt, createdAt: new Date().toISOString() });
  res.json({ success: true, code, botUsername, expiresAt });
}));
app.post('/api/tg/unlink', authMw, h(async (req, res) => {
  await usersCol.updateOne({ login: req.userLogin }, { $set: { tgChatId: null } });
  cache.del('user:' + req.userLogin);
  res.json({ success: true });
}));

function notifyChat(chat, senderLogin, msg) {
  if (!tgBot) return;
  (async () => {
    try {
      let preview = msg.text || '';
      if (msg.type === 'file' && msg.file) preview = '[файл] ' + msg.file.name;
      if (preview.length > 300) preview = preview.slice(0, 297) + '…';
      const chatName = chat.type === 'group' ? chat.name : null;
      const memberLogins = chat.members.filter(u => u !== senderLogin);
      if (!memberLogins.length) return;
      const [recipients, senderUser] = await Promise.all([
        usersCol.find({ login: { $in: memberLogins }, tgChatId: { $ne: null } }).toArray(),
        usersCol.findOne({ login: senderLogin }, { projection: { nickname: 1 } })
      ]);
      const senderNick = senderUser?.nickname || senderLogin;
      const header = chatName ? `${senderNick} [@${senderLogin}] · ${chatName}` : `${senderNick} [@${senderLogin}]`;
      const text = `${header}\n\n${preview}`;
      const link = `${BASE_URL}/?chat=${chat._id}`;
      const kb = { inline_keyboard: [[{ text: 'Открыть', url: link }, { text: 'Ответить', callback_data: `reply:${chat._id}` }]] };
      for (const recipient of recipients) {
        const mutedUntil = recipient.mutedChats?.[chat._id];
        if (mutedUntil && new Date(mutedUntil).getTime() > Date.now()) continue;
        if (recipient.mutedUntil && new Date(recipient.mutedUntil).getTime() > Date.now()) continue;
        const set = clients.get(recipient.login);
        let inChat = false;
        if (set) for (const ws of set) if (ws.currentChatId === chat._id) { inChat = true; break; }
        if (inChat) continue;
        try { await tgBot.sendMessage(recipient.tgChatId, text, { disable_web_page_preview: true, reply_markup: kb }); }
        catch (e) { if (e.response?.body?.error_code === 403) await usersCol.updateOne({ login: recipient.login }, { $set: { tgChatId: null } }); }
      }
    } catch (e) { logger.warn('notify:', { err: e.message }); }
  })();
}

async function findUserByTg(chatId) { return await usersCol.findOne({ tgChatId: chatId }); }
async function getUserChatsForBot(user) {
  const chats = await chatsCol.find({ members: user.login, type: { $ne: 'dialog' } }).limit(20).toArray();
  const dialogs = await chatsCol.find({ members: user.login, type: 'dialog' }).limit(20).toArray();
  const result = [];
  for (const c of [...dialogs, ...chats]) {
    let name = c.name || 'Чат';
    if (c.type === 'dialog') {
      const other = c.members.find(m => m !== user.login);
      const otherUser = other ? await usersCol.findOne({ login: other }) : null;
      name = otherUser?.nickname || other || '???';
    }
    result.push({ id: c._id, name, isGroup: c.type === 'group', isChannel: !!c.isChannel, lastAt: c.lastMessage?.timestamp || '2000-01-01' });
  }
  result.sort((a, b) => new Date(b.lastAt) - new Date(a.lastAt));
  return result;
}
async function sendMainMenu(chatId) {
  const user = await findUserByTg(chatId);
  const greeting = user ? `Привет, ${user.nickname || user.login}!` : 'Привет!';
  const text = `🌸 Криста.Net\n\n${greeting}\n\n/chats — чаты\n/new логин — диалог\n/find логин — найти\n/stats — статистика\n\nПоддержка: @${SUPPORT_TG}`;
  const kb = { inline_keyboard: [
    [{ text: '💬 Мои чаты', callback_data: 'chats_list' }, { text: '📊 Статистика', callback_data: 'stats' }],
    [{ text: '🆘 Поддержка', url: `https://t.me/${SUPPORT_TG}` }]
  ]};
  await tgBot.sendMessage(chatId, text, { reply_markup: kb, disable_web_page_preview: true });
}
async function sendChatsMenu(chatId, editMessageId) {
  const user = await findUserByTg(chatId);
  if (!user) return tgBot.sendMessage(chatId, 'Сначала привяжи аккаунт.');
  const chats = await getUserChatsForBot(user);
  if (!chats.length) { const msg = 'Нет чатов. /new логин'; return editMessageId ? tgBot.editMessageText(msg, { chat_id: chatId, message_id: editMessageId }) : tgBot.sendMessage(chatId, msg); }
  const kb = { inline_keyboard: [] };
  for (const c of chats.slice(0, 15)) {
    const icon = c.isChannel ? '[К]' : c.isGroup ? '[Г]' : '';
    kb.inline_keyboard.push([{ text: `${icon} ${c.name}`.slice(0, 60), callback_data: `chat_open:${c.id}` }]);
  }
  kb.inline_keyboard.push([{ text: 'Обновить', callback_data: 'chats_list' }]);
  const text = `Выбери чат. Все сообщения будут уходить туда.\n\nВыйти — /exit`;
  if (editMessageId) { try { return await tgBot.editMessageText(text, { chat_id: chatId, message_id: editMessageId, reply_markup: kb }); } catch {} }
  await tgBot.sendMessage(chatId, text, { reply_markup: kb });
}
async function openChatInBot(chatId, targetChatId) {
  const user = await findUserByTg(chatId);
  if (!user) return tgBot.sendMessage(chatId, 'Привяжи аккаунт.');
  const chat = await chatsCol.findOne({ _id: targetChatId, members: user.login });
  if (!chat) return tgBot.sendMessage(chatId, 'Чат не найден.');
  if (chat.isChannel && !(chat.admins || []).includes(user.login) && chat.owner !== user.login) return tgBot.sendMessage(chatId, 'В канале пишут только админы.');
  let displayName = chat.name;
  if (chat.type === 'dialog') {
    const otherLogin = chat.members.find(m => m !== user.login);
    const other = otherLogin ? await usersCol.findOne({ login: otherLogin }) : null;
    displayName = other?.nickname || otherLogin || 'Диалог';
  }
  await botSessionsCol.updateOne({ _id: 'tg:' + chatId }, { $set: {
    _id: 'tg:' + chatId, action: 'reply_to_chat',
    data: { chatId: chat._id, login: user.login },
    expiresAt: new Date(Date.now() + 3600000)
  }}, { upsert: true });
  await tgBot.sendMessage(chatId, `Открыт: ${displayName}\n\nПиши сообщения — уйдут в мессенджер.\n\nВыйти: /exit`);
}
async function handleBotPrivateMessage(msg) {
  const chatId = msg.chat.id;
  const text = msg.text || '';
  if (msg.document || msg.photo || msg.video || msg.audio || msg.voice || msg.video_note) {
    const user = await findUserByTg(chatId);
    if (!user) { await tgBot.sendMessage(chatId, 'Привяжи аккаунт.'); return; }
    await handleBotFile(chatId, msg, user);
    return;
  }
  if (!text) return;
  const startMatch = text.match(/^\/start(?:\s+(.+))?/);
  if (startMatch) {
    const code = (startMatch[1] || '').trim();
    if (code) {
      if (rateLimited(startAttempts, chatId, 5, 600000)) { await tgBot.sendMessage(chatId, 'Слишком много попыток.'); return; }
      const link = await tgLinksCol.findOne({ code, expiresAt: { $gt: new Date().toISOString() } });
      if (!link) { await tgBot.sendMessage(chatId, 'Код неверный или истёк.'); return; }
      await usersCol.updateOne({ login: link.login }, { $set: { tgChatId: chatId } });
      await tgLinksCol.deleteOne({ _id: link._id });
      cache.del('user:' + link.login);
      await tgBot.sendMessage(chatId, `Готово! @${link.login} привязан.`);
      await sendMainMenu(chatId);
      return;
    }
    await sendMainMenu(chatId);
    return;
  }
  if (text.startsWith('/help') || text === '/menu') { await sendMainMenu(chatId); return; }
  if (text === '/chats') { await sendChatsMenu(chatId); return; }
  if (text === '/exit' || text === '/cancel') {
    await botSessionsCol.deleteOne({ _id: 'tg:' + chatId });
    await tgBot.sendMessage(chatId, 'Вышел из режима общения.');
    return;
  }
  if (text === '/mute') { const u = await findUserByTg(chatId); if (!u) return tgBot.sendMessage(chatId, 'Привяжи аккаунт.'); await usersCol.updateOne({ login: u.login }, { $set: { mutedUntil: new Date(Date.now() + 86400000).toISOString() } }); return tgBot.sendMessage(chatId, 'Уведомления выкл на 24 часа.'); }
  if (text === '/unmute') { const u = await findUserByTg(chatId); if (!u) return tgBot.sendMessage(chatId, 'Привяжи аккаунт.'); await usersCol.updateOne({ login: u.login }, { $set: { mutedUntil: null } }); return tgBot.sendMessage(chatId, 'Уведомления вкл.'); }
  if (text.startsWith('/find')) { const q = text.replace(/^\/find\s*/, '').trim().replace(/^@/, ''); if (!q) return tgBot.sendMessage(chatId, '/find логин'); return cmdFind(chatId, q); }
  if (text.startsWith('/new')) {
    const login = text.replace(/^\/new\s*/, '').trim().replace(/^@/, '');
    if (!login) return tgBot.sendMessage(chatId, '/new логин');
    const user = await findUserByTg(chatId);
    if (!user) return tgBot.sendMessage(chatId, 'Привяжи аккаунт.');
    const other = await usersCol.findOne({ login: { $regex: new RegExp('^' + escRe(login) + '$', 'i') } });
    if (!other) return tgBot.sendMessage(chatId, `@${login} не найден.`);
    if (other.login === user.login) return tgBot.sendMessage(chatId, 'Это ты.');
    let chat = await chatsCol.findOne({ type: 'dialog', members: { $all: [user.login, other.login], $size: 2 } });
    if (!chat) {
      const id = uuidv4(); const now = new Date().toISOString();
      await chatsCol.insertOne({ _id: id, type: 'dialog', members: [user.login, other.login], admins: [], owner: null, createdAt: now, updatedAt: now });
      chat = await chatsCol.findOne({ _id: id });
    }
    await openChatInBot(chatId, chat._id);
    return;
  }
  if (text === '/stats') { const u = await findUserByTg(chatId); if (!u) return tgBot.sendMessage(chatId, 'Привяжи аккаунт.'); return cmdStats(chatId); }
  if (text.startsWith('/post')) {
    const user = await findUserByTg(chatId);
    if (!user) return tgBot.sendMessage(chatId, 'Привяжи аккаунт.');
    const m = text.match(/^\/post\s+\[([^\]]+)\]\s*([\s\S]+)/);
    if (!m) return tgBot.sendMessage(chatId, '/post [Канал] Текст');
    return cmdPost(chatId, user.login, m[1].trim(), m[2].trim());
  }
  const sess = await botSessionsCol.findOne({ _id: 'tg:' + chatId, action: 'reply_to_chat' });
  if (sess) {
    try {
      const chat = await chatsCol.findOne({ _id: sess.data.chatId });
      if (!chat) throw new Error('Чат больше не существует');
      const r = await processNewMessage(sess.data.chatId, sess.data.login, text, null, null, null, null);
      if (r.error) throw new Error(r.error);
      await botSessionsCol.updateOne({ _id: sess._id }, { $set: { expiresAt: new Date(Date.now() + 3600000) } });
      let displayName = chat.name;
      if (chat.type === 'dialog') {
        const otherLogin = chat.members.find(m => m !== sess.data.login);
        const other = otherLogin ? await usersCol.findOne({ login: otherLogin }) : null;
        displayName = other?.nickname || otherLogin || 'чат';
      }
      await tgBot.sendMessage(chatId, `→ ${displayName}`, { reply_to_message_id: msg.message_id });
    } catch (e) {
      await botSessionsCol.deleteOne({ _id: sess._id });
      await tgBot.sendMessage(chatId, `Ошибка: ${e.message}. Выйди: /exit`);
    }
    return;
  }
  await tgBot.sendMessage(chatId, 'Чтобы писать — /chats и выбери чат.');
}
async function cmdFind(chatId, login) {
  const user = await usersCol.findOne({ login: { $regex: new RegExp('^' + escRe(login) + '$', 'i') } });
  if (!user) return tgBot.sendMessage(chatId, `@${login} не найден.`);
  const status = isOnline(user.login) ? 'онлайн' : (timeAgo(user.lastSeen) || 'офлайн');
  const nick = user.nicknameEmoji ? `${user.nicknameEmoji} ${user.nickname}` : user.nickname;
  const caption = `${nick}\n@${user.login}\n\n${status}`;
  const kb = { inline_keyboard: [[{ text: 'Открыть', url: `${BASE_URL}/?user=${user.login}` }]] };
  if (user.avatarFileId) {
    try { const f = await filesCol.findOne({ _id: user.avatarFileId }); const link = f ? await tgBot.getFileLink(f.tgFileId) : null; if (link) return tgBot.sendPhoto(chatId, link, { caption, reply_markup: kb }); } catch {}
  }
  await tgBot.sendMessage(chatId, caption, { reply_markup: kb });
}
function timeAgo(iso) { try { const d = (Date.now() - new Date(iso).getTime()) / 1000; if (d < 60) return 'только что'; if (d < 3600) return `${Math.floor(d / 60)} мин назад`; if (d < 86400) return `${Math.floor(d / 3600)} ч назад`; return `${Math.floor(d / 86400)} дн назад`; } catch { return ''; } }
async function cmdStats(chatId) {
  const [accounts, total, channels, chats] = await Promise.all([usersCol.countDocuments({}), messagesCol.countDocuments({ deleted: { $ne: true } }), chatsCol.countDocuments({ isChannel: true }), chatsCol.countDocuments({ type: 'group', isChannel: { $ne: true } })]);
  await tgBot.sendMessage(chatId, `Статистика\n\nЮзеров: ${accounts}\nСообщений: ${total}\nКаналов: ${channels}\nГрупп: ${chats}\nОнлайн: ${clients.size}`);
}
async function cmdPost(chatId, login, channelName, text) {
  const channels = await chatsCol.find({ owner: login, isChannel: true }).toArray();
  if (!channels.length) return tgBot.sendMessage(chatId, 'Нет своих каналов.');
  const channel = channels.find(c => c.name.toLowerCase() === channelName.toLowerCase());
  if (!channel) return tgBot.sendMessage(chatId, `Канал "${channelName}" не найден.\n${channels.map(c => '• ' + c.name).join('\n')}`);
  const user = await usersCol.findOne({ login });
  const timestamp = new Date().toISOString();
  const doc = { _id: uuidv4(), chatId: channel._id, sender: login, senderName: user.nickname || login, senderEmoji: user.nicknameEmoji || '', type: 'text', text: text.slice(0, MAX_MSG_LEN), fileId: null, reactions: [], deliveredTo: [], readBy: [], timestamp, replyTo: null, editedAt: null, deleted: false, fromBot: true };
  await messagesCol.insertOne(doc);
  const lastSnap = { _id: doc._id, sender: login, senderName: doc.senderName, senderEmoji: doc.senderEmoji, type: 'text', text: doc.text, fileId: null, timestamp, reactions: [] };
  await chatsCol.updateOne({ _id: channel._id }, { $set: { updatedAt: timestamp, lastMessage: lastSnap } });
  unlockAchievement(login, 'channel_admin');
  const pub = pubMessage(doc, {}, { [login]: { avatarFileId: user.avatarFileId || null, nicknameColor: user.nicknameColor || null, avatarFrame: validFrame(user.avatarFrame) } });
  const out = { type: 'newMessage', payload: pub };
  channel.members.forEach(u => sendToUser(u, out));
  await tgBot.sendMessage(chatId, `Опубликовано в ${channel.name}`);
  notifyChat(channel, login, pub);
}
async function handleBotFile(chatId, msg, user) {
  const file = msg.document || msg.video || msg.audio || (msg.photo ? msg.photo[msg.photo.length - 1] : null) || msg.voice || msg.video_note;
  if (!file) return;
  if (file.file_size && file.file_size > MAX_FILE_SIZE) return tgBot.sendMessage(chatId, 'Файл больше 20 МБ.');
  const chats = await chatsCol.find({ members: user.login, isChannel: { $ne: true } }).limit(10).toArray();
  if (!chats.length) return tgBot.sendMessage(chatId, 'Нет чатов.');
  const sess = { _id: 'tg_file:' + chatId, action: 'upload_file', data: { fileId: file.file_id, fileName: file.file_name || 'file', mimeType: file.mime_type || 'application/octet-stream', fileSize: file.file_size || 0 }, expiresAt: new Date(Date.now() + 600000) };
  await botSessionsCol.updateOne({ _id: sess._id }, { $set: sess }, { upsert: true });
  const kb = { inline_keyboard: [] };
  for (const c of chats.slice(0, 8)) {
    const otherLogin = c.type === 'dialog' ? c.members.find(u => u !== user.login) : null;
    const otherUser = otherLogin ? await usersCol.findOne({ login: otherLogin }) : null;
    const name = c.type === 'group' ? c.name : (otherUser?.nickname || otherLogin || '?');
    kb.inline_keyboard.push([{ text: `→ ${name}`.slice(0, 60), callback_data: `chat_select:${c._id}` }]);
  }
  kb.inline_keyboard.push([{ text: 'Отмена', callback_data: 'cancel' }]);
  await tgBot.sendMessage(chatId, `Куда отправить ${file.file_name || 'файл'}?`, { reply_markup: kb });
}
async function handleCallback(cb) {
  const chatId = cb.message.chat.id;
  const data = cb.data || '';
  const messageId = cb.message.message_id;
  if (data === 'menu') { try { await tgBot.answerCallbackQuery(cb.id); } catch {} await sendMainMenu(chatId); return; }
  if (data === 'chats_list') { try { await tgBot.answerCallbackQuery(cb.id, { text: 'Загружаю...' }); } catch {} await sendChatsMenu(chatId, messageId); return; }
  if (data === 'stats') { try { await tgBot.answerCallbackQuery(cb.id); } catch {} return cmdStats(chatId); }
  const openMatch = data.match(/^chat_open:(.+)$/);
  if (openMatch) { try { await tgBot.answerCallbackQuery(cb.id); } catch {} await openChatInBot(chatId, openMatch[1]); return; }
  const replyMatch = data.match(/^reply:(.+)$/);
  if (replyMatch) { try { await tgBot.answerCallbackQuery(cb.id); } catch {} await openChatInBot(chatId, replyMatch[1]); return; }
  const fileSelect = data.match(/^chat_select:(.+)$/);
  if (fileSelect) {
    const targetChatId = fileSelect[1];
    try { await tgBot.answerCallbackQuery(cb.id, { text: 'Загружаю...' }); } catch {}
    const sess = await botSessionsCol.findOne({ _id: 'tg_file:' + chatId, action: 'upload_file' });
    if (!sess) return tgBot.sendMessage(chatId, 'Сессия истекла.');
    const user = await findUserByTg(chatId);
    if (!user) { await botSessionsCol.deleteOne({ _id: sess._id }); return tgBot.sendMessage(chatId, 'Не привязан.'); }
    const chat = await chatsCol.findOne({ _id: targetChatId });
    if (!chat || !chat.members.includes(user.login)) { await botSessionsCol.deleteOne({ _id: sess._id }); return tgBot.sendMessage(chatId, 'Нет доступа.'); }
    try {
      let link; try { link = await tgBot.getFileLink(sess.data.fileId); } catch { throw new Error('Файл недоступен'); }
      const r = await fetch(link); if (!r.ok) throw new Error('Telegram недоступен');
      const buffer = Buffer.from(await r.arrayBuffer());
      const num = await nextNum();
      const filename = sess.data.fileName || `file-${num}`;
      const chatName = chat.type === 'group' ? (chat.name + (chat.login ? ' · @' + chat.login : '')) : null;
      const tgFileId = await sendTG(buffer, filename, sess.data.mimeType, buildCaption({ num, cat: 'file', uploader: user.login, nick: user.nickname, chatName, size: sess.data.fileSize, mime: sess.data.mimeType, filename }));
      const fileId = uuidv4();
      await filesCol.insertOne({ _id: fileId, tgFileId, name: filename, size: sess.data.fileSize || buffer.length, mime: sess.data.mimeType, kind: guessKind(sess.data.mimeType), uploader: user.login, purpose: 'file', uploadedAt: new Date().toISOString() });
      const r2 = await processNewMessage(targetChatId, user.login, '', null, null, fileId, null);
      await botSessionsCol.deleteOne({ _id: sess._id });
      if (r2.error) throw new Error(r2.error);
      let displayName = chat.name;
      if (chat.type === 'dialog') {
        const otherLogin = chat.members.find(m => m !== user.login);
        const other = otherLogin ? await usersCol.findOne({ login: otherLogin }) : null;
        displayName = other?.nickname || otherLogin || chat._id;
      }
      await tgBot.sendMessage(chatId, `Отправлено в ${displayName}`);
    } catch (e) { await botSessionsCol.deleteOne({ _id: sess._id }); await tgBot.sendMessage(chatId, `Ошибка: ${e.message || 'загрузка не удалась'}`); }
    return;
  }
  if (data === 'cancel') {
    try { await tgBot.answerCallbackQuery(cb.id, { text: 'Отменено' }); } catch {}
    await botSessionsCol.deleteMany({ _id: { $in: ['tg_file:' + chatId] } });
    return;
  }
  try { await tgBot.answerCallbackQuery(cb.id); } catch {}
}

// ═══════════ THREADS ═══════════
app.get('/api/threads', authMw, h(async (req, res) => {
  const threads = await threadsCol.find({}).sort({ updatedAt: -1 }).limit(50).toArray();
  const result = [];
  for (const t of threads) {
    const author = await usersCol.findOne({ login: t.author }, { projection: { nickname: 1, nicknameColor: 1, nicknameEmoji: 1, avatarFileId: 1, avatarFrame: 1 } });
    const postCount = await threadPostsCol.countDocuments({ threadId: t._id });
    result.push({
      id: t._id, title: t.title, text: t.text.slice(0, 120),
      author: t.author, authorNickname: author?.nickname || t.author,
      authorColor: author?.nicknameColor || null, authorEmoji: author?.nicknameEmoji || '',
      authorAvatarFileId: author?.avatarFileId || null, authorFrame: validFrame(author?.avatarFrame),
      postCount, createdAt: t.createdAt, updatedAt: t.updatedAt || t.createdAt
    });
  }
  res.json(result);
}));

app.post('/api/threads', authMw, h(async (req, res) => {
  const { title, text } = req.body || {};
  if (!title || title.trim().length < 3 || title.trim().length > 120) return res.status(400).json({ error: 'Заголовок: 3-120' });
  if (!text || text.trim().length < 1 || text.trim().length > 5000) return res.status(400).json({ error: 'Текст: 1-5000' });
  const user = await usersCol.findOne({ login: req.userLogin });
  const now = new Date().toISOString();
  const id = uuidv4();
  await threadsCol.insertOne({ _id: id, title: title.trim(), text: text.trim(), author: req.userLogin, authorName: user.nickname || req.userLogin, createdAt: now, updatedAt: now });
  unlockAchievement(req.userLogin, 'thread_creator');
  const pub = {
    id, title: title.trim(), text: text.trim().slice(0, 120),
    author: req.userLogin, authorNickname: user.nickname || req.userLogin,
    authorColor: user.nicknameColor || null, authorEmoji: user.nicknameEmoji || '',
    authorAvatarFileId: user.avatarFileId || null, authorFrame: validFrame(user.avatarFrame),
    postCount: 0, createdAt: now, updatedAt: now
  };
  broadcast({ type: 'threadCreated', payload: pub });
  res.status(201).json({ success: true, thread: pub });
}));

app.get('/api/threads/:id', authMw, h(async (req, res) => {
  const thread = await threadsCol.findOne({ _id: req.params.id });
  if (!thread) return res.status(404).json({ error: 'Тема не найдена' });
  const posts = await threadPostsCol.find({ threadId: thread._id }).sort({ createdAt: 1 }).toArray();
  const author = await usersCol.findOne({ login: thread.author }, { projection: { nickname: 1, nicknameColor: 1, nicknameEmoji: 1, avatarFileId: 1, avatarFrame: 1 } });
  const postLogins = [...new Set(posts.map(p => p.author))];
  const postUsers = await usersCol.find({ login: { $in: postLogins } }).toArray();
  const uMap = {};
  postUsers.forEach(u => { uMap[u.login] = { nickname: u.nickname, nicknameColor: u.nicknameColor, nicknameEmoji: u.nicknameEmoji, avatarFileId: u.avatarFileId, avatarFrame: validFrame(u.avatarFrame) }; });
  res.json({
    id: thread._id, title: thread.title, text: thread.text,
    author: thread.author, authorNickname: author?.nickname || thread.author,
    authorColor: author?.nicknameColor || null, authorEmoji: author?.nicknameEmoji || '',
    authorAvatarFileId: author?.avatarFileId || null, authorFrame: validFrame(author?.avatarFrame),
    createdAt: thread.createdAt, updatedAt: thread.updatedAt || thread.createdAt,
    posts: posts.map(p => {
      const u = uMap[p.author] || {};
      return {
        id: p._id, author: p.author, authorNickname: u.nickname || p.author,
        authorColor: u.nicknameColor || null, authorEmoji: u.nicknameEmoji || '',
        authorAvatarFileId: u.avatarFileId || null, authorFrame: validFrame(u.avatarFrame),
        text: p.text, createdAt: p.createdAt, editedAt: p.editedAt || null
      };
    })
  });
}));

app.delete('/api/threads/:id', authMw, h(async (req, res) => {
  const thread = await threadsCol.findOne({ _id: req.params.id });
  if (!thread) return res.status(404).json({ error: 'Тема не найдена' });
  if (thread.author !== req.userLogin) return res.status(403).json({ error: 'Только автор' });
  await threadsCol.deleteOne({ _id: thread._id });
  await threadPostsCol.deleteMany({ threadId: thread._id });
  broadcast({ type: 'threadDeleted', payload: { id: thread._id } });
  res.json({ success: true });
}));

app.post('/api/threads/:id/posts', authMw, h(async (req, res) => {
  const { text } = req.body || {};
  if (!text || text.trim().length < 1 || text.trim().length > 5000) return res.status(400).json({ error: 'Текст: 1-5000' });
  const thread = await threadsCol.findOne({ _id: req.params.id });
  if (!thread) return res.status(404).json({ error: 'Тема не найдена' });
  const user = await usersCol.findOne({ login: req.userLogin });
  const now = new Date().toISOString();
  const id = uuidv4();
  const post = { _id: id, threadId: thread._id, author: req.userLogin, authorName: user.nickname || req.userLogin, text: text.trim(), createdAt: now, editedAt: null };
  await threadPostsCol.insertOne(post);
  await threadsCol.updateOne({ _id: thread._id }, { $set: { updatedAt: now } });
  unlockAchievement(req.userLogin, 'thread_reply');
  const pub = {
    id: post._id, author: post.author, authorNickname: user.nickname || post.author,
    authorColor: user.nicknameColor || null, authorEmoji: user.nicknameEmoji || '',
    authorAvatarFileId: user.avatarFileId || null, authorFrame: validFrame(user.avatarFrame),
    text: post.text, createdAt: now, editedAt: null
  };
  broadcast({ type: 'threadPostAdded', payload: { threadId: thread._id, post: pub } });
  res.status(201).json({ success: true, post: pub });
}));

// ═══════════ WEBSOCKET ═══════════
const wss = new WebSocket.Server({ server, maxPayload: 256 * 1024 });
const clients = new Map();
function addClient(login, ws) { if (!clients.has(login)) clients.set(login, new Set()); clients.get(login).add(ws); metrics.wsConnections++; }
function removeClient(login, ws) {
  const set = clients.get(login); if (!set) return false;
  set.delete(ws);
  if (!set.size) { clients.delete(login); metrics.wsConnections--; return true; }
  return false;
}
const isOnline = login => { const s = clients.get(login); return !!s && s.size > 0; };
function sendToUser(login, data) { const set = clients.get(login); if (!set) return; const msg = JSON.stringify(data); for (const ws of set) if (ws.readyState === WebSocket.OPEN) { ws.send(msg); metrics.wsMessagesOut++; } }
function broadcast(data) { const msg = JSON.stringify(data); for (const [, set] of clients) for (const ws of set) if (ws.readyState === WebSocket.OPEN) { ws.send(msg); metrics.wsMessagesOut++; } }

// Debounce для typing (чтобы не спамить WS)
const typingDebounce = new Map();

wss.on('connection', ws => {
  ws.isAlive = true; ws.login = null; ws.currentChatId = null; ws.lastPong = Date.now();
  ws._chain = Promise.resolve();
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', raw => {
    metrics.wsMessagesIn++;
    ws._chain = ws._chain.then(() => handleWsMessage(ws, raw)).catch(e => {
      try { ws.send(JSON.stringify({ type: 'error', payload: { error: String(e?.message || e) } })); } catch {}
    });
  });
  ws.on('close', () => {
    if (ws.login) { const wasLast = removeClient(ws.login, ws); if (wasLast) broadcast({ type: 'status', payload: { login: ws.login, status: 'offline' } }); }
  });
  ws.on('error', () => {});
});

async function handleWsMessage(ws, raw) {
  let data; try { data = JSON.parse(raw); } catch { return; }
  const { type, payload } = data;
  if (type === 'pong') { ws.lastPong = Date.now(); return; }
  if (type === 'auth') {
    const dec = verifyToken(payload?.token);
    if (!dec) { ws.close(); return; }
    const user = await usersCol.findOne({ login: dec.login });
    if (!user || (user.tokenVersion || 0) !== (dec.v || 0)) { ws.close(); return; }
    const wasOffline = !isOnline(dec.login);
    ws.login = dec.login;
    addClient(ws.login, ws);
    if (wasOffline) broadcast({ type: 'status', payload: { login: ws.login, status: 'online' } });
    ws.send(JSON.stringify({ type: 'pong', payload: { t: Date.now() } }));
    await usersCol.updateOne({ login: ws.login }, { $set: { lastSeen: new Date().toISOString() } });
    recordLoginDay(ws.login).catch(() => {});
    return;
  }
  if (!ws.login) return;
  if (!checkRate(ws.login)) { ws.send(JSON.stringify({ type: 'error', payload: { error: 'Слишком быстро' } })); return; }
  if (type === 'ping') { ws.send(JSON.stringify({ type: 'pong', payload: { t: Date.now() } })); return; }
  if (type === 'activeChat') {
    ws.currentChatId = payload?.chatId || null;
    if (ws.currentChatId) {
      const chat = await chatsCol.findOne({ _id: ws.currentChatId, members: ws.login });
      if (!chat) { ws.currentChatId = null; return; }
      const msgs = await messagesCol.find({ chatId: ws.currentChatId, sender: { $ne: ws.login }, deleted: { $ne: true } }).toArray();
      await markReadForUser(ws.currentChatId, ws.login, msgs);
    }
    return;
  }
  if (type === 'delivered') { const { messageId } = payload || {}; if (!messageId) return; await messagesCol.updateOne({ _id: messageId }, { $addToSet: { deliveredTo: ws.login } }); return; }
  if (type === 'newMessage') {
    const { chatId, text, replyTo, clientId, fileId, forwardFrom } = payload || {};
    const r = await processNewMessage(chatId, ws.login, text, clientId, replyTo, fileId, forwardFrom);
    if (r.error) { ws.send(JSON.stringify({ type: 'error', payload: { clientId, error: r.error } })); return; }
    if (r.duplicate) ws.send(JSON.stringify({ type: 'messageAck', payload: { clientId, id: r.message.id } }));
    return;
  }
  if (type === 'deleteMessage') {
    const { messageId } = payload || {};
    const msg = await messagesCol.findOne({ _id: messageId });
    if (!msg || msg.deleted) return;
    const chat = await chatsCol.findOne({ _id: msg.chatId });
    if (!chat) return;
    const isAuthor = msg.sender === ws.login;
    const isAdmin = chat.type === 'group' && ((chat.admins || []).includes(ws.login) || chat.owner === ws.login);
    if (!isAuthor && !isAdmin) return;
    // НОВОЕ: проверка времени удаления (унифицировано с REST)
    if (isAuthor && (Date.now() - new Date(msg.timestamp).getTime() > DELETE_WINDOW_MS)) {
      ws.send(JSON.stringify({ type: 'error', payload: { error: 'Время на удаление истекло' } }));
      return;
    }
    await messagesCol.updateOne({ _id: messageId }, { $set: { deleted: true } });
    await maybeDeleteFiles([msg.fileId]);
    if (chat.lastMessage?._id === messageId) await updateChatLastMessage(msg.chatId);
    const out = { type: 'deleteMessage', payload: { messageId, chatId: msg.chatId } };
    chat.members.forEach(u => sendToUser(u, out));
    chat.members.forEach(u => cache.del('chats:' + u));
    return;
  }
  if (type === 'toggleReaction') { const { messageId, emoji } = payload || {}; const r = await toggleReaction(messageId, emoji, ws.login); if (r.error) ws.send(JSON.stringify({ type: 'error', payload: { error: r.error } })); return; }
  if (type === 'typing') {
    const { chatId, text } = payload || {};
    if (!chatId) return;
    // DEBOUNCE: не чаще раза в 2 секунды на пользователя+чат
    const key = ws.login + ':' + chatId;
    const last = typingDebounce.get(key) || 0;
    if (Date.now() - last < 2000) return;
    typingDebounce.set(key, Date.now());
    const chat = await chatsCol.findOne({ _id: chatId });
    if (!chat || !chat.members.includes(ws.login)) return;
    const user = await usersCol.findOne({ login: ws.login }, { projection: { nickname: 1, login: 1 } });
    if (!user) return;
    const out = { type: 'typing', payload: { chatId, login: ws.login, nickname: user.nickname || user.login, text: String(text || '').slice(0, 200) } };
    chat.members.forEach(u => { if (u === ws.login) return; sendToUser(u, out); });
    return;
  }
  if (type === 'deleteChat') {
    const { chatId } = payload || {};
    const chat = await chatsCol.findOne({ _id: chatId });
    if (!chat || !chat.members.includes(ws.login)) return;
    if (chat.type === 'group' && chat.owner !== ws.login) return;
    const msgs = await messagesCol.find({ chatId }, { projection: { fileId: 1 } }).toArray();
    await messagesCol.deleteMany({ chatId });
    await maybeDeleteFiles(msgs.map(m => m.fileId));
    await chatsCol.deleteOne({ _id: chatId });
    await invitesCol.deleteMany({ chatId });
    await foldersCol.updateMany({ owner: ws.login }, { $pull: { chatIds: chatId } });
    const out = { type: 'chatDeleted', payload: { chatId } };
    chat.members.forEach(u => sendToUser(u, out));
    chat.members.forEach(u => cache.del('chats:' + u));
    return;
  }
}

// Heartbeat (упрощённый — один механизм)
setInterval(() => {
  const now = Date.now();
  for (const [login, set] of clients) {
    for (const ws of set) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (now - ws.lastPong > 45000) { try { ws.terminate(); } catch {} continue; }
      try { ws.send(JSON.stringify({ type: 'ping', payload: { t: now } })); } catch {}
    }
  }
}, 8000);

// ═══════════ SPA FALLBACK ═══════════
app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  if (req.path.startsWith('/api/')) return next();
  res.setHeader('Cache-Control', 'no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use((err, req, res, next) => {
  logger.error('Express error:', { method: req.method, path: req.path, err: err.message });
  if (!res.headersSent) res.status(500).json({ error: 'Ошибка сервера' });
});

process.on('unhandledRejection', e => logger.error('unhandledRejection:', { err: e?.message || e }));
process.on('uncaughtException', e => {
  logger.error('uncaughtException:', { err: e?.message || e });
  setTimeout(() => process.exit(1), 500);
});

// ═══════════ GRACEFUL SHUTDOWN ═══════════
let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`Received ${signal}, shutting down gracefully...`);
  // Закрываем WS с drain
  wss.clients.forEach(ws => {
    try { ws.close(1001, 'Server shutting down'); } catch {}
  });
  // Даём 5 секунд на завершение
  const shutdownTimer = setTimeout(() => {
    logger.warn('Forced shutdown after timeout');
    process.exit(1);
  }, 5000);
  try {
    await mongoClient.close();
    logger.info('MongoDB closed');
  } catch (e) {
    logger.error('MongoDB close error:', { err: e.message });
  }
  clearTimeout(shutdownTimer);
  server.close(() => {
    logger.info('HTTP server closed');
    process.exit(0);
  });
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// ═══════════ ЗАПУСК ═══════════
(async () => {
  await connectDB();
  server.listen(PORT, () => {
    logger.info(`Криста.Net v${VERSION} · порт ${PORT}`);
    logger.info(`MongoDB / ${DB_NAME}`);
    logger.info(`Файлы: ${tgBot ? 'ON' : 'OFF'}`);
    logger.info(`Бот: @${botUsername}`);
    logger.info(`Health: ${BASE_URL}/health`);
    logger.info(`Metrics: ${BASE_URL}/metrics`);
  });
})();
