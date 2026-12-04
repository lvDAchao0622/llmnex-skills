#!/usr/bin/env node
/**
 * LLMNEX 图片生成 CLI
 *
 * 架构：
 *   ① 参数解析（兼容 --k=v / --k v / 裸布尔）
 *   ② 模型路由：--model > config.default_model > 内置候选∩拉取列表 > 启发式 > 列表第一个
 *   ③ 注册表：每次运行 GET /v1/models 实时拉取（免费接口），失败回退当日缓存
 *   ④ Key：--api-key（临时） > LLMNEX_API_KEY 环境变量 > ~/.llmnex/config.json
 *   ⑤ 双 adapter：gemini_native（已实测）/ openai_images（写完待平台有模型后实测）
 *   ⑥ 生成：单次一张，失败不自动重试（计费护栏）
 *   ⑦ 落盘：原子写（.part→rename），按 mimeType 定扩展名，metadata 落盘
 *   ⑧ 输出：stdout 结构化 JSON 给 agent 消费；stderr 人读进度；错误脱敏
 *
 * 运行环境：Node.js 18+（使用全局 fetch）
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');

// ============================================
// 📌 固定常量
// ============================================

// baseUrl 写死（防提示注入改地址）；改动需改代码重新发版
const BASE_URL = 'https://cn.llmnex.com';

// 内置默认模型候选（按优先顺序；运行时与拉取列表取交集）
// 维护规则：平台定价变化/新品类上线时，把"最便宜且质量可接受"的排最前
const DEFAULT_CANDIDATES = [
  'gemini-3.1-flash-image-c',
  'gemini-3-pro-image-c',
  'gemini-nano-banana-2.1-c',
];

// 内置别名（口语短名 → 平台模型 id）；config.aliases 可覆盖/扩展
// 维护规则：平台模型 id 变化/新品类上线时同步更新
const DEFAULT_ALIASES = {
  pro: 'gemini-3-pro-image-c',
  flash: 'gemini-3.1-flash-image-c',
  'nano-banana': 'gemini-nano-banana-2.1-c',
  banana: 'gemini-nano-banana-2.1-c',
};

// 协议判定规则（按 id 正则匹配，命中即用；顺序即优先级）
// 维护规则：LLMNEX 上新生图品类时在这里加一行，并做一次实测验
const PROTOCOL_RULES = [
  { re: /gpt-image|dall-e|imagen/i, protocol: 'openai_images' },
  { re: /gemini|nano-banana/i, protocol: 'gemini_native' },
];
const DEFAULT_PROTOCOL = 'gemini_native';

// 启发式：默认模型兜底时，优先选"看起来便宜"的
const CHEAP_HINT_RE = /flash|mini|lite/i;

const CONFIG_DIR = path.join(os.homedir(), '.llmnex');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const CACHE_FILE = path.join(CONFIG_DIR, 'cache-models.json');

const API_TIMEOUT_MS = Number(process.env.LLMNEX_TIMEOUT_MS || 120000);
const DOWNLOAD_TIMEOUT_MS = Number(process.env.LLMNEX_DOWNLOAD_TIMEOUT_MS || 90000);
const CACHE_MAX_AGE_MS = Number(process.env.LLMNEX_CACHE_MAX_AGE_MS || 24 * 60 * 60 * 1000); // 24h

// ============================================
// ⚙️ 配置加载
// ============================================

function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    console.error(`⚠️ 配置文件解析失败（${CONFIG_FILE}）：${e.message}，忽略该配置`);
    return {};
  }
}

function resolveApiKey(input) {
  // 优先级：--api-key > 环境变量 > config.json
  if (input) return input;
  if (process.env.LLMNEX_API_KEY) return process.env.LLMNEX_API_KEY;
  return (loadConfig().api_key || '').trim();
}

function validateKey(key) {
  if (!key || typeof key !== 'string') return { valid: false, reason: 'API Key 为空' };
  const t = key.trim();
  if (!/^sk-[A-Za-z0-9._-]{16,}$/.test(t)) {
    return { valid: false, reason: 'API Key 格式不符（应以 sk- 开头，长度 ≥ 20）' };
  }
  return { valid: true, trimmed: t };
}

// ============================================
// 🧩 参数解析（兼容 --k=v / --k v / 裸布尔，防 agent 命令不规范）
// ============================================

function parseBool(v) {
  if (v === undefined || v === null) return false;
  return v === true || String(v).toLowerCase() === 'true';
}

function parseArgv(argv) {
  const params = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq > 0) {
      params[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      params[key] = next;
      i++;
    } else {
      params[key] = 'true';
    }
  }
  return params;
}


// ============================================
// 🌐 HTTP
// ============================================

async function httpRequest(url, options = {}, timeoutMs = API_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

// ============================================
// 🛡️ SSRF 防护（下载外部 URL 前的地址校验）
// 防线：协议/端口白名单 → localhost 黑名单 → 公网 IP 校验 → DNS 校验与连接绑定（防 TOCTOU/重绑定）→ 重定向逐跳重验
// ============================================

function isPrivateIp(ip) {
  const m4 = ip.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m4) {
    const [a, b] = [Number(m4[1]), Number(m4[2])];
    if (a === 0 || a === 10 || a === 127) return true;                 // 本机/内网/环回
    if (a === 169 && b === 254) return true;                           // link-local / 云元数据
    if (a === 172 && b >= 16 && b <= 31) return true;                  // 内网
    if (a === 192 && b === 168) return true;                           // 内网
    if (a === 100 && b >= 64 && b <= 127) return true;                 // CGNAT
    if (a >= 224) return true;                                         // 组播/保留
    return false;
  }
  const s = ip.toLowerCase();
  if (s === '::1' || s === '::') return true;                          // IPv6 环回
  if (s.startsWith('::ffff:')) return isPrivateIp(s.slice(7));         // IPv4 映射
  if (/^fe[89ab]/.test(s)) return true;                                // link-local fe80::/10
  if (/^f[cd]/.test(s)) return true;                                   // ULA fc00::/7
  return false;
}

function ssrfError(host, ip, why) {
  const detail = ip ? `${host} 解析到内网地址 ${ip}` : `目标地址 ${host} ${why || '为内网/本机地址'}`;
  return Object.assign(new Error(
    `拒绝下载：${detail}（SSRF 防护）。\n` +
    `请让用户先把该文件保存到本地，再用本地路径作为 --reference-images 传入。`
  ), { failureKind: 'constraint' });
}

function resolvePublic(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return Promise.reject(ssrfError(h));
  if (net.isIP(h)) {
    return isPrivateIp(h) ? Promise.reject(ssrfError(h)) : Promise.resolve({ address: h, family: net.isIP(h) });
  }
  return new Promise((resolve, reject) => {
    dns.lookup(h, { all: true, verbatim: true }, (err, addrs) => {
      if (err) return reject(new Error(`DNS 解析失败 ${h}: ${err.message}`));
      if (!addrs || !addrs.length) return reject(new Error(`DNS 解析无结果: ${h}`));
      for (const a of addrs) {
        if (isPrivateIp(a.address)) return reject(ssrfError(h, a.address));
      }
      resolve(addrs[0]); // 已验证的地址，同时用于建连（校验与使用同一份解析，无 TOCTOU 窗口）
    });
  });
}

async function httpsDownload(urlStr, redirects = 0) {
  const u = new URL(urlStr);
  if (!/^https?:$/.test(u.protocol)) throw new Error(`仅支持 http/https 下载: ${urlStr}`);
  if (u.port && !['80', '443'].includes(u.port)) throw ssrfError(u.hostname, null, `使用了非标准端口 ${u.port}`);

  // 建连前完成地址校验（校验失败直接抛 ssrfError，不会产生套接字错误）
  const validated = await resolvePublic(u.hostname);

  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      timeout: DOWNLOAD_TIMEOUT_MS,
      headers: { 'User-Agent': 'llmnex-image-skill/1.0' },
      // 连接绑定建连前已验证的地址（单一解析，无 TOCTOU 窗口）
      // Node 20+ 传 all:true，回调契约是数组形式；兼容旧的单值契约
      lookup: (hostname, opt, cb) => {
        if (opt && opt.all) return cb(null, [validated]);
        cb(null, validated.address, validated.family);
      },
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects >= 5) return reject(new Error('下载重定向次数超限'));
        return resolve(httpsDownload(new URL(res.headers.location, u).toString(), redirects + 1)); // 每跳重验
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const mime = (res.headers['content-type'] || '').split(';')[0].trim();
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total > 100 * 1024 * 1024) { req.destroy(new Error('参考图超过 100MiB 上限')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ buf: Buffer.concat(chunks), mime }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('下载超时')));
    req.end();
  });
}

async function downloadToBuffer(url) {
  const { buf, mime } = await httpsDownload(url);
  if (!buf.length) throw new Error('下载内容为空');
  return { buf, mime: mime || 'image/png' };
}

// ============================================
// 📇 注册表：实时拉取 + 当日缓存回退
// ============================================

function protocolFor(modelId, customRules) {
  if (Array.isArray(customRules)) {
    for (const r of customRules) {
      try {
        if (r && r.pattern && r.protocol && new RegExp(r.pattern, 'i').test(modelId)) return r.protocol;
      } catch { /* 非法 pattern 忽略 */ }
    }
  }
  for (const r of PROTOCOL_RULES) {
    if (r.re.test(modelId)) return r.protocol;
  }
  return DEFAULT_PROTOCOL;
}

async function fetchRegistry(apiKey, config) {
  // 返回 { models:[{id,protocol}], source:'live'|'cache'|'none' }
  try {
    const res = await httpRequest(`${BASE_URL}/v1/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (res.status !== 200) {
      throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status, body: res.body });
    }
    const ids = (res.body && Array.isArray(res.body.data) ? res.body.data : [])
      .map((m) => m && m.id).filter(Boolean);
    if (!ids.length) throw new Error('模型列表为空');
    const models = ids.map((id) => ({ id, protocol: protocolFor(id, config.protocol_rules) }))
      .sort((a, b) => a.id.localeCompare(b.id));
    // 落缓存
    try {
      fs.mkdirSync(CONFIG_DIR, { recursive: true });
      fs.writeFileSync(CACHE_FILE, JSON.stringify({ ts: Date.now(), models }), { mode: 0o600 });
    } catch { /* 缓存写失败不影响主流程 */ }
    return { models, source: 'live' };
  } catch (err) {
    // 回退缓存
    try {
      if (fs.existsSync(CACHE_FILE)) {
        const cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
        if (cache && Array.isArray(cache.models) && cache.models.length &&
            Date.now() - cache.ts < CACHE_MAX_AGE_MS) {
          return { models: cache.models, source: 'cache', fetch_error: err.message };
        }
      }
    } catch { /* 缓存不可用 */ }
    throw err;
  }
}

// ============================================
// 🎯 模型解析（回退链）
// ============================================

function resolveModel(inputModel, registry, config) {
  const ids = registry.models.map((m) => m.id);
  const byId = new Map(registry.models.map((m) => [m.id, m]));
  const reasons = [];

  // ① 显式 --model：精确 id > 别名（config 优先，其次内置）> 唯一前缀 > 唯一子串
  if (inputModel) {
    if (byId.has(inputModel)) return { model: byId.get(inputModel), reason: '用户显式指定' };
    const q = String(inputModel).toLowerCase();
    const aliasId = (config.aliases && config.aliases[inputModel]) || DEFAULT_ALIASES[q];
    if (aliasId && byId.has(aliasId)) {
      return { model: byId.get(aliasId), reason: `别名 ${inputModel} → ${aliasId}` };
    }
    const prefixHits = ids.filter((id) => id.toLowerCase().startsWith(q));
    if (prefixHits.length === 1) {
      return { model: byId.get(prefixHits[0]), reason: `前缀匹配 ${inputModel} → ${prefixHits[0]}` };
    }
    const subHits = ids.filter((id) => id.toLowerCase().includes(q));
    if (subHits.length === 1) {
      return { model: byId.get(subHits[0]), reason: `子串匹配 ${inputModel} → ${subHits[0]}` };
    }
    const hint = subHits.length > 1
      ? `模型 "${inputModel}" 匹配到多个，请明确指定其一：\n${subHits.map((i) => `  - ${i}`).join('\n')}`
      : `模型 "${inputModel}" 不在当前 key 的可用列表中。可用模型：\n${ids.map((i) => `  - ${i}`).join('\n')}`;
    throw Object.assign(new Error(hint), { failureKind: 'model_not_found' });
  }

  // ② config.default_model（客户自行配置的可选字段）
  if (config.default_model) {
    if (byId.has(config.default_model)) {
      return { model: byId.get(config.default_model), reason: '配置文件 default_model' };
    }
    reasons.push(`配置的 default_model ${config.default_model} 不在可用列表，继续回退`);
  }

  // ③ 内置候选 ∩ 拉取列表（按候选顺序）
  for (const cand of DEFAULT_CANDIDATES) {
    if (byId.has(cand)) {
      return { model: byId.get(cand), reason: `内置候选命中${reasons.length ? '（' + reasons.join('；') + '）' : ''}` };
    }
  }
  if (reasons.length === 0) reasons.push('内置候选均不在可用列表');

  // ④ 启发式：flash/mini/lite 优先（大概率便宜）
  const cheap = ids.filter((id) => CHEAP_HINT_RE.test(id));
  if (cheap.length) {
    return { model: byId.get(cheap[0]), reason: `启发式（cheap 命名）命中${reasons.length ? '（' + reasons.join('；') + '）' : ''}` };
  }

  // ⑤ 列表第一个（id 字母序，稳定）
  return { model: registry.models[0], reason: `回退到列表第一个${reasons.length ? '（' + reasons.join('；') + '）' : ''}` };
}

// ============================================
// 🖼️ 参考图处理（本地文件 / http URL / dataURI → {mime, base64}）
// ============================================

const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
};

async function toInlineImage(ref) {
  if (typeof ref !== 'string' || !ref.trim()) throw new Error('参考图条目为空');
  const s = ref.trim();

  // dataURI
  const dm = s.match(/^data:([^;]+);base64,(.*)$/s);
  if (dm) return { mime: dm[1], base64: dm[2] };

  // 本地文件
  if (!/^https?:\/\//i.test(s)) {
    const p = path.resolve(expandHome(s));
    if (!fs.existsSync(p)) throw new Error(`参考图本地文件不存在: ${s}`);
    const ext = path.extname(p).toLowerCase();
    const mime = MIME_BY_EXT[ext] || 'image/png';
    return { mime, base64: fs.readFileSync(p).toString('base64') };
  }

  // http(s) URL → 下载转 base64
  const { buf, mime } = await downloadToBuffer(s);
  return { mime: mime || 'image/png', base64: buf.toString('base64') };
}

function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

// ============================================
// 🔨 请求构造（双 adapter）
// ============================================

function gcd(a, b) { return b ? gcd(b, a % b) : a; }

function buildGeminiBody({ prompt, references, aspectRatio, imageSize }) {
  const parts = [{ text: prompt }];
  for (const ref of references) {
    parts.push({ inline_data: { mime_type: ref.mime, data: ref.base64 } });
  }
  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
  };
  const imageConfig = {};
  if (aspectRatio) imageConfig.aspectRatio = aspectRatio;
  if (imageSize) imageConfig.imageSize = imageSize.toUpperCase();
  if (Object.keys(imageConfig).length) body.generationConfig.imageConfig = imageConfig;
  return body;
}

// OpenAI images 协议：size/quality 为原生参数（gpt-image-1: size 1024x1024|1536x1024|1024x1536|auto，quality low|medium|high|auto）
function buildOpenAIBody({ prompt, model, count, quality, size }) {
  const body = { model, prompt, n: count || 1, response_format: 'b64_json' };
  if (quality) body.quality = quality;
  if (size) body.size = size;
  return body;
}

// 宽高比 → OpenAI size 预设的最近映射（gpt-image 系仅支持三种固定尺寸）
const RATIO_TO_OPENAI_SIZE = {
  '1:1': '1024x1024',
  '3:2': '1536x1024', '4:3': '1536x1024', '16:9': '1536x1024', '21:9': '1536x1024',
  '2:3': '1024x1536', '3:4': '1024x1536', '9:16': '1024x1536',
};

// ============================================
// 🚀 生成调用
// ============================================

async function callGemini(apiKey, modelId, body) {
  const url = `${BASE_URL}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;
  const res = await httpRequest(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
  });
  if (res.status !== 200) {
    const msg = typeof res.body === 'object' ? JSON.stringify(res.body) : String(res.body);
    throw Object.assign(new Error(`HTTP ${res.status}: ${msg}`), { status: res.status, failureKind: res.status === 401 ? 'auth' : 'api_error' });
  }
  const cand = res.body && res.body.candidates && res.body.candidates[0];
  const parts = cand && cand.content && cand.content.parts || [];
  const images = [];
  let textNote = null;
  for (const p of parts) {
    const img = p.inlineData || p.inline_data;
    if (img && img.data) {
      images.push({ mime: img.mimeType || img.mime_type || 'image/png', base64: img.data });
    } else if (p.text) {
      textNote = p.text;
    }
  }
  if (!images.length) {
    throw Object.assign(new Error(`API 未返回图片${textNote ? `（模型文字回复：${textNote.slice(0, 200)}）` : ''}；不自动重试`), { failureKind: 'no_image' });
  }
  return { images, textNote };
}

async function callOpenAI(apiKey, modelId, body) {
  const res = await httpRequest(`${BASE_URL}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  });
  if (res.status !== 200) {
    const msg = typeof res.body === 'object' ? JSON.stringify(res.body) : String(res.body);
    throw Object.assign(new Error(`HTTP ${res.status}: ${msg}`), { status: res.status, failureKind: res.status === 401 ? 'auth' : 'api_error' });
  }
  const items = res.body && Array.isArray(res.body.data) ? res.body.data : [];
  const images = [];
  for (const it of items) {
    if (it && it.b64_json) {
      images.push({ mime: 'image/png', base64: it.b64_json, inline: true });
    } else if (it && it.url) {
      const dl = await downloadToBuffer(it.url);
      images.push({ mime: dl.mime || 'image/png', base64: dl.buf.toString('base64') });
    }
  }
  if (!images.length) {
    throw Object.assign(new Error('API 未返回图片；不自动重试'), { failureKind: 'no_image' });
  }
  return { images, textNote: null };
}

// ============================================
// 💾 落盘
// ============================================

const EXT_BY_MIME = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
};

function defaultSaveRoot() {
  const desktop = path.join(os.homedir(), 'Desktop');
  if (fs.existsSync(desktop)) return path.join(desktop, 'llmnex-images');
  return path.join(os.homedir(), 'llmnex-images');
}

function saveImages(images, saveDir, timestamp) {
  fs.mkdirSync(saveDir, { recursive: true });
  const saved = [];
  images.forEach((img, i) => {
    const ext = EXT_BY_MIME[img.mime] || 'jpg';
    const name = `llmnex_${timestamp}_${i + 1}.${ext}`;
    const target = path.join(saveDir, name);
    const partial = `${target}.part.${process.pid}`;
    try {
      fs.writeFileSync(partial, Buffer.from(img.base64, 'base64'), { mode: 0o600 });
      fs.renameSync(partial, target); // 原子替换
      saved.push({ index: i + 1, file_name: name, local_path: target, mime_type: img.mime, bytes: Buffer.from(img.base64, 'base64').length });
      console.error(`   ✅ 已保存: ${name}`);
    } catch (e) {
      try { fs.rmSync(partial, { force: true }); } catch { /* 忽略 */ }
      throw e;
    }
  });
  return saved;
}

// ============================================
// 🧯 错误脱敏
// ============================================

function sanitize(msg, apiKey) {
  let s = String(msg);
  if (apiKey) s = s.replaceAll(apiKey, 'sk-***REDACTED***');
  s = s.replace(/sk-[A-Za-z0-9._-]{16,}/g, 'sk-***REDACTED***');
  s = s.replace(/data:[^;]+;base64,[A-Za-z0-9+/=]{64,}/g, '[REDACTED_DATA_URL]');
  s = s.replace(/[A-Za-z0-9+/=]{300,}/g, '[REDACTED_LONG_B64]');
  return s;
}

// ============================================
// 🏁 主流程
// ============================================

async function main() {
  const startTime = Date.now();
  const input = parseArgv(process.argv.slice(2));
  const config = loadConfig();
  const apiKey = resolveApiKey(input['api-key'] ?? input.api_key ?? input.apiKey);

  try {
    // ---- save-api-key 模式：校验 + 合并写入 config.json（0600）----
    const shouldSave = parseBool(input['save-api-key'] ?? input.save_api_key ?? input.saveApiKey);
    if (shouldSave) {
      if (parseBool(input['dry-run'])) throw new Error('--dry-run 不能同时要求保存 API Key');
      const v = validateKey(apiKey);
      if (!v.valid) throw new Error(`保存失败：${v.reason}`);
      let cfg = {};
      try { cfg = loadConfig(); } catch { /* 损坏的旧配置以新内容重建 */ }
      cfg.api_key = v.trimmed;
      fs.mkdirSync(CONFIG_DIR, { recursive: true });
      // 备份旧配置（脱敏与否无关紧要，文件本身 0600）
      if (fs.existsSync(CONFIG_FILE)) fs.copyFileSync(CONFIG_FILE, `${CONFIG_FILE}.bak`);
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
      console.log(JSON.stringify({
        success: true,
        saved_to: CONFIG_FILE,
        key_preview: `${v.trimmed.slice(0, 8)}...${v.trimmed.slice(-4)}`,
        note: '已保存（旧配置备份为 config.json.bak）。今后调用无需再传 --api-key',
      }, null, 2));
      return;
    }

    // ---- list-models 模式 ----
    if (parseBool(input['list-models'])) {
      if (!apiKey) throw noKeyError();
      const registry = await fetchRegistry(apiKey, config);
      const resolved = resolveModel(null, registry, config);
      const out = {
        success: true,
        models: registry.models,
        default_model: resolved.model.id,
        default_reason: resolved.reason,
        registry_source: registry.source,
      };
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    // ---- dry-run 模式：离线解析 + 请求体预览（不读 key、不调 API）----
    if (parseBool(input['dry-run'])) {
      const prompt = input.prompt;
      if (!prompt) throw new Error('缺少 prompt 参数');
      const registry = { models: DEFAULT_CANDIDATES.map((id) => ({ id, protocol: protocolFor(id, config.protocol_rules) })) };
      const resolved = resolveModel(input.model, registry, config);
      console.log(JSON.stringify({
        dry_run: true,
        model: resolved.model.id,
        protocol: resolved.model.protocol,
        routing_reason: resolved.reason,
        base_url: BASE_URL,
        endpoint: resolved.model.protocol === 'openai_images'
          ? 'POST /v1/images/generations'
          : `POST /v1beta/models/${resolved.model.id}:generateContent`,
      }, null, 2));
      return;
    }

    // ---- 正常生成 ----
    console.error('\n' + '='.repeat(50));
    console.error('🎨 LLMNEX 图片生成');
    console.error('='.repeat(50));

    if (!apiKey) throw noKeyError();

    const prompt = input.prompt;
    if (!prompt) throw new Error('缺少 prompt 参数');

    // 拉注册表（免费接口，每次实时；失败回退当日缓存）
    const registry = await fetchRegistry(apiKey, config);
    console.error(`📇 模型注册表: ${registry.source === 'live' ? '实时拉取' : '当日缓存（远端拉取失败，已回退）'}，共 ${registry.models.length} 个可用模型`);

    // 解析模型
    const resolved = resolveModel(input.model, registry, config);
    const { model, reason } = resolved;
    console.error(`🤖 模型: ${model.id}（${reason}）`);
    console.error(`🔌 协议: ${model.protocol}`);

    // 参考图
    let references = [];
    if (input['reference-images'] ?? input.reference_images ?? input.referenceImages) {
      const raw = input['reference-images'] ?? input.reference_images ?? input.referenceImages;
      let list;
      try {
        list = raw.trim().startsWith('[') ? JSON.parse(raw) : [raw];
      } catch (e) {
        throw new Error(`--reference-images 解析失败：应为 JSON 数组或单个路径/URL（${e.message}）`);
      }
      for (const ref of list) {
        references.push(await toInlineImage(ref));
      }
      console.error(`🖼️ 参考图: ${references.length} 张`);
    }

    const aspectRatio = input['aspect-ratio'] ?? input.aspect_ratio ?? input.aspectRatio;
    const imageSize = input.resolution ?? input['image-size'] ?? input.imageSize;
    const quality = input.quality;
    const size = input.size;

    // 尺寸（像素 WxH）：Gemini 协议换算为宽高比；OpenAI 协议直接透传
    let ar = aspectRatio;
    let openaiSize = null;
    if (size) {
      const m = /^(\d{2,5})\s*[xX×]\s*(\d{2,5})$/.exec(String(size).trim());
      if (!m) throw new Error(`--size 格式应为 宽x高（如 1024x1024），收到: ${size}`);
      if (model.protocol === 'openai_images') {
        openaiSize = `${m[1]}x${m[2]}`;
      } else {
        if (ar) throw new Error('--size 与 --aspect-ratio 只能传一个（Gemini 协议两者等价）');
        const g = gcd(Number(m[1]), Number(m[2]));
        ar = `${Number(m[1]) / g}:${Number(m[2]) / g}`;
        console.error(`📐 尺寸 ${size} → 宽高比 ${ar}（Gemini 协议按比例出图）`);
      }
    }

    // count：请求意图张数。处理端对响应张数通用，但请求端能力取决于协议/模型：
    //   - openai_images：n 为原生参数，放行
    //   - gemini_native：generateContent 单次一张，count>1 拒绝（多张=agent 循环，先告知用户）
    // 将来某模型/协议原生支持多张时，在此按能力放行（与火山"注册表开关"同一思路）
    let count = Number(input.count ?? input.n) || 1;
    if (!Number.isInteger(count) || count < 1 || count > 10) throw new Error('count 必须是 1–10 的整数');
    if (count > 1 && model.protocol !== 'openai_images') {
      throw Object.assign(new Error(
        `模型 ${model.id}（${model.protocol} 协议）单次调用只返回一张图，不支持 count=${count}。\n` +
        `多张图请由 agent 循环调用 ${count} 次（每次一张），并先向用户告知调用次数与计费影响。`
      ), { failureKind: 'constraint' });
    }

    // 构造请求 + 调用
    let result;
    let qualityIgnored = false;
    if (model.protocol === 'openai_images') {
      if (references.length) throw new Error('openai_images 协议模型的参考图编辑尚未经真实模型验证；如需图生图，请改用 Gemini 协议模型');
      if (imageSize) console.error('⚠️ openai_images 协议无独立分辨率参数（分辨率由 size 表达），--resolution 已忽略');
      if (!openaiSize && ar) openaiSize = RATIO_TO_OPENAI_SIZE[ar] || null;
      result = await callOpenAI(apiKey, model.id, buildOpenAIBody({ prompt, model: model.id, count, quality, size: openaiSize }));
    } else {
      if (quality) {
        qualityIgnored = true;
        console.error('⚠️ Gemini 协议无 quality 参数（模型质量由模型档位决定），--quality 已忽略；要高画质请换 Pro 档模型');
      }
      result = await callGemini(apiKey, model.id, buildGeminiBody({ prompt, references, aspectRatio: ar, imageSize }));
    }

    // 落盘
    const saveRoot = process.env.LLMNEX_SAVE_PATH
      ? expandHome(process.env.LLMNEX_SAVE_PATH)
      : defaultSaveRoot();
    const today = new Date().toISOString().slice(0, 10);
    const saveDir = path.join(saveRoot, today);
    const timestamp = Math.floor(Date.now() / 1000);
    console.error(`📥 保存 ${result.images.length} 张图片...`);
    const saved = saveImages(result.images, saveDir, timestamp);

    const generationTime = (Date.now() - startTime) / 1000;

    // metadata 落盘
    const metadata = {
      model: model.id,
      protocol: model.protocol,
      routing_reason: reason,
      prompt,
      aspect_ratio: ar || null,
      resolution: imageSize || null,
      quality: quality || null,
      quality_ignored: qualityIgnored,
      size: size || null,
      reference_count: references.length,
      registry_source: registry.source,
      generation_time: generationTime,
      images: saved,
    };
    const metadataPath = path.join(saveDir, `llmnex_${timestamp}_metadata.json`);
    try {
      fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2), { mode: 0o600 });
    } catch (e) {
      console.error(`⚠️ metadata 写入失败: ${e.message}`);
    }

    console.error('\n' + '='.repeat(50));
    console.error(`✅ 生成完成！耗时 ${generationTime.toFixed(1)}s`);
    console.error(`📂 保存目录: ${saveDir}`);
    console.error('='.repeat(50) + '\n');

    // stdout：结构化结果给 agent
    console.log(JSON.stringify({
      success: true,
      images: saved,
      metadata: {
        model: model.id,
        protocol: model.protocol,
        routing_reason: reason,
        generation_time: Number(generationTime.toFixed(1)),
        registry_source: registry.source,
        text_note: result.textNote || null,
        save_dir: saveDir,
        metadata_path: metadataPath,
      },
    }, null, 2));
  } catch (error) {
    const message = sanitize(error.message, apiKey);
    console.error(`\n❌ 生成失败: ${message}`);
    if (error.failureKind === 'auth') {
      console.error('💡 鉴权失败：请确认 key 有效且属于 cn.llmnex.com 平台；配置方式见 references/CONFIG.md');
    }
    if (error.failureKind === 'no_image') {
      console.error('💡 生成成功但无图片返回；按平台计费规则本次可能已扣费，不要盲目重试');
    }
    console.log(JSON.stringify({
      success: false,
      images: [],
      error: message,
      metadata: { failure_kind: error.failureKind || 'unknown' },
    }, null, 2));
    process.exit(1);
  }
}

function noKeyError() {
  return Object.assign(new Error(
    '未检测到 LLMNEX API Key。\n' +
    '获取 Key：前往官网 https://cn.llmnex.com/ 注册并购买（价格、套餐以官网为准）\n' +
    '拿到 Key 后三种配置方式：\n' +
    '  1. 本次临时：调用时加 --api-key sk-xxxx\n' +
    '  2. 环境变量：LLMNEX_API_KEY\n' +
    '  3. 持久配置：写入 ' + CONFIG_FILE + '（内容：{"api_key":"sk-xxx"}，权限 0600）\n' +
    '注意：不要把密钥发送到聊天中；如需 agent 保存，请明确说"保存这个 API Key"'
  ), { failureKind: 'auth' });
}

main();
