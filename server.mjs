// 無料の LLM API（Groq / Gemini / NVIDIA）に簡単な仕事を任せる MCP サーバー。
// Claude Code から呼び、長いページや画像は無料のモデルに読ませて、短い結果だけを返す。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readFile, appendFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname } from 'node:path';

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

const log = (o) => appendFile(join(here, 'usage.jsonl'), JSON.stringify({ t: new Date().toISOString(), ...o }) + '\n').catch(() => {});

async function chat(name, model, messages, maxTokens) {
  const p = PROVIDERS[name];
  if (!p.key) throw new Error(`${name} のキーがありません`);
  const res = await fetch(p.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${p.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0.2 }),
    signal: AbortSignal.timeout(120000),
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
    log({ provider: name, model, ok: false, status: res.status, limits });
    throw new Error(`${name} ${res.status}: ${body}`);
  }
  const d = await res.json();
  const msg = d.choices?.[0]?.message?.content;
  if (!msg) throw new Error(`${name}: 空の返事`);
  return { text: msg.replace(/<think>[\s\S]*?<\/think>/g, '').trim(), usage: d.usage, limits };
}

// 決めた順に試し、だめなら次へ
async function run(order, build, { provider, model, maxTokens = 1500, kind = 'text' } = {}) {
  const names = provider && provider !== 'auto' ? [provider] : order;
  const errors = [];
  for (const name of names) {
    const p = PROVIDERS[name];
    if (!p.key) continue;
    // モデルは1つでも、控えを並べた配列でもよい
    for (const m of [model ?? p[kind]].flat().filter(Boolean)) {
      try {
        const out = await chat(name, m, build(p), maxTokens);
        log({ provider: name, model: m, ok: true, usage: out.usage, limits: out.limits });
        const skipped = errors.length ? `（先に試して失敗：${errors.map((x) => x.replace(/\s+/g, ' ').slice(0, 50)).join(' / ')}）` : '';
        return `${out.text}\n\n[via ${name} / ${m}]${skipped}`;
      } catch (e) {
        errors.push(`${m} ${String(e.message ?? e)}`);
      }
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
        ], { provider, model, maxTokens: max_tokens }),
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
      const res = await fetch(url, { headers: { 'User-Agent': 'cheap-llm-mcp/0.1' }, signal: AbortSignal.timeout(30000) });
      if (!res.ok) return fail(`取得できませんでした: ${res.status}`);
      const type = res.headers.get('content-type') ?? '';
      if (!type.includes('html') && !type.includes('text')) return fail(`HTML ではありません: ${type}`);
      // 日本の古いページは Shift_JIS などが多いので、文字コードを見て読む
      const buf = Buffer.from(await res.arrayBuffer());
      const head = buf.subarray(0, 4000).toString('latin1');
      const charset =
        type.match(/charset=([\w-]+)/i)?.[1] ?? head.match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1] ?? 'utf-8';
      let html;
      try {
        html = new TextDecoder(charset.toLowerCase()).decode(buf);
      } catch {
        html = buf.toString('utf8');
      }
      const text = htmlToText(html);
      const ask = `次のページから「${question}」に答えて。${quote ? '答えのあとに、根拠になる原文をそのまま「」で引用して。' : ''}ページにないことは書かないで。`;
      return ok(
        (await run(ORDER.long, (p) => [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: `${ask}\n\nURL: ${url}\n---\n${text.slice(0, p.maxChars)}` },
        ], { provider, maxTokens: max_tokens })) + `\n（ページの文字数: ${text.length}）`,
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
        ], { provider, maxTokens: max_tokens, kind: 'vision' }),
      );
    } catch (e) {
      return fail(e);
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
        ], { provider, maxTokens: max_tokens })) + `\n（${(size / 1024).toFixed(0)} KB、${text.length} 文字）`,
      );
    } catch (e) {
      return fail(e);
    }
  },
);

await server.connect(new StdioServerTransport());
