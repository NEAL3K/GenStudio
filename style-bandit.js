// 造型部位（发型、服装、内衣、袜鞋、配饰、妆容）款式的 explore–exploit 记录器（被 mcp.js 加载，零依赖）
//
// 机器只负责两件事：
//   1. 这一次该「探索新款式」还是「沿用旧款式」—— 用中国餐馆过程（CRP）算探索概率：
//        p_explore = max(min_explore, alpha / (alpha + N))，N = 该角色该部位已记录的使用次数
//      刚开始 N=0 时必定探索，记录越多越倾向复用旧款，但永远保留 min_explore 的尝新概率。
//   2. 如果沿用旧款，各旧款被选中的概率 —— Thompson 采样：每个款式 Beta(1+喜欢, 1+不喜欢)，
//      最近刚用过的款式乘一个冷却系数，避免连着重复。
// 新款式长什么样由模型设计；沿用时默认用机器推荐的那款，只有和画面明显冲突才改选，
// 改选要在 style_record 里写 override_reason（每次抽取结果存在 pending_draws，记录时比对）。
//
// 数据存放在 style_memory.json（与本文件同目录）。
'use strict';
const fs = require('fs');
const path = require('path');
const library = require('./library'); // 素材库：款式可以引用素材库里的一张图

const ROOT = __dirname;
const DB_FILE = process.env.STYLE_MEMORY_FILE || path.join(ROOT, 'style_memory.json'); // 测试时可指向副本
const PRESETS_FILE = path.join(ROOT, 'presets.json');
const HISTORY_FILE = path.join(ROOT, 'outputs', 'history.json');
const IMAGE_WINDOW_MS = 5 * 60 * 1000; // style_record 通常在出图后一分钟内调用

// 记录没带成图时，按时间找：记录前 5 分钟内最近生成的那张
function loadHistory() { try { return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); } catch { return []; } }
function guessImage(history, at) {
  const t = Date.parse(at); let best = null, bt = -Infinity;
  for (const h of history) {
    const ht = Date.parse(h.created_at);
    if (ht <= t && t - ht <= IMAGE_WINDOW_MS && ht > bt) { best = h.file; bt = ht; }
  }
  return best;
}
// 造型部位：各自独立记录、独立抽取。要加新部位，在这里加一行即可
const SLOT_LABEL = {
  hair: '发型',        // 长度、扎法、刘海、卷直（不含天生发色）
  outfit: '服装',      // 外穿主体：上衣下装 / 连衣裙 / 制服 / 泳装等
  underwear: '内衣',   // 文胸、内裤、成套内衣、睡衣、情趣内衣
  legwear: '袜子鞋履', // 丝袜、长筒袜、鞋子
  accessory: '配饰',   // 首饰、颈圈、眼镜、发饰、包、手套
  makeup: '妆容美甲',  // 妆面风格、唇色、眼妆、美甲
};
const SLOTS = Object.keys(SLOT_LABEL);
// 各部位去素材库哪一类找（妆容没有对应素材）
// pool：探索时 library_pick 用的素材池（袜鞋、配饰一般由服装素材带出，不单独抽）
const SLOT_LIBRARY = { hair: { kind: 'hair', pool: '"hair"' }, outfit: { kind: 'costume', pool: '"daily"（常服，可加 season）或 "sexy"（性感向），按场景选' }, underwear: { kind: 'costume', category: '内衣', pool: '"underwear"' }, legwear: { kind: 'costume' }, accessory: { kind: 'costume' } };
// 一张素材图会同时带出多个部位（服装图里通常还有鞋袜、包、帽子）。抽取时按这个顺序，前面部位的素材图占住它覆盖的部位
const COVER_ORDER = ['outfit', 'underwear', 'legwear', 'accessory', 'hair', 'makeup'];
const COVER_WINDOW_MS = 3 * 3600 * 1000; // 同一组的各部位记录通常相隔不远
const libKey = (l) => (l && l.kind && l.id ? `${l.kind}|${l.id}` : '');
// 款式里存的素材引用 → 加上本地路径、网页地址；素材被删 / 改名时 missing: true
function libOut(l) {
  if (!l || !l.kind || !l.id) return undefined;
  let v = null; try { v = library.refView(l.kind, l.id); } catch {}
  return { ...(v || { kind: l.kind, id: l.id, missing: true }), covers: l.covers && l.covers.length ? l.covers : undefined };
}
const DEFAULT_DRAW = ['hair', 'outfit'];
const DEFAULT_CONFIG = {
  alpha: 4,          // 越大，越久才开始以复用为主
  min_explore: 0.12, // 探索概率下限
  cooldown: 2,       // 最近 N 次用过的款式降权
  cooldown_factor: 0.25,
  dislike_factor: 0.02, // 每多一次「不喜欢」（扣掉喜欢次数后），选中权重再乘这个数，基本不会再被抽到
};

// ---------- 存储 ----------
function load() {
  let db = { version: 1, config: {}, styles: [], log: [], pins: {}, pending_draws: {} };
  try { db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }; } catch (e) { if (e.code !== 'ENOENT') throw new Error('style_memory.json 解析失败：' + e.message); }
  db.config = { ...DEFAULT_CONFIG, ...db.config };
  return db;
}
function save(db) {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

const norm = (s) => String(s || '').trim();
const now = () => new Date().toISOString();
function checkSlot(slot) {
  if (!SLOTS.includes(slot)) throw new Error(`slot 只能是 ${SLOTS.join(' / ')}`);
}

// 网页预设里「角色名-xxx」、类别与部位同名的预设，自动并入为已知款式（0 次使用）
function syncPresets(db, character) {
  let presets = [];
  try { presets = JSON.parse(fs.readFileSync(PRESETS_FILE, 'utf8')); } catch { return; }
  for (const p of presets) {
    if (!SLOTS.includes(p.category) || !p.name.startsWith(character + '-')) continue;
    const name = p.name.slice(character.length + 1);
    // 按名字或来源预设去重：网页上改过名的预设款式不会以旧名字再导入一次
    if (db.styles.some((s) => s.character === character && s.slot === p.category && (s.name === name || s.preset === p.name))) continue;
    db.styles.push({ character, slot: p.category, name, text: p.text, preset: p.name, source: 'preset', created_at: now(), uses: 0, likes: 0, dislikes: 0, last_used: null, notes: [] });
  }
}

const stylesOf = (db, character, slot) => db.styles.filter((s) => s.character === character && s.slot === slot && !s.retired);
const usesOf = (db, character, slot) => db.log.filter((l) => l.character === character && l.slot === slot);
const netDislikes = (s) => Math.max(0, s.dislikes - s.likes);
const pinsOf = (db, character) => (db.pins[character] ||= {});
const pendingOf = (db, character) => ((db.pending_draws ||= {})[character] ||= {});
// 改选（没按抽取结果用）时，理由不能是「更好看 / 更配气质」这类空话
const OVERRIDE_RULE = '只有推荐款和这组画面明显冲突才可以改选：场景或季节不合理（海边配厚大衣）、姿势会让它无法成立或很别扭（躺着压住高马尾）、和这组其他部位搭不上、用户这次另有要求。不能因为觉得别的款更好看、更俏皮、更配角色气质而改。';

// ---------- 采样 ----------
let rand = Math.random; // 真正抽取用随机数；网页显示概率时换成固定种子，同样的数据每次算出同样的数，列表不会来回跳
function seeded(str) { // mulberry32，种子取自字符串哈希
  let a = 2166136261;
  for (let i = 0; i < str.length; i++) a = Math.imul(a ^ str.charCodeAt(i), 16777619);
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function gammaSample(k) { // Marsaglia–Tsang，k >= 1
  const d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x, v;
    do { const u1 = rand() || 1e-12, u2 = rand(); x = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2); v = 1 + c * x; } while (v <= 0);
    v = v * v * v;
    const u = rand();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}
const betaSample = (a, b) => { const x = gammaSample(a); return x / (x + gammaSample(b)); };

function exploitProbs(db, character, slot, T = 4000) {
  const styles = stylesOf(db, character, slot);
  if (!styles.length) return [];
  const recent = usesOf(db, character, slot).slice(-db.config.cooldown).map((l) => l.name);
  const weight = (s) => (recent.includes(s.name) ? db.config.cooldown_factor : 1) * db.config.dislike_factor ** netDislikes(s);
  const wins = new Map(styles.map((s) => [s.name, 0]));
  for (let t = 0; t < T; t++) {
    let best = null, bv = -1;
    for (const s of styles) {
      const v = betaSample(1 + s.likes, 1 + s.dislikes) * weight(s);
      if (v > bv) { bv = v; best = s.name; }
    }
    wins.set(best, wins.get(best) + 1);
  }
  return styles
    .map((s) => ({ name: s.name, probability: +(wins.get(s.name) / T).toFixed(3), text: s.text, preset: s.preset, uses: s.uses, likes: s.likes, dislikes: s.dislikes, last_used: s.last_used, cooling_down: recent.includes(s.name) || undefined, notes: s.notes.length ? s.notes.slice(-3) : undefined, library: libOut(s.library) }))
    .sort((a, b) => b.probability - a.probability);
}

function pick(probs) {
  let r = Math.random();
  for (const p of probs) { r -= p.probability; if (r <= 0) return p; }
  return probs[0];
}

function drawOne(db, character, slot) {
  const pin = pinsOf(db, character)[slot];
  if (pin) {
    const s = db.styles.find((x) => x.character === character && x.slot === slot && x.name === pin.name);
    return {
      slot, slot_label: SLOT_LABEL[slot], decision: 'pinned',
      instruction: `用户指定下次沿用「${pin.name}」，直接用，不抽。出图后照常 style_record，${pin.keep ? '这个指定会一直保留，直到用户换掉或取消' : '记录后指定会自动清空'}。`,
      pinned: { name: pin.name, text: s ? s.text : pin.text, keep: !!pin.keep, set_at: pin.set_at, library: s ? libOut(s.library) : undefined },
    };
  }
  const N = usesOf(db, character, slot).length;
  const styles = stylesOf(db, character, slot);
  const { alpha, min_explore } = db.config;
  let p = Math.max(min_explore, alpha / (alpha + N));
  if (!styles.length) p = 1;
  const roll = Math.random();
  const explore = roll < p;
  const probs = exploitProbs(db, character, slot);
  const out = {
    slot, slot_label: SLOT_LABEL[slot],
    decision: explore ? 'explore' : 'exploit',
    p_explore: +p.toFixed(3), roll: +roll.toFixed(3), recorded_uses: N, known_styles: styles.length,
  };
  if (explore) {
    out.instruction = `探索：设计一个和下面已有${SLOT_LABEL[slot]}明显不同的新款式（别只是换颜色），生成后用 style_record 记录（is_new: true）。`;
    out.existing_styles = probs.filter((s) => !netDislikes(s)).map((s) => ({ name: s.name, text: s.text }));
    // 暂不实现：探索时把不喜欢的款式列出来让模型避开。探索要给足发挥空间，不喜欢只在沿用旧款时降权。
    out.recently_used = usesOf(db, character, slot).slice(-5).map((l) => l.name);
    const lk = SLOT_LIBRARY[slot];
    if (lk && lk.pool) out.library_hint = `也可以不自己设计，用 library_pick（pool: ${lk.pool}, character: "${character}"）从素材库随机抽 10 张这个角色没用过的，先按关键词筛，只看几张候选的 thumbnail 再定；都不合适就再抽一次或自己设计。选定后用 library_get 取 path 加进参考图，style_record 填 library；它同时带出的其他部位（鞋袜、包、帽子等）也按素材图来，见 UseGuide「素材库」一节。`;
  } else {
    const s = pick(probs);
    out.instruction = `沿用：用「${s.name}」。${OVERRIDE_RULE}确实要改选时从 candidates 里挑一款合场景的，style_record 填 override_reason 写明冲突在哪，并在回复里告诉用户「机器推荐 ${s.name}，改用了 X，因为……」。`;
    if (s.library && !s.library.missing) out.instruction += `这款来自素材库「${s.library.title}」：把 suggested.library.path 加进参考图，保证和之前是同一款。`;
    else if (s.library) out.instruction += '这款原本引用的素材图找不到了（可能被删除或改名），按 text 描述画。';
    out.suggested = s;
    out.candidates = probs;
  }
  return out;
}

function rememberDraw(db, character, d) {
  pendingOf(db, character)[d.slot] = {
    at: now(), decision: d.decision,
    suggested: d.suggested ? d.suggested.name : d.pinned ? d.pinned.name : undefined,
    library: d.decision === 'covered' ? libKey(d.library) : undefined,
    covered_by: d.covered_by ? d.covered_by.name : undefined,
  };
}

// 方案 A：沿用 / 指定的款式带着素材图时，这张图覆盖的其他部位这次不单独抽，跟着素材图走（用户指定的部位除外）。
// 返回没在 slots 里、但会被素材图带出的部位
function applyCovers(db, character, draws) {
  const bySlot = Object.fromEntries(draws.map((d) => [d.slot, d]));
  const extra = [];
  const done = new Set();
  for (const slot of COVER_ORDER) {
    const d = bySlot[slot];
    if (!d || done.has(slot)) continue;
    const st = d.decision === 'exploit' ? d.suggested : d.decision === 'pinned' ? d.pinned : null;
    const lib = st && st.library;
    if (!lib || lib.missing || !lib.covers) continue;
    for (const o of lib.covers) {
      if (o === slot || !SLOTS.includes(o)) continue;
      const od = bySlot[o];
      if (od && (od.decision === 'pinned' || od.decision === 'covered')) continue;
      const same = db.styles.find((x) => x.character === character && x.slot === o && !x.retired && libKey(x.library) === libKey(lib));
      const info = {
        slot: o, slot_label: SLOT_LABEL[o], decision: 'covered', covered_by: { slot, slot_label: SLOT_LABEL[slot], name: st.name }, library: lib,
        suggested: same ? { name: same.name, text: same.text } : undefined,
        instruction: same
          ? `不单独抽：${SLOT_LABEL[slot]}「${st.name}」的素材图会一起带出${SLOT_LABEL[o]}，这次就用同一张素材里的「${same.name}」。出图后照常 style_record（name: "${same.name}"）。`
          : `不单独抽：${SLOT_LABEL[slot]}「${st.name}」的素材图会一起带出${SLOT_LABEL[o]}，按素材图里的样子写进提示词；出图后 style_record 记成新款式，library 填同一张素材。`,
      };
      done.add(o);
      if (od) { for (const k of Object.keys(od)) delete od[k]; Object.assign(od, info); }
      else extra.push(info);
    }
  }
  return extra;
}

// 同一组里另一个部位已经用同一张素材记录过、并声明覆盖了这个部位
function coveredInGroup(db, character, slot, key) {
  if (!key) return null;
  const since = Date.now() - COVER_WINDOW_MS;
  return db.log.slice().reverse().find((l) => l.character === character && l.slot !== slot && Date.parse(l.at) >= since
    && l.library && libKey(l.library) === key && (l.library.covers || []).includes(slot)) || null;
}

// 比对实际用的款式和最近一次抽取结果，返回需要的改选说明（不需要时返回 null）
function checkAgainstDraw(draw, { name, existed, is_new, user_specified, covered, libraryKey }) {
  if (user_specified) return null;
  if (covered) return null; // 同一组另一个部位的素材图带出来的
  if (draw && draw.decision === 'covered') {
    if (draw.suggested ? draw.suggested === name : !!libraryKey && draw.library === libraryKey) return null;
    return `这次这个部位由「${draw.covered_by}」的素材图带出，应该${draw.suggested ? `用「${draw.suggested}」` : '按同一张素材记录（library 填同一张）'}，你用了「${name}」`;
  }
  if (!draw) return '这个部位最近没有 style_draw 的抽取结果。新的一组造型要先 style_draw；如果是用户点名的款式，填 user_specified: true；同一组续拍、局部编辑不用再记录';
  if (draw.decision === 'explore' && existed) return `这次抽到的是「探索新款」，你用了款式库里已有的「${name}」`;
  if ((draw.decision === 'exploit' || draw.decision === 'pinned') && draw.suggested !== name) return `这次${draw.decision === 'pinned' ? '用户指定' : '机器推荐'}的是「${draw.suggested}」，你用了「${name}」`;
  return null;
}

// ---------- 工具 ----------
const characterProp = { type: 'string', description: '角色名，和网页人物预设名一致' };
const slotProp = { type: 'string', enum: SLOTS, description: SLOTS.map((k) => `${k} ${SLOT_LABEL[k]}`).join(' / ') };

const tools = [
  {
    name: 'style_draw',
    description: '换一套新造型前调用：由机器按 explore–exploit 概率决定这次造型部位（发型、服装、内衣、袜鞋、配饰、妆容）是「探索新款」还是「沿用旧款」，沿用时给出推荐款式和各旧款的选中概率。只是建议，不会写记录；同一组连续出图沿用同一造型，不必每张都抽。沿用的款式如果引用了素材库的图，会给出图片路径（当参考图用）；这张图覆盖的其他部位会返回 decision: "covered"，跟着素材图走，不单独抽。',
    inputSchema: {
      type: 'object',
      properties: {
        character: characterProp,
        slots: { type: 'array', items: { type: 'string', enum: SLOTS }, description: '这组图里会露出、需要定下来的部位，各自独立抽。默认 ["hair","outfit"]。可选：' + SLOTS.map((k) => `${k} ${SLOT_LABEL[k]}`).join('、') },
      },
      required: ['character'],
    },
    run: async ({ character, slots = DEFAULT_DRAW }) => {
      character = norm(character);
      if (!character) throw new Error('需要 character');
      slots.forEach(checkSlot);
      const db = load();
      const before = db.styles.length;
      syncPresets(db, character);
      if (db.styles.length !== before) save(db);
      const pins = pinsOf(db, character);
      const other = Object.keys(pins).filter((k) => !slots.includes(k));
      const draws = slots.map((s) => drawOne(db, character, s));
      const coveredOther = applyCovers(db, character, draws);
      draws.forEach((d) => rememberDraw(db, character, d));
      save(db);
      return {
        character, draws,
        covered_other_slots: coveredOther.length ? coveredOther.map((d) => ({ ...d, note: '这组没抽这个部位，但素材图会把它一起带出；画面里露出就照素材图画，并照常记录' })) : undefined,
        pinned_other_slots: other.length ? other.map((k) => ({ slot: k, slot_label: SLOT_LABEL[k], name: pins[k].name, note: '用户指定的下次款式，这组图没抽这个部位；画面里会露出就照用' })) : undefined,
      };
    },
  },
  {
    name: 'style_record',
    description: '出图后记录这一组实际用的造型部位（一组连续出图记一次）。新款式会自动加入款式库；旧款式按 name 匹配并累加使用次数。会和这个部位最近一次 style_draw 的结果比对：没按抽取结果用（沿用时换了别的款、探索时用了旧款、没照用户指定）必须填 override_reason，否则报错不记录。用了素材库的图要填 library（服装图同时带出的鞋袜、配饰等，用同一个 library 各记一条，并在其中一条的 covers 里列出这些部位）。',
    inputSchema: {
      type: 'object',
      properties: {
        character: characterProp,
        slot: slotProp,
        name: { type: 'string', description: '款式简称，例如「高马尾」「白色露肩针织衫」。同角色同部位内唯一' },
        text: { type: 'string', description: '提示词里实际用的款式描述（新款式必填；旧款式填了会更新描述）' },
        is_new: { type: 'boolean', description: '这次是探索出来的新款式' },
        images: { type: 'array', items: { type: 'string' }, description: '必填：这一组全部成图的路径（generate_image 返回的路径，连续出的几张都放进来）。确实拿不到路径（比如用户在网页上自己生成的）才传 []，会自动取记录前 5 分钟内最近生成的那张' },
        note: { type: 'string', description: '备注（可选），例如适合什么场景' },
        override_reason: { type: 'string', description: '没按 style_draw 的结果用时必填：推荐款和这组画面具体冲突在哪。' + OVERRIDE_RULE },
        user_specified: { type: 'boolean', description: '这个部位是用户这次点名要的款式（没有抽），填 true' },
        library: {
          type: 'object', description: '这个部位用了素材库里的图（当参考图或照着画）时填：library_pick / library_search 返回的 kind 和 id。款式会记住这张素材，以后沿用时直接给出它的路径；同一张素材再用会自动认成同一款',
          properties: { kind: { type: 'string', enum: Object.keys(library.KINDS) }, id: { type: 'string' } }, required: ['kind', 'id'],
        },
        covers: { type: 'array', items: { type: 'string', enum: SLOTS }, description: '这张素材图在这组图里实际带出了哪些部位（包括本部位），例如服装图里的鞋袜、包也照着画了：["outfit","legwear","accessory"]。以后沿用这一款时，这些部位会跟着素材图走，不单独抽。其他部位用同一张素材记录时不需要再填' },
      },
      required: ['character', 'slot', 'name', 'images'],
    },
    run: async ({ character, slot, name, text, is_new, images, note, override_reason, user_specified, library: libIn, covers }) => {
      character = norm(character); name = norm(name); checkSlot(slot);
      let libRef = null;
      if (libIn) {
        const kind = norm(libIn.kind), id = norm(libIn.id);
        const v = library.refView(kind, id);
        if (!v || v.missing) throw new Error(`素材库里找不到 ${kind} ${id}，请用 library_pick / library_search 返回的 kind 和 id`);
        if (covers != null && !Array.isArray(covers)) throw new Error('covers 应为部位数组');
        (covers || []).forEach(checkSlot);
        libRef = { kind, id, title: v.title, covers: covers && covers.length ? [...new Set([slot, ...covers])] : undefined };
      } else if (covers && covers.length) throw new Error('填了 covers 就需要同时填 library');
      if (!Array.isArray(images)) throw new Error('需要 images：这一组全部成图的路径。确实拿不到路径时传 []，会按时间自动匹配');
      images = images.map(norm).filter(Boolean);
      const db = load();
      syncPresets(db, character);
      let matched_existing;
      if (libRef) { // 同一张素材 = 同一款，沿用已有的名字
        const same = db.styles.find((x) => x.character === character && x.slot === slot && libKey(x.library) === libKey(libRef));
        if (same && same.name !== name) { matched_existing = { requested_name: name, used_name: same.name }; name = same.name; }
      }
      let s = db.styles.find((x) => x.character === character && x.slot === slot && x.name === name);
      const pending = pendingOf(db, character);
      const draw = pending[slot];
      const coveredBy = libRef ? coveredInGroup(db, character, slot, libKey(libRef)) : null;
      const mismatch = checkAgainstDraw(draw, { name, existed: !!s, is_new, user_specified, covered: !!coveredBy, libraryKey: libKey(libRef) });
      override_reason = norm(override_reason);
      if (mismatch && override_reason.length < 6) {
        throw new Error(`${mismatch}。没有记录。确实需要改选就填 override_reason，写明推荐款和这组画面具体冲突在哪（${OVERRIDE_RULE}）；否则请按抽取结果重新出图。`);
      }
      if (!s) {
        if (!norm(text)) throw new Error(`款式库里没有「${name}」，新款式需要提供 text`);
        s = { character, slot, name, text: norm(text), source: libRef ? 'library' : 'explore', created_at: now(), uses: 0, likes: 0, dislikes: 0, last_used: null, notes: [] };
        db.styles.push(s);
      } else if (norm(text)) s.text = norm(text);
      let library_changed;
      if (libRef) {
        if (s.library && libKey(s.library) !== libKey(libRef)) library_changed = { from: s.library.title || s.library.id, to: libRef.title };
        const oldCovers = s.library && libKey(s.library) === libKey(libRef) ? s.library.covers || [] : [];
        const merged = [...new Set([...oldCovers, ...(libRef.covers || [])])];
        s.library = { kind: libRef.kind, id: libRef.id, title: libRef.title, covers: merged.length > 1 ? merged : undefined };
      }
      if (s.retired) delete s.retired;
      s.uses += 1; s.last_used = now();
      if (note) s.notes.push(note);
      let images_auto;
      let image_warning;
      if (!images.length) {
        const f = guessImage(loadHistory(), s.last_used);
        if (f) { images = [f]; images_auto = true; } else image_warning = '没有传成图，记录前 5 分钟内也没有生成记录，这条记录没有配图';
      }
      db.log.push({
        at: s.last_used, character, slot, name, new: !!(is_new && s.uses === 1), images, images_auto,
        draw: user_specified ? 'user' : coveredBy ? 'covered' : draw ? draw.decision : 'none',
        library: libRef ? { kind: libRef.kind, id: libRef.id, covers: libRef.covers } : undefined,
        covered_by: coveredBy ? `${SLOT_LABEL[coveredBy.slot]}「${coveredBy.name}」` : undefined,
        suggested: draw && draw.suggested, override_reason: mismatch ? override_reason : undefined,
      });
      delete pending[slot];
      const pins = pinsOf(db, character);
      let pin_cleared;
      if (pins[slot] && !pins[slot].keep) { pin_cleared = pins[slot].name; delete pins[slot]; }
      save(db);
      return {
        override: mismatch ? { suggested: draw && draw.suggested, used: name, reason: override_reason, tell_user: '在回复里告诉用户这次改选了什么、为什么' } : undefined,
        recorded: { character, slot, name, uses: s.uses, images, images_auto, library: libOut(s.library) }, image_warning,
        matched_existing: matched_existing ? { ...matched_existing, note: '这张素材这个角色以前用过，已按同一款记录' } : undefined,
        library_changed, total_recorded_uses: usesOf(db, character, slot).length, pin_cleared, pin_kept: pins[slot] ? pins[slot].name : undefined };
    },
  },
  {
    name: 'style_feedback',
    description: '用户对某个造型部位的款式表达了喜欢或不喜欢时调用。明确不喜欢的款式以后基本不会再被推荐（探索时也会列出来让你避开）；喜欢会提高沿用时的选中概率。「下次也这样」另用 style_pin。',
    inputSchema: {
      type: 'object',
      properties: {
        character: characterProp, slot: slotProp,
        name: { type: 'string' },
        liked: { type: 'boolean', description: 'true 喜欢 / false 不喜欢' },
        retire: { type: 'boolean', description: '用户明确说不要再用这个款式时设为 true（以后不会被推荐）' },
        note: { type: 'string' },
      },
      required: ['character', 'slot', 'name'],
    },
    run: async ({ character, slot, name, liked, retire, note }) => {
      character = norm(character); name = norm(name); checkSlot(slot);
      const db = load();
      const s = db.styles.find((x) => x.character === character && x.slot === slot && x.name === name);
      if (!s) throw new Error(`款式库里没有 ${character} 的${SLOT_LABEL[slot]}「${name}」`);
      if (liked === true) s.likes += 1;
      if (liked === false) s.dislikes += 1;
      if (retire) s.retired = true;
      if (note) s.notes.push(note);
      save(db);
      return { name, likes: s.likes, dislikes: s.dislikes, retired: !!s.retired };
    },
  },
  {
    name: 'style_pin',
    description: '单次临时指定：用户说「下次也按这个来」时，把某个部位的款式定为下一次生成直接使用（不抽）。只填用户点名的部位，其余部位照常抽。下一次 style_record 该部位后自动清空；keep: true 则一直保留到用户换掉或取消。clear: true 取消指定。',
    inputSchema: {
      type: 'object',
      properties: {
        character: characterProp, slot: slotProp,
        name: { type: 'string', description: '款式名。不填 = 这个部位最近一次 style_record 记录的款式（即「就刚才那个」）' },
        text: { type: 'string', description: '款式库里还没有的新款式需要描述，会一并加入款式库' },
        keep: { type: 'boolean', description: '用户要求一直保留时为 true；默认只用一次' },
        clear: { type: 'boolean', description: '取消这个部位的指定' },
      },
      required: ['character', 'slot'],
    },
    run: async ({ character, slot, name, text, keep, clear }) => {
      character = norm(character); checkSlot(slot);
      const db = load();
      const pins = pinsOf(db, character);
      if (clear) { const old = pins[slot]; delete pins[slot]; save(db); return { cleared: old ? old.name : null, pins }; }
      name = norm(name);
      if (!name) {
        const last = usesOf(db, character, slot).slice(-1)[0];
        if (!last) throw new Error(`${character} 的${SLOT_LABEL[slot]}还没有任何记录，需要提供 name`);
        name = last.name;
      }
      syncPresets(db, character);
      let s = db.styles.find((x) => x.character === character && x.slot === slot && x.name === name);
      if (!s) {
        if (!norm(text)) throw new Error(`款式库里没有「${name}」，新款式需要提供 text`);
        s = { character, slot, name, text: norm(text), source: 'pin', created_at: now(), uses: 0, likes: 0, dislikes: 0, last_used: null, notes: [] };
        db.styles.push(s);
      }
      if (s.retired) delete s.retired;
      pins[slot] = { name, keep: !!keep, set_at: now() };
      save(db);
      return { pinned: { slot, slot_label: SLOT_LABEL[slot], name, text: s.text, keep: !!keep }, all_pins: pins };
    },
  },
  {
    name: 'style_list',
    description: '查看某个角色的造型部位款式库：使用次数、喜好、最近使用，以及当前探索概率。',
    inputSchema: { type: 'object', properties: { character: characterProp, slot: slotProp, include_retired: { type: 'boolean' } }, required: ['character'] },
    run: async ({ character, slot, include_retired }) => {
      character = norm(character);
      const db = load();
      syncPresets(db, character);
      const slots = slot ? [slot] : SLOTS;
      slots.forEach(checkSlot);
      return {
        character, config: db.config, pins: pinsOf(db, character),
        slots: slots.map((sl) => {
          const N = usesOf(db, character, sl).length;
          return {
            slot: sl, recorded_uses: N,
            p_explore_now: +Math.max(db.config.min_explore, db.config.alpha / (db.config.alpha + N)).toFixed(3),
            styles: db.styles.filter((s) => s.character === character && s.slot === sl && (include_retired || !s.retired))
              .map(({ character: _c, slot: _s, library: l, ...rest }) => ({ ...rest, library: libOut(l) })),
            recent: usesOf(db, character, sl).slice(-8).map((l) => ({ at: l.at, name: l.name, new: l.new || undefined })),
          };
        }),
      };
    },
  },
];

// ---------- 网页用（server.js 的 /api/styles） ----------
const pExplore = (db, character, slot) => (stylesOf(db, character, slot).length ? +Math.max(db.config.min_explore, db.config.alpha / (db.config.alpha + usesOf(db, character, slot).length)).toFixed(3) : 1);

// 显示用的沿用概率：固定种子 + 更多次模拟，数据不变时每次结果一样
function displayProbs(db, character, slot) {
  const recent = usesOf(db, character, slot).slice(-db.config.cooldown).map((l) => l.name);
  const state = JSON.stringify([character, slot, recent, stylesOf(db, character, slot).map((s) => [s.name, s.likes, s.dislikes])]);
  rand = seeded(state);
  try { return Object.fromEntries(exploitProbs(db, character, slot, 20000).map((p) => [p.name, p.probability])); }
  finally { rand = Math.random; }
}

// 整个款式库：角色、各部位款式、探索概率、指定、最近记录
function snapshot() {
  const db = load();
  const characters = [...new Set([...db.styles.map((s) => s.character), ...Object.keys(db.pins || {})])];
  const history = loadHistory();
  // 旧记录没带成图的，按时间补上（只在返回里补，不改文件）
  const log = db.log.map((l) => {
    if (l.images && l.images.length) return l;
    const f = guessImage(history, l.at);
    return f ? { ...l, images: [f], images_auto: true } : l;
  });
  characters.forEach((c) => syncPresets(db, c));
  return {
    config: db.config, default_config: DEFAULT_CONFIG, slots: SLOTS.map((k) => ({ key: k, label: SLOT_LABEL[k] })),
    characters: characters.map((character) => ({
      character, pins: pinsOf(db, character), pending: pendingOf(db, character),
      slots: Object.fromEntries(SLOTS.map((sl) => [sl, {
        recorded_uses: usesOf(db, character, sl).length, p_explore: pExplore(db, character, sl),
        probs: displayProbs(db, character, sl),
        styles: db.styles.filter((s) => s.character === character && s.slot === sl).map((s) => (s.library ? { ...s, library: libOut(s.library) } : s)),
      }])),
      // 记录没带素材时，用这一款的素材（沿用素材款式时 agent 不一定会再填 library）
      log: log.filter((l) => l.character === character).map((l) => {
        const lib = l.library || (db.styles.find((s) => s.character === character && s.slot === l.slot && s.name === l.name) || {}).library;
        return lib ? { ...l, library: libOut(lib) } : l;
      }),
    })),
  };
}

// 网页上的参数调试：只接受下面这些键，超出范围报错
const CONFIG_RANGE = {
  alpha: [0, 100, '探索强度 alpha'],
  min_explore: [0, 1, '探索概率下限'],
  cooldown: [0, 20, '冷却窗口', true],
  cooldown_factor: [0, 1, '冷却系数'],
  dislike_factor: [0, 1, '不喜欢系数'],
};
function setConfig(patch = {}, reset = false) {
  const db = load();
  if (reset) { db.config = { ...DEFAULT_CONFIG }; save(db); return db.config; }
  for (const [k, v] of Object.entries(patch)) {
    const r = CONFIG_RANGE[k];
    if (!r) throw new Error('未知参数 ' + k);
    const n = Number(v);
    if (!Number.isFinite(n) || n < r[0] || n > r[1]) throw new Error(`${r[2]} 需要在 ${r[0]}–${r[1]} 之间`);
    db.config[k] = r[3] ? Math.round(n) : n;
  }
  save(db);
  return db.config;
}

// 网页上的喜好按钮：like / dislike 各加一次，unlike / undislike 撤回一次，retire / restore，note 追加备注，text 改描述
function updateStyle({ character, slot, name, action, value }) {
  character = norm(character); name = norm(name); checkSlot(slot);
  const db = load();
  syncPresets(db, character);
  const s = db.styles.find((x) => x.character === character && x.slot === slot && x.name === name);
  if (!s) throw new Error(`款式库里没有 ${character} 的${SLOT_LABEL[slot]}「${name}」`);
  switch (action) {
    case 'like': s.likes += 1; break;
    case 'dislike': s.dislikes += 1; break;
    case 'unlike': s.likes = Math.max(0, s.likes - 1); break;
    case 'undislike': s.dislikes = Math.max(0, s.dislikes - 1); break;
    case 'retire': s.retired = true; break;
    case 'restore': delete s.retired; break;
    case 'note': if (norm(value)) s.notes.push(norm(value)); break;
    case 'text': if (!norm(value)) throw new Error('描述不能为空'); s.text = norm(value); break;
    case 'edit': { // 网页卡片编辑：{ name, text, notes }
      const v = value || {};
      const newName = norm(v.name ?? s.name), text = norm(v.text ?? s.text);
      if (!newName) throw new Error('名称不能为空');
      if (!text) throw new Error('描述不能为空');
      if (newName !== s.name) {
        if (db.styles.some((x) => x !== s && x.character === character && x.slot === slot && x.name === newName)) throw new Error(`${SLOT_LABEL[slot]}里已经有「${newName}」了`);
        // 名字是记录、指定、待记录抽取之间的关联键，一起改
        for (const l of db.log) if (l.character === character && l.slot === slot) { if (l.name === s.name) l.name = newName; if (l.suggested === s.name) l.suggested = newName; }
        const pin = pinsOf(db, character)[slot]; if (pin && pin.name === s.name) pin.name = newName;
        const pend = pendingOf(db, character)[slot]; if (pend && pend.suggested === s.name) pend.suggested = newName;
        s.name = newName;
      }
      s.text = text;
      if (Array.isArray(v.notes)) s.notes = v.notes.map(norm).filter(Boolean);
      break;
    }
    default: throw new Error('未知操作 ' + action);
  }
  save(db);
  return s;
}

// 某个角色已经用过哪些素材（library_search 标注 used_by_character 用）
function libraryUsage(character) {
  character = norm(character);
  const out = {};
  for (const s of load().styles) {
    if (s.character !== character || !s.library) continue;
    (out[libKey(s.library)] ||= []).push({ slot: s.slot, slot_label: SLOT_LABEL[s.slot], name: s.name, uses: s.uses, retired: s.retired || undefined });
  }
  return out;
}

const run = (name, args) => tools.find((t) => t.name === name).run(args);
module.exports = { tools, snapshot, updateStyle, setConfig, libraryUsage, pin: (args) => run('style_pin', args) };
