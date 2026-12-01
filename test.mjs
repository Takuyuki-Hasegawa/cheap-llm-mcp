// 動作確認：4つの道具を1回ずつ呼ぶ（キーは .env）。 node test.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

const c = new Client({ name: 'test', version: '0' });
await c.connect(new StdioClientTransport({ command: 'node', args: ['server.mjs'] }));
console.log((await c.listTools()).tools.map((t) => t.name).join(', '));
const opt = { timeout: 180000 };
const show = (name, r) => console.log(`\n## ${name}${r.isError ? '（エラー）' : ''}\n${r.content[0].text.slice(0, 500)}`);

show('cheap_ask', await c.callTool({ name: 'cheap_ask', arguments: { task: '次の文を、やさしい日本語で1文に言い換えて', text: '本件は関係各所との調整を経た上で、追って正式に通知する予定である。' } }, undefined, opt));
show('cheap_fetch_summarize', await c.callTool({ name: 'cheap_fetch_summarize', arguments: { url: 'https://modelcontextprotocol.io', question: 'MCP とは何か、1文で' } }, undefined, opt));
// Wikipedia は API から本文だけを取る。ないページは、近いページの名前を返す
show('cheap_fetch_summarize（Wikipedia）', await c.callTool({ name: 'cheap_fetch_summarize', arguments: { url: 'https://ja.wikipedia.org/wiki/東京砲兵工廠', question: '小倉への移転を終えた年' } }, undefined, opt));
show('cheap_fetch_summarize（ないページ）', await c.callTool({ name: 'cheap_fetch_summarize', arguments: { url: 'https://ja.wikipedia.org/wiki/中島飛行機武蔵製作所', question: '何を作っていたか' } }, undefined, opt));
if (process.argv.includes('--wiki')) process.exit(0);
show('cheap_image_describe', await c.callTool({ name: 'cheap_image_describe', arguments: { image: 'https://upload.wikimedia.org/wikipedia/commons/b/bc/Daisan_daiba_houdai.JPG' } }, undefined, opt));
show('cheap_read_file', await c.callTool({ name: 'cheap_read_file', arguments: { path: fileURLToPath(new URL('./README.md', import.meta.url)), question: 'どんな道具があるか' } }, undefined, opt));
await c.close();
