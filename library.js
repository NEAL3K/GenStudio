// 素材库（GHIL 图库）：服装 / 姿势 / 发型 / 人像四类参考图 + 自定义素材 + 「我的」（用户上传的图）
// 参照 Goohai-ImageLibrary-Comfyui 节点 catalog.py 的图库格式，用零依赖 Node 重新实现，图库目录结构、图像 ID、收藏格式保持一致。
// 原节点与 GHIL 图库作者：孤海FOTO（https://space.bilibili.com/1194488958 ，https://github.com/goohai），
// 发布视频：https://www.bilibili.com/video/BV1G74b6BEQF/ 。详见 THIRD_PARTY_NOTICES.md。
// 目录：环境变量 GHIL_DIR，默认 <GenStudio>/素材库/models/GHIL
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const BASE_DIR = __dirname;
const LIB_DIR = path.resolve(process.env.GHIL_DIR || path.join(BASE_DIR, '素材库', 'models', 'GHIL'));
const CUSTOM_DIR = path.join(LIB_DIR, '自定义');
const STATE_PATH = path.join(BASE_DIR, 'library_state.json');
// 以前生成时上传的参考图（与 server.js 的 UPLOAD_DIR / OUTPUT_DIR 相同），在「我的」里显示为「以前上传的」
const UPLOAD_DIR = path.join(BASE_DIR, 'uploads');
const OUTPUT_DIR = path.join(BASE_DIR, 'outputs');
const UP_PREFIX = '__uploads__/';
const UP_CAT = '以前上传的';
// 原节点的收藏 / 随机分类设置，第一次运行时导入
const NODE_DIR = path.join(BASE_DIR, '素材库', 'custom_nodes', 'Goohai-ImageLibrary-Comfyui');

const KINDS = {
  costume: { label: '服装', index: 'costume-zh.json' },
  pose: { label: '姿势', index: 'pose-zh.json' },
  hair: { label: '发型', index: 'hairstyle-zh.json' },
  portrait: { label: '人像', index: 'portrait-zh.json' },
  mine: { label: '我的', index: null }, // 自己上传 / 收集的图，只有自定义素材
};
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.tif', '.tiff', '.avif']);
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff', '.avif': 'image/avif' };
const HAIR_ORDER = ['短发', '中发', '中长发', '长发'];
const POSE_ANGLES = ['正面', '斜侧', '侧面', '俯视', '仰视', '背面'];
// agent 看不到的分类（概览、搜索、抽取都不返回；网页浏览不受影响）。网页素材库 ⚙ 里可改
const DEFAULT_AGENT_HIDDEN = { costume: ['汉服', '结婚登记'], hair: ['男士发型'], pose: [], portrait: [], mine: [] };
// 给 agent 随机抽取用的素材池
const POOLS = {
  daily: { kind: 'costume', label: '常服', categories: ['春装', '夏装', '秋装', '冬装'], seasonal: true, use: '日常服装（outfit），可按场景季节缩小到一季' },
  sexy: { kind: 'costume', label: '性感', categories: ['内衣', '派对', '泳装', '性感'], use: '性感向服装、派对礼服、泳装、内衣外穿（outfit / underwear）' },
  underwear: { kind: 'costume', label: '内衣', categories: ['内衣'], use: '只要内衣、睡衣（underwear）' },
  hair: { kind: 'hair', label: '发型', categories: null, use: '发型（hair），全部可见分类' },
};
const SEASONS = { 春: '春装', 夏: '夏装', 秋: '秋装', 冬: '冬装' };

function err(status, message) { const e = new Error(message); e.status = status; return e; }
function checkKind(kind) { if (!KINDS[kind]) throw err(400, '未知素材类型：' + kind); return KINDS[kind]; }
const available = () => fs.existsSync(LIB_DIR);

// ---------- 收藏与随机分类设置 ----------
let libState = null;
function loadState() {
  if (libState) return libState;
  let s = null;
  try { s = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch {}
  if (!s || typeof s !== 'object') {
    const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(NODE_DIR, f), 'utf8')); } catch { return {}; } };
    s = { favorites: read('favorites.json'), excluded: read('random_categories.json') };
    fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
  }
  s.favorites ||= {}; s.excluded ||= {};
  if (!s.agent_hidden || typeof s.agent_hidden !== 'object') s.agent_hidden = JSON.parse(JSON.stringify(DEFAULT_AGENT_HIDDEN));
  for (const k of Object.keys(KINDS)) {
    if (!Array.isArray(s.favorites[k])) s.favorites[k] = [];
    if (!Array.isArray(s.excluded[k])) s.excluded[k] = [];
    if (!Array.isArray(s.agent_hidden[k])) s.agent_hidden[k] = [];
  }
  return (libState = s);
}
const saveState = () => fs.writeFileSync(STATE_PATH, JSON.stringify(libState, null, 2));

// ---------- 目录 ----------
const natKey = (s) => s.toLowerCase().split(/(\d+)/).map((p, i) => (i % 2 ? p.padStart(12, '0') : p)).join('');

function builtinRows(kind) {
  if (!KINDS[kind].index) return [];
  const file = path.join(LIB_DIR, kind, 'data', KINDS[kind].index);
  if (!fs.existsSync(file)) return [];
  const mt = fs.statSync(file).mtimeMs;
  const hit = indexCache.get(kind);
  if (hit && hit.mt === mt) return hit.rows;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rows = raw.map((r) => {
    if (kind === 'costume') return {
      id: r.id, cat: r['分类'] || '', title: r.id, desc: (r['关键词'] || []).join(' '), en: r['英文关键词'] || '',
      f: `${kind}/${r['原图']}`, th: r['缩略图'] ? `${kind}/${r['缩略图']}` : null, q: String(r['检索'] || '').toLowerCase(),
    };
    if (kind === 'pose') return {
      id: r.id, cat: r['体系'] || '', sub: r['分类'] || '', title: r['姿势名称'] || r.id, num: r['姿势编号'] || '',
      angle: r['角度'] || '', group: `${r['体系']}|${r['姿势编号'] || r.id}`, desc: !r['分类'] || String(r['姿势名称'] || '').startsWith(r['分类']) ? r['姿势名称'] || '' : `${r['分类']}，${r['姿势名称'] || ''}`,
      f: `${kind}/${r['原图']}`, th: r['缩略图'] ? `${kind}/${r['缩略图']}` : null, q: String(r['检索'] || '').toLowerCase(),
    };
    // hair / portrait
    return {
      id: r.id, cat: (kind === 'hair' ? r.hair_zh : r.section_zh) || '', sub: kind === 'portrait' ? r.hair_zh || '' : '',
      title: r.title || r.name_zh || r.id, desc: kind === 'hair' ? (r.style_zh || r.hair_zh || '') : (r.style_zh || ''),
      f: `${kind}/${r.full}`, th: r.thumb ? `${kind}/${r.thumb}` : null, w: r.w, h: r.h, q: String(r.search || '').toLowerCase(),
    };
  });
  indexCache.set(kind, { mt, rows });
  return rows;
}
const indexCache = new Map();

function walk(dir, rel, out) {
  let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(path.join(dir, e.name), r, out);
    else if (e.isFile() && IMAGE_EXT.has(path.extname(e.name).toLowerCase())) out.push(r);
  }
}

function customRows(kind) {
  const label = KINDS[kind].label;
  const root = path.join(CUSTOM_DIR, label);
  const files = [];
  walk(root, '', files);
  const rows = [];
  for (const rel of files) {
    const parts = rel.split('/');
    if (parts.length < 2) continue; // 必须放在分类文件夹里
    const name = parts[parts.length - 1];
    const stem = name.replace(/\.[^.]+$/, '');
    const i = stem.indexOf('-');
    const title = (i < 0 ? stem : stem.slice(0, i)).trim();
    const desc = (i < 0 ? '' : stem.slice(i + 1)).trim();
    let st; try { st = fs.statSync(path.join(root, rel)); } catch { continue; }
    const cat = parts[0], sub = parts.length > 2 ? parts[1] : '';
    rows.push({
      id: '__custom__/' + rel, cat, sub, title, desc, custom: true, v: `${Math.round(st.mtimeMs)}-${st.size}`,
      f: `自定义/${label}/${rel}`, th: null, q: `${title} ${desc} ${cat} ${sub}`.toLowerCase(),
      ...(kind === 'pose' ? { angle: '', group: '__custom__/' + rel } : {}),
    });
  }
  rows.sort((a, b) => a.cat.localeCompare(b.cat, 'zh-CN') || natKey(a.f.split('/').pop()).localeCompare(natKey(b.f.split('/').pop())) || a.f.localeCompare(b.f));
  return rows;
}

// ---------- 以前上传的参考图 ----------
// uploads/ 里混着三种图：自己上传的、生成图复制过去的（做预设）、素材库复制过去的（当参考图）。
// 后两种按「大小相同 + sha1 前 20 位等于文件名」认出来，不显示。已经存进「我的」的也算素材库副本，自动隐藏。
const upOrigin = new Map(); // 文件名 → 匹配到的文件绝对路径（null = 自己上传的）
function sizeIndex() {
  const bySize = new Map();
  const add = (p) => { let st; try { st = fs.statSync(p); } catch { return; } (bySize.get(st.size) || bySize.set(st.size, []).get(st.size)).push(p); };
  const scan = (dir) => {
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'thumbs' || e.name === 'data') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) scan(p); else if (IMAGE_EXT.has(path.extname(e.name).toLowerCase())) add(p);
    }
  };
  scan(OUTPUT_DIR); scan(LIB_DIR);
  return bySize;
}
const sha20 = (p) => { try { return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex').slice(0, 20); } catch { return ''; } };
function uploadRows() {
  let names; try { names = fs.readdirSync(UPLOAD_DIR).filter((n) => /^[0-9a-f]{20}\.[a-z0-9]+$/.test(n) && IMAGE_EXT.has(path.extname(n))); } catch { return []; }
  // 只给新文件、或者之前匹配到的副本已经不在了的文件重新判断
  const todo = names.filter((n) => !upOrigin.has(n) || (upOrigin.get(n) && !fs.existsSync(upOrigin.get(n))));
  if (todo.length) {
    const bySize = sizeIndex();
    for (const n of todo) {
      const p = path.join(UPLOAD_DIR, n), key = n.slice(0, 20);
      let size; try { size = fs.statSync(p).size; } catch { continue; }
      upOrigin.set(n, (bySize.get(size) || []).find((q) => sha20(q) === key) || null);
    }
  }
  const rows = [];
  for (const n of names) {
    if (upOrigin.get(n) !== null) continue;
    let st; try { st = fs.statSync(path.join(UPLOAD_DIR, n)); } catch { continue; }
    const d = new Date(st.mtimeMs), pad = (x) => String(x).padStart(2, '0');
    rows.push({
      id: UP_PREFIX + n, cat: UP_CAT, sub: '', title: `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`,
      desc: '', up: true, ref: 'u/' + n, t: st.mtimeMs, v: `${Math.round(st.mtimeMs)}-${st.size}`, f: UP_PREFIX + n, th: null, q: `${UP_CAT} ${n}`.toLowerCase(),
    });
  }
  return rows.sort((a, b) => b.t - a.t); // 最近上传的在前
}
// 把一张以前上传的图存进「我的」的某个分类（复制一份，原图留在 uploads/ 给历史记录用）
async function saveUpload(id, opts) {
  const r = find('mine', id);
  if (!r.up) throw err(400, '这张图不是以前上传的参考图');
  const p = libPath(r.f);
  const buf = await fsp.readFile(p);
  const ext = path.extname(p).toLowerCase();
  const ct = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.avif': 'image/avif', '.tif': 'image/tiff', '.tiff': 'image/tiff' }[ext];
  const out = await upload('mine', { ...opts, buf, contentType: ct });
  upOrigin.delete(path.basename(p)); // 下次扫描时会认出它已经在「我的」里，从「以前上传的」里隐藏
  catalogCache.delete('mine');
  return out;
}

const catalogCache = new Map();
function catalog(kind, refresh = false) {
  checkKind(kind);
  const hit = catalogCache.get(kind);
  if (!refresh && hit && Date.now() - hit.at < 15000) return hit;
  const builtin = builtinRows(kind);
  const custom = customRows(kind);
  const rows = [...builtin, ...custom, ...(kind === 'mine' ? uploadRows() : [])];
  const cats = new Map();
  for (const r of rows) {
    if (!r.cat) continue;
    const c = cats.get(r.cat) || cats.set(r.cat, { key: r.cat, count: 0, custom: !!r.custom, subs: new Set() }).get(r.cat);
    c.count++;
    if (r.sub) c.subs.add(r.sub);
  }
  let categories = [...cats.values()].map((c) => ({ ...c, subs: [...c.subs].sort((a, b) => a.localeCompare(b, 'zh-CN')) }));
  if (kind === 'hair') categories.sort((a, b) => (a.custom - b.custom) || ((HAIR_ORDER.indexOf(a.key) + 1 || 99) - (HAIR_ORDER.indexOf(b.key) + 1 || 99)));
  else if (kind === 'mine') categories.sort((a, b) => (a.key === UP_CAT) - (b.key === UP_CAT) || a.key.localeCompare(b.key, 'zh-CN')); // 「以前上传的」放最后
  else categories.sort((a, b) => a.custom - b.custom);
  const out = { kind, at: Date.now(), rows, byId: new Map(rows.map((r) => [r.id, r])), categories };
  catalogCache.set(kind, out);
  return out;
}

// 网页用的目录：去掉内部字段
function catalogView(kind, refresh) {
  const c = catalog(kind, refresh);
  const s = loadState();
  const ids = c.byId;
  const favorites = s.favorites[kind].filter((id) => ids.has(id));
  const cats = new Set(c.categories.map((x) => x.key));
  return {
    kind, label: KINDS[kind].label, root: LIB_DIR, available: available(),
    categories: c.categories, angles: kind === 'pose' ? POSE_ANGLES.filter((a) => c.rows.some((r) => r.angle === a)) : [],
    favorites, excluded: s.excluded[kind].filter((x) => cats.has(x)), agent_hidden: s.agent_hidden[kind].filter((x) => cats.has(x)),
    rows: c.rows,
  };
}

function find(kind, id) {
  const r = catalog(kind).byId.get(id) || catalog(kind, true).byId.get(id);
  if (!r) throw err(404, `素材库里没有这张图：${KINDS[kind].label} ${id}`);
  return r;
}

// 相对 GHIL 根目录的路径 → 绝对路径（防止越界）
function libPath(rel) {
  rel = String(rel || '');
  if (rel.startsWith(UP_PREFIX)) { // uploads/ 里的文件名是内容 sha1，不含子目录
    const name = rel.slice(UP_PREFIX.length);
    if (!/^[0-9a-f]{20}\.[a-z0-9]+$/.test(name)) throw err(403, '路径超出素材库');
    return path.join(UPLOAD_DIR, name);
  }
  const p = path.resolve(LIB_DIR, String(rel || ''));
  if (p !== LIB_DIR && !p.startsWith(LIB_DIR + path.sep)) throw err(403, '路径超出素材库');
  return p;
}
const fullPath = (kind, id) => libPath(find(kind, id).f);
const contentType = (p) => MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';

// ---------- 自定义素材缩略图 ----------
// 沿用原节点的缓存位置：自定义/thumbs/<类型>/<sha256(类型内相对路径)>.webp（mtime 与原图一致才有效）；
// 没有就用 macOS 的 sips 生成同名 .jpg（最长边 500）。其他系统直接用原图。
const thumbJobs = new Map();
let thumbRunning = 0;
const thumbWaiters = [];
async function thumbSlot(fn) {
  if (thumbRunning >= 4) await new Promise((r) => thumbWaiters.push(r));
  thumbRunning++;
  try { return await fn(); } finally { thumbRunning--; thumbWaiters.shift()?.(); }
}
async function customThumb(rel) {
  // rel = 自定义/<类型>/<...>
  const m = /^自定义\/([^/]+)\/(.+)$/.exec(rel) || (rel.startsWith(UP_PREFIX) && [rel, '_uploads', rel.slice(UP_PREFIX.length)]);
  if (!m) throw err(400, 'bad thumb');
  const src = libPath(rel);
  const st = await fsp.stat(src).catch(() => null);
  if (!st) throw err(404, 'not found');
  const dir = path.join(CUSTOM_DIR, 'thumbs', m[1]);
  const digest = crypto.createHash('sha256').update(m[2], 'utf8').digest('hex');
  const same = async (p) => { const t = await fsp.stat(p).catch(() => null); return t && Math.abs(t.mtimeMs - st.mtimeMs) < 2; };
  const webp = path.join(dir, digest + '.webp');
  if (await same(webp)) return webp;
  const jpg = path.join(dir, digest + '.jpg');
  if (await same(jpg)) return jpg;
  if (process.platform !== 'darwin') return src;
  if (thumbJobs.has(jpg)) return thumbJobs.get(jpg);
  const job = thumbSlot(async () => {
    await fsp.mkdir(dir, { recursive: true });
    const tmp = jpg + '.' + process.pid + '.tmp.jpg';
    try {
      await new Promise((resolve, reject) => execFile('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '82', '-Z', '500', src, '--out', tmp], { timeout: 30000 }, (e) => (e ? reject(e) : resolve())));
      await fsp.utimes(tmp, st.atime, st.mtime);
      await fsp.rename(tmp, jpg);
      return jpg;
    } catch { await fsp.unlink(tmp).catch(() => {}); return src; }
  }).finally(() => thumbJobs.delete(jpg));
  thumbJobs.set(jpg, job);
  return job;
}

async function serveStream(res, p, headers = {}) {
  const st = await fsp.stat(p).catch(() => null);
  if (!st || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{"error":"not found"}'); }
  res.writeHead(200, { 'Content-Type': contentType(p), 'Content-Length': st.size, 'Cache-Control': 'max-age=86400', 'X-Content-Type-Options': 'nosniff', ...headers });
  // 文件可能刚被删除 / 移走（stat 之后、打开之前），不处理 error 会让整个服务崩掉
  fs.createReadStream(p).on('error', () => res.destroy()).pipe(res);
}

// GET /lib/<相对路径>  原图 / 内置缩略图；GET /lib-thumb/<自定义/...>  自定义缩略图
async function handleStatic(req, res, url) {
  if (req.method !== 'GET') return false;
  if (url.pathname.startsWith('/lib/')) {
    const rel = decodeURIComponent(url.pathname.slice(5));
    const p = libPath(rel);
    if (!IMAGE_EXT.has(path.extname(p).toLowerCase())) throw err(403, 'forbidden');
    await serveStream(res, p);
    return true;
  }
  if (url.pathname.startsWith('/lib-thumb/')) {
    const p = await customThumb(decodeURIComponent(url.pathname.slice(11)));
    await serveStream(res, p);
    return true;
  }
  return false;
}

// ---------- 搜索（给 agent 用；网页在本地筛选） ----------
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
async function search({ kind, query, category, subcategory, angle, favorites, random, limit = 20, offset = 0, agent } = {}) {
  const c = catalog(kind);
  const s = loadState();
  const fav = new Set(s.favorites[kind]);
  const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  const hidden = new Set(agent ? s.agent_hidden[kind] : []);
  if (category && hidden.has(category)) throw err(403, `「${category}」分类不对 agent 开放`);
  let rows = c.rows.filter((r) => !hidden.has(r.cat) &&
    (!category || r.cat === category) && (!subcategory || r.sub === subcategory) && (!angle || r.angle === angle)
    && (!favorites || fav.has(r.id)) && terms.every((t) => r.q.includes(t) || r.id.toLowerCase().includes(t)));
  // 随机时，没有指定分类就排除"随机设置"里取消勾选的分类（与网页、原节点一致）
  if (random && !category && !favorites) {
    const ex = new Set(s.excluded[kind]);
    const kept = rows.filter((r) => !ex.has(r.cat));
    if (kept.length) rows = kept;
  }
  const total = rows.length;
  limit = Math.max(1, Math.min(100, Number(limit) || 20));
  rows = random ? shuffle(rows.slice()).slice(0, limit) : rows.slice(Math.max(0, Number(offset) || 0), (Number(offset) || 0) + limit);
  return { kind, total, items: agent ? await compactItems(kind, rows) : rows.map((r) => itemView(kind, r, fav)) };
}

// agent 用的精简条目：不带原图路径（定下来再用 library_get 取），缩略图是本地小图
async function compactItems(kind, rows) {
  return Promise.all(rows.map(async (r, i) => {
    // 自定义素材常常只有编号文件名（如 189.jpg），没有文字，只能看图
    const t = r.title && r.title !== r.id && !/^\d+$/.test(r.title) ? r.title : '';
    const keywords = r.desc && !/^\d+$/.test(r.desc) ? r.desc : t;
    return {
    n: i + 1, id: r.id, category: r.cat, subcategory: r.sub || undefined, angle: r.angle || undefined,
    title: t && !keywords.includes(t) ? t : undefined, keywords: keywords || undefined,
    thumbnail: r.th ? libPath(r.th) : await customThumb(r.f).catch(() => libPath(r.f)),
    };
  }));
}

// 从素材池里随机抽 count 张（agent 挑款式用）
async function pick({ pool, season, query, count = 10, exclude = [] } = {}) {
  const P = POOLS[pool];
  if (!P) throw err(400, `pool 只能是 ${Object.keys(POOLS).join(' / ')}`);
  const c = catalog(P.kind);
  const hidden = new Set(loadState().agent_hidden[P.kind]);
  let cats = P.categories ? P.categories.slice() : c.categories.map((x) => x.key);
  if (season) {
    if (!P.seasonal) throw err(400, `${P.label}池不分季节`);
    const want = String(season).split(/[,，、\s]+/).filter(Boolean).map((x) => SEASONS[x[0]] || x);
    if (want.some((x) => !cats.includes(x))) throw err(400, 'season 只能是 春 / 夏 / 秋 / 冬（可多个）');
    cats = want;
  }
  cats = cats.filter((x) => !hidden.has(x));
  const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  const ex = new Set(exclude);
  const rows = c.rows.filter((r) => cats.includes(r.cat) && !ex.has(r.id) && terms.every((t) => r.q.includes(t)));
  count = Math.max(1, Math.min(20, Number(count) || 10));
  const chosen = shuffle(rows.slice()).slice(0, count);
  return {
    kind: P.kind, pool, pool_label: P.label, categories: cats, available: rows.length, excluded_used: ex.size || undefined,
    items: await compactItems(P.kind, chosen),
  };
}

// 定下来的几张：原图路径（当参考图）
function getItems(kind, ids) {
  checkKind(kind);
  const hidden = new Set(loadState().agent_hidden[kind]);
  return ids.map((id) => {
    const r = catalog(kind).byId.get(id) || catalog(kind, true).byId.get(id);
    if (!r || hidden.has(r.cat)) return { id, error: '素材库里没有这张图，或它所在的分类不对 agent 开放' };
    return { id: r.id, category: r.cat, title: r.title !== r.id ? r.title : undefined, keywords: r.desc || undefined, path: libPath(r.f) };
  });
}
function itemView(kind, r, fav) {
  const p = libPath(r.f);
  return {
    kind, id: r.id, title: r.title, category: r.cat, subcategory: r.sub || undefined, angle: r.angle || undefined,
    description: r.desc || undefined, english: r.en || undefined, custom: r.custom || undefined,
    path: p, thumbnail: r.th ? libPath(r.th) : p, favorite: fav ? fav.has(r.id) : undefined,
  };
}
function summary(agent) {
  if (!available()) return { available: false, root: LIB_DIR };
  const s = loadState();
  return {
    available: true, root: agent ? undefined : LIB_DIR,
    pools: agent ? Object.fromEntries(Object.entries(POOLS).map(([k, p]) => [k, { kind: p.kind, label: p.label, categories: (p.categories || ['全部可见分类']).filter((x) => !s.agent_hidden[p.kind].includes(x)), use: p.use }])) : undefined,
    kinds: Object.entries(KINDS).map(([kind, k]) => {
      const c = catalog(kind);
      const hidden = new Set(agent ? s.agent_hidden[kind] : []);
      const cats = c.categories.filter((x) => !hidden.has(x.key));
      return {
        kind, label: k.label, total: cats.reduce((a, x) => a + x.count, 0), favorites: s.favorites[kind].length,
        random_excluded: agent ? undefined : s.excluded[kind], agent_hidden: agent ? undefined : s.agent_hidden[kind],
        categories: cats.map((x) => ({ name: x.key, count: x.count, custom: x.custom || undefined, subcategories: x.subs.length ? x.subs : undefined })),
        angles: kind === 'pose' ? POSE_ANGLES : undefined,
      };
    }),
  };
}
function setAgentHidden(kind, hidden) {
  checkKind(kind);
  if (!Array.isArray(hidden) || hidden.some((x) => typeof x !== 'string')) throw err(400, 'hidden 必须是分类名称数组');
  const cats = new Set(catalog(kind).categories.map((c) => c.key));
  loadState().agent_hidden[kind] = [...new Set(hidden)].filter((x) => cats.has(x));
  saveState();
  return libState.agent_hidden[kind].slice();
}

function setFavorite(kind, ids, fav) {
  checkKind(kind);
  const s = loadState();
  const list = s.favorites[kind];
  for (const id of ids) {
    find(kind, id);
    const i = list.indexOf(id);
    if (fav && i < 0) list.push(id);
    if (!fav && i >= 0) list.splice(i, 1);
  }
  saveState();
  return list.slice();
}
function setExcluded(kind, excluded) {
  checkKind(kind);
  if (!Array.isArray(excluded) || excluded.some((x) => typeof x !== 'string')) throw err(400, 'excluded 必须是分类名称数组');
  const cats = new Set(catalog(kind).categories.map((c) => c.key));
  loadState().excluded[kind] = [...new Set(excluded)].filter((x) => cats.has(x));
  saveState();
  return libState.excluded[kind].slice();
}

// 造型记录引用的素材：本地路径（给 agent）+ 网页地址（给造型记录页）。素材被删 / 改名时返回 missing
const encUrl = (rel) => rel.split('/').map(encodeURIComponent).join('/');
function refView(kind, id) {
  if (!KINDS[kind] || !id) return null;
  let r;
  try { r = catalog(kind).byId.get(id) || catalog(kind, true).byId.get(id); } catch { r = null; }
  if (!r) return { kind, id, missing: true };
  return {
    kind, kind_label: KINDS[kind].label, id: r.id, title: r.title, category: r.cat, description: r.desc || undefined,
    path: libPath(r.f), thumbnail: r.th ? libPath(r.th) : libPath(r.f),
    url: '/lib/' + encUrl(r.f) + (r.v ? '?v=' + encodeURIComponent(r.v) : ''),
    thumb_url: r.th ? '/lib/' + encUrl(r.th) : '/lib-thumb/' + encUrl(r.f) + '?v=' + encodeURIComponent(r.v || ''),
  };
}

// ---------- 上传 / 删除自定义素材 ----------
// 存到 自定义/<类型>/<分类>/<名称>-<描述>.<ext>，与手动放进文件夹的图完全一样（文件名就是名称和描述）
const UPLOAD_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/bmp': '.bmp', 'image/avif': '.avif', 'image/tiff': '.tif' };
const cleanName = (s, max) => String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, max).trim();
const stamp = () => { const d = new Date(), p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}`; };
async function upload(kind, { category, title, desc, buf, contentType: ct }) {
  checkKind(kind);
  const ext = UPLOAD_EXT[String(ct || '').split(';')[0].trim().toLowerCase()];
  if (!ext) throw err(400, '只支持 PNG / JPG / WebP / GIF / BMP / AVIF / TIFF 图片');
  if (!buf || !buf.length) throw err(400, '空文件');
  const cat = cleanName(category, 40) || '未分类';
  if (cat === 'thumbs' && kind === 'mine') throw err(400, '分类名不能叫 thumbs');
  // 名称里的 "-" 会被当成名称和描述的分隔符，换成全角
  const t = cleanName(title, 60).replace(/-/g, '－') || stamp();
  const d = cleanName(desc, 150);
  const dir = path.join(CUSTOM_DIR, KINDS[kind].label, cat);
  libPath(path.relative(LIB_DIR, dir));
  await fsp.mkdir(dir, { recursive: true });
  // 同一分类里内容相同的图不重复保存
  const hash = crypto.createHash('sha1').update(buf).digest('hex');
  for (const name of await fsp.readdir(dir)) {
    const p = path.join(dir, name);
    const st = await fsp.stat(p).catch(() => null);
    if (st && st.isFile() && st.size === buf.length && crypto.createHash('sha1').update(await fsp.readFile(p)).digest('hex') === hash) {
      catalogCache.delete(kind);
      return { duplicate: true, id: '__custom__/' + cat + '/' + name };
    }
  }
  const stem = d ? `${t}-${d}` : t;
  let name = stem + ext;
  for (let i = 2; fs.existsSync(path.join(dir, name)); i++) name = `${stem}（${i}）${ext}`;
  await fsp.writeFile(path.join(dir, name), buf);
  catalogCache.delete(kind);
  return { id: '__custom__/' + cat + '/' + name };
}
// 删除只针对自定义素材：移到 自定义/.回收站/（扫描会跳过点开头的目录），想找回可以在 Finder 里拖回去
async function remove(kind, id) {
  checkKind(kind);
  const r = find(kind, id);
  if (!r.custom) throw err(403, '内置素材不能删除');
  const src = libPath(r.f);
  const trash = path.join(CUSTOM_DIR, '.回收站', KINDS[kind].label, r.cat);
  await fsp.mkdir(trash, { recursive: true });
  const base = path.basename(src);
  let dst = path.join(trash, base);
  if (fs.existsSync(dst)) dst = path.join(trash, Date.now() + '-' + base);
  await fsp.rename(src, dst);
  await fsp.rmdir(path.dirname(src)).catch(() => {});
  const s = loadState();
  const i = s.favorites[kind].indexOf(id);
  if (i >= 0) { s.favorites[kind].splice(i, 1); saveState(); }
  catalogCache.delete(kind);
  return { ok: true };
}
// 改分类 / 名称 / 描述：直接改文件名、移动文件夹
async function rename(kind, id, { category, title, desc }) {
  checkKind(kind);
  const r = find(kind, id);
  if (!r.custom) throw err(403, '内置素材不能修改');
  const src = libPath(r.f);
  const ext = path.extname(src);
  const cat = cleanName(category ?? r.cat, 40) || '未分类';
  const t = cleanName(title ?? r.title, 60).replace(/-/g, '－') || r.title;
  const d = cleanName(desc ?? r.desc, 150);
  const dir = path.join(CUSTOM_DIR, KINDS[kind].label, cat, ...(cat === r.cat && r.sub ? [r.sub] : []));
  libPath(path.relative(LIB_DIR, dir));
  await fsp.mkdir(dir, { recursive: true });
  const stem = d ? `${t}-${d}` : t;
  let name = stem + ext;
  for (let i = 2; fs.existsSync(path.join(dir, name)) && path.join(dir, name) !== src; i++) name = `${stem}（${i}）${ext}`;
  const dst = path.join(dir, name);
  if (dst !== src) { await fsp.rename(src, dst); await fsp.rmdir(path.dirname(src)).catch(() => {}); } // 空分类文件夹顺手删掉
  const newId = '__custom__/' + path.relative(path.join(CUSTOM_DIR, KINDS[kind].label), dst).split(path.sep).join('/');
  const s = loadState();
  const i = s.favorites[kind].indexOf(id);
  if (i >= 0 && newId !== id) { s.favorites[kind][i] = newId; saveState(); }
  catalogCache.delete(kind);
  return { id: newId };
}

module.exports = { saveUpload, upload, remove, rename, refView, pick, getItems, setAgentHidden, POOLS, KINDS, LIB_DIR, available, catalogView, find, fullPath, contentType, handleStatic, search, summary, setFavorite, setExcluded, itemView, checkKind };
