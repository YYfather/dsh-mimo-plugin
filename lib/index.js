/**
 * @maimu/dsh-mimo-plugin — host half.
 *
 * A Cordis plugin (loaded as a profile row, see cordis.patch.yml) that ports
 * the MiMo MCP server (mimo_mcp_server.py) into native DSH agent tools:
 * web search / image·audio·video understanding / ASR transcription / TTS /
 * voice design / voice clone — no Python, no MCP, no sandbox worker needed.
 *
 * Responsibilities:
 *   1. Register 9 native tools via ctx.tools.register (raw JSON schemas),
 *      including long-form TTS (auto-chunk + PCM stitch) and chunked ASR.
 *   2. Persist config (API key, models, output dir) in ~/.dsh/mimo-config.json
 *      (DSH_HOME), with XIAOMI_API_KEY env fallback for the key.
 *   3. Serve same-origin routes the browser half uses:
 *        GET  /mimo-config/status  → public config view (key masked)
 *        POST /mimo-config/save    → merge + persist config
 *        GET  /mimo-config/models  → live model list for a base URL
 *   4. Inject the usage rules as a systemPrompt section (mimo-tools-usage).
 *
 * The MiMo API is OpenAI-compatible (POST {base}/chat/completions) — invoked
 * through Node's global fetch; TTS audio comes back base64 and is written to
 * the resolved output directory by node:fs.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const CONFIG_FILE = 'mimo-config.json';
const DEFAULT_BASE = 'https://api.xiaomimimo.com/v1';
const DEFAULT_MODELS = {
  search: 'mimo-v2.5-pro',
  vision: 'mimo-v2.5',
  tts: 'mimo-v2.5-tts',
  design: 'mimo-v2.5-tts-voicedesign',
  clone: 'mimo-v2.5-tts-voiceclone',
  asr: 'mimo-v2.5-asr',
};

// 预置请求地址：小米 MiMo 的「按量付费」与「Token Plan 订阅」是两套独立接入，
// Base URL 与 Key 前缀必须匹配，混用直接 401。设置页与 mimo_list_models 都读这里。
const BASE_URL_PRESETS = [
  { id: 'payg', label: '按量付费 (sk-)', baseUrl: 'https://api.xiaomimimo.com/v1', keyPrefix: 'sk-' },
  { id: 'token-plan-cn', label: 'Token Plan 中国 (tp-/ttp-)', baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', keyPrefix: 'tp-' },
  { id: 'token-plan-sgp', label: 'Token Plan 新加坡 (tp-/ttp-)', baseUrl: 'https://token-plan-sgp.xiaomimimo.com/v1', keyPrefix: 'tp-' },
  { id: 'token-plan-ams', label: 'Token Plan 欧洲 (tp-/ttp-)', baseUrl: 'https://token-plan-ams.xiaomimimo.com/v1', keyPrefix: 'tp-' },
];

// 长文本 / 长音频分段参数。实测（2026-11-14，按量集群）：
//   · 音频 token 速率固定 6.3 token/秒（TTS 输出与 ASR 输入一致）
//   · TTS 单请求约 3450~4000 音频 token（≈9~10 分钟）后被服务端静默截断，
//     finish_reason 仍为 stop；不传 max_completion_tokens 时更短（≈80%）
//   · ASR 单请求超过约 8~10 分钟会退化成复读，并撞上 2048 输出上限（finish=length）
// 因此：TTS 每段 ≤1200 字（≈5~6 分钟），ASR 每段 ≤240 秒。
// 两个阈值可用环境变量覆盖（便于自检/调参）：MIMO_TTS_CHUNK_CHARS / MIMO_ASR_CHUNK_SECONDS。
const TTS_CHUNK_CHARS = Math.max(50, Number(process.env.MIMO_TTS_CHUNK_CHARS) || 1200);
const TTS_CHUNK_CONCURRENCY = 4;
const ASR_CHUNK_SECONDS = Math.max(20, Number(process.env.MIMO_ASR_CHUNK_SECONDS) || 240);
const ASR_CHUNK_CONCURRENCY = 3;
const PCM_RATE = 24000;
const PCM_CHANNELS = 1;
const PCM_BITS = 16;

// 使用规则：注入系统提示词，让代理按统一流程使用 MiMo 工具（音频优先）。
const USAGE_RULES = `MiMo 工具使用规则（音频优先，来自项目记忆 mimo-mcp-audio-rules）：
1. 工具：mimo_web_search / mimo_understand_image / mimo_understand_audio / mimo_transcribe_audio / mimo_understand_video / mimo_tts / mimo_design_voice / mimo_clone_voice / mimo_list_models。
2. 语音生成（用户意图：生成语音/读一段话/TTS/语音合成）：
   - 先用 ask_user_question 一次性收集参数（不要用文字逐条提问）：文本内容、音色、语速、音调、格式、保存位置；用户已明确给出的参数跳过对应问题。
   - 收集完成后立即调用 mimo_tts，并显式传 output_dir（相对路径以工作区为基准；未传则用设置里的默认输出目录），完成后必须报告输出文件路径。
   - 音色：冰糖(甜美女声/温柔治愈) 茉莉(清新女声/日常播报) 苏打(活力男声/轻松活泼) 白桦(沉稳男声/正式商务) mimo_default(通用) Mia/Chloe(英文女声) Milo/Dean(英文男声)。
   - 格式 mp3|wav（默认 mp3）。语速/情绪用 style 自然语言指令控制（官方 audio 对象不支持 speed/pitch 数值参数，实测无效）。
   - 需要精确值时可让用户自定义输入。
3. 三种语音工具选择：默认 mimo_tts（预设音色）；用户说"设计XX风格音色" → mimo_design_voice（style 写 1~4 句声音描述，text 为待读文本，optimize_text_preview=true 可让模型自己写并优化朗读稿）；用户提供音频样本要克隆 → mimo_clone_voice（voice_sample + text，style 可给风格）。三个语音工具都没有语速/音调数值参数，语速只能用自然语言指令表达。
4. 音频理解 vs 语音转写："转写/转录/识别这段语音" → mimo_transcribe_audio（专用 ASR，参数 audio + language auto/zh/en，仅支持 wav/mp3 且 ≤10MB）；对音频内容提问（这是什么声音/背景音乐风格/几个人说话）→ mimo_understand_audio。
5. 媒体参数（image/audio/video/voice_sample）支持本地绝对/相对路径、http(s) URL、data URL；相对路径以工作区为基准。
6. 长语音/长音频：mimo_tts 会自动分段并拼成单个文件（单请求实测约 9~10 分钟封顶，超出会被静默截断）；mimo_transcribe_audio 对本地音频超过 4 分钟自动切块并发转写再合并（单请求超过约 8~10 分钟会复读并撞 2K 输出上限）。需要精确控制时可显式传 long_mode / chunked / concurrency。
7. 接入方式与模型：需要确认当前 Key 能看到哪些模型、或想切换「按量付费 / Token Plan 订阅」两种接入地址时 → mimo_list_models（只读，不会改配置；改地址请去 设置 → MiMo）。两种接入的 Base URL 与 Key 前缀必须匹配（按量 sk- ；Token Plan tp-/ttp-），混用会 401。`;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function configPath() {
  return path.join(dshHome(), CONFIG_FILE);
}

function loadRawConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveRawConfig(cfg) {
  fs.mkdirSync(dshHome(), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

// Use a fixed endpoint/ref pair. A model-supplied URL must never select where a stored key is sent.
const CREDENTIALS = new Map([
  [DEFAULT_BASE, 'XIAOMI_API_KEY'],
  ['https://token-plan-cn.xiaomimimo.com/v1', 'XIAOMI_TOKEN_PLAN_CN_API_KEY'],
  ['https://token-plan-sgp.xiaomimimo.com/v1', 'XIAOMI_TOKEN_PLAN_SGP_API_KEY'],
  ['https://token-plan-ams.xiaomimimo.com/v1', 'XIAOMI_TOKEN_PLAN_AMS_API_KEY'],
]);

async function configOf(ctx, cfg) {
  const envKey = process.env.XIAOMI_API_KEY;
  let key = cfg.apiKey || envKey || '';
  let baseUrl = String(cfg.baseUrl || DEFAULT_BASE).trim().replace(/\/+$/, '');
  let credentialRef = '';
  if (!cfg.apiKey && envKey && !CREDENTIALS.has(baseUrl)) key = '';
  if (!key) {
    const store = ctx.get?.('credentials');
    for (const [base, ref] of CREDENTIALS) {
      if (cfg.baseUrl && base !== baseUrl) continue;
      const value = store ? (await store.resolve(ref))?.value : process.env[ref];
      if (!value?.trim()) continue;
      key = value.trim();
      credentialRef = ref;
      baseUrl = base;
      break;
    }
  }
  if (key && !/^[!-~]+$/.test(key)) throw new Error('Invalid MiMo API key');
  // Token Plan credentials may only expose the 2.6 chat models, not the PAYG 2.5 defaults.
  const tokenPlan = credentialRef.startsWith('XIAOMI_TOKEN_PLAN_');
  return {
    apiKey: key,
    apiKeyFromEnv: !cfg.apiKey && !!envKey && !!key,
    credentialRef,
    baseUrl,
    searchModel: cfg.searchModel || (tokenPlan ? 'mimo-v2.6-pro' : DEFAULT_MODELS.search),
    visionModel: cfg.visionModel || (tokenPlan ? 'mimo-v2.6-flash' : DEFAULT_MODELS.vision),
    ttsModel: cfg.ttsModel || DEFAULT_MODELS.tts,
    voiceDesignModel: cfg.voiceDesignModel || DEFAULT_MODELS.design,
    voiceCloneModel: cfg.voiceCloneModel || DEFAULT_MODELS.clone,
    asrModel: cfg.asrModel || DEFAULT_MODELS.asr,
    outputDir: cfg.outputDir || '',
  };
}

function maskKey(k) {
  if (!k) return '';
  return k.length > 8 ? k.slice(0, 3) + '****' + k.slice(-4) : '****';
}

// Default output directory: <workspace root>/MiMo-Generate (falls back to CWD).
function defaultOutputDir(workspaceRoot) {
  return path.join(workspaceRoot || process.cwd(), 'MiMo-Generate');
}

function publicView(c, defaultDir) {
  const view = {
    ok: true,
    configured: !!c.apiKey,
    keyMasked: c.credentialRef ? '****' : maskKey(c.apiKey),
    credentialRef: c.credentialRef,
    apiKeyFromEnv: !!c.apiKeyFromEnv,
    baseUrl: c.baseUrl,
    searchModel: c.searchModel,
    visionModel: c.visionModel,
    ttsModel: c.ttsModel,
    voiceDesignModel: c.voiceDesignModel,
    voiceCloneModel: c.voiceCloneModel,
    asrModel: c.asrModel,
    outputDir: c.outputDir,
    defaultOutputDir: defaultDir || defaultOutputDir(process.cwd()),
  };
  view.configPath = configPath();
  view.baseUrlPresets = BASE_URL_PRESETS;
  view.modelsPath = '/mimo-config/models';
  return view;
}

// ---------------------------------------------------------------------------
// MiMo API client (Node fetch, mirroring mimo_mcp_server.py)
// ---------------------------------------------------------------------------

const B64EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.aac': 'audio/aac',
  '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
};

function usageLine(u) {
  if (!u) return '';
  const pd = u.prompt_tokens_details || {};
  const cd = u.completion_tokens_details || {};
  const parts = [];
  const cats = [['IMG', pd.image_tokens], ['AUD', pd.audio_tokens], ['VID', pd.video_tokens]];
  for (const [label, v] of cats) if (v) parts.push(label + v);
  const m = parts.length ? ' (' + parts.join(',') + ')' : '';
  const r = cd.reasoning_tokens || 0;
  return '\n\n[Stats: in=' + u.prompt_tokens + 'toks' + m + ', out=' + u.completion_tokens + 'toks(r=' + r + ')]';
}

async function callApi(base, apiKey, model, messages, extra, signal) {
  // 注意：ASR 模型对 max_completion_tokens 的上限是 4096（超了直接 400），
  // 所以默认值必须留 4096；需要更大输出（如 TTS 长音频）时在 extra 里单独覆盖。
  const body = { model, messages, max_completion_tokens: 4096, ...(extra || {}) };
  const res = await fetch(base.replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + String(apiKey || '') },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 500); } catch { detail = ''; }
    throw new Error('HTTP ' + res.status + ': ' + (detail || res.statusText || 'error'));
  }
  return res.json();
}

function firstChoice(data) { return (data.choices && data.choices[0]) || {}; }
function messageOf(choice) { return choice.message || {}; }
function textOf(v) { return typeof v === 'string' ? v : ''; }

async function resolveMedia(p, capMB) {
  const s = String(p || '');
  if (s.startsWith('data:') || s.startsWith('http://') || s.startsWith('https://')) return s;
  if (!fs.existsSync(s)) throw new Error('File not found: ' + s);
  const st = fs.statSync(s);
  const cap = (capMB || 20) * 1024 * 1024;
  if (st.size > cap) throw new Error('File too large (' + st.size + ' bytes, cap ' + cap + ')');
  const buf = fs.readFileSync(s);
  const dot = s.lastIndexOf('.');
  const ext = dot >= 0 ? s.slice(dot).toLowerCase() : '';
  const mime = B64EXT[ext] || 'application/octet-stream';
  return 'data:' + mime + ';base64,' + buf.toString('base64');
}

function saveAudio(outputDir, dataB64, name, fmt) {
  const dir = String(outputDir || '.');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name + '_' + randomUUID() + '.' + fmt);
  const buf = Buffer.from(dataB64, 'base64');
  fs.writeFileSync(file, buf, { flag: 'wx' });
  return { path: file, bytes: buf.length };
}

// 调用级 output_dir 优先于设置里的默认目录；相对路径以工作区为基准。
function pickOutputDir(cfg, args) {
  const raw = String((args && args.output_dir) || '').trim();
  if (!raw) return cfg.outputDir;
  if (path.isAbsolute(raw)) return raw;
  const root = cfg && cfg.workspaceRoot;
  return root ? path.resolve(root, raw) : path.resolve(raw);
}

// GET {base}/models —— OpenAI 兼容的模型清单接口，按量与 Token Plan 集群都支持。
async function fetchModels(base, cfg, signal) {
  base = String(base).trim().replace(/\/+$/, '');
  if (base !== cfg.baseUrl && (cfg.credentialRef || !CREDENTIALS.has(base))) {
    throw new Error('Select the matching MiMo endpoint in Settings first');
  }
  const apiKey = cfg.apiKey;
  const url = base + '/models';
  const res = await fetch(url, {
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + String(apiKey || '') },
    signal,
  });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 300); } catch { detail = ''; }
    throw new Error('HTTP ' + res.status + ': ' + (detail || res.statusText || 'error'));
  }
  const data = await res.json();
  const rows = Array.isArray(data && data.data) ? data.data : [];
  const ids = [];
  for (const row of rows) {
    const id = typeof row === 'string' ? row : (row && (row.id || row.name)) || '';
    if (id) ids.push(String(id));
  }
  return { ids, raw: data };
}

// ffmpeg 定位：配置(ffmpegPath) > 环境变量 FFMPEG_PATH > PATH > 本机常见副本。
// 逐个实测能否执行，命中后缓存；找不到返回 null（调用方决定降级或报错）。
let ffmpegCache = { key: null, bin: null };
function ffmpegBin(cfg) {
  const configPath = cfg && cfg.ffmpegPath ? String(cfg.ffmpegPath) : '';
  const envPath = process.env.FFMPEG_PATH ? String(process.env.FFMPEG_PATH) : '';
  const key = configPath + '|' + envPath;
  if (ffmpegCache.key === key) return ffmpegCache.bin;
  const cands = [
    configPath,
    envPath,
    'ffmpeg',
    'C:/Users/14904/AppData/Roaming/bilibili/ffmpeg/ffmpeg.exe',
    'C:/Users/14904/AppData/Roaming/com.jijidown.desktop/program/ffmpeg.exe',
  ];
  let found = null;
  for (const c of cands) {
    if (!c) continue;
    try {
      execFileSync(c, ['-version'], { stdio: 'ignore' });
      found = c;
      break;
    } catch { /* try next */ }
  }
  ffmpegCache = { key, bin: found };
  return found;
}

function ffmpegWorks(bin) {
  if (!bin) return false;
  try { execFileSync(bin, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

function probeDurationSec(bin, file) {
  try {
    execFileSync(bin, ['-hide_banner', '-i', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    const txt = String((err && (err.stderr || err.stdout)) || '');
    const m = txt.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (m) return (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
  }
  return null;
}

// 中文优先按句末切，其次按逗号/空格硬切；每段不超过 max 字
function splitForTts(text, max) {
  const ENDS = '。！？!?；;…\n';
  let rest = String(text || '').replace(/\r\n/g, '\n').trim();
  const out = [];
  while (rest.length > max) {
    const floor = Math.floor(max * 0.5);
    let cut = -1;
    for (let i = max - 1; i >= floor; i--) {
      if (ENDS.includes(rest[i])) { cut = i + 1; break; }
    }
    if (cut < 0) {
      for (let i = max - 1; i >= floor; i--) {
        if ('，,、 '.includes(rest[i])) { cut = i + 1; break; }
      }
    }
    if (cut < 0) cut = max;
    const piece = rest.slice(0, cut).trim();
    if (piece) out.push(piece);
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

function writeWav(file, pcm, rate = PCM_RATE, channels = PCM_CHANNELS, bits = PCM_BITS) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE((rate * channels * bits) / 8, 28);
  header.writeUInt16LE((channels * bits) / 8, 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, pcm]), { flag: 'wx' });
}

function retryable(err) {
  const m = /HTTP (\d{3})/.exec(String((err && err.message) || err));
  if (!m) return false;
  const code = Number(m[1]);
  return code === 429 || code === 500 || code === 502 || code === 503 || code === 504;
}

async function withRetry(fn, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (err) {
      last = err;
      if (!retryable(err) || i === tries - 1) throw err;
      await new Promise((r) => setTimeout(r, 1200 * Math.pow(2, i)));
    }
  }
  throw last;
}

async function runPool(items, concurrency, fn) {
  if (!items.length) return [];
  const out = new Array(items.length);
  let next = 0;
  const width = Math.max(1, Math.min(concurrency, items.length));
  const workers = Array.from({ length: width }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

// 单段流式合成，返回 PCM16 (24kHz mono) 裸数据
async function ttsSegmentPcm(cfg, text, A, signal) {
  const audio = { format: 'pcm16', voice: A.voice || 'mimo_default' };
  const messages = [];
  const style = String(A.style || '').trim();
  messages.push({ role: 'user', content: style || 'Read:' });
  messages.push({ role: 'assistant', content: text });
  const res = await fetch(String(cfg.baseUrl).replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + String(cfg.apiKey || '') },
    body: JSON.stringify({
      model: cfg.ttsModel,
      messages,
      audio,
      max_completion_tokens: 8192,
      stream: true,
      thinking: { type: 'disabled' },
    }),
    signal,
  });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 300); } catch { detail = ''; }
    throw new Error('HTTP ' + res.status + ': ' + (detail || res.statusText || 'error'));
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parts = [];
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true }).replace(/\r/g, '');
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of block.split('\n')) {
        const s = line.trim();
        if (!s.startsWith('data:')) continue;
        const payload = s.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let parsed;
        try { parsed = JSON.parse(payload); } catch { continue; }
        const ch = parsed.choices && parsed.choices[0];
        const d = ch && ch.delta;
        const a = d && d.audio;
        const data = a && (typeof a === 'string' ? a : a.data);
        if (data) parts.push(Buffer.from(data, 'base64'));
      }
    }
  }
  return Buffer.concat(parts);
}

async function ttsLong(cfg, A, signal) {
  const text = String(A.text || '');
  const chunks = splitForTts(text, TTS_CHUNK_CHARS);
  const concurrency = Math.max(1, Math.min(8, Number(A.concurrency) || TTS_CHUNK_CONCURRENCY));
  const pcms = await runPool(chunks, concurrency, (chunk) => withRetry(() => ttsSegmentPcm(cfg, chunk, A, signal)));
  const empty = pcms.findIndex((b) => !b || !b.length);
  if (empty >= 0) throw new Error('第 ' + (empty + 1) + ' 段未返回音频（共 ' + chunks.length + ' 段）');
  const pcm = Buffer.concat(pcms);
  const dir = pickOutputDir(cfg, A);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, 'tts_' + (A.voice || 'mimo_default') + '_long_' + randomUUID());
  const wavFile = base + '.wav';
  writeWav(wavFile, pcm);
  const wantFmt = (A.format || 'mp3').toLowerCase();
  let file = wavFile;
  let note = '';
  if (wantFmt === 'mp3') {
    const bin = ffmpegBin(cfg);
    if (ffmpegWorks(bin)) {
      const mp3File = base + '.mp3';
      execFileSync(bin, ['-hide_banner', '-loglevel', 'error', '-y', '-i', wavFile, '-b:a', '128k', mp3File], { stdio: 'ignore' });
      fs.rmSync(wavFile, { force: true });
      file = mp3File;
    } else {
      note = '（未找到 ffmpeg，已输出 wav；在 mimo-config.json 设 ffmpegPath 或安装 ffmpeg 可直出 mp3）';
    }
  }
  const seconds = pcm.length / ((PCM_RATE * PCM_CHANNELS * PCM_BITS) / 8);
  const lines = [
    'TTS long success (voice=' + (A.voice || 'mimo_default') + ', segments=' + chunks.length + ', concurrency=' + concurrency + ')',
    'Wrote: ' + file + ' (' + fs.statSync(file).size + ' bytes, ' + seconds.toFixed(1) + 's ≈ ' + (seconds / 60).toFixed(1) + ' min)' + note,
    'Segments: ' + pcms.map((b, i) => (i + 1) + ':' + (b.length / ((PCM_RATE * PCM_CHANNELS * PCM_BITS) / 8)).toFixed(1) + 's/' + chunks[i].length + '字').join(' '),
  ];
  return { ok: true, text: lines.join('\n') };
}

// 单段 ASR（带 asr_options.language；网关仍会注入自己的转写指令）
async function asrOnce(cfg, b64DataUrl, language, signal) {
  const extra = { thinking: { type: 'disabled' } };
  if (language && language !== 'auto') extra.asr_options = { language };
  const data = await callApi(cfg.baseUrl, cfg.apiKey, cfg.asrModel, [{ role: 'user', content: [
    { type: 'input_audio', input_audio: { data: b64DataUrl } },
  ] }], extra, signal);
  return textOf(messageOf(firstChoice(data)).content);
}

async function asrLong(cfg, A, signal) {
  const bin = ffmpegBin(cfg);
  if (!ffmpegWorks(bin)) {
    throw new Error('长音频转写需要 ffmpeg 切块：请安装 ffmpeg，或在 ~/.dsh/mimo-config.json 设置 "ffmpegPath"');
  }
  const src = String(A.audio);
  const dur = probeDurationSec(bin, src);
  if (!dur) throw new Error('无法解析音频时长: ' + src);
  const segs = [];
  for (let start = 0; start < dur; start += ASR_CHUNK_SECONDS) {
    segs.push({ start, len: Math.min(ASR_CHUNK_SECONDS, dur - start) });
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mimo-asr-'));
  try {
    const files = segs.map((seg, i) => {
      const f = path.join(tmp, 'part_' + String(i).padStart(3, '0') + '.mp3');
      execFileSync(bin, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-ss', String(seg.start), '-t', String(seg.len),
        '-i', src, '-ar', '16000', '-ac', '1', '-b:a', '48k', f,
      ], { stdio: 'ignore' });
      return f;
    });
    const concurrency = Math.max(1, Math.min(8, Number(A.concurrency) || ASR_CHUNK_CONCURRENCY));
    const texts = await runPool(files, concurrency, (f) => withRetry(async () => {
      const b64 = fs.readFileSync(f).toString('base64');
      return asrOnce(cfg, 'data:audio/mpeg;base64,' + b64, A.language, signal);
    }));
    const joined = texts.map((t) => String(t || '').trim()).filter(Boolean).join('\n');
    const langNote = A.language && String(A.language) !== 'auto' ? '' : '';
    return {
      ok: true,
      text: joined + langNote +
        '\n\n[长音频转写: ' + dur.toFixed(0) + 's / ' + segs.length + ' 段 × ' + ASR_CHUNK_SECONDS + 's，ffmpeg=' + bin + ']',
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function failLine(prefix, message) {
  return { ok: false, text: prefix + (message ? ': ' + String(message).slice(0, 600) : '') };
}

function statsOf(data) { return usageLine(data.usage); }

// 视觉/音频/视频理解：thinking=true 时部分模型会"只思考不输出"（正文为空），
// 空正文自动用 thinking=disabled 重试一次，并在结果里注明。
async function callVision(cfg, model, content, wantThinking, signal) {
  const extra = wantThinking === false ? { thinking: { type: 'disabled' } } : {};
  let data = await callApi(cfg.baseUrl, cfg.apiKey, model, [{ role: 'user', content }], extra, signal);
  let txt = textOf(messageOf(firstChoice(data)).content);
  if (!txt.trim() && wantThinking !== false) {
    data = await callApi(cfg.baseUrl, cfg.apiKey, model, [{ role: 'user', content }], { thinking: { type: 'disabled' } }, signal);
    const retried = textOf(messageOf(firstChoice(data)).content);
    if (retried.trim()) {
      txt = retried + '\n[注: thinking 模式返回空正文，已自动改用 thinking=disabled 重试]';
    }
  }
  return { data, txt };
}

async function runMimo(cfg, toolName, args, signal) {
  const A = { ...args };
  // node:fs and ffmpeg run on the host, not in the agent's file sandbox.
  const localFiles = cfg.mode === 'danger-full-access';
  const field = { understand_image: 'image', understand_audio: 'audio', transcribe_audio: 'audio',
    understand_video: 'video', clone_voice: 'voice_sample' }[toolName];
  if (field && A[field] && !/^(data:|https?:\/\/)/i.test(A[field])) {
    if (!localFiles) return failLine('MiMo: local media requires full file access');
    A[field] = path.resolve(cfg.workspaceRoot || process.cwd(), A[field]);
  }
  if (['synthesize_speech', 'design_voice', 'clone_voice'].includes(toolName)) {
    if (!localFiles) return failLine('MiMo: writing audio requires full file access');
    if (A.format && !['mp3', 'wav'].includes(A.format)) return failLine('MiMo: invalid format');
    if (A.voice && /[\\/:]/.test(A.voice)) return failLine('MiMo: invalid voice');
  }
  const M = {
    search: cfg.searchModel,
    vision: cfg.visionModel,
    tts: cfg.ttsModel,
    design: cfg.voiceDesignModel,
    clone: cfg.voiceCloneModel,
    asr: cfg.asrModel,
  };
  try {
    if (toolName === 'list_models') {
      const base = String(A.base_url || cfg.baseUrl || DEFAULT_BASE);
      const r = await fetchModels(base, cfg, signal);
      const lines = ['MiMo 模型列表 @ ' + base, '共 ' + r.ids.length + ' 个:']
        .concat(r.ids.map((id) => '  - ' + id));
      lines.push('DSH Voice Input: ' + cfg.voiceInput);
      if (A.show_presets !== false) {
        lines.push('', '预置请求地址（按量与 Token Plan 各自独立，Key 前缀必须匹配）:');
        for (const p of BASE_URL_PRESETS) lines.push('  - ' + p.label + ' → ' + p.baseUrl);
      }
      return { ok: true, text: lines.join('\n') };
    }
    if (toolName === 'web_search') {
      const ul = { type: 'approximate', country: A.country || 'China' };
      if (A.region) ul.region = A.region;
      if (A.city) ul.city = A.city;
      const extra = {
        temperature: 0.7,
        tools: [{ type: 'web_search', max_keyword: 10, force_search: true, limit: Math.max(1, Math.min(50, Number(A.max_results) || 20)), user_location: ul }],
        tool_choice: 'auto',
      };
      if (A.thinking === false) extra.thinking = { type: 'disabled' };
      const data = await callApi(cfg.baseUrl, cfg.apiKey, M.search, [
        { role: 'system', content: 'You are MiMo. Answer based on search results.' },
        { role: 'user', content: String(A.query || '') },
      ], extra, signal);
      const choice = firstChoice(data);
      let out = textOf(messageOf(choice).content);
      const ann = messageOf(choice).annotations || [];
      const cites = [];
      for (const c of ann) if (c && c.type === 'url_citation') cites.push({ url: c.url || '', title: c.title || '' });
      if (cites.length) {
        out += '\n\n--- References ---';
        cites.forEach((c, i) => { out += '\n[' + (i + 1) + '] ' + (c.title || '?') + ' - ' + (c.url || ''); });
      }
      const w = (data.usage && data.usage.web_search_usage) || {};
      if (w.tool_usage || w.page_usage) out += '\n[Search: ' + (w.tool_usage || '?') + ' kw, ' + (w.page_usage || '?') + ' pg]';
      return { ok: true, text: out + statsOf(data) };
    }
    if (toolName === 'understand_image') {
      const url = await resolveMedia(A.image, 20);
      const r = await callVision(cfg, M.vision, [
        { type: 'image_url', image_url: { url } },
        { type: 'text', text: String(A.question || 'Describe this image') },
      ], A.thinking, signal);
      return { ok: true, text: r.txt + statsOf(r.data) };
    }
    if (toolName === 'understand_audio') {
      const url = await resolveMedia(A.audio, 20);
      const r = await callVision(cfg, M.vision, [
        { type: 'input_audio', input_audio: { data: url } },
        { type: 'text', text: String(A.question || 'Transcribe this audio') },
      ], A.thinking, signal);
      return { ok: true, text: r.txt + statsOf(r.data) };
    }
    if (toolName === 'transcribe_audio') {
      if (A.audio) {
        const raw = String(A.audio);
        if (!(raw.startsWith('data:') || raw.startsWith('http://') || raw.startsWith('https://'))) {
          const dot = raw.lastIndexOf('.');
          const ext = dot >= 0 ? raw.slice(dot).toLowerCase() : '';
          if (ext !== '.wav' && ext !== '.mp3') throw new Error('transcribe_audio only supports wav/mp3 files');
        }
      }
      const src = String(A.audio || '');
      const isLocal = !!src && !/^(data:|https?:\/\/)/i.test(src) && fs.existsSync(src);
      const bin = ffmpegBin(cfg);
      const hasFf = ffmpegWorks(bin);
      if (isLocal && A.chunked !== false) {
        const sizeMB = fs.statSync(src).size / 1048576;
        const dur = hasFf ? probeDurationSec(bin, src) : null;
        if (dur && dur > ASR_CHUNK_SECONDS + 12) return await asrLong(cfg, A, signal);
        if (!dur && sizeMB > 9.5) {
          throw new Error('音频 ' + sizeMB.toFixed(1) + 'MB，超过单请求 10MB(Base64) 上限，且本机未找到 ffmpeg 无法切块：请安装 ffmpeg 或在 ~/.dsh/mimo-config.json 设置 "ffmpegPath"');
        }
      }
      const url = await resolveMedia(A.audio, 10);
      // 网关自身会注入转写指令：请求里只允许 input_audio，带任何 text part 都 400。
      const langNote = A.language && String(A.language) !== 'auto'
        ? '\n[提示: 单请求已在 asr_options.language 里声明 ' + String(A.language) + '；超长音频可让它自动切块]'
        : '';
      return { ok: true, text: (await asrOnce(cfg, url, A.language, signal)) + langNote };
    }
    if (toolName === 'understand_video') {
      const url = await resolveMedia(A.video, 50);
      const vp = { type: 'video_url', video_url: { url } };
      const fps = Number(A.fps);
      if (fps && fps !== 2) vp.fps = Math.max(0.1, Math.min(10, fps));
      if (A.resolution === 'max') vp.video_url.media_resolution = 'max';
      const r = await callVision(cfg, M.vision, [
        vp,
        { type: 'text', text: String(A.question || 'Describe this video') },
      ], A.thinking, signal);
      return { ok: true, text: r.txt + statsOf(r.data) };
    }
    if (toolName === 'synthesize_speech') {
      const chars = String(A.text || '').length;
      const wantLong = A.long_mode === true || (A.long_mode !== false && chars > TTS_CHUNK_CHARS);
      if (wantLong) return await ttsLong(cfg, A, signal);
      // 数值型 speed/pitch 官方 audio 对象不支持（实测无效），改用 user 风格指令。
      const ac = { format: A.format || 'mp3', voice: A.voice || 'mimo_default' };
      const style = String(A.style || '').trim();
      const data = await callApi(cfg.baseUrl, cfg.apiKey, M.tts, [
        { role: 'user', content: style || 'Read:' },
        { role: 'assistant', content: String(A.text || '') },
      ], { audio: ac, thinking: { type: 'disabled' }, max_completion_tokens: 8192 }, signal);
      const choice = firstChoice(data);
      const ao = messageOf(choice).audio || {};
      const ad = textOf(ao.data);
      if (!ad) {
        const mc = textOf(messageOf(choice).content);
        return { ok: false, text: 'TTS failed: no audio' + (mc ? '\n' + mc.slice(0, 200) : '') };
      }
      const saved = saveAudio(pickOutputDir(cfg, A), ad, 'tts_' + (A.voice || 'mimo_default'), A.format || 'mp3');
      return { ok: true, text: 'TTS success (id=' + (ao.id || '') + ', voice=' + (A.voice || 'mimo_default') + ')' + '\nWrote: ' + saved.path + ' (' + saved.bytes + ' bytes)' + statsOf(data) };
    }
    if (toolName === 'design_voice') {
      // 官方：audio.optimize_text_preview=true 时由模型自行优化朗读稿，assistant 可省；
      // speed/pitch 官方 audio 对象不支持（实测无效），风格统一走 user 文本描述。
      const ac = { format: A.format || 'mp3' };
      const wantPreview = A.optimize_text_preview === true;
      if (wantPreview) ac.optimize_text_preview = true;
      const style = String(A.style || '').trim();
      const bodyText = String(A.text || '').trim();
      if (!bodyText && !wantPreview) throw new Error('design_voice: text 为空时必须设置 optimize_text_preview=true 让模型生成朗读稿');
      // 设计模型的 user 消息是必填的声音描述（1~4 句），system 角色会被直接拒绝。
      const instr = style || '用自然、清晰、贴合这段文字的语气来朗读。';
      const msgs = [{ role: 'user', content: instr }];
      if (bodyText) msgs.push({ role: 'assistant', content: bodyText });
      const data = await callApi(cfg.baseUrl, cfg.apiKey, M.design, msgs, { audio: ac, thinking: { type: 'disabled' } }, signal);
      const choice = firstChoice(data);
      const ao = messageOf(choice).audio || {};
      const ad = textOf(ao.data);
      if (!ad) {
        const mc = textOf(messageOf(choice).content);
        return { ok: false, text: 'Voice design failed: no audio' + (mc ? '\n' + mc.slice(0, 200) : '') };
      }
      const msg = messageOf(choice);
      let ft = textOf(msg.final_text_preview);
      if (!ft && msg.model_extra && msg.model_extra.final_text_preview) ft = String(msg.model_extra.final_text_preview);
      const saved = saveAudio(pickOutputDir(cfg, A), ad, 'voice_design', A.format || 'mp3');
      const lines = ['Voice design success (id=' + (ao.id || '') + ')', 'Wrote: ' + saved.path + ' (' + saved.bytes + ' bytes)'];
      if (ft) lines.push('Optimized text:\n' + ft);
      else if (A.optimize_text_preview) lines.push('（模型未返回优化文本预览）');
      return { ok: true, text: lines.join('\n') + statsOf(data) };
    }
    if (toolName === 'clone_voice') {
      const voiceUrl = await resolveMedia(A.voice_sample, 10);
      const ac = { format: A.format || 'mp3', voice: voiceUrl };
      const data = await callApi(cfg.baseUrl, cfg.apiKey, M.clone, [
        { role: 'user', content: String(A.style || '') },
        { role: 'assistant', content: String(A.text || '') },
      ], { audio: ac, thinking: { type: 'disabled' } }, signal);
      const choice = firstChoice(data);
      const ao = messageOf(choice).audio || {};
      const ad = textOf(ao.data);
      if (!ad) {
        const mc = textOf(messageOf(choice).content);
        return { ok: false, text: 'Voice clone failed: no audio' + (mc ? '\n' + mc.slice(0, 200) : '') };
      }
      const saved = saveAudio(pickOutputDir(cfg, A), ad, 'voice_clone', A.format || 'mp3');
      return { ok: true, text: 'Voice clone success (id=' + (ao.id || '') + ')' + '\nWrote: ' + saved.path + ' (' + saved.bytes + ' bytes)' + statsOf(data) };
    }
    return failLine('MiMo: unknown tool', toolName);
  } catch (err) {
    return failLine('MiMo failed', err && err.message);
  }
}

// ---------------------------------------------------------------------------
// HTTP route helpers (browser half talks same-origin)
// ---------------------------------------------------------------------------

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('invalid JSON body')); }
    });
    req.on('error', (err) => { if (!done) { done = true; reject(err); } });
  });
}

// ---------------------------------------------------------------------------
// Tool definitions (raw JSON schema — the form ToolRuntime.register expects)
// ---------------------------------------------------------------------------

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
  required: ['ok', 'text'],
};

function toolDef(getConfig, name, description, parameters, toolName) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: OUTPUT_SCHEMA,
      render(args, value) {
        const text = (value && typeof value === 'object' && typeof value.text === 'string') ? value.text : String(value);
        return [{ type: 'text', text }];
      },
    },
    timeoutMs: (toolName === 'synthesize_speech' || toolName === 'transcribe_audio') ? 600000 : 180000,
    async execute(args, exec) {
      try {
        const cfg = await getConfig(exec);
        if (!cfg.apiKey) {
          return { ok: false, text: 'MiMo API Key 未配置：打开 设置 → MiMo 填写并保存（或设置环境变量 XIAOMI_API_KEY）。' };
        }
        return await runMimo(cfg, toolName, args, exec && exec.signal);
      } catch (err) {
        return { ok: false, text: 'MiMo: ' + String((err && err.message) || err) };
      }
    },
  };
}

function buildTools(getConfig) {
  const make = (name, description, parameters, toolName) => toolDef(getConfig, name, description, parameters, toolName);
  return [
    make('mimo_web_search', '使用小米 MiMo 模型进行联网搜索并返回带引用来源的答案。参数：query 查询内容，max_results 最大结果数(1-50，默认20；实测服务端下限约 20 页，再小也不省 token)，country/region/city 地域定位(默认China)，thinking 是否启用思考(默认true)。', {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索查询内容' },
        max_results: { type: 'number', description: '最大结果数 1-50，默认 20（服务端实际下限约 20 页）' },
        country: { type: 'string', description: '定位国家，默认 China' },
        region: { type: 'string', description: '可选：省份/地区' },
        city: { type: 'string', description: '可选：城市' },
        thinking: { type: 'boolean', description: '是否启用思考模式，默认 true' },
      },
      required: ['query'],
    }, 'web_search'),
    make('mimo_understand_image', '使用小米 MiMo 视觉模型理解图片。参数：image 本地文件路径或 http(s) URL 或 data URL，question 提问(默认 Describe this image)，thinking 是否启用思考(默认 true；若返回空正文会自动用 thinking=disabled 重试)。', {
      type: 'object',
      properties: {
        image: { type: 'string', description: '图片路径(http/https URL、data URL 或本地绝对/相对路径)' },
        question: { type: 'string', description: '对图的提问，默认 Describe this image' },
        thinking: { type: 'boolean', description: '是否启用思考模式，默认 true' },
      },
      required: ['image'],
    }, 'understand_image'),
    make('mimo_understand_audio', '使用小米 MiMo 通用多模态模型理解音频内容并回答问题（这是什么声音/背景音乐风格/几个人说话等）。参数：audio 本地文件路径或 http(s) URL 或 data URL，question 提问(默认 Transcribe this audio)，thinking 默认 true（空正文会自动改用 thinking=disabled 重试；转写长音频优先用 mimo_transcribe_audio）。', {
      type: 'object',
      properties: {
        audio: { type: 'string', description: '音频路径(http/https URL、data URL 或本地绝对/相对路径)' },
        question: { type: 'string', description: '对音频的提问，默认 Transcribe this audio' },
        thinking: { type: 'boolean', description: '是否启用思考模式，默认 true' },
      },
      required: ['audio'],
    }, 'understand_audio'),
    make('mimo_transcribe_audio', '使用小米 MiMo 专用 ASR 模型(mimo-v2.5-asr)把语音转成文字（会议转写、歌词识别、方言转写、嘈杂环境）。仅支持 wav/mp3 文件(Base64 ≤10MB)。本地音频超过 4 分钟时自动用 ffmpeg 切块并发转写再合并（单请求超过约 8~10 分钟会复读并撞 2K 输出上限）。参数：audio 音频路径或 URL，language auto/zh/en（按官方 asr_options.language 下发），chunked 是否自动切块(默认 true)，concurrency 并发数(默认3)。', {
      type: 'object',
      properties: {
        audio: { type: 'string', description: '音频路径(wav/mp3，≤10MB；本地绝对/相对路径、http(s) URL 或 data URL)' },
        language: { type: 'string', enum: ['auto', 'zh', 'en'], description: '语言：auto/zh/en，默认 auto（按官方 asr_options.language 下发）' },
        chunked: { type: 'boolean', description: '本地音频超过 4 分钟时自动用 ffmpeg 切块并发转写再合并，默认 true；false 强制单请求' },
        concurrency: { type: 'number', description: '切块转写并发数，默认 3（ASR TPM 仅 10K/分钟）' },
      },
      required: ['audio'],
    }, 'transcribe_audio'),
    make('mimo_understand_video', '使用小米 MiMo 模型理解视频。参数：video 本地文件路径或 http(s) URL，question 提问(默认 Describe this video)，fps 采样帧率(0.1-10，默认2)，resolution 分辨率(default|max)，thinking 默认 true（空正文会自动改用 thinking=disabled 重试）。', {
      type: 'object',
      properties: {
        video: { type: 'string', description: '视频路径(http/https URL 或本地绝对/相对路径)' },
        question: { type: 'string', description: '对视频的提问，默认 Describe this video' },
        fps: { type: 'number', description: '采样帧率 0.1-10，默认 2' },
        resolution: { type: 'string', enum: ['default', 'max'], description: '分辨率，默认 default' },
        thinking: { type: 'boolean', description: '是否启用思考模式，默认 true' },
      },
      required: ['video'],
    }, 'understand_video'),
    make('mimo_tts', '使用小米 MiMo 语音合成(TTS)朗读文本并返回音频路径。文本超过约 1200 字时自动分段（并发合成）并拼成单个音频文件，适合整章朗读/长旁白；单请求实测约 9~10 分钟后会被服务端静默截断，所以长文本必须走分段。参数：text 文本，voice 预设声线(冰糖|茉莉|苏打|白桦|mimo_default|Mia|Chloe|Milo|Dean)，style 风格/语速指令（自然语言，API 不支持 speed/pitch 数值参数），format mp3|wav，long_mode 是否自动分段拼接(默认按长度自动)，concurrency 分段并发数(默认4)，output_dir 输出目录。', {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要朗读的文本' },
        voice: { type: 'string', description: '预设声线：冰糖(甜美女声)/茉莉(清新女声)/苏打(活力男声)/白桦(沉稳男声)/mimo_default(通用)/Mia/Chloe(英文女声)/Milo/Dean(英文男声)' },
        style: { type: 'string', description: '可选：风格/语速指令，走 user 消息（如“语速偏快，语气兴奋”）；speed/pitch 数值参数官方不支持' },
        format: { type: 'string', enum: ['mp3', 'wav'], description: '输出格式，默认 mp3；长模式无 ffmpeg 时自动回落 wav' },
        long_mode: { type: 'boolean', description: 'true 强制分段拼接；false 强制单请求；省略=按长度自动（>1200 字走分段）' },
        concurrency: { type: 'number', description: '分段并发数，默认 4（RPM 上限 100）' },
        output_dir: { type: 'string', description: '输出目录，绝对或相对路径（相对路径以工作区为基准）；省略则用设置里的默认输出目录' },
      },
      required: ['text'],
    }, 'synthesize_speech'),
    make('mimo_design_voice', '小米 MiMo 台词设计+语音合成：为文本设计合适的朗读风格(可先优化文本)并合成音频，返回文件路径。参数：text 文本，style 可选风格指令，optimize_text_preview 是否返回优化后的文本，speed/pitch/format/output_dir 同上。', {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要朗读的文本；留空时必须 optimize_text_preview=true（由模型生成朗读稿）' },
        style: { type: 'string', description: '声音/风格描述（官方要求 1~4 句，例如“二十多岁的年轻女性，声音低沉沙哑，语速很慢”）' },
        optimize_text_preview: { type: 'boolean', description: '开启官方 audio.optimize_text_preview：由模型优化朗读稿并返回预览', },
        format: { type: 'string', enum: ['mp3', 'wav'], description: '输出格式，默认 mp3' },
        output_dir: { type: 'string', description: '输出目录，绝对或相对路径（相对路径以工作区为基准）；省略则用设置里的默认输出目录' },
      },
      required: ['text'],
    }, 'design_voice'),
    make('mimo_clone_voice', '使用一个音频样本克隆声线并合成指定文本的语音，保存为音频文件并返回路径。参数：voice_sample 样音文件路径/URL/data URL(≤10MB)，text 要合成的文本，style 可选风格指令，speed/pitch/format/output_dir 同上。', {
      type: 'object',
      properties: {
        voice_sample: { type: 'string', description: '声音样本音频路径(http/https URL、data URL 或本地绝对/相对路径，≤10MB，仅 mp3/wav)' },
        text: { type: 'string', description: '要合成的文本' },
        style: { type: 'string', description: '可选风格指令（走 user 消息；无语速/音调数值参数）' },
        format: { type: 'string', enum: ['mp3', 'wav'], description: '输出格式，默认 mp3' },
        output_dir: { type: 'string', description: '输出目录，绝对或相对路径（相对路径以工作区为基准）；省略则用设置里的默认输出目录' },
      },
      required: ['voice_sample', 'text'],
    }, 'clone_voice'),
    make('mimo_list_models', '列出当前 MiMo 接入地址下账号可用的模型，并给出「按量付费」与「Token Plan 订阅」两种接入方式的预置请求地址。参数：base_url 可选（临时查询另一个接入地址，例如 Token Plan 集群），show_presets 是否附带预置地址(默认 true)。', {
      type: 'object',
      properties: {
        base_url: { type: 'string', description: '可选：临时查询的接入地址，默认用设置里的 Base URL' },
        show_presets: { type: 'boolean', description: '是否附带按量/Token Plan 预置地址，默认 true' },
      },
    }, 'list_models'),
  ];
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

// DSH Host plugin 的标准导出形态：具名 `inject` + `apply(ctx)`，
// `apply` 返回清理函数（释放所有注册的资源）。
export const inject = ['tools', 'sandboxPolicy', 'webServer', 'systemPrompt'];

export async function apply(ctx) {
  const disposers = [];

  const sandboxPolicy = ctx.sandboxPolicy;
  const webServer = ctx.webServer;
  const systemPrompt = ctx.systemPrompt;
  const workspaceRoot = sandboxPolicy ? sandboxPolicy.workspaceRoot : undefined;

  const getConfig = () => configOf(ctx, loadRawConfig());
  const toolConfig = async exec => {
    const cfg = await getConfig();
    const policy = sandboxPolicy?.resolve?.({ session: exec?.agent?.session, parent: exec?.parent?.token });
    const root = policy?.workspaceRoot || workspaceRoot || process.cwd();
    cfg.workspaceRoot = root;
    cfg.mode = policy?.mode ?? (exec?.agent ? 'read-only' : 'danger-full-access');
    cfg.voiceInput = voice?.phase() ?? 'inactive';
    cfg.outputDir = cfg.outputDir ? path.resolve(root, cfg.outputDir) : defaultOutputDir(root);
    return cfg;
  };

  // Voice Input is optional. Its SDK and services are not needed by tool-only profiles.
  let voice;
  ctx.inject?.(['speechToText'], async scope => {
    scope.effect(() => () => { voice = undefined; });
    try {
      const { mountVoiceInput } = await import('./voice-input.js');
      voice = mountVoiceInput(scope, getConfig);
    } catch (err) {
      voice = { phase: () => 'failed', refresh() {} };
      console.warn('MiMo Voice Input unavailable:', err.code || err.name);
    }
  });
  const status = async () => ({
    ...publicView(await getConfig(), defaultOutputDir(workspaceRoot)),
    voiceInput: voice?.phase() ?? 'inactive',
  });

  // 1. Register the 9 tools.
  for (const def of buildTools(toolConfig)) {
    disposers.push(ctx.tools.register(def));
  }

  // 2. Usage rules prompt section.
  if (systemPrompt !== undefined) {
    disposers.push(systemPrompt.section({ name: 'mimo-tools-usage', order: 500, text: USAGE_RULES }));
  }

  // 3. Same-origin config routes for the browser half.
  if (webServer !== undefined) {
    disposers.push(webServer.register({
      kind: 'exact',
      path: '/mimo-config/status',
      async handler(req, res) {
        try {
          sendJson(res, 200, await status());
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      },
    }));
    disposers.push(webServer.register({
      kind: 'exact',
      path: '/mimo-config/save',
      async handler(req, res) {
        try {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'POST only' });
            return;
          }
          if (req.headers?.['sec-fetch-site'] === 'cross-site' || !/^application\/json(?:;|$)/i.test(req.headers?.['content-type'] || '')) {
            sendJson(res, 403, { ok: false, error: 'Same-origin JSON required' });
            return;
          }
          const a = await readJsonBody(req, 1024 * 1024);
          const cfg = loadRawConfig();
          const next = { ...cfg };
          if (typeof a.apiKey === 'string' && a.apiKey.trim()) next.apiKey = a.apiKey.trim();
          if (typeof a.baseUrl === 'string' && a.baseUrl.trim()) next.baseUrl = a.baseUrl.trim();
          if (typeof a.searchModel === 'string' && a.searchModel.trim()) next.searchModel = a.searchModel.trim();
          if (typeof a.visionModel === 'string' && a.visionModel.trim()) next.visionModel = a.visionModel.trim();
          if (typeof a.ttsModel === 'string' && a.ttsModel.trim()) next.ttsModel = a.ttsModel.trim();
          if (typeof a.voiceDesignModel === 'string' && a.voiceDesignModel.trim()) next.voiceDesignModel = a.voiceDesignModel.trim();
          if (typeof a.voiceCloneModel === 'string' && a.voiceCloneModel.trim()) next.voiceCloneModel = a.voiceCloneModel.trim();
          if (typeof a.asrModel === 'string' && a.asrModel.trim()) next.asrModel = a.asrModel.trim();
          if (typeof a.outputDir === 'string') next.outputDir = a.outputDir.trim();
          saveRawConfig(next);
          voice?.refresh();
          sendJson(res, 200, await status());
        } catch (err) {
          sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      },
    }));

    // 浏览器半边：按当前（或指定）接入地址拉模型清单。
    disposers.push(webServer.register({
      kind: 'exact',
      path: '/mimo-config/models',
      async handler(req, res) {
        try {
          const cfg = await getConfig();
          if (!cfg.apiKey) { sendJson(res, 200, { ok: false, error: '未配置 API Key' }); return; }
          let base = String(cfg.baseUrl || DEFAULT_BASE);
          const q = req && req.url && req.url.indexOf('?') >= 0
            ? new URL(req.url, 'http://localhost').searchParams.get('base_url')
            : null;
          if (q && q.trim()) base = q.trim();
          const r = await fetchModels(base, cfg);
          sendJson(res, 200, { ok: true, baseUrl: base, count: r.ids.length, models: r.ids, presets: BASE_URL_PRESETS });
        } catch (err) {
          sendJson(res, 200, { ok: false, error: String((err && err.message) || err) });
        }
      },
    }));
  }

  return () => {
    for (const d of disposers) { try { d(); } catch { /* ignore */ } }
  };
}
