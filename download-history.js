// 下载 WaveSpeed 云端生成历史（用 .env 里的 WAVESPEED_API_KEY）
// 用法：
//   node download-history.js            下载全部还在云端的历史图片
//   node download-history.js --list     只列出，不下载
//   node download-history.js --out 目录  指定保存目录（默认 outputs/wavespeed-history）
//   node download-history.js --force    忽略记录，把云端还在的图全部重新下载
// 下载记录保存在保存目录的 manifest.json：记录里有的图会跳过，
// 即使你已经把文件移走或删掉，也不会重复下载。删掉 manifest.json 等于清空记录。
'use strict';

const fs = require('fs');
const path = require('path');

const API = 'https://api.wavespeed.ai/api/v3';
const args = process.argv.slice(2);
const LIST_ONLY = args.includes('--list');
const FORCE = args.includes('--force');
const outIdx = args.indexOf('--out');
const OUT_DIR = path.resolve(outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : path.join(__dirname, 'outputs', 'wavespeed-history'));
const PAGE_SIZE = 50;

function readKey() {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const m = fs.readFileSync(envPath, 'utf8').match(/^\s*WAVESPEED_API_KEY\s*=\s*(.*?)\s*$/m);
    if (m && m[1]) return m[1].replace(/^(['"])(.*)\1$/, '$2');
  }
  return (process.env.WAVESPEED_API_KEY || '').trim();
}

const KEY = readKey();
if (!KEY) { console.error('没有找到 WAVESPEED_API_KEY（.env 或环境变量）'); process.exit(1); }

async function api(urlPath, body) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(API + urlPath, {
        method: 'POST',
        headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      });
      const text = await res.text();
      let json; try { json = JSON.parse(text); } catch { json = { message: text }; }
      if (!res.ok || (json.code && json.code !== 200)) throw new Error(`HTTP ${res.status}: ${json.message || text}`.slice(0, 300));
      return json.data;
    } catch (e) {
      if (attempt >= 3) throw e;
      console.warn(`  请求失败（${e.message}），重试 ${attempt}/3…`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

// 用 scroll 接口按游标翻完全部历史
async function fetchAll() {
  const items = [];
  let cursor;
  for (;;) {
    const d = await api('/predictions/scroll', cursor ? { page_size: PAGE_SIZE, cursor } : { page_size: PAGE_SIZE });
    items.push(...(d.items || []));
    process.stdout.write(`\r已获取 ${items.length} 条记录…`);
    if (!d.has_more || !d.next_cursor || d.next_cursor === cursor) break;
    cursor = d.next_cursor;
  }
  process.stdout.write('\n');
  return items;
}

const pad = (n) => String(n).padStart(2, '0');
function stamp(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return 'unknown';
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
const safe = (s) => String(s).replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '');

async function download(url, file) {
  const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(file + '.part', buf);
  fs.renameSync(file + '.part', file);
  return buf.length;
}

(async () => {
  const items = await fetchAll();
  const done = items.filter((it) => it.status === 'completed' && Array.isArray(it.outputs) && it.outputs.length);
  const files = [];
  for (const it of done) {
    it.outputs.forEach((url, i) => {
      const ext = (path.extname(new URL(url).pathname) || '.png').toLowerCase();
      const model = safe((it.model || 'model').split('/').slice(-2).join('_'));
      const name = `${stamp(it.created_at)}_${model}_${it.id.slice(0, 8)}${it.outputs.length > 1 ? `_${i + 1}` : ''}${ext}`;
      files.push({ id: it.id, model: it.model, created_at: it.created_at, url, name });
    });
  }

  console.log(`共 ${items.length} 条记录，其中已完成且有输出的 ${done.length} 条，图片/文件 ${files.length} 个。`);
  if (items.length) {
    const times = items.map((it) => it.created_at).filter(Boolean).sort();
    console.log(`时间范围：${new Date(times[0]).toLocaleString()} ~ ${new Date(times[times.length - 1]).toLocaleString()}`);
  }

  if (LIST_ONLY) {
    for (const f of files) console.log(`${f.name}\n    ${f.url}`);
    return;
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });

  // manifest.json 记录下载过的图：下载过的就跳过，哪怕文件已被移走或删除
  const manifestPath = path.join(OUT_DIR, 'manifest.json');
  let manifest = {};
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch {}
  const saveManifest = () => fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  const downloadedUrls = new Set(Object.values(manifest).filter((m) => m && !m.error).map((m) => m.url));

  let ok = 0, skipped = 0, failed = 0, bytes = 0;
  for (const [n, f] of files.entries()) {
    const file = path.join(OUT_DIR, f.name);
    const tag = `[${n + 1}/${files.length}]`;
    const entry = { id: f.id, model: f.model, created_at: f.created_at, url: f.url };
    if (!FORCE && downloadedUrls.has(f.url)) { skipped++; continue; }
    if (!FORCE && fs.existsSync(file)) { manifest[f.name] = { ...entry, downloaded_at: new Date().toISOString() }; skipped++; continue; }
    try {
      bytes += await download(f.url, file);
      manifest[f.name] = { ...entry, downloaded_at: new Date().toISOString() };
      ok++;
      console.log(`${tag} ✓ ${f.name}`);
    } catch (e) {
      manifest[f.name] = { ...entry, error: e.message };
      failed++;
      console.log(`${tag} ✗ ${f.name}（${e.message}）`);
    }
    saveManifest();
  }
  saveManifest();

  console.log(`\n完成：新下载 ${ok} 个（${(bytes / 1048576).toFixed(1)} MB），之前下载过跳过 ${skipped} 个，失败 ${failed} 个。`);
  console.log(`保存位置：${OUT_DIR}`);
  if (failed) process.exitCode = 1;
})().catch((e) => { console.error('\n出错：', e.message); process.exit(1); });
