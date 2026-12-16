#!/usr/bin/env node
// 图像生成客户端的 MCP 服务器（stdio，零依赖）
// 它只是调用本机 server.js 的 HTTP 接口；如果客户端没在运行，会自动在后台启动它。
// 注册方式见 MCP.md
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 7860;
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = __dirname;
const OUTPUT_DIR = path.join(ROOT, 'outputs');
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

const log = (...a) => process.stderr.write('[genstudio-mcp] ' + a.join(' ') + '\n'); // stdout 只能写协议消息

// ---------- 调用本地 HTTP 接口 ----------
let starting = null;
async function ensureServer() {
  try { await fetch(BASE + '/api/config'); return; } catch {}
  if (!starting) {
    starting = (async () => {
      log('客户端未运行，正在后台启动 server.js');
      const child = spawn(process.execPath, [path.join(ROOT, 'server.js'), '--no-open'], { cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 250));
        try { await fetch(BASE + '/api/config'); return; } catch {}
      }
      throw new Error(`无法启动客户端（${BASE}）`);
    })().finally(() => { starting = null; });
  }
  return starting;
}

async function api(method, p, body, headers = {}) {
  await ensureServer();
  const opts = { method, headers: { ...headers } };
  if (body !== undefined) {
    if (Buffer.isBuffer(body)) opts.body = body;
    else { opts.body = JSON.stringify(body); opts.headers['Content-Type'] = 'application/json'; }
  }
  const r = await fetch(BASE + p, opts);
  const text = await r.text();
  let d; try { d = JSON.parse(text); } catch { d = { error: text }; }
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

// 参考图：本地路径 / outputs 里的文件名 / 已有 ref（u/... 或 o/...）
async function toRef(x) {
  const s = String(x || '').trim();
  if (/^[uo]\/[^/\\]+$/.test(s)) return s;
  if (!s.includes('/') && !s.includes('\\') && fs.existsSync(path.join(OUTPUT_DIR, s))) return 'o/' + s;
  const p = path.resolve(s);
  if (!fs.existsSync(p)) throw new Error(`找不到参考图：${s}`);
  if (path.dirname(p) === OUTPUT_DIR) return 'o/' + path.basename(p);
  const ct = MIME[path.extname(p).toLowerCase()];
  if (!ct) throw new Error(`不支持的图片格式：${s}`);
  const { ref } = await api('POST', '/api/refs', fs.readFileSync(p), { 'Content-Type': ct });
  return ref;
}

const UPLOAD_DIR = path.join(ROOT, 'uploads');
const refPath = (ref) => (ref ? path.join(ref.startsWith('u/') ? UPLOAD_DIR : OUTPUT_DIR, ref.slice(2)) : null);

// 预设里的图片换成本地路径，方便 agent 直接打开查看
const presetView = (list) => (list || []).map((p) => ({
  category: p.category, name: p.name, text: p.text,
  images: (p.images || []).map((ref, i) => ({ index: i + 1, path: refPath(ref), ref, description: (p.image_notes || {})[ref] || '' })),
}));

function pageView(d) {
  const s = d.state;
  const out = {
    page_open: d.connected,
    note: d.connected ? undefined : '网页现在没有打开（或已关闭），下面是它最后一次上报的状态',
    model: s ? { family: s.family, label: s.model, mode: s.mode === 'edit' ? '编辑（有参考图）' : '文生图', max_reference_images: s.maxRefs } : null,
    prompt: s ? s.prompt : null,
    params: s ? s.params : null,
    reference_images: s ? s.refs.map((r) => ({ index: r.index, path: refPath(r.ref), ref: r.ref, status: r.status, error: r.error })) : [],
    presets: presetView(d.presets),
    preset_categories: d.categories,
    pending_changes: d.pending || undefined,
  };
  return out;
}

async function pageCommand(cmd) {
  const d = await api('POST', '/api/ui/command', cmd);
  if (d.error) throw new Error('网页没能执行修改：' + d.error);
  const cur = await api('GET', '/api/ui/state');
  const view = pageView({ connected: d.applied || !d.queued, state: d.state, presets: cur.presets, categories: cur.categories });
  if (d.queued) view.note = d.note;
  else if (!d.applied) view.note = '网页 8 秒内没有确认修改，请用 get_page_state 再看一下';
  return view;
}

const summarizeTask = (t) => ({
  id: t.id, state: t.state, model: t.label, family: t.family, prompt: t.prompt, params: t.params,
  error: t.error || undefined, cost: t.cost,
  files: (t.files || []).map((f) => path.join(OUTPUT_DIR, f.file)),
});

function specSummary(spec) {
  if (!spec) return null;
  return {
    model: spec.model, maxImages: spec.maxImages || 0, promptRequired: !!spec.promptRequired,
    params: (spec.params || []).map((p) => ({ name: p.name, type: p.type, options: p.options, default: p.default, min: p.min, max: p.max, description: p.description })),
    price: spec.price,
  };
}

// ---------- 工具 ----------
// 有自己的 UseGuide.md 就用它（不进仓库），否则用仓库里的示例
const guideFile = () => { const own = path.join(ROOT, 'UseGuide.md'); return fs.existsSync(own) ? own : path.join(ROOT, 'UseGuide.example.md'); };

const tools = [
  {
    name: 'get_guide',
    description: '读取 GenStudio 生图工作流（默认模型与分辨率、人物预设用法、参考图选法、画风、提示词写法、造型轮换规则）。开始生图前先调用一次，并按其中的规则执行。',
    inputSchema: { type: 'object', properties: {} },
    run: async () => { const f = guideFile(); return { guide: fs.readFileSync(f, 'utf8'), source: f }; },
  },
  {
    name: 'list_models',
    description: '列出可用的图像模型。返回每个模型的 family（生成时要用）、名称、平台，以及是否支持文生图 / 参考图编辑。',
    inputSchema: { type: 'object', properties: { refresh: { type: 'boolean', description: '重新拉取模型目录' } } },
    run: async ({ refresh }) => {
      const d = await api('GET', '/api/models' + (refresh ? '?refresh=1' : ''));
      return {
        models: d.families.map((f) => ({
          family: f.key, label: f.label, provider: f.provider, group: f.group,
          text_to_image: !!f.t2i, edit: !!f.edit, max_reference_images: f.edit ? f.edit.maxImages : 0,
        })),
        error: d.error || undefined,
      };
    },
  },
  {
    name: 'get_model_params',
    description: '查看某个模型支持的参数（比例、分辨率、格式等）及取值和价格。t2i 是无参考图时用的，edit 是有参考图时用的。',
    inputSchema: { type: 'object', properties: { family: { type: 'string', description: 'list_models 返回的 family' } }, required: ['family'] },
    run: async ({ family }) => {
      const d = await api('GET', '/api/spec?family=' + encodeURIComponent(family));
      return { family: d.key, label: d.label, t2i: specSummary(d.t2i), edit: specSummary(d.edit) };
    },
  },
  {
    name: 'generate_image',
    description: '提交一个生成任务（和在网页上点"生成"一样，会产生费用，任务也会出现在网页的任务列表里）。不带参考图 = 文生图，带参考图 = 编辑。默认等待完成并返回本地图片路径。',
    inputSchema: {
      type: 'object',
      properties: {
        family: { type: 'string', description: 'list_models 返回的 family，例如 wavespeed/bytedance/seedream-v5.5 或 spicy/seedream/5.5' },
        prompt: { type: 'string', description: '提示词' },
        reference_images: { type: 'array', items: { type: 'string' }, description: '参考图：本地图片绝对路径，或 outputs 里的文件名' },
        params: { type: 'object', description: '模型参数，例如 {"aspect_ratio":"3:4","resolution":"2k"}，见 get_model_params', additionalProperties: true },
        wait: { type: 'boolean', description: '是否等待完成，默认 true', default: true },
        timeout_seconds: { type: 'number', description: '最多等待秒数，默认 240', default: 240 },
      },
      required: ['family', 'prompt'],
    },
    run: async ({ family, prompt, reference_images = [], params = {}, wait = true, timeout_seconds = 240 }) => {
      const refs = [];
      for (const r of reference_images) refs.push(await toRef(r));
      const t = await api('POST', '/api/generate', { family, prompt, refs, params }, { 'X-GenStudio-Source': 'mcp' });
      if (!wait) return { ...summarizeTask(t), note: '已提交，用 get_task 查询结果' };
      const deadline = Date.now() + timeout_seconds * 1000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2000));
        const cur = (await api('GET', '/api/tasks')).tasks.find((x) => x.id === t.id);
        if (!cur) throw new Error('任务已从列表中移除');
        if (cur.state !== 'running') return summarizeTask(cur);
      }
      return { ...summarizeTask(t), state: 'running', note: `等待超过 ${timeout_seconds} 秒，任务仍在进行，用 get_task 继续查询` };
    },
  },
  {
    name: 'get_task',
    description: '查询任务状态（running / done / failed / stalled），完成后返回本地图片路径。不传 id 则列出全部当前任务。',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    run: async ({ id }) => {
      const { tasks } = await api('GET', '/api/tasks');
      if (!id) return { tasks: tasks.map(summarizeTask) };
      const t = tasks.find((x) => x.id === id);
      if (!t) throw new Error('任务不存在：' + id);
      if (t.state === 'stalled') return summarizeTask(await api('POST', '/api/tasks/recheck', { id }));
      return summarizeTask(t);
    },
  },
  {
    name: 'get_page_state',
    description: '读取网页上当前填写的内容：所选模型、提示词、参数、参考图（含本地路径，可以直接读取图片查看）和全部人物预设。',
    inputSchema: { type: 'object', properties: {} },
    run: async () => pageView(await api('GET', '/api/ui/state')),
  },
  {
    name: 'update_page',
    description: '修改网页上的提示词、模型、参数或参考图，网页会立即显示修改结果（不会自动生成）。只传需要改的字段。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '替换整段提示词。其中每段预设文字要单独成段，前后各空一行' },
        append_prompt: { type: 'string', description: '追加到提示词末尾（自动换行）' },
        family: { type: 'string', description: '切换模型，取值见 list_models' },
        params: { type: 'object', additionalProperties: true, description: '要修改的参数，例如 {"aspect_ratio":"2:3"}；值为 null 表示恢复默认' },
        reference_images: { type: 'array', items: { type: 'string' }, description: '用这个列表替换全部参考图（按顺序成为图 1、图 2…）。可填本地图片路径、outputs 里的文件名，或 get_page_state 返回的 ref。传 [] 清空' },
        add_reference_images: { type: 'array', items: { type: 'string' }, description: '追加参考图到末尾' },
        remove_reference_images: { type: 'array', items: { type: 'number' }, description: '按序号移除参考图（1 = 图 1）' },
      },
    },
    run: async (a) => {
      const cmd = {};
      const needCur = a.append_prompt != null || a.add_reference_images || a.remove_reference_images;
      const cur = needCur ? (await api('GET', '/api/ui/state')).state : null;
      if (needCur && !cur) throw new Error('还没有读到网页状态，请先打开网页');
      if (a.prompt != null) cmd.prompt = String(a.prompt);
      if (a.append_prompt != null) {
        const base = cmd.prompt ?? cur.prompt ?? '';
        cmd.prompt = base ? base.replace(/\s+$/, '') + '\n' + a.append_prompt : String(a.append_prompt);
      }
      if (a.family) cmd.family = a.family;
      if (a.params) cmd.params = a.params;
      if (a.reference_images || a.add_reference_images || a.remove_reference_images) {
        let refs;
        if (a.reference_images) { refs = []; for (const r of a.reference_images) refs.push(await toRef(r)); }
        else refs = cur.refs.map((r) => r.ref).filter(Boolean);
        if (a.remove_reference_images && !a.reference_images) {
          const drop = new Set(a.remove_reference_images.map(Number));
          refs = cur.refs.filter((r) => r.ref && !drop.has(r.index)).map((r) => r.ref);
        }
        for (const r of a.add_reference_images || []) refs.push(await toRef(r));
        cmd.refs = [...new Set(refs)];
      }
      if (!Object.keys(cmd).length) throw new Error('没有要修改的内容');
      return pageCommand(cmd);
    },
  },
  {
    name: 'apply_preset',
    description: '使用某个预设：文字和图片分开选。默认只插入文字（单独成段）；images 指定要加入参考图的那几张（按预设里的图片序号），不传就不加图。选图前先看 get_page_state 里每张预设图的 description（说明这张图是什么、适合什么时候用）。'
      + '预设文字是描述性的，用参考图编辑时你也可以改用 update_page 把它改写成修改指令再写入。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '预设名字' },
        category: { type: 'string', description: '类别 key（不同类别里有同名预设时用来区分）' },
        mode: { type: 'string', enum: ['append', 'prepend', 'replace'], default: 'append', description: '文字放在哪：append 追加到末尾，prepend 放到开头，replace 替换整段提示词' },
        text: { type: 'boolean', default: true, description: '是否插入文字，false = 只加图' },
        images: { type: 'array', items: { type: 'number' }, description: '要加入参考图的预设图片序号（1 = 预设里的第 1 张），追加到参考图末尾' },
      },
      required: ['name'],
    },
    run: async ({ name, category, mode = 'append', text: useText = true, images = [] }) => {
      const d = await api('GET', '/api/ui/state');
      const pool = category ? d.presets.filter((x) => x.category === category) : d.presets;
      const p = pool.find((x) => x.name === name) || pool.find((x) => x.name.includes(name));
      if (!p) throw new Error(`没有叫「${name}」的预设，现有：${d.presets.map((x) => x.name).join('、') || '无'}`);
      const cmd = {};
      const text = (p.text || '').trim();
      if (useText && text) {
        // 预设单独成段：前后各空一行（和网页上点击预设的效果一致）
        const cur = (d.state?.prompt || '').trim();
        cmd.prompt = mode === 'replace' || !cur ? text + '\n\n' : mode === 'prepend' ? text + '\n\n' + cur : cur + '\n\n' + text + '\n\n';
      }
      if (images.length) {
        const pimgs = p.images || [];
        const bad = images.filter((i) => !pimgs[i - 1]);
        if (bad.length) throw new Error(`预设「${p.name}」只有 ${pimgs.length} 张图，没有第 ${bad.join('、')} 张`);
        const curRefs = (d.state?.refs || []).map((r) => r.ref).filter(Boolean);
        cmd.refs = [...new Set([...curRefs, ...images.map((i) => pimgs[i - 1])])];
      }
      if (!Object.keys(cmd).length) throw new Error(useText && !text ? `预设「${p.name}」没有文字，只有 ${(p.images || []).length} 张图，请用 images 指定要加哪几张` : '没有要加的内容');
      return pageCommand(cmd);
    },
  },
  {
    name: 'save_preset',
    description: '新建或修改预设（同类别同名则覆盖；传 rename_to 改名，传 new_category 换类别）。预设可以只有文字、只有图片，或两者都有；图片会复制一份存进 uploads。保存在 presets.json，网页会自动刷新。'
      + '类别：character 人物（长相、身材、天生发色，不写发型服装表情）、hair 发型、outfit 服装（外穿主体）、underwear 内衣、legwear 袜子鞋履、accessory 配饰、makeup 妆容美甲、pose 动作表情（含视线）、scene 场景、camera 镜头构图、style 风格光线。同一个属性只写在一类里。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: ['character', 'hair', 'outfit', 'underwear', 'legwear', 'accessory', 'makeup', 'pose', 'scene', 'camera', 'style'], description: '类别；修改已有预设时可不传' },
        name: { type: 'string', description: '预设名字（最多 40 字）' },
        new_category: { type: 'string', enum: ['character', 'hair', 'outfit', 'underwear', 'legwear', 'accessory', 'makeup', 'pose', 'scene', 'camera', 'style'], description: '移到另一个类别' },
        text: { type: 'string', description: '预设内容。修改已有预设时不传则保持原内容' },
        rename_to: { type: 'string', description: '改成新名字' },
        images: { type: 'array', items: { type: 'string' }, description: '用这个列表替换预设的全部图片：本地图片路径、outputs 里的文件名，或 ref。传 [] 清空' },
        add_images: { type: 'array', items: { type: 'string' }, description: '追加图片' },
        remove_images: { type: 'array', items: { type: 'number' }, description: '按序号移除预设里的图片（1 = 第 1 张）' },
        image_descriptions: { type: 'object', additionalProperties: { type: 'string' }, description: '修改图片说明：{"序号": "说明"}，序号按图片增删之后的顺序（1 = 第 1 张）。新加的生成图不写说明时，默认用它生成时的提示词；传 "" 清空' },
      },
      required: ['name'],
    },
    run: async ({ category, name, text, rename_to, new_category, images, add_images, remove_images, image_descriptions }) => {
      const { presets } = await api('GET', '/api/presets');
      const i = presets.findIndex((x) => x.name === name && (!category || x.category === category));
      if (i < 0 && text == null && !images && !add_images) throw new Error(`没有叫「${name}」的预设；新建时需要提供 text 或图片`);
      if (i < 0 && !category) throw new Error('新建预设时需要提供 category');
      let imgs = i >= 0 ? [...(presets[i].images || [])] : [];
      if (images) { imgs = []; for (const x of images) imgs.push(await toRef(x)); }
      if (remove_images) { const drop = new Set(remove_images.map(Number)); imgs = imgs.filter((_, k) => !drop.has(k + 1)); }
      for (const x of add_images || []) imgs.push(await toRef(x));
      const notes = { ...(i >= 0 ? presets[i].image_notes || {} : {}) };
      for (const [k, v] of Object.entries(image_descriptions || {})) {
        const ref = imgs[Number(k) - 1];
        if (!ref) throw new Error(`image_descriptions 里的序号 ${k} 超出范围（共 ${imgs.length} 张）`);
        notes[ref] = String(v ?? '');
      }
      const item = { category: new_category || category || presets[i].category, name: rename_to || name, text: text ?? (i >= 0 ? presets[i].text : ''), images: imgs, image_notes: notes };
      if (i >= 0) presets[i] = item; else presets.push(item);
      return { presets: presetView((await api('POST', '/api/presets', { presets, source: 'agent', note: `save_preset：${item.name}` })).presets), saved: item.name };
    },
  },
  {
    name: 'delete_preset',
    description: '删除一个预设。',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, category: { type: 'string', description: '类别 key（有同名预设时用来区分）' } }, required: ['name'] },
    run: async ({ name, category }) => {
      const { presets } = await api('GET', '/api/presets');
      const left = presets.filter((x) => !(x.name === name && (!category || x.category === category)));
      if (left.length === presets.length) throw new Error(`没有叫「${name}」的预设`);
      return { presets: presetView((await api('POST', '/api/presets', { presets: left, source: 'agent', note: `delete_preset：${name}` })).presets), deleted: name };
    },
  },
  {
    name: 'list_history',
    description: '列出最近生成的图片（本地路径、提示词、模型、参数）。',
    inputSchema: { type: 'object', properties: { limit: { type: 'number', default: 20 } } },
    run: async ({ limit = 20 }) => {
      const h = await api('GET', '/api/history');
      return {
        total: h.length,
        images: h.slice(0, limit).map((x) => ({
          path: path.join(OUTPUT_DIR, x.file), file: x.file, model: x.label, family: x.family,
          prompt: x.prompt, params: x.params, created_at: x.created_at,
        })),
      };
    },
  },
];

// ---------- 素材库（GHIL：服装 / 姿势 / 发型 / 人像参考图，含用户自己的自定义素材） ----------
const LIB_KIND = { type: 'string', enum: ['costume', 'pose', 'hair', 'portrait', 'mine'], description: 'costume 服装、pose 姿势（线稿人偶，多视角）、hair 发型（假人头）、portrait 人像（正脸参考 / 造型参考）、mine 我的（用户自己从网上收集上传的图，分类由用户自定）' };
tools.push(
  {
    name: 'library_overview',
    description: '素材库概览：素材池（library_pick 用）和五类参考图（服装、姿势、发型、人像、我的）各有哪些分类、多少张、姿势有哪些视角。只列出对 agent 开放的分类。',
    inputSchema: { type: 'object', properties: {} },
    run: async () => api('GET', '/api/library?agent=1'),
  },
  {
    name: 'library_pick',
    description: '从素材池里随机抽 10–20 张服装 / 发型参考图给你挑（探索新款时用，代替自己翻整个分类）。'
      + '素材池：daily 常服（春夏秋冬装，可用 season 缩小到当季）、sexy 性感向（内衣、派对、泳装、性感）、underwear 只要内衣、hair 发型。'
      + '每张只返回编号 n、id、分类、关键词和本地缩略图 thumbnail（不带原图路径）。先看关键词筛掉明显不合适的，必要时再用 Read 看几张候选的缩略图，不要把全部缩略图都打开；都不合适就再抽一次。'
      + '选定后用 library_get 取原图路径当参考图。填了 character 会自动跳过这个角色在造型记录里用过的素材。',
    inputSchema: {
      type: 'object',
      properties: {
        pool: { type: 'string', enum: ['daily', 'sexy', 'underwear', 'hair'], description: 'daily 常服 / sexy 性感向 / underwear 内衣 / hair 发型' },
        season: { type: 'string', description: '只用于 daily：春 / 夏 / 秋 / 冬，可多个（如 "春 秋"）' },
        query: { type: 'string', description: '可选，关键词过滤（全部匹配，空格分开），例如 "连衣裙"、"黑色"、"马尾"。不填就是纯随机' },
        count: { type: 'number', default: 10, description: '抽几张（1–20）' },
        character: { type: 'string', description: '角色名：跳过这个角色已经用过的素材' },
        include_used: { type: 'boolean', description: '配合 character：也抽用过的' },
      },
      required: ['pool'],
    },
    run: async (a) => api('POST', '/api/library/pick', a),
  },
  {
    name: 'library_get',
    description: '取素材库图片的原图路径（path 可直接放进 generate_image 的 reference_images 或 update_page 的 add_reference_images），以及完整关键词。只取定下来要用的那几张。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: LIB_KIND,
        ids: { type: 'array', items: { type: 'string' }, description: 'library_pick / library_search 返回的 id（最多 20 个）' },
      },
      required: ['kind', 'ids'],
    },
    run: async ({ kind, ids }) => api('POST', '/api/library/get', { kind, ids }),
  },
  {
    name: 'library_search',
    description: '按分类、关键词、视角在素材库里查找参考图（姿势、人像，或要找某件具体服装 / 发型时用；只是想挑新款式用 library_pick）。'
      + '返回精简条目：id、分类、关键词、本地缩略图；原图路径用 library_get 取。多个关键词用空格分开（全部匹配）。'
      + '服装的关键词是现成的中文服装描述，姿势的是动作名称；用作提示词时改写进画面叙述，不要整段照抄。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: LIB_KIND,
        query: { type: 'string', description: '关键词（名称、颜色、材质、ID 等），例如 "黑色 连衣裙"、"跪姿"、"空气刘海"' },
        category: { type: 'string', description: '分类名，取值见 library_overview，例如 "夏装"、"全身单人・标准系"、"长发"、"正脸参考"' },
        subcategory: { type: 'string', description: '小分类：姿势的动作分类（如 "站姿"）、人像的发长、自定义素材的子文件夹' },
        angle: { type: 'string', description: '只用于姿势：正面 / 斜侧 / 侧面 / 俯视 / 仰视' },
        favorites: { type: 'boolean', description: '只看用户收藏的' },
        random: { type: 'boolean', description: '随机抽取 limit 张' },
        limit: { type: 'number', default: 10, description: '最多返回几张（1–20）' },
        offset: { type: 'number', default: 0, description: '翻页起点（random 时无效）' },
        character: { type: 'string', description: '角色名。填了会在每张图上标出这个角色在造型记录里是否已经用过（used_by_character）' },
        unused_only: { type: 'boolean', description: '配合 character：只返回这个角色没用过的素材' },
      },
      required: ['kind'],
    },
    run: async (a) => {
      const q = new URLSearchParams({ agent: '1' });
      const usage = a.character ? require('./style-bandit.js').libraryUsage(a.character) : null;
      const limit = Math.max(1, Math.min(20, Number(a.limit) || 10));
      for (const k of ['kind', 'query', 'category', 'subcategory', 'angle', 'offset']) if (a[k] != null && a[k] !== '') q.set(k, String(a[k]));
      // 只要没用过的：多取一些再过滤
      q.set('limit', String(usage && a.unused_only ? 100 : limit));
      if (a.favorites) q.set('favorites', '1');
      if (a.random) q.set('random', '1');
      const d = await api('GET', '/api/library/search?' + q);
      if (usage) {
        for (const it of d.items) it.used_by_character = usage[`${d.kind}|${it.id}`] || undefined;
        if (a.unused_only) d.items = d.items.filter((it) => !it.used_by_character);
        d.items = d.items.slice(0, limit).map((it, i) => ({ ...it, n: i + 1 }));
      }
      return d;
    },
  },
  {
    name: 'library_favorite',
    description: '收藏 / 取消收藏素材库里的图（与网页上的 ♥ 同步）。用户说喜欢某张参考图、以后还要用时收藏。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: LIB_KIND,
        ids: { type: 'array', items: { type: 'string' }, description: 'library_search 返回的 id' },
        favorite: { type: 'boolean', default: true, description: 'false = 取消收藏' },
      },
      required: ['kind', 'ids'],
    },
    run: async ({ kind, ids, favorite = true }) => {
      const d = await api('POST', '/api/library/favorite', { kind, ids, fav: favorite !== false });
      return { kind, favorites_count: d.favorites.length, changed: ids, favorite: favorite !== false };
    },
  },
);

// 发型 / 服装的 explore–exploit 记录器（style_draw / style_record / style_feedback / style_list）
tools.push(...require('./style-bandit.js').tools);

// ---------- MCP 协议（JSON-RPC 2.0，每行一条消息） ----------
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

async function handle(msg) {
  const { id, method, params = {} } = msg;
  if (id === undefined) return; // 通知，无需回复
  try {
    let result;
    if (method === 'initialize') {
      result = {
        protocolVersion: params.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'genstudio', version: '1.1.0' },
        instructions: '开始生图前先调用 get_guide 读取完整工作流并照做。本机图像生成客户端 GenStudio，同时接入 WaveSpeed（family 以 wavespeed/ 开头）和 SpicyAPI（spicy/ 开头）两个平台，按 family 自动路由，API Key 由客户端从 .env 读取。直接生成：先用 list_models 选 family，需要时用 get_model_params 看参数，再用 generate_image 生成（会产生费用）。'
          + '操作网页：get_page_state 读取网页上当前的模型、提示词、参数、参考图和预设；update_page 修改它们；apply_preset / save_preset / delete_preset 使用和管理预设（预设可带参考图，文字和图片分开使用：只加需要的那几张图，不要一次把全部预设图都加进去）。修改网页不会触发生成，由用户自己点生成。'
          + '预设分 11 类：人物、发型、服装、内衣、袜子鞋履、配饰、妆容美甲、动作表情、场景、镜头构图、风格光线。生图提示词的写法以 get_guide 为准（写成连贯的画面叙述，预设是素材，不整段拼贴）。'
          + '格式：apply_preset 插入网页的预设文字会单独成段；保存预设时内容首尾不要加空行。'
          + '素材库：挑新服装 / 发型用 library_pick 从素材池随机抽 10–20 张（只给关键词和缩略图路径，按需看几张缩略图），找姿势、人像或具体某件用 library_search；定下来后用 library_get 取原图路径当 reference_images。不要大批量翻素材库。'
          + '造型轮换：给角色换新一组造型前先调 style_draw，由机器决定各造型部位（发型、服装、内衣、袜鞋、配饰、妆容，按画面选需要的）这次是探索新款还是沿用旧款（沿用时给出推荐和概率）；沿用时用推荐款，只有和画面明显冲突才改选，改选时 style_record 要填 override_reason 并在回复里告诉用户，不要凭偏好回到熟悉的款式（如双马尾）；新款长什么样由你设计；出图后用 style_record 记录实际用的款式，用户表态喜欢 / 不喜欢时用 style_feedback；用户说「下次也按这个来」时用 style_pin 只把点名的部位定为下一次的款式（记录后自动清空）。',
      };
    } else if (method === 'ping') {
      result = {};
    } else if (method === 'tools/list') {
      result = { tools: tools.map(({ run, ...t }) => t) };
    } else if (method === 'tools/call') {
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) throw Object.assign(new Error('未知工具：' + params.name), { code: -32602 });
      try {
        const out = await tool.run(params.arguments || {});
        result = { content: [{ type: 'text', text: params.name.startsWith('library_') ? JSON.stringify(out) : JSON.stringify(out, null, 2) }] };
      } catch (e) {
        result = { content: [{ type: 'text', text: '错误：' + e.message }], isError: true };
      }
    } else {
      throw Object.assign(new Error('Method not found: ' + method), { code: -32601 });
    }
    send({ jsonrpc: '2.0', id, result });
  } catch (e) {
    send({ jsonrpc: '2.0', id, error: { code: e.code || -32603, message: e.message } });
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
    handle(msg);
  }
});
process.stdin.on('end', () => process.exit(0));
