// 图像生成本地客户端 —— WaveSpeed + SpicyAPI，零依赖 Node 服务（Node 18+）
// 启动：node server.js   然后打开 http://127.0.0.1:7860
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { exec } = require('child_process');
const zlib = require('zlib');
const library = require('./library'); // 素材库（GHIL 图库）
const styleBandit = require('./style-bandit'); // 造型轮换记录（style_memory.json）

const BASE_DIR = __dirname;
const ENV_PATH = path.join(BASE_DIR, '.env');
const OUTPUT_DIR = path.join(BASE_DIR, 'outputs');
const UPLOAD_DIR = path.join(BASE_DIR, 'uploads'); // 参考图的本地副本
const CACHE_DIR = path.join(OUTPUT_DIR, '.cache');
const THUMB_DIR = path.join(OUTPUT_DIR, '.thumbs'); // 历史缩略图（浏览器生成的 WebP，<原图名>.webp）
const PUBLIC_DIR = path.join(BASE_DIR, 'public');
const HISTORY_PATH = path.join(OUTPUT_DIR, 'history.json');
const FAV_PATH = path.join(OUTPUT_DIR, 'favorites.json');
const TASKS_PATH = path.join(OUTPUT_DIR, 'tasks.json');
const PRESETS_PATH = path.join(BASE_DIR, 'presets.json'); // 人物 / 提示词预设
const PRESET_HISTORY_DIR = path.join(BASE_DIR, 'preset_history'); // 预设每次保存的快照（图片在 uploads/ 里不会被删，快照只记 ref）
const PRESET_HISTORY_MAX = 500;
const REMOTE_CACHE_PATH = path.join(CACHE_DIR, 'remote-uploads.json');
const CATALOG_CACHE_PATH = path.join(CACHE_DIR, 'spicy-catalog.json');
const WS_CATALOG_CACHE_PATH = path.join(CACHE_DIR, 'wavespeed-catalog.json');
const PORT = Number(process.env.PORT) || 7860;
const HOST = process.env.HOST || '0.0.0.0'; // 0.0.0.0 = 局域网可访问；只想本机用就设 HOST=127.0.0.1
const MAX_UPLOAD = 200 * 1024 * 1024;

const WS_API = 'https://api.wavespeed.ai/api/v3';
const SPICY_API = 'https://api.spicyapi.ai/api/v1';
const SPICY_CATALOG = 'https://api.spicyapi.ai/console/v1/catalog/models?locale=en';

for (const d of [OUTPUT_DIR, UPLOAD_DIR, CACHE_DIR, THUMB_DIR, PRESET_HISTORY_DIR]) fs.mkdirSync(d, { recursive: true });

const PROVIDERS = {
  wavespeed: { name: 'WaveSpeed', env: 'WAVESPEED_API_KEY' },
  spicy: { name: 'SpicyAPI', env: 'SPICY_API_KEY' },
};

// ---------- 通用 ----------
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
const readJsonFile = (p, def) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return def; } };
const writeJsonFile = (p, v) => fs.writeFileSync(p, JSON.stringify(v, null, 2), 'utf8');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.json': 'application/json' };
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

// ---------- .env / Keys ----------
function readEnv() {
  const env = {};
  if (!fs.existsSync(ENV_PATH)) return env;
  for (const line of fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}
function getKey(provider = 'wavespeed') {
  const name = PROVIDERS[provider].env;
  return (readEnv()[name] || process.env[name] || '').trim();
}
function saveEnvVar(name, value) {
  let lines = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/) : [];
  let found = false;
  const re = new RegExp(`^\\s*${name}\\s*=`);
  lines = lines.map((l) => (re.test(l) ? ((found = true), `${name}=${value}`) : l));
  if (!found) lines.push(`${name}=${value}`);
  fs.writeFileSync(ENV_PATH, lines.filter((l) => l !== '').join('\n') + '\n', 'utf8');
}
const maskKey = (k) => (!k ? '' : k.length <= 12 ? '****' : `${k.slice(0, 6)}…${k.slice(-4)}`);
const keyStatus = () => Object.fromEntries(Object.keys(PROVIDERS).map((p) => [p, { has: !!getKey(p), masked: maskKey(getKey(p)), name: PROVIDERS[p].name }]));

// ---------- WaveSpeed API ----------
async function ws(method, urlPath, body) {
  const key = getKey('wavespeed');
  if (!key) throw httpError(400, '请先在设置里填写 WaveSpeed API Key');
  const res = await fetch(WS_API + urlPath, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { message: text }; }
  if (!res.ok || (json.code && json.code !== 200 && !(json.data && json.data.id))) {
    throw httpError(res.ok ? 502 : res.status, `WaveSpeed ${res.status}: ${json.message || json.error || text}`.slice(0, 600));
  }
  return json.data || json;
}

async function uploadWaveSpeed(buf, filename, contentType) {
  try {
    const d = await ws('POST', '/media/uploads', { filename, size: buf.length, content_type: contentType });
    const put = await fetch(d.upload.url, { method: d.upload.method || 'PUT', headers: d.upload.headers || {}, body: buf });
    if (!put.ok) throw new Error(`PUT ${put.status}`);
    return d.download_url;
  } catch (e) {
    if (e.status === 401 || e.status === 400) throw e;
    const fd = new FormData();
    fd.append('file', new Blob([buf], { type: contentType }), filename);
    const res = await fetch(`${WS_API}/media/upload/binary`, { method: 'POST', headers: { Authorization: `Bearer ${getKey('wavespeed')}` }, body: fd });
    const json = await res.json().catch(() => ({}));
    const url = json.data && json.data.download_url;
    if (!res.ok || !url) throw httpError(502, `WaveSpeed 上传失败：${json.message || res.status}（直传错误：${e.message}）`);
    return url;
  }
}

// ---------- SpicyAPI ----------
async function spicy(method, urlPath, body, headers = {}) {
  const key = getKey('spicy');
  if (!key) throw httpError(400, '请先在设置里填写 SpicyAPI Key');
  const res = await fetch(SPICY_API + urlPath, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { msg: text }; }
  if (res.status >= 400 || (json.code !== undefined && json.code !== 200)) {
    const e = httpError(res.status >= 400 ? res.status : 502, `SpicyAPI ${json.code || res.status}: ${json.msg || json.message || text}`.slice(0, 600));
    e.code = json.code;
    throw e;
  }
  return json.data;
}

async function uploadSpicy(buf, contentType) {
  if (!EXT[contentType]) throw httpError(400, `SpicyAPI 只接受 JPEG/PNG/WebP/GIF 参考图（当前 ${contentType}）`);
  if (buf.length > 10 * 1024 * 1024) throw httpError(413, 'SpicyAPI 单张参考图最大 10MB');
  const d = await spicy('POST', '/common/upload-url', { contentType, bytes: buf.length });
  const put = await fetch(d.uploadUrl, { method: d.method || 'PUT', headers: d.headers || { 'Content-Type': contentType }, body: buf });
  if (!put.ok) throw httpError(502, `SpicyAPI 上传失败 PUT ${put.status}`);
  const c = await spicy('POST', `/files/${encodeURIComponent(d.fileId)}/commit`);
  return c.uri;
}

// ---------- 参考图：本地保存 + 按平台缓存远端地址 ----------
// ref 形如 "u/<sha1>.png"（上传的图）或 "o/<文件名>"（历史输出）
function resolveRef(ref) {
  const m = /^([uo])\/([^/\\]+)$/.exec(String(ref || ''));
  if (!m) throw httpError(400, '无效的参考图');
  const dir = m[1] === 'u' ? UPLOAD_DIR : OUTPUT_DIR;
  const p = path.join(dir, m[2]);
  if (!fs.existsSync(p)) throw httpError(404, `参考图文件不存在：${m[2]}`);
  return { path: p, name: m[2], contentType: MIME[path.extname(p).toLowerCase()] || 'image/png' };
}
let remoteCache = readJsonFile(REMOTE_CACHE_PATH, {});
const REMOTE_TTL = { wavespeed: 6 * 86400e3, spicy: 20 * 3600e3 }; // WaveSpeed 保留 7 天，spicy:// 1 天
const preparing = new Map();
async function remoteUrl(provider, ref) {
  const k = `${provider}|${ref}`;
  const hit = remoteCache[k];
  if (hit && hit.exp > Date.now()) return hit.url;
  if (preparing.has(k)) return preparing.get(k);
  const job = (async () => {
    const r = resolveRef(ref);
    const buf = await fsp.readFile(r.path);
    const url = provider === 'spicy' ? await uploadSpicy(buf, r.contentType) : await uploadWaveSpeed(buf, r.name, r.contentType);
    remoteCache[k] = { url, exp: Date.now() + REMOTE_TTL[provider] };
    for (const [kk, v] of Object.entries(remoteCache)) if (v.exp < Date.now()) delete remoteCache[kk];
    writeJsonFile(REMOTE_CACHE_PATH, remoteCache);
    return url;
  })();
  preparing.set(k, job);
  try { return await job; } finally { preparing.delete(k); }
}

// ---------- 模型目录 ----------
const WS_RES_PRICE = [{ variant: '1k', amount: '0.02' }, { variant: '1.5k', amount: '0.02' }, { variant: '2k', amount: '0.035' }, { variant: '3k', amount: '0.079' }];
const WS_AR = ['1:1', '1:2', '2:1', '1:3', '3:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '9:21', '21:9'];
const wsCommon = [
  { name: 'resolution', type: 'enum', options: ['1k', '1.5k', '2k', '3k'], default: '2k', description: '1k 与 1.5k 同价；3k ≈ 830 万像素' },
  { name: 'output_format', type: 'enum', options: ['png', 'jpeg'], default: 'png' },
  { name: 'background', type: 'enum', options: ['auto', 'transparent', 'opaque'], default: 'auto', description: 'transparent 始终输出带透明通道的 PNG' },
];
// 在线目录拉不到（没有 Key / 断网且无缓存）时的兜底
const WS_FALLBACK = [{
  key: 'wavespeed/bytedance/seedream-v5.5', provider: 'wavespeed', group: 'WaveSpeed · bytedance', label: 'Seedream 5.5',
  t2i: {
    model: 'bytedance/seedream-v5.5', task: 't2i', hasPrompt: true, promptRequired: true,
    params: [{ name: 'aspect_ratio', type: 'enum', options: WS_AR, default: '1:1', required: true }, ...wsCommon],
    price: { variants: WS_RES_PRICE, perInput: 0 }, latency: 21,
  },
  edit: {
    model: 'bytedance/seedream-v5.5/edit', task: 'edit', hasPrompt: true, promptRequired: true,
    imageField: 'images', imageMulti: true, maxImages: 10,
    params: [{ name: 'aspect_ratio', type: 'enum', options: WS_AR, default: null, defaultLabel: '沿用图 1', description: '不选则沿用第 1 张参考图的比例' }, ...wsCommon],
    price: { variants: WS_RES_PRICE, perInput: 0.008 }, latency: 21,
  },
}];
// 在线目录只给基础价；已知按分辨率计价的模型用这里的价格表
const WS_PRICE = {
  'bytedance/seedream-v5.5': { variants: WS_RES_PRICE, perInput: 0 },
  'bytedance/seedream-v5.5/edit': { variants: WS_RES_PRICE, perInput: 0.008 },
};
// 旧版本写死的家族名 → 在线目录里的家族名（历史记录、网页草稿里还存着旧名）
const FAMILY_ALIAS = { 'wavespeed/seedream-v5.5': 'wavespeed/bytedance/seedream-v5.5' };

const IMAGE_FIELDS = ['image_urls', 'image_url', 'reference_image_urls', 'reference_image_url', 'images', 'image', 'reference_images'];
const SKIP_FIELDS = new Set(['prompt', 'mask_url', 'markup_url', 'loras', 'high_noise_loras', 'low_noise_loras', 'bounding_boxes', 'color_palette', 'control_image_url', 'texture_image_url', 'mesh_url', 'callBackUrl', 'hf_api_token']);
const KNOWN_TYPES = {
  seed: { type: 'integer', min: 0 }, num_outputs: { type: 'integer', min: 1, max: 4 }, negative_prompt: { type: 'string' },
  guidance_scale: { type: 'number', min: 0, max: 20 }, steps: { type: 'integer', min: 1, max: 100 }, strength: { type: 'number', min: 0, max: 1 },
  output_quality: { type: 'integer', min: 1, max: 100 }, width: { type: 'integer', min: 256 }, height: { type: 'integer', min: 256 },
};
const TASK_OF = { 'text-to-image': 't2i', 'image-to-image': 'edit', 'image-edit': 'edit' };

function catalogSpec(item, task) {
  const fields = item.inputFields || [];
  const imageField = IMAGE_FIELDS.find((f) => fields.includes(f)) || null;
  const params = [];
  for (const name of fields) {
    if (SKIP_FIELDS.has(name) || IMAGE_FIELDS.includes(name) || /_urls?$/.test(name)) continue;
    const spec = item.outputSpecs && item.outputSpecs[name];
    if (spec && Array.isArray(spec.enum)) params.push({ name, type: 'enum', options: spec.enum, default: null });
    else if (/^enable_|_fallback$|^auto_size$/.test(name)) params.push({ name, type: 'boolean', default: null });
    else if (KNOWN_TYPES[name]) params.push({ name, default: null, ...KNOWN_TYPES[name] });
  }
  const p = item.price || {};
  return {
    model: item.model, task, hasPrompt: fields.includes('prompt'), promptRequired: fields.includes('prompt') && task === 't2i',
    imageField: task === 'edit' ? imageField : null, imageMulti: imageField ? imageField.endsWith('s') : false,
    maxImages: imageField ? (imageField.endsWith('s') ? 10 : 1) : 0,
    params, price: { variants: p.variants || [], amount: p.amount, variant: p.variant, unit: p.unit },
    latency: item.typicalLatencySeconds && item.typicalLatencySeconds.p50, policyTier: item.policyTier, schemaLoaded: false,
  };
}

let catalog = { at: 0, families: [], error: null };
let catalogJob = null;
async function loadCatalog(force = false) {
  if (!force && catalog.families.length && Date.now() - catalog.at < 6 * 3600e3) return catalog;
  catalogJob ||= (async () => {
    const [w, s] = await Promise.all([loadWaveSpeedCatalog(), loadSpicyCatalog()]);
    catalog = { at: Date.now(), error: [w.error, s.error].filter(Boolean).join('；') || null, families: [...w.families, ...s.families] };
    applyParamDefaults(catalog.families);
    return catalog;
  })().finally(() => { catalogJob = null; });
  return catalogJob;
}

// 拉取在线目录，失败时用本地缓存
async function fetchCatalog(name, cachePath, fetcher) {
  try {
    const items = await fetcher();
    writeJsonFile(cachePath, { at: Date.now(), items });
    return { items, error: null };
  } catch (e) {
    const cached = readJsonFile(cachePath, null);
    return { items: cached ? cached.items : null, error: `获取 ${name} 模型列表失败：${e.message}${cached ? '（使用本地缓存）' : ''}` };
  }
}

// WaveSpeed：/models 返回全部模型及完整请求 schema（需要 Key），只取文生图和图生图
const WS_TASK = { 'text-to-image': 't2i', 'image-to-image': 'edit' };
async function loadWaveSpeedCatalog() {
  const { items, error } = await fetchCatalog('WaveSpeed', WS_CATALOG_CACHE_PATH, async () => {
    const d = await ws('GET', '/models');
    const list = Array.isArray(d) ? d : d.items || d.models || [];
    if (!list.length) throw new Error('目录为空');
    return list.filter((it) => WS_TASK[it.type]);
  });
  if (!items) return { families: WS_FALLBACK, error: getKey('wavespeed') ? error : null };
  const fams = new Map();
  for (const it of [...items].sort((a, b) => (b.sort_order || 0) - (a.sort_order || 0))) {
    const task = WS_TASK[it.type];
    const run = ((it.api_schema || {}).api_schemas || []).find((x) => x.type === 'model_run');
    const schema = run && run.request_schema;
    if (!schema || !schema.properties) continue;
    // 同一模型的文生图 / 编辑版本合成一个家族：.../text-to-image 与 .../edit，.../text-to-image-lora 与 .../edit-lora，.../sequential 与 .../edit-sequential
    const parts = it.model_id.split('/');
    const m = /^(?:text-to-image|image-to-image|image-edit|edit)(?:-(.+))?$/.exec(parts[parts.length - 1]);
    if (m) parts.splice(-1, 1, ...(m[1] ? [m[1]] : []));
    const fid = parts.join('/');
    const key = 'wavespeed/' + fid;
    const price = WS_PRICE[it.model_id] || { amount: it.base_price != null ? String(it.base_price) : undefined, variants: [] };
    const spec = schemaToSpec({ model: it.model_id, task, imageField: null, imageMulti: false, maxImages: 0, price }, schema);
    if (task === 'edit' && !spec.imageField) continue;
    // 必填字段里有本客户端填不了的（遮罩图、控制图等）就跳过
    const known = new Set(['prompt', spec.imageField, ...spec.params.map((x) => x.name)]);
    if ((schema.required || []).some((r) => !known.has(r))) continue;
    if (!fams.has(key)) fams.set(key, { key, provider: 'wavespeed', group: `WaveSpeed · ${parts[0]}`, label: parts.slice(1).join('/') || fid, t2i: null, edit: null });
    const f = fams.get(key);
    if (!f[task]) f[task] = spec;
  }
  const families = [...fams.values()];
  return families.length ? { families, error } : { families: WS_FALLBACK, error: error || 'WaveSpeed 目录里没有可用的图像模型' };
}

async function loadSpicyCatalog() {
  const { items, error } = await fetchCatalog('SpicyAPI', CATALOG_CACHE_PATH, async () => {
    const r = await fetch(SPICY_CATALOG);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return (await r.json()).data.items;
  });
  if (!items) return { families: [], error };
  const fams = new Map();
  for (const it of items) {
    if (it.modality !== 'image' || it.status !== 'live' || it.callable === false) continue;
    const task = (it.tasks || []).map((t) => TASK_OF[t]).find(Boolean);
    if (!task) continue;
    const key = 'spicy/' + (it.family || it.model);
    if (!fams.has(key)) fams.set(key, { key, provider: 'spicy', group: `SpicyAPI · ${it.provider || '其他'}`, label: it.familyDisplayName || it.family || it.model, rank: it.usageRank || 999, t2i: null, edit: null });
    const f = fams.get(key);
    const spec = catalogSpec(it, task);
    if (task === 'edit' && !spec.imageField) continue;
    // 同一家族多个编辑模型时，优先 /edit
    if (!f[task] || (task === 'edit' && it.model.endsWith('/edit') && !f.edit.model.endsWith('/edit'))) f[task] = spec;
    f.rank = Math.min(f.rank, it.usageRank || 999);
  }
  return { families: [...fams.values()].sort((a, b) => a.rank - b.rank), error };
}

// 我们自己定的默认参数，覆盖在线目录里的默认值（网页、agent 都按这个来）
const PARAM_DEFAULTS = {
  'wavespeed/bytedance/seedream-v5.5': { resolution: '1.5k' }, // 1k 与 1.5k 同价
};
function applyParamDefaults(families) {
  for (const f of families) {
    const d = PARAM_DEFAULTS[f.key]; if (!d) continue;
    for (const k of ['t2i', 'edit']) {
      if (!f[k]?.params) continue;
      f[k] = { ...f[k], params: f[k].params.map((p) => (p.name in d && (!p.options || p.options.includes(d[p.name])) ? { ...p, default: d[p.name] } : p)) };
    }
  }
}
applyParamDefaults(WS_FALLBACK);
function findFamily(key) {
  key = FAMILY_ALIAS[key] || key;
  return catalog.families.find((f) => f.key === key);
}

// 有 Key 时读取 SpicyAPI 的完整 inputSchema，得到准确的类型、默认值和范围
const schemaCache = new Map();
function schemaToSpec(base, schema) {
  const props = schema.properties || {};
  const required = new Set(schema.required || []);
  const pick = (p) => {
    for (const k of ['anyOf', 'oneOf']) if (Array.isArray(p[k])) { const s = p[k].find((x) => x.type !== 'null'); if (s) return { ...p, ...s }; }
    return p;
  };
  const params = [];
  let imageField = base.imageField, maxImages = base.maxImages, imageMulti = base.imageMulti;
  for (const [name, raw] of Object.entries(props)) {
    const p = pick(raw);
    let type = Array.isArray(p.type) ? p.type.find((t) => t !== 'null') : p.type;
    if (IMAGE_FIELDS.includes(name) && base.task === 'edit') {
      if (name === base.imageField || !imageField) {
        imageField = name; imageMulti = type === 'array';
        maxImages = imageMulti ? (p.maxItems || 10) : 1;
      }
      continue;
    }
    if (SKIP_FIELDS.has(name) || IMAGE_FIELDS.includes(name) || /_urls?$/.test(name) || p.format === 'uri' || /_images?$/.test(name) || p['x-accept'] || (p.items && p.items['x-accept'])) continue;
    const common = { name, default: p.default ?? null, required: required.has(name), description: p.description || '' };
    if (Array.isArray(p.enum)) params.push({ ...common, type: 'enum', options: p.enum.filter((v) => v !== null) });
    else if (type === 'boolean') params.push({ ...common, type: 'boolean' });
    else if (type === 'integer' || type === 'number') params.push({ ...common, type, min: p.minimum ?? p.exclusiveMinimum, max: p.maximum ?? p.exclusiveMaximum });
    else if (type === 'string') params.push({ ...common, type: 'string' });
  }
  return { ...base, params, imageField, imageMulti, maxImages, hasPrompt: 'prompt' in props, promptRequired: required.has('prompt'), schemaLoaded: true };
}
async function detailedSpec(spec) {
  if (!getKey('spicy')) return spec;
  if (schemaCache.has(spec.model)) return schemaCache.get(spec.model);
  const d = await spicy('GET', `/models/${encodeURIComponent(spec.model)}?includeSchema=1`);
  const find = (o, depth = 0) => {
    if (!o || typeof o !== 'object' || depth > 4) return null;
    if (o.inputSchema && o.inputSchema.properties) return o.inputSchema;
    for (const v of Object.values(o)) { const r = find(v, depth + 1); if (r) return r; }
    return null;
  };
  const schema = find(d);
  const out = schema ? schemaToSpec(spec, schema) : spec;
  schemaCache.set(spec.model, out);
  return out;
}

// ---------- 历史 ----------
let history = readJsonFile(HISTORY_PATH, []);
// histRev 每次历史/收藏变化 +1；配合 outputs 目录 mtime（外部新增/删除文件）组成签名，网页轮询发现变化就自动刷新
let histRev = 0;
const saveHistory = () => { histRev++; writeJsonFile(HISTORY_PATH, history); };
// 收藏：单独存一份文件名列表（不在 history.json 里的旧图也能收藏）
let favorites = new Set(readJsonFile(FAV_PATH, []));
const saveFavorites = () => { histRev++; writeJsonFile(FAV_PATH, [...favorites]); };
function historySig() {
  let m = 0; try { m = fs.statSync(OUTPUT_DIR).mtimeMs; } catch {}
  return `${histRev}-${m}`;
}
// WaveSpeed 的结果里没有扣费字段，用官方报价接口 POST /model/price 按实际参数算这一单的价格
// （返回原价 price 和账户折扣后的 discounted_price）。只看图片张数，不看图片内容，所以回填旧记录时用占位字符串
const quoteCache = new Map();
async function wsQuote(model, params, nImages, imageField = 'images') {
  const inputs = { ...(params || {}) };
  if (nImages) inputs[imageField] = Array.from({ length: nImages }, (_, i) => `ref${i}`);
  const key = JSON.stringify([model, inputs]);
  if (quoteCache.has(key)) return quoteCache.get(key);
  const d = await ws('POST', '/model/price', { model_id: model, inputs });
  if (d == null || d.price == null) throw new Error('报价接口没有返回价格');
  const q = { cost: String(d.discounted_price ?? d.price), cost_list: String(d.price), discount_rate: d.discount_rate };
  quoteCache.set(key, q);
  return q;
}
// 一次性迁移：outputs/.source_backfill.json 里列出的旧图，是从 agent 会话记录里确认过由 MCP 生成的
function applySourceBackfill() {
  const f = path.join(OUTPUT_DIR, '.source_backfill.json');
  if (!fs.existsSync(f)) return;
  const files = new Set(readJsonFile(f, []));
  let n = 0;
  for (const h of history) if (!h.source && files.has(h.file)) { h.source = 'mcp'; h.source_inferred = true; n++; }
  if (n) saveHistory();
  fs.renameSync(f, f + '.done');
  console.log(`已按会话记录标出 ${n} 张旧图为 agent 生成`);
}
// 启动后把没有费用的 WaveSpeed 旧记录按报价补上（写回 history.json，只做一次）
async function backfillWsCosts() {
  if (!getKey('wavespeed')) return;
  let n = 0;
  for (const h of history) {
    if (h.cost != null || !h.model || h.provider === 'spicy') continue;
    try {
      Object.assign(h, await wsQuote(h.model, h.params, (h.refs && h.refs.length ? h.refs : h.inputs || []).length), { cost_source: 'quote' });
      n++;
    } catch (e) { console.warn(`补费用失败 ${h.file}：${e.message}`); }
  }
  if (n) { saveHistory(); console.log(`已按 WaveSpeed 报价补上 ${n} 条旧记录的费用`); }
}
function listHistory() {
  const known = new Set(history.map((h) => h.file));
  const extra = [];
  for (const f of fs.readdirSync(OUTPUT_DIR)) {
    if (!/\.(png|jpe?g|webp|gif)$/i.test(f) || known.has(f)) continue;
    extra.push({ file: f, created_at: fs.statSync(path.join(OUTPUT_DIR, f)).mtime.toISOString() });
  }
  return [...history.filter((h) => fs.existsSync(path.join(OUTPUT_DIR, h.file))), ...extra]
    .map((h) => (FAMILY_ALIAS[h.family] ? { ...h, family: FAMILY_ALIAS[h.family] } : h))
    .map((h) => (favorites.has(h.file) ? { ...h, fav: true } : h))
    .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
}

// 把一段图片字节存进 uploads/，返回 ref（按内容去重）
async function storeUpload(buf, contentType) {
  const ext = EXT[contentType] || (contentType.split('/')[1] || 'png').replace('jpeg', 'jpg');
  const name = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 20) + '.' + ext;
  const p = path.join(UPLOAD_DIR, name);
  if (!fs.existsSync(p)) await fsp.writeFile(p, buf);
  return 'u/' + name;
}

// 旧版记录只存了 WaveSpeed 的参考图链接（约 7 天过期），启动时下载到本地
async function migrateOldRefs() {
  let changed = false;
  for (const h of history) {
    if (Array.isArray(h.refs) && h.refs.length) continue;
    const urls = (h.inputs || []).filter((u) => /^https?:/.test(u));
    if (!urls.length) continue;
    try {
      const refs = [];
      for (const u of urls) {
        const r = await fetch(u);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const ct = (r.headers.get('content-type') || 'image/png').split(';')[0];
        refs.push(await storeUpload(Buffer.from(await r.arrayBuffer()), ct));
      }
      h.refs = refs;
      changed = true;
    } catch (e) {
      console.warn(`旧记录 ${h.file} 的参考图下载失败（可能已过期）：${e.message}`);
    }
  }
  if (changed) { saveHistory(); console.log('已把旧记录的参考图保存到 uploads/'); }
}

// 删除一张历史图之前：如果别的记录把它当参考图，先复制一份到 uploads/ 并改写引用
async function detachRef(file) {
  const oldRef = 'o/' + file;
  const users = [...history, ...tasks].filter((x) => (x.refs || []).includes(oldRef));
  if (!users.length) return 0;
  const r = resolveRef(oldRef);
  const newRef = await storeUpload(await fsp.readFile(r.path), r.contentType);
  for (const x of users) {
    x.refs = x.refs.map((v) => (v === oldRef ? newRef : v));
    if (Array.isArray(x.inputs)) x.inputs = x.inputs.map((v) => (v === oldRef ? newRef : v));
    for (const f of x.files || []) if (Array.isArray(f.refs)) f.refs = f.refs.map((v) => (v === oldRef ? newRef : v));
  }
  for (const [k, v] of Object.entries(remoteCache)) if (k.endsWith('|' + oldRef)) remoteCache[k.replace(oldRef, newRef)] = v;
  writeJsonFile(REMOTE_CACHE_PATH, remoteCache);
  return users.length;
}

// ---------- 任务（服务端轮询并持久化，刷新页面/重启服务都不会丢） ----------
const GIVE_UP_MS = 30 * 60 * 1000;
const MAX_KEEP = 50;
let tasks = readJsonFile(TASKS_PATH, []);
const checking = new Set();
const lastAttempt = new Map();

function saveTasks() {
  const active = tasks.filter((t) => t.state === 'running');
  const rest = tasks.filter((t) => t.state !== 'running').slice(0, Math.max(0, MAX_KEEP - active.length));
  tasks = tasks.filter((t) => active.includes(t) || rest.includes(t));
  writeJsonFile(TASKS_PATH, tasks);
}

function pollInterval(t) {
  const age = Date.now() - t.submittedAt;
  return age < 60e3 ? 2000 : age < 5 * 60e3 ? 4000 : 10000;
}

// 查询一次远端状态，统一成 { status, done, failed, error, outputs:[{url|b64}], cost, inference_ms }
async function fetchRemote(t) {
  if ((t.provider || 'wavespeed') === 'spicy') {
    const d = await spicy('GET', `/jobs/recordInfo?taskId=${encodeURIComponent(t.id)}`);
    const assets = (d.output && d.output.assets) || [];
    const ready = d.state === 'succeeded' && assets.length && !assets.some((a) => a.pending);
    return {
      status: d.state === 'succeeded' && !ready ? 'saving' : d.state,
      done: ready,
      failed: ['failed', 'expired', 'canceled'].includes(d.state),
      error: [d.errorCode, d.errorMessage].filter(Boolean).join('：') || d.state,
      outputs: assets.filter((a) => a.url && !a.unavailable).map((a) => ({ url: a.url, mime: a.mime })),
      cost: d.cost, settled: d.settled,
      inference_ms: d.completedAt && d.createdAt ? Date.parse(d.completedAt) - Date.parse(d.createdAt) : null,
    };
  }
  const d = await ws('GET', `/predictions/${t.id}/result`);
  return {
    status: d.status,
    done: d.status === 'completed' && Array.isArray(d.outputs) && d.outputs.length > 0,
    failed: ['failed', 'cancelled', 'timeout', 'deleted'].includes(d.status),
    error: d.error || d.status,
    outputs: (d.outputs || []).map((o) => (/^https?:/.test(o) ? { url: o } : { b64: o })),
    inference_ms: d.timings && d.timings.inference,
  };
}

async function checkTask(t) {
  if (checking.has(t.id)) return;
  checking.add(t.id);
  lastAttempt.set(t.id, Date.now());
  try {
    const r = await fetchRemote(t);
    t.lastCheckAt = Date.now();
    t.checkErrors = 0;
    t.lastCheckError = null;
    t.wsStatus = r.status || t.wsStatus;
    if (r.cost !== undefined) { t.cost = r.cost; t.costSettled = r.settled; }
    if (r.done) {
      t.wsStatus = 'saving';
      t.inference_ms = r.inference_ms;
      t.files = await saveOutputs(t, r.outputs);
      t.state = 'done';
      t.finishedAt = Date.now();
      t.wsStatus = 'completed';
    } else if (r.failed) {
      t.state = 'failed';
      t.error = r.error;
      t.finishedAt = Date.now();
    }
  } catch (e) {
    t.checkErrors = (t.checkErrors || 0) + 1;
    t.lastCheckError = e.message;
    t.lastErrorAt = Date.now();
  } finally {
    if (t.state === 'running' && Date.now() - (t.recheckAt || t.submittedAt) > GIVE_UP_MS) t.state = 'stalled';
    checking.delete(t.id);
    saveTasks();
  }
}

setInterval(() => {
  for (const t of tasks) {
    if (t.state !== 'running' || !getKey(t.provider || 'wavespeed')) continue;
    if (Date.now() - (lastAttempt.get(t.id) || 0) >= pollInterval(t)) checkTask(t);
  }
}, 1000);

async function saveOutputs(t, outputs) {
  const files = [];
  const n = new Date();
  const p2 = (x) => String(x).padStart(2, '0');
  const stamp = `${n.getFullYear()}${p2(n.getMonth() + 1)}${p2(n.getDate())}_${p2(n.getHours())}${p2(n.getMinutes())}${p2(n.getSeconds())}`;
  const prefix = (t.label || 'image').toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'image';
  for (let i = 0; i < outputs.length; i++) {
    const out = outputs[i];
    let buf;
    let ext = EXT[out.mime] || (t.params && t.params.output_format === 'jpeg' && t.params.background !== 'transparent' ? 'jpg' : 'png');
    if (out.url) {
      const r = await fetch(out.url);
      if (!r.ok) throw httpError(502, `下载结果失败 ${r.status}`);
      buf = Buffer.from(await r.arrayBuffer());
      const ct = (r.headers.get('content-type') || '').split(';')[0];
      if (EXT[ct]) ext = EXT[ct];
    } else {
      buf = Buffer.from(out.b64.replace(/^data:[^,]+,/, ''), 'base64');
    }
    const file = `${prefix}_${stamp}_${t.id.replace(/^job_/, '').slice(0, 6)}${outputs.length > 1 ? '_' + i : ''}.${ext}`;
    await fsp.writeFile(path.join(OUTPUT_DIR, file), buf);
    const entry = {
      file, id: t.id, provider: t.provider, family: t.family, label: t.label, model: t.model,
      url: t.provider === 'spicy' ? null : out.url || null, // SpicyAPI 的链接 20 分钟就过期，不保存
      prompt: t.prompt, params: t.params, refs: t.refs || [], inputs: t.refs || [],
      cost: t.cost, cost_list: t.cost_list, discount_rate: t.discount_rate, cost_source: t.cost_source, source: t.source, inference_ms: t.inference_ms, created_at: new Date().toISOString(),
    };
    history = history.filter((h) => h.file !== file);
    history.unshift(entry);
    files.push(entry);
  }
  saveHistory();
  return files;
}

// 把前端传来的参数按 spec 校验/转换，只保留 spec 里声明过的字段
function cleanParams(spec, raw) {
  const out = {};
  for (const p of spec.params) {
    let v = raw ? raw[p.name] : undefined;
    if (v === undefined || v === null || v === '') {
      if (p.required && p.default !== null && p.default !== undefined) out[p.name] = p.default;
      continue;
    }
    if (p.type === 'enum') { if (!p.options.map(String).includes(String(v))) throw httpError(400, `参数 ${p.name} 的值无效：${v}`); v = p.options.find((o) => String(o) === String(v)); }
    else if (p.type === 'boolean') v = v === true || v === 'true';
    else if (p.type === 'integer' || p.type === 'number') {
      v = Number(v);
      if (!Number.isFinite(v)) throw httpError(400, `参数 ${p.name} 需要数字`);
      if (p.type === 'integer') v = Math.round(v);
    } else v = String(v);
    out[p.name] = v;
  }
  for (const p of spec.params) if (p.required && out[p.name] === undefined) throw httpError(400, `缺少必填参数 ${p.name}`);
  return out;
}

// ---------- HTTP ----------
function send(res, status, body, headers = {}) {
  let data = typeof body === 'string' ? body : JSON.stringify(body);
  const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers };
  // 大的 JSON（素材库目录约 1MB）压缩后再发，局域网里的电脑打开更快
  if (data.length > 64 * 1024 && /\bgzip\b/.test(res.req?.headers['accept-encoding'] || '')) { data = zlib.gzipSync(data); h['Content-Encoding'] = 'gzip'; }
  res.writeHead(status, h);
  res.end(data);
}
function readBody(req, limit = MAX_UPLOAD) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(httpError(413, '文件过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const b = await readBody(req, 5 * 1024 * 1024);
  try { return JSON.parse(b.toString('utf8') || '{}'); } catch { throw httpError(400, 'JSON 格式错误'); }
}
async function serveFile(res, root, rel, extraHeaders = {}) {
  const p = path.normalize(path.join(root, rel));
  if (!p.startsWith(root)) return send(res, 403, { error: 'forbidden' });
  try {
    const buf = await fsp.readFile(p);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(p).toLowerCase()] || 'application/octet-stream', ...extraHeaders });
    res.end(buf);
  } catch { send(res, 404, { error: 'not found' }); }
}

// 预设分类：同一个属性只写在一类里，避免互相矛盾
const PRESET_CATEGORIES = [
  { key: 'character', name: '人物', hint: '长相、五官、眼睛、肤色、身材、标志特征、天生发色（不写发型、服装、表情）' },
  { key: 'hair', name: '发型', hint: '发型结构、长度、卷度、刘海；染发时写发色（发饰写在配饰）' },
  { key: 'outfit', name: '服装', hint: '外穿主体：上衣、下装、连衣裙、制服、泳装，材质花纹' },
  { key: 'underwear', name: '内衣', hint: '文胸、内裤、成套内衣、睡衣、情趣内衣' },
  { key: 'legwear', name: '袜子鞋履', hint: '丝袜、长筒袜、袜子、鞋子' },
  { key: 'accessory', name: '配饰', hint: '首饰、颈圈、眼镜、发饰、包、手套' },
  { key: 'makeup', name: '妆容美甲', hint: '妆面风格、唇色、眼妆、美甲' },
  { key: 'pose', name: '动作表情', hint: '姿势、手部动作、视线方向、表情' },
  { key: 'scene', name: '场景', hint: '地点、背景、道具、时间、天气' },
  { key: 'camera', name: '镜头构图', hint: '景别、机位角度、留白' },
  { key: 'style', name: '风格光线', hint: '渲染风格、光线、画质' },
];
const normCategory = (c) => (PRESET_CATEGORIES.some((x) => x.key === c) ? c : 'character');
const loadPresets = () => readJsonFile(PRESETS_PATH, []).map((p) => ({
  ...p, category: normCategory(p.category), images: (p.images || []).filter((r) => { try { resolveRef(r); return true; } catch { return false; } }),
}));
// ---------- 预设版本记录 ----------
// 每次保存（网页或 agent）只要内容有变化，就把保存后的完整预设存成 preset_history/<毫秒时间戳>.json
const presetKey = (p) => `${p.category}\u0000${p.name}`;
const listPresetVersions = () => fs.readdirSync(PRESET_HISTORY_DIR).filter((f) => /^\d+\.json$/.test(f)).sort();
const readPresetVersion = (id) => readJsonFile(path.join(PRESET_HISTORY_DIR, `${id}.json`), null);
function snapshotPresets(presets, source, note) {
  const files = listPresetVersions();
  const last = files.length ? readJsonFile(path.join(PRESET_HISTORY_DIR, files[files.length - 1]), null) : null;
  if (last && JSON.stringify(last.presets) === JSON.stringify(presets)) return;
  let id = Date.now();
  while (fs.existsSync(path.join(PRESET_HISTORY_DIR, `${id}.json`))) id++;
  writeJsonFile(path.join(PRESET_HISTORY_DIR, `${id}.json`), { at: id, source, note: note || undefined, presets });
  for (const f of files.slice(0, Math.max(0, files.length + 1 - PRESET_HISTORY_MAX))) fs.unlinkSync(path.join(PRESET_HISTORY_DIR, f));
}
// 第一次运行时，把现有的 presets.json 存为起点版本
if (!listPresetVersions().length && fs.existsSync(PRESETS_PATH)) snapshotPresets(readJsonFile(PRESETS_PATH, []), 'initial', '开启版本记录时的原始内容');
// 两个版本之间哪些预设变了（按 类别+名字 对应）
function diffPresets(prev, cur) {
  const a = new Map((prev || []).map((p) => [presetKey(p), p]));
  const out = [];
  for (const p of cur) {
    const o = a.get(presetKey(p)); a.delete(presetKey(p));
    const base = { category: p.category, name: p.name };
    if (!o) { out.push({ ...base, kind: 'added' }); continue; }
    const what = [];
    if ((o.text || '') !== (p.text || '')) what.push('文字');
    const oi = o.images || [], ni = p.images || [];
    const addI = ni.filter((r) => !oi.includes(r)).length, delI = oi.filter((r) => !ni.includes(r)).length;
    if (addI) what.push(`+${addI} 张图`);
    if (delI) what.push(`-${delI} 张图`);
    if (!addI && !delI && oi.join() !== ni.join()) what.push('图片顺序');
    if (ni.some((r) => oi.includes(r) && ((o.image_notes || {})[r] || '') !== ((p.image_notes || {})[r] || ''))) what.push('图片说明');
    if (what.length) out.push({ ...base, kind: 'changed', what });
  }
  for (const o of a.values()) out.push({ category: o.category, name: o.name, kind: 'removed' });
  return out;
}

// 预设图片的默认说明 = 它生成时的提示词。uploads/ 里的文件按内容 sha1 命名，可以反查是哪张生成图
const hashedOutputs = new Set();
const outputByHash = new Map();
function promptForRef(ref) {
  const m = /^([uo])\/([^/\\]+)$/.exec(String(ref || ''));
  if (!m) return '';
  let file = m[2];
  if (m[1] === 'u') {
    const key = file.replace(/\.[^.]+$/, '');
    if (!outputByHash.has(key)) {
      for (const h of history) {
        if (hashedOutputs.has(h.file)) continue;
        hashedOutputs.add(h.file);
        try { outputByHash.set(crypto.createHash('sha1').update(fs.readFileSync(path.join(OUTPUT_DIR, h.file))).digest('hex').slice(0, 20), h.file); } catch {}
        if (outputByHash.has(key)) break;
      }
    }
    file = outputByHash.get(key);
    if (!file) return '';
  }
  return String(history.find((h) => h.file === file)?.prompt || '').trim();
}

// 预设图片统一存在 uploads/（u/...）；来自 outputs 的图先复制一份，删历史记录也不影响预设
// 图片说明存在 image_notes（{ ref: 说明 }）里，按 ref 对应，调整顺序不受影响。
// 传进来没有某张图的说明时，默认填它生成时的提示词；用户清空成 '' 就保持空
async function presetImages(list, notesIn) {
  const images = [], notes = {};
  const given = notesIn && typeof notesIn === 'object' ? notesIn : {};
  for (const ref of Array.isArray(list) ? list : []) {
    let r; try { r = resolveRef(ref); } catch { continue; }
    const u = String(ref).startsWith('u/') ? ref : await storeUpload(await fsp.readFile(r.path), r.contentType);
    if (images.includes(u)) continue;
    images.push(u);
    let n = ref in given ? given[ref] : u in given ? given[u] : undefined;
    if (n === undefined || n === null) n = promptForRef(ref) || promptForRef(u);
    notes[u] = String(n).trim().slice(0, 4000);
  }
  images.splice(10);
  for (const k of Object.keys(notes)) if (!images.includes(k)) delete notes[k];
  return { images, notes };
}

let uiState = null; // 网页最近一次上报的状态
let uiSeenAt = 0; // 网页最近一次轮询 / 上报的时间
let uiSeq = 0;
let uiApplied = 0;
let uiQueue = []; // [{seq, cmd}] 等网页执行的修改
const uiErrors = new Map();
function queueUiCommand(cmd) {
  uiQueue.push({ seq: ++uiSeq, cmd });
  if (uiQueue.length > 50) uiQueue = uiQueue.slice(-50);
  return uiSeq;
}

const routes = {
  'GET /api/config': async () => ({ keys: keyStatus() }),

  'GET /api/presets': async () => ({ presets: loadPresets(), categories: PRESET_CATEGORIES }),
  'POST /api/presets': async (req) => {
    const { presets, source, note } = await readJson(req);
    if (!Array.isArray(presets)) throw httpError(400, 'presets 必须是数组');
    const clean = [];
    for (const p of presets) {
      const { images, notes } = await presetImages(p?.images, p?.image_notes);
      const item = {
        category: normCategory(p?.category), name: String(p?.name || '').trim().slice(0, 40),
        text: String(p?.text || '').trim(), // 首尾空行由插入时统一添加
        images,
      };
      if (images.length) item.image_notes = notes;
      if (item.name && (item.text || item.images.length)) clean.push(item);
    }
    writeJsonFile(PRESETS_PATH, clean);
    try { snapshotPresets(clean, source === 'agent' ? 'agent' : 'web', String(note || '').slice(0, 200)); } catch (e) { console.error('预设快照失败：', e.message); }
    queueUiCommand({ presets: true }); // 让打开的网页刷新预设
    return { presets: clean };
  },
  // 版本列表（新的在前），每个版本带上相对前一版的改动
  'GET /api/presets/versions': async () => {
    const files = listPresetVersions();
    const versions = [];
    let prev = null;
    for (const f of files) {
      const v = readJsonFile(path.join(PRESET_HISTORY_DIR, f), null);
      if (!v) continue;
      versions.push({ id: v.at, at: v.at, source: v.source, note: v.note, count: v.presets.length, changes: prev ? diffPresets(prev, v.presets) : null });
      prev = v.presets;
    }
    return { versions: versions.reverse() };
  },
  'GET /api/presets/version': async (req, url) => {
    const id = String(url.searchParams.get('id') || '');
    if (!/^\d+$/.test(id)) throw httpError(400, 'bad id');
    const v = readPresetVersion(id);
    if (!v) throw httpError(404, '版本不存在');
    return v;
  },

  // ---------- 网页状态同步：agent（MCP）读取 / 修改当前页面的参考图、提示词、参数 ----------
  // 网页上报自己的当前状态
  'POST /api/ui/state': async (req) => {
    uiState = { ...(await readJson(req)), updatedAt: Date.now() };
    uiSeenAt = Date.now();
    return { ok: true };
  },
  // 网页轮询待执行的修改
  'GET /api/ui/poll': async () => {
    uiSeenAt = Date.now();
    return { cmds: uiQueue };
  },
  // 网页执行完修改后确认
  'POST /api/ui/ack': async (req) => {
    const { seq } = await readJson(req);
    uiApplied = Math.max(uiApplied, Number(seq) || 0);
    uiQueue = uiQueue.filter((c) => c.seq > uiApplied);
    return { ok: true };
  },
  // agent 读取页面状态
  'GET /api/ui/state': async () => ({
    connected: Date.now() - uiSeenAt < 5000,
    state: uiState,
    pending: uiQueue.length,
    presets: loadPresets(),
    categories: PRESET_CATEGORIES,
  }),
  // agent 提交修改，等网页执行完（最多 8 秒）再返回新状态
  'POST /api/ui/command': async (req) => {
    const cmd = await readJson(req);
    const connected = Date.now() - uiSeenAt < 5000;
    const seq = queueUiCommand(cmd);
    if (!connected) return { applied: false, queued: true, note: '网页没有打开，修改会在下次打开网页时生效', state: uiState };
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && uiApplied < seq) await new Promise((r) => setTimeout(r, 150));
    return { applied: uiApplied >= seq, state: uiState, error: uiErrors.get(seq) };
  },
  'POST /api/ui/error': async (req) => {
    const { seq, error } = await readJson(req);
    uiErrors.set(Number(seq), String(error || ''));
    if (uiErrors.size > 50) uiErrors.delete(uiErrors.keys().next().value);
    return { ok: true };
  },

  'POST /api/key': async (req) => {
    const { provider, key } = await readJson(req);
    if (!PROVIDERS[provider]) throw httpError(400, '未知平台');
    const k = String(key || '').trim();
    if (!k) throw httpError(400, 'API Key 不能为空');
    saveEnvVar(PROVIDERS[provider].env, k);
    if (provider === 'spicy') schemaCache.clear();
    if (provider === 'wavespeed') await loadCatalog(true).catch(() => {});
    return { keys: keyStatus() };
  },

  'GET /api/models': async (req, url) => {
    await loadCatalog(url.searchParams.get('refresh') === '1');
    return { families: catalog.families, error: catalog.error };
  },

  // 单个模型的详细参数（SpicyAPI 有 Key 时读取完整 schema）
  'GET /api/spec': async (req, url) => {
    await loadCatalog();
    const fam = findFamily(url.searchParams.get('family'));
    if (!fam) throw httpError(404, '未知模型');
    if (fam.provider !== 'spicy') return fam;
    const out = { ...fam };
    for (const k of ['t2i', 'edit']) {
      if (!fam[k]) continue;
      try { out[k] = await detailedSpec(fam[k]); } catch (e) { out[k] = { ...fam[k], schemaError: e.message }; }
    }
    return out;
  },

  // 浏览器把图片原样 POST 上来，先存到本地 uploads/
  'POST /api/refs': async (req) => {
    const buf = await readBody(req);
    if (!buf.length) throw httpError(400, '空文件');
    const ct = (req.headers['content-type'] || 'image/png').split(';')[0];
    if (!ct.startsWith('image/')) throw httpError(400, '只支持图片文件');
    return { ref: await storeUpload(buf, ct) };
  },

  // 提前把参考图传到当前平台（有缓存则秒回），生成时就不用等
  'POST /api/refs/prepare': async (req) => {
    const { provider, ref } = await readJson(req);
    if (!PROVIDERS[provider]) throw httpError(400, '未知平台');
    resolveRef(ref);
    if (!getKey(provider)) return { ok: true, local: true };
    await remoteUrl(provider, ref);
    return { ok: true };
  },

  'POST /api/generate': async (req) => {
    const b = await readJson(req);
    await loadCatalog();
    const fam = findFamily(b.family);
    if (!fam) throw httpError(400, '请选择模型');
    const refs = Array.isArray(b.refs) ? b.refs.filter(Boolean) : [];
    let spec = refs.length ? fam.edit : fam.t2i;
    if (!spec) throw httpError(400, refs.length ? `${fam.label} 不支持参考图编辑，请移除参考图` : `${fam.label} 需要至少 1 张参考图`);
    if (fam.provider === 'spicy') spec = await detailedSpec(spec).catch(() => spec);
    if (refs.length > spec.maxImages) throw httpError(400, `${fam.label} 最多 ${spec.maxImages} 张参考图`);
    const prompt = String(b.prompt || '').trim();
    if (spec.promptRequired && !prompt) throw httpError(400, '请输入提示词');
    const params = cleanParams(spec, b.params || {});
    const inputs = [];
    for (const r of refs) inputs.push(await remoteUrl(fam.provider, r));

    let id, status;
    if (fam.provider === 'spicy') {
      const input = { ...params };
      if (spec.hasPrompt && prompt) input.prompt = prompt;
      if (spec.imageField) input[spec.imageField] = spec.imageMulti ? inputs : inputs[0];
      const d = await spicy('POST', '/jobs/createTask', { model: spec.model, input }, { 'Idempotency-Key': crypto.randomUUID() });
      id = d.taskId; status = d.state;
      if (!id) throw httpError(502, '未返回任务 ID：' + JSON.stringify(d).slice(0, 300));
    } else {
      const payload = { ...params };
      if (spec.hasPrompt && prompt) payload.prompt = prompt;
      if (spec.imageField) payload[spec.imageField] = spec.imageMulti ? inputs : inputs[0];
      const d = await ws('POST', `/${spec.model}`, payload);
      id = d.id; status = d.status;
      if (!id) throw httpError(502, '未返回任务 ID：' + JSON.stringify(d).slice(0, 300));
    }
    const t = {
      id, provider: fam.provider, family: fam.key, label: fam.label, model: spec.model, prompt, refs, params,
      state: 'running', wsStatus: status || 'created', latency: spec.latency,
      submittedAt: Date.now(), lastCheckAt: Date.now(), checkErrors: 0,
      // 来源：MCP（agent）调用会带 X-GenStudio-Source: mcp，网页上点生成的没有
      source: String(req.headers['x-genstudio-source'] || '').toLowerCase() === 'mcp' ? 'mcp' : 'web',
    };
    if (fam.provider !== 'spicy') {
      // 报价不影响出图：失败就只是这张图没有费用
      wsQuote(spec.model, params, inputs.length, spec.imageField || 'images')
        .then((q) => { Object.assign(t, q, { cost_source: 'quote' }); saveTasks(); })
        .catch((e) => console.warn(`WaveSpeed 报价失败 ${id}：${e.message}`));
    }
    tasks.unshift(t);
    saveTasks();
    lastAttempt.set(t.id, Date.now());
    return t;
  },

  'GET /api/tasks': async () => ({ now: Date.now(), tasks, histSig: historySig() }),

  'POST /api/tasks/recheck': async (req) => {
    const { id } = await readJson(req);
    const t = tasks.find((x) => x.id === id);
    if (!t) throw httpError(404, '任务不存在');
    if (t.state === 'stalled') { t.state = 'running'; t.recheckAt = Date.now(); }
    await checkTask(t);
    return t;
  },

  'POST /api/tasks/dismiss': async (req) => {
    const { id, finished } = await readJson(req);
    tasks = finished ? tasks.filter((t) => t.state === 'running') : tasks.filter((t) => t.id !== id);
    saveTasks();
    return { ok: true };
  },

  'GET /api/history': async () => listHistory(),
  'GET /api/balance': async () => {
    const out = {};
    if (getKey('wavespeed')) { try { out.wavespeed = Number((await ws('GET', '/balance')).balance); } catch (e) { out.wavespeed_error = e.message; } }
    return out;
  },

  // 参考图 → 历史记录里的原图。o/ 直接对应；u/ 是按内容 sha1 存的副本（预设、删除后保留的参考图等），
  // 先按文件大小筛候选，再比 sha1，找到 outputs 里内容相同的那张
  'GET /api/ref-source': async (req, url) => {
    const ref = String(url.searchParams.get('ref') || '');
    const m = /^([uo])\/([^/\\]+)$/.exec(ref);
    if (!m || m[2].startsWith('.')) return { file: null };
    if (m[1] === 'o') return { file: fs.existsSync(path.join(OUTPUT_DIR, m[2])) ? m[2] : null };
    const up = path.join(UPLOAD_DIR, m[2]);
    if (!fs.existsSync(up)) return { file: null };
    const size = fs.statSync(up).size;
    const want = m[2].replace(/\.[^.]+$/, '');
    for (const f of fs.readdirSync(OUTPUT_DIR)) {
      if (!/\.(png|jpe?g|webp|gif)$/i.test(f)) continue;
      const p = path.join(OUTPUT_DIR, f);
      if (fs.statSync(p).size !== size) continue;
      const h = crypto.createHash('sha1').update(await fsp.readFile(p)).digest('hex').slice(0, want.length);
      if (h === want) return { file: f };
    }
    return { file: null };
  },

  // 浏览器缩好的缩略图（WebP）存进 outputs/.thumbs，之后 /thumbs/<原图名>.webp 直接读
  'PUT /api/thumb': async (req, url) => {
    const file = path.basename(String(url.searchParams.get('file') || ''));
    if (!file || file.startsWith('.') || !fs.existsSync(path.join(OUTPUT_DIR, file))) throw httpError(404, '原图不存在');
    const buf = await readBody(req, 2 * 1024 * 1024);
    if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') throw httpError(400, '不是 WebP');
    await fsp.writeFile(path.join(THUMB_DIR, file + '.webp'), buf);
    return { ok: true };
  },

  'POST /api/history/delete': async (req) => {
    const { file } = await readJson(req);
    const p = path.normalize(path.join(OUTPUT_DIR, String(file || '')));
    if (!p.startsWith(OUTPUT_DIR + path.sep)) throw httpError(400, 'bad file');
    const kept = fs.existsSync(p) ? await detachRef(path.basename(p)) : 0;
    if (fs.existsSync(p)) await fsp.unlink(p);
    await fsp.unlink(path.join(THUMB_DIR, path.basename(p) + '.webp')).catch(() => {});
    const name = path.basename(p);
    history = history.filter((h) => h.file !== file);
    saveHistory();
    if (favorites.delete(name)) saveFavorites();
    // 同步清理任务卡：去掉这张图；任务的图全删光了，任务卡也一起移除
    let tasksRemoved = 0;
    tasks = tasks.filter((t) => {
      if (!Array.isArray(t.files) || !t.files.some((f) => f.file === name)) return true;
      t.files = t.files.filter((f) => f.file !== name);
      if (t.files.length || t.state === 'running') return true;
      tasksRemoved++;
      return false;
    });
    saveTasks();
    // 这张图当参考图时上传到远端的缓存链接也作废
    const oldRef = 'o/' + name;
    let cacheChanged = false;
    for (const k of Object.keys(remoteCache)) if (k.endsWith('|' + oldRef)) { delete remoteCache[k]; cacheChanged = true; }
    if (cacheChanged) writeJsonFile(REMOTE_CACHE_PATH, remoteCache);
    return { ok: true, keptAsRef: kept, tasksRemoved };
  },

  'POST /api/favorite': async (req) => {
    const { file, fav } = await readJson(req);
    const name = path.basename(String(file || ''));
    if (!name || name.startsWith('.') || !fs.existsSync(path.join(OUTPUT_DIR, name))) throw httpError(404, '图片不存在');
    if (fav) favorites.add(name); else favorites.delete(name);
    saveFavorites();
    return { ok: true, fav: !!fav };
  },

  // ---------- 造型记录（explore–exploit，数据在 style_memory.json） ----------
  'GET /api/styles': async () => styleBandit.snapshot(),
  'POST /api/styles/update': async (req) => ({ style: styleBandit.updateStyle(await readJson(req)) }),
  'POST /api/styles/config': async (req) => { const b = await readJson(req); return { config: styleBandit.setConfig(b.config, !!b.reset) }; },
  'POST /api/styles/pin': async (req) => styleBandit.pin(await readJson(req)),

  // ---------- 素材库 ----------
  'GET /api/library': async (req, url) => library.summary(url.searchParams.get('agent') === '1'),
  'GET /api/library/catalog': async (req, url) => library.catalogView(String(url.searchParams.get('kind') || ''), url.searchParams.get('refresh') === '1'),
  'GET /api/library/search': async (req, url) => {
    const q = Object.fromEntries(url.searchParams);
    library.checkKind(q.kind);
    return library.search({ ...q, agent: q.agent === '1', favorites: q.favorites === '1' || q.favorites === 'true', random: q.random === '1' || q.random === 'true' });
  },
  // agent 用：从素材池随机抽 10–20 张（精简条目），填了 character 时跳过这个角色用过的素材
  'POST /api/library/pick': async (req) => {
    const b = await readJson(req);
    let exclude = [];
    if (b.character && !b.include_used) {
      const kind = (library.POOLS[b.pool] || {}).kind;
      exclude = Object.keys(styleBandit.libraryUsage(b.character)).filter((k) => k.startsWith(kind + '|')).map((k) => k.slice(kind.length + 1));
    }
    return library.pick({ ...b, exclude });
  },
  'POST /api/library/get': async (req) => {
    const { kind, ids } = await readJson(req);
    if (!Array.isArray(ids) || !ids.length) throw httpError(400, 'ids 不能为空');
    return { kind, items: library.getItems(kind, ids.slice(0, 20).map(String)) };
  },
  'POST /api/library/agent-hidden': async (req) => {
    const { kind, hidden } = await readJson(req);
    return { agent_hidden: library.setAgentHidden(kind, hidden) };
  },
  'POST /api/library/favorite': async (req) => {
    const { kind, id, ids, fav } = await readJson(req);
    return { favorites: library.setFavorite(kind, Array.isArray(ids) ? ids : [id], !!fav) };
  },
  'POST /api/library/excluded': async (req) => {
    const { kind, excluded } = await readJson(req);
    return { excluded: library.setExcluded(kind, excluded) };
  },
  // 上传图片到素材库（默认「我的」）：浏览器把图片原样 POST 上来，分类 / 名称 / 描述放在查询参数里
  'POST /api/library/upload': async (req, url) => {
    const q = Object.fromEntries(url.searchParams);
    const buf = await readBody(req, 50 * 1024 * 1024);
    return library.upload(q.kind || 'mine', { category: q.category, title: q.title, desc: q.desc, buf, contentType: req.headers['content-type'] });
  },
  // 从网址添加：服务器去下载这张图（浏览器跨域拿不到别的网站的图片字节）
  'POST /api/library/upload-url': async (req) => {
    const { kind, category, title, desc, url: src } = await readJson(req);
    let u; try { u = new URL(String(src || '').trim()); } catch { throw httpError(400, '网址无效'); }
    if (!/^https?:$/.test(u.protocol)) throw httpError(400, '只支持 http / https 网址');
    const r = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8', Referer: u.origin + '/' } })
      .catch((e) => { throw httpError(502, '下载失败：' + e.message); });
    if (!r.ok) throw httpError(502, `下载失败：对方返回 ${r.status}`);
    const ct = (r.headers.get('content-type') || '').split(';')[0].trim();
    if (!ct.startsWith('image/')) throw httpError(400, `这个网址不是图片（${ct || '未知类型'}），请在图片上右键「复制图片地址」`);
    if (Number(r.headers.get('content-length')) > 50 * 1024 * 1024) throw httpError(413, '图片超过 50MB');
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 50 * 1024 * 1024) throw httpError(413, '图片超过 50MB');
    const fallback = decodeURIComponent(u.pathname.split('/').pop() || '').replace(/\.[a-z0-9]{2,5}$/i, '');
    return library.upload(kind || 'mine', { category, title: title || (/^[\w\u4e00-\u9fa5 .（）()－]{1,60}$/.test(fallback) && !/^[0-9a-f_-]{16,}$/i.test(fallback) ? fallback : ''), desc, buf, contentType: ct });
  },
  // 把以前上传的参考图存进「我的」
  'POST /api/library/save-upload': async (req) => {
    const { id, category, title, desc } = await readJson(req);
    return library.saveUpload(String(id || ''), { category, title, desc });
  },
  'POST /api/library/delete': async (req) => {
    const { kind, id } = await readJson(req);
    return library.remove(kind, String(id || ''));
  },
  'POST /api/library/rename': async (req) => {
    const { kind, id, category, title, desc } = await readJson(req);
    return library.rename(kind, String(id || ''), { category, title, desc });
  },
  // 把素材图复制进 uploads/ 当参考图用（与上传的图一样按内容去重），返回 ref 和描述
  'POST /api/library/use': async (req) => {
    const { kind, id } = await readJson(req);
    library.checkKind(kind);
    const row = library.find(kind, String(id || ''));
    const p = library.fullPath(kind, row.id);
    let ct = library.contentType(p);
    if (!EXT[ct]) throw httpError(400, `这张素材的格式（${path.extname(p)}）不能直接当参考图，请转成 JPG/PNG/WebP`);
    return { ref: await storeUpload(await fsp.readFile(p), ct), title: row.title, description: row.desc || '', category: row.cat };
  },

  'POST /api/open-folder': async () => {
    const cmd = process.platform === 'win32' ? `explorer "${OUTPUT_DIR}"` : process.platform === 'darwin' ? `open "${OUTPUT_DIR}"` : `xdg-open "${OUTPUT_DIR}"`;
    exec(cmd);
    return { ok: true };
  },
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    const handler = routes[`${req.method} ${url.pathname}`];
    if (handler) return send(res, 200, await handler(req, url));
    if (await library.handleStatic(req, res, url)) return;
    if (req.method === 'GET' && url.pathname.startsWith('/outputs/')) {
      return serveFile(res, OUTPUT_DIR, decodeURIComponent(url.pathname.slice('/outputs/'.length)), { 'Cache-Control': 'max-age=31536000' });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/thumbs/')) {
      return serveFile(res, THUMB_DIR, path.basename(decodeURIComponent(url.pathname.slice('/thumbs/'.length))), { 'Cache-Control': 'max-age=31536000' });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/refs/')) {
      const r = resolveRef(decodeURIComponent(url.pathname.slice('/refs/'.length)));
      return serveFile(res, path.dirname(r.path), r.name, { 'Cache-Control': 'max-age=31536000' });
    }
    if (req.method === 'GET') return serveFile(res, PUBLIC_DIR, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname), { 'Cache-Control': 'no-cache' });
    send(res, 404, { error: 'not found' });
  } catch (e) {
    if (!e.status || e.status >= 500) console.error(e);
    send(res, e.status || 500, { error: e.message || String(e) });
  }
});

server.listen(PORT, HOST, () => {
  try { applySourceBackfill(); } catch (e) { console.warn('来源迁移失败：' + e.message); }
  backfillWsCosts().catch((e) => console.warn('补费用失败：' + e.message));
  const addr = `http://127.0.0.1:${PORT}`;
  console.log(`图像生成客户端已启动：${addr}`);
  if (HOST === '0.0.0.0') {
    for (const list of Object.values(require('os').networkInterfaces())) {
      for (const n of list || []) if (n.family === 'IPv4' && !n.internal) console.log(`局域网访问：http://${n.address}:${PORT}`);
    }
  }
  for (const [p, s] of Object.entries(keyStatus())) console.log(`${s.name} Key：${s.has ? s.masked : '未设置'}`);
  loadCatalog().catch(() => {});
  migrateOldRefs().catch((e) => console.warn('迁移旧参考图失败：', e.message));
  if (!process.argv.includes('--no-open')) {
    const cmd = process.platform === 'win32' ? `start "" "${addr}"` : process.platform === 'darwin' ? `open ${addr}` : `xdg-open ${addr}`;
    exec(cmd);
  }
});
