// 無料の LLM API（Groq / Gemini / NVIDIA）に簡単な仕事を任せる MCP サーバー。
// Claude Code から呼び、長いページや画像は無料のモデルに読ませて、短い結果だけを返す。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readFile, appendFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname } from 'node:path';
import { createHash } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
if (existsSync(join(here, '.env'))) process.loadEnvFile(join(here, '.env'));

// どれも OpenAI 互換の窓口で呼べる
const PROVIDERS = {
  groq: {
    url: 'https://api.groq.com/openai/v1/chat/completions',
    key: process.env.GROQ_API_KEY,
    text: 'openai/gpt-oss-120b',
    // 無料枠は1分あたりの量が小さいので、長い文章は渡さない
    maxChars: 20000,
  },
  gemini: {
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    key: process.env.GEMINI_API_KEY,
    // 3.8 は混み合って 503 になることが多い（2026-12-01）ので、軽いモデルを先に
    text: ['gemini-3.1-flash-lite', 'gemini-3.8-flash'],
    vision: ['gemini-3.1-flash-lite', 'gemini-3.8-flash'],
    maxChars: 400000,
  },
  nvidia: {
    url: 'https://integrate.api.nvidia.com/v1/chat/completions',
    key: process.env.NVIDIA_API_KEY,
    // 速くて文章も画像も読める（kimi・mistral は無料の窓口では遅く、1分以上かかることがある）
    text: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    vision: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    maxChars: 150000,
  },
};
const ORDER = {
  short: ['groq', 'gemini', 'nvidia'], // 短い仕事は速い Groq から
  long: ['gemini', 'nvidia', 'groq'], // 長い文章は文脈の長い Gemini から
  vision: ['gemini', 'nvidia'],
};

// 1回ごとの記録（usage.jsonl）。デスクトップの小窓（llm-usage-watch）が読む。
// t：時刻、tool：どの道具か、provider・model、ok：成功したか、ms：かかった時間、err：失敗の理由（短く）
const log = (o) => appendFile(join(here, 'usage.jsonl'), JSON.stringify({ t: new Date().toISOString(), ...o }) + '\n').catch(() => {});

// 1つのモデルを待つ長さ。止まったまま2分待つより、早めに次のモデルへ回す
const ATTEMPT_MS = Number(process.env.CHEAP_LLM_ATTEMPT_MS || 40000);
// 最近失敗したモデルは、しばらく後回しにする（503 が続くことがあるため）
const COOL_MS = 3 * 60 * 1000;
const recentFail = new Map(); // "provider/model" → 失敗した時刻

async function chat(name, model, messages, maxTokens) {
  const p = PROVIDERS[name];
  if (!p.key) throw new Error(`${name} のキーがありません`);
  const res = await fetch(p.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${p.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0.2 }),
    signal: AbortSignal.timeout(ATTEMPT_MS),
  });
  // 残りの回数を教えてくれる API（Groq など）は、その数字も記録する（デスクトップの小窓で見せる）
  const h = (k) => res.headers.get(k);
  const limits = h('x-ratelimit-limit-requests')
    ? {
        limit_requests: Number(h('x-ratelimit-limit-requests')),
        remaining_requests: Number(h('x-ratelimit-remaining-requests')),
        reset_requests: h('x-ratelimit-reset-requests'),
        limit_tokens: Number(h('x-ratelimit-limit-tokens')),
        remaining_tokens: Number(h('x-ratelimit-remaining-tokens')),
      }
    : undefined;
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    const e = new Error(`${name} ${res.status}: ${body}`);
    e.status = res.status;
    e.limits = limits;
    throw e;
  }
  const d = await res.json();
  const msg = d.choices?.[0]?.message?.content;
  if (!msg) throw new Error(`${name}: 空の返事`);
  return { text: msg.replace(/<think>[\s\S]*?<\/think>/g, '').trim(), usage: d.usage, limits };
}

// 決めた順に試し、だめなら次へ。最近失敗したモデルは後ろに回す
async function run(order, build, { provider, model, maxTokens = 1500, kind = 'text', tool = '' } = {}) {
  const names = provider && provider !== 'auto' ? [provider] : order;
  let tries = [];
  for (const name of names) {
    const p = PROVIDERS[name];
    if (!p.key) continue;
    // モデルは1つでも、控えを並べた配列でもよい
    for (const m of [model ?? p[kind]].flat().filter(Boolean)) tries.push([name, m]);
  }
  const cooling = ([n, m]) => Date.now() - (recentFail.get(`${n}/${m}`) ?? 0) < COOL_MS;
  tries = [...tries.filter((x) => !cooling(x)), ...tries.filter(cooling)];
  const errors = [];
  for (const [name, m] of tries) {
    const t0 = Date.now();
    try {
      const out = await chat(name, m, build(PROVIDERS[name]), maxTokens);
      log({ tool, provider: name, model: m, ok: true, ms: Date.now() - t0, usage: out.usage, limits: out.limits });
      recentFail.delete(`${name}/${m}`);
      const skipped = errors.length ? `（先に試して失敗：${errors.map((x) => x.replace(/\s+/g, ' ').slice(0, 50)).join(' / ')}）` : '';
      return `${out.text}\n\n[via ${name} / ${m}、${((Date.now() - t0) / 1000).toFixed(1)}秒]${skipped}`;
    } catch (e) {
      const why = e.name === 'TimeoutError' ? `時間切れ（${ATTEMPT_MS / 1000}秒）` : String(e.message ?? e);
      log({ tool, provider: name, model: m, ok: false, ms: Date.now() - t0, status: e.status, err: why.replace(/\s+/g, ' ').slice(0, 120), limits: e.limits });
      recentFail.set(`${name}/${m}`, Date.now());
      errors.push(`${m} ${why}`);
    }
  }
  throw new Error('どの API でも失敗しました:\n' + errors.join('\n'));
}

const SYSTEM = '日本語で、簡潔に答える。わからないことは「わからない」と書き、推測で埋めない。';
const providerArg = z.enum(['auto', 'groq', 'gemini', 'nvidia']).default('auto').describe('使う API。auto は自動で順に試す');
const NOTE = '無料枠の API に送るので、個人情報・外に出せない内容は送らないこと。';

const server = new McpServer({ name: 'cheap-llm', version: '0.1.0' });
const ok = (text) => ({ content: [{ type: 'text', text }] });
const fail = (e) => ({ content: [{ type: 'text', text: String(e.message ?? e) }], isError: true });

server.registerTool(
  'cheap_ask',
  {
    description: `無料の LLM に簡単な仕事（要約・言い換え・分類・翻訳・JSON 整形など）を頼む。正しさの判断が要る仕事には使わない。${NOTE}`,
    inputSchema: {
      task: z.string().describe('やってほしいこと'),
      text: z.string().optional().describe('対象の文章'),
      provider: providerArg,
      model: z.string().optional().describe('モデルを指定したいとき'),
      max_tokens: z.number().int().optional(),
    },
  },
  async ({ task, text, provider, model, max_tokens }) => {
    try {
      const long = (text?.length ?? 0) > 15000;
      return ok(
        await run(long ? ORDER.long : ORDER.short, (p) => [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: text ? `${task}\n\n---\n${text.slice(0, p.maxChars)}` : task },
        ], { provider, model, maxTokens: max_tokens, tool: 'ask' }),
      );
    } catch (e) {
      return fail(e);
    }
  },
);

// HTML から本文らしい文字だけを取り出す（簡易）
function htmlToText(html) {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? '';
  const body = html
    .replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
  return `タイトル: ${title}\n${body}`;
}

// 取ったページの文字は1日保存して使い回す（同じページに別の質問をするとき、取り直さない）
const CACHE_DIR = join(here, '.cache');
const DAY = 24 * 60 * 60 * 1000;
async function cached(key, make) {
  const f = join(CACHE_DIR, createHash('sha1').update(key).digest('hex').slice(0, 16) + '.json');
  try {
    if (Date.now() - (await stat(f)).mtimeMs < DAY) return JSON.parse(await readFile(f, 'utf8'));
  } catch {}
  const v = await make();
  if (!v.error) await mkdir(CACHE_DIR, { recursive: true }).then(() => writeFile(f, JSON.stringify(v))).catch(() => {});
  return v;
}

const UA = { 'User-Agent': 'cheap-llm-mcp/0.1' };
// Wikipedia は API から本文の文字だけを取る（HTML より短く、読み落としが減る）。
// ページがなければ、近い名前のページを教える（URL のまちがいで 404 になるのを防ぐ）
async function wikipediaText(host, title) {
  const api = `https://${host}/w/api.php?`;
  const q = new URLSearchParams({ action: 'query', format: 'json', prop: 'extracts', explaintext: '1', redirects: '1', titles: title });
  const d = await (await fetch(api + q, { headers: UA, signal: AbortSignal.timeout(30000) })).json();
  const page = Object.values(d.query?.pages ?? {})[0];
  if (!page || page.missing !== undefined || !page.extract) {
    const sq = new URLSearchParams({ action: 'query', format: 'json', list: 'search', srsearch: title, srlimit: '5' });
    const r = await (await fetch(api + sq, { headers: UA, signal: AbortSignal.timeout(30000) })).json();
    const near = (r.query?.search ?? []).map((x) => x.title);
    return { error: `Wikipedia に「${title}」のページがありません。近いページ：${near.join('、') || 'なし'}` };
  }
  return { text: `タイトル: ${page.title}\n${page.extract}`, from: 'Wikipedia の API から本文だけ' };
}

async function getPageText(url) {
  return cached('page:' + url, async () => {
    const u = new URL(url);
    if (/\.wikipedia\.org$/.test(u.hostname) && u.pathname.startsWith('/wiki/')) {
      return wikipediaText(u.hostname, decodeURIComponent(u.pathname.slice(6)).replace(/_/g, ' '));
    }
    const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) });
    if (!res.ok) return { error: `取得できませんでした: ${res.status}` };
    const type = res.headers.get('content-type') ?? '';
    if (!type.includes('html') && !type.includes('text')) return { error: `HTML ではありません: ${type}` };
    // 日本の古いページは Shift_JIS などが多いので、文字コードを見て読む
    const buf = Buffer.from(await res.arrayBuffer());
    const head = buf.subarray(0, 4000).toString('latin1');
    const charset = type.match(/charset=([\w-]+)/i)?.[1] ?? head.match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1] ?? 'utf-8';
    let html;
    try {
      html = new TextDecoder(charset.toLowerCase()).decode(buf);
    } catch {
      html = buf.toString('utf8');
    }
    return { text: htmlToText(html), from: '' };
  });
}

server.registerTool(
  'cheap_fetch_summarize',
  {
    description: `Web ページを取ってきて、無料の LLM に読ませ、知りたいことだけを短く返す。Claude がページ全体を読まずに済む。出典の確認など正確さが要るときは、返ってきた引用を元のページで確かめること。${NOTE}`,
    inputSchema: {
      url: z.string().url(),
      question: z.string().describe('このページから知りたいこと'),
      quote: z.boolean().default(true).describe('答えの根拠になる原文をそのまま引用させる'),
      provider: providerArg,
      max_tokens: z.number().int().optional(),
    },
  },
  async ({ url, question, quote, provider, max_tokens }) => {
    try {
      const got = await getPageText(url);
      if (got.error) return fail(got.error);
      const { text, from } = got;
      const ask = `次のページから「${question}」に答えて。${quote ? '答えのあとに、根拠になる原文をそのまま「」で引用して。' : ''}ページにないことは書かないで。`;
      return ok(
        (await run(ORDER.long, (p) => [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: `${ask}\n\nURL: ${url}\n---\n${text.slice(0, p.maxChars)}` },
        ], { provider, maxTokens: max_tokens, tool: 'fetch' })) + `\n（ページの文字数: ${text.length}${from ? `、${from}` : ''}）`,
      );
    } catch (e) {
      return fail(e);
    }
  },
);

const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };
server.registerTool(
  'cheap_image_describe',
  {
    description: `画像（ローカルのファイルか URL）に何が写っているかを、無料の LLM に答えさせる。${NOTE}`,
    inputSchema: {
      image: z.string().describe('画像のファイルの絶対パス、または http(s) の URL'),
      question: z.string().default('何が写っているか、短く説明して。').describe('画像について知りたいこと'),
      provider: z.enum(['auto', 'gemini', 'nvidia']).default('auto'),
      max_tokens: z.number().int().optional(),
    },
  },
  async ({ image, question, provider, max_tokens }) => {
    try {
      let dataUrl;
      if (/^https?:/.test(image)) {
        const res = await fetch(image, { headers: { 'User-Agent': 'cheap-llm-mcp/0.1' }, signal: AbortSignal.timeout(30000) });
        if (!res.ok) return fail(`取得できませんでした: ${res.status}`);
        const type = (res.headers.get('content-type') ?? 'image/jpeg').split(';')[0];
        dataUrl = `data:${type};base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
      } else {
        const type = MIME[extname(image).toLowerCase()];
        if (!type) return fail('画像のファイルではありません（jpg / png / webp / gif）');
        dataUrl = `data:${type};base64,${(await readFile(image)).toString('base64')}`;
      }
      return ok(
        await run(ORDER.vision, () => [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: [{ type: 'text', text: question }, { type: 'image_url', image_url: { url: dataUrl } }] },
        ], { provider, maxTokens: max_tokens, kind: 'vision', tool: 'image' }),
      );
    } catch (e) {
      return fail(e);
    }
  },
);

// 文字から画像を作る（Cloudflare Workers AI の FLUX.1 schnell。無料枠は1日 1万 Neuron、画像は1日 合計250ステップほど）。
// GitHub の README のバナー・記事の挿し絵など、雰囲気の絵に使う。細かい構図（ケーブルの形・機種名・文字）は崩れやすいので、
// 文字や数字は絵に描かせず、あとから重ねる
const CF_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const STYLES = {
  none: '',
  // 暗めの製品広告・商品写真
  product_dark:
    ', dark moody product advertisement photo, studio lighting, soft rim light, deep shadows, glossy reflections on a dark surface, ' +
    'shallow depth of field, high detail, cinematic, premium tech brand look, no text, no logo, no watermark',
  // 明るい製品写真
  product_light:
    ', clean bright product photo, soft daylight studio, white and light gray background, gentle shadows, high detail, minimal, ' +
    'premium tech brand look, no text, no logo, no watermark',
  // フラットなイラスト
  illustration:
    ', flat vector illustration, simple shapes, soft gradients, limited color palette, clean composition, no text, no logo',
};

server.registerTool(
  'cheap_image_generate',
  {
    description:
      '文字（英語がおすすめ）から画像を1枚作って保存する（Cloudflare Workers AI の FLUX.1 schnell、無料枠）。' +
      'README のバナーや挿し絵など、雰囲気の絵に使う。文字・ロゴ・細かい機種の形は崩れやすいので描かせず、文字はあとで重ねる。' +
      `style で仕上がりの方向を選べる（product_dark＝暗めの製品広告風）。${NOTE}`,
    inputSchema: {
      prompt: z.string().describe('描いてほしいもの（英語がおすすめ）'),
      out: z.string().describe('保存先のファイルの絶対パス（.jpg）'),
      style: z.enum(['none', 'product_dark', 'product_light', 'illustration']).default('none').describe('仕上がりの方向'),
      steps: z.number().int().min(1).max(8).default(6).describe('多いほどきれいだが無料枠を多く使う（最大8）。同じ指示でも毎回ちがう絵になる'),
    },
  },
  async ({ prompt, out, style, steps }) => {
    const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = process.env;
    if (!token || !account) return fail('.env に CLOUDFLARE_API_TOKEN と CLOUDFLARE_ACCOUNT_ID がありません');
    const t0 = Date.now();
    const full = prompt + (STYLES[style] ?? '');
    try {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${CF_MODEL}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: full, steps }), // このモデルは seed を受け付けない
        signal: AbortSignal.timeout(90000),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.result?.image) {
        const why = `cloudflare ${res.status}: ${JSON.stringify(d.errors ?? d).slice(0, 200)}`;
        log({ tool: 'image_gen', provider: 'cloudflare', model: CF_MODEL, ok: false, ms: Date.now() - t0, status: res.status, err: why });
        const hint = res.status === 401 || res.status === 403 ? '\nトークンに Workers AI の権限がない可能性があります（Cloudflare の「Workers AI」テンプレートで作ったトークンを使う）。' : '';
        return fail(why + hint);
      }
      await mkdir(dirname(out), { recursive: true });
      const buf = Buffer.from(d.result.image, 'base64');
      await writeFile(out, buf);
      log({ tool: 'image_gen', provider: 'cloudflare', model: CF_MODEL, ok: true, ms: Date.now() - t0, steps });
      return ok(`保存しました: ${out}（${(buf.length / 1024).toFixed(0)} KB）\n[via cloudflare / ${CF_MODEL}、${steps}ステップ、${((Date.now() - t0) / 1000).toFixed(1)}秒]`);
    } catch (e) {
      const why = e.name === 'TimeoutError' ? '時間切れ（90秒）' : String(e.message ?? e);
      log({ tool: 'image_gen', provider: 'cloudflare', model: CF_MODEL, ok: false, ms: Date.now() - t0, err: why.slice(0, 120) });
      return fail(why);
    }
  },
);

// PC のファイル（文章・PDF）を読ませて、知りたいことだけ返す。数字の表の集計はスクリプトでやる（安いモデルは計算をまちがえる）
// PDF を文字にする pdftotext（Poppler）。環境変数 PDFTOTEXT がなければ、Git for Windows に入っているもの、なければ PATH から探す
const GIT_PDFTOTEXT = 'C:/Program Files/Git/mingw64/bin/pdftotext.exe';
const PDFTOTEXT = process.env.PDFTOTEXT || (existsSync(GIT_PDFTOTEXT) ? GIT_PDFTOTEXT : 'pdftotext');
const TEXT_EXT = new Set(['.txt', '.md', '.csv', '.tsv', '.json', '.jsonl', '.log', '.html', '.htm', '.xml', '.yaml', '.yml', '.py', '.js', '.mjs', '.ts', '.c', '.cpp', '.h', '.ino', '.ini', '.toml']);
async function readText(path) {
  const ext = extname(path).toLowerCase();
  if (ext === '.pdf') {
    const { stdout } = await promisify(execFile)(PDFTOTEXT, ['-layout', '-enc', 'UTF-8', path, '-'], { maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  }
  if (!TEXT_EXT.has(ext)) throw new Error(`読めない種類のファイルです: ${ext}（文章・PDF・CSV など）`);
  const buf = await readFile(path);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^\uFEFF/, '');
  } catch {
    return new TextDecoder('shift_jis').decode(buf); // 日本の古いファイルは Shift_JIS が多い
  }
}

server.registerTool(
  'cheap_read_file',
  {
    description: `PC のファイル（文章・Markdown・PDF・ログ・CSV など）を無料の LLM に読ませ、知りたいことだけを根拠の引用つきで返す。Claude がファイルを丸ごと読まずに済む。数字の集計・計算はスクリプトでやり、これには任せない。${NOTE} 自分の計測データ・未公開の資料も送らない。`,
    inputSchema: {
      path: z.string().describe('ファイルの絶対パス'),
      question: z.string().describe('このファイルから知りたいこと'),
      quote: z.boolean().default(true).describe('答えの根拠になる原文をそのまま引用させる'),
      provider: providerArg,
      max_tokens: z.number().int().optional(),
    },
  },
  async ({ path, question, quote, provider, max_tokens }) => {
    try {
      const size = (await stat(path)).size;
      const text = await readText(path);
      const ask = `次のファイルから「${question}」に答えて。${quote ? '答えのあとに、根拠になる原文をそのまま「」で引用して。' : ''}ファイルにないことは書かないで。`;
      return ok(
        (await run(ORDER.long, (p) => [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: `${ask}\n\nファイル: ${path}\n---\n${text.slice(0, p.maxChars)}` },
        ], { provider, maxTokens: max_tokens, tool: 'file' })) + `\n（${(size / 1024).toFixed(0)} KB、${text.length} 文字）`,
      );
    } catch (e) {
      return fail(e);
    }
  },
);

await server.connect(new StdioServerTransport());
