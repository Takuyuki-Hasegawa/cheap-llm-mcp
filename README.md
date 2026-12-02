# cheap-llm-mcp

日本語 | [English](README.en.md)

Claude Code の使用量を減らすための MCP サーバー。Web ページ・ファイル・画像を読む仕事や、要約・言い換えなどの簡単な仕事を、無料の LLM API（Groq / Gemini / NVIDIA）に任せて、Claude には短い結果だけを返す。

```
Claude Code ──(道具を呼ぶ)──> cheap-llm-mcp ──> Groq / Gemini / NVIDIA（無料枠）
            <──(短い結果だけ)──
```

Claude がページや画像を丸ごと読むと使用量が大きい。そこを無料のモデルに読ませ、Claude は結果だけを読んで判断する。

使用量は [llm-usage-watch](https://github.com/Takuyuki-Hasegawa/llm-usage-watch)（デスクトップの小窓）で、Claude のプランの使用量と一緒に見られる。

## 道具

| 名前 | すること | 先に試す順 |
|---|---|---|
| `cheap_ask` | 要約・言い換え・分類・翻訳・JSON の整形 | Groq → Gemini → NVIDIA（長い文章は Gemini から） |
| `cheap_fetch_summarize` | Web ページを取ってきて、知りたいことだけを、根拠の原文の引用つきで返す。Shift_JIS などの古い日本語のページも読める | Gemini → NVIDIA → Groq |
| `cheap_image_describe` | 画像（ファイルか URL）に何が写っているかを返す。グラフの崩れの確認にも使える | Gemini → NVIDIA |
| `cheap_read_file` | PC のファイル（文章・Markdown・PDF・ログ・CSV など）を読ませて、知りたいことだけを引用つきで返す | Gemini → NVIDIA → Groq |
| `cheap_image_generate` | 文字から画像を1枚作って保存する。GitHub の README のバナーや挿し絵など、雰囲気の絵に。`style` で「暗めの製品広告風」（`product_dark`）・明るい製品写真・イラストを選べる | Cloudflare Workers AI |

- 失敗したら（混雑・回数の上限など）、次の API・モデルに自動で移る
- 答えの最後に `[via 使った API / モデル]` が付く
- 1回ごとに `usage.jsonl` に記録する（Groq は返事に付いてくる上限と残り回数も）

## 使っているモデル（2026-12 時点）

| API | モデル | 無料枠（目安） |
|---|---|---|
| Groq | `openai/gpt-oss-120b` | 1日1000回。とても速い。1分あたりのトークンが小さいので、長い文章は渡さない |
| Gemini | `gemini-3.1-flash-lite`、だめなら `gemini-3.8-flash` | 1日に数百〜千回。長いページ・画像が得意 |
| NVIDIA | `nvidia/nemotron-3.5-super-vl-120b-a12b` | 1分あたりの回数で決まる（目安40回）。文章も画像も読める |
| Cloudflare | `@cf/black-forest-labs/flux-1-schnell`（画像を作る） | 1日 1万 Neuron。画像は1日 合計250ステップ（1024×1024 まで）。1枚6ステップなら1日40枚ほど |

モデルは `server.mjs` の `PROVIDERS` で変えられる。使わない API はキーを空にしておけば飛ばされる。

## 必要なもの

- Node.js 20.12 以上
- [Claude Code](https://docs.claude.com/en/docs/claude-code)（ほかの MCP に対応したアプリでも動く）
- 使う API のキー（1つ以上）
  - Groq：https://console.groq.com/keys
  - Gemini：https://aistudio.google.com/apikey
  - NVIDIA：https://build.nvidia.com
  - Cloudflare（画像を作るときだけ）：https://dash.cloudflare.com → プロフィール → API トークン → テンプレート「Workers AI」で作る。アカウント ID もいっしょに `.env` に書く
- PDF を読むときだけ：pdftotext（Git for Windows に入っている。なければ Poppler を入れて `PDFTOTEXT` に場所を書く）

## インストール

```
git clone https://github.com/Takuyuki-Hasegawa/cheap-llm-mcp.git
cd cheap-llm-mcp
npm install
copy .env.example .env
```

`.env` にキーを書く（使わないものは空でよい）。

```
GROQ_API_KEY=gsk_...
GEMINI_API_KEY=AIza...
NVIDIA_API_KEY=nvapi-...
```

Claude Code に登録する（どのフォルダで開いても使えるように user スコープで。パスは自分の置き場所に合わせる）。

```
claude mcp add cheap-llm --scope user -- node C:/path/to/cheap-llm-mcp/server.mjs
claude mcp list
```

`cheap-llm: ... ✔ Connected` と出ればよい。新しく開いた Claude Code のセッションから使える。

動作確認：`npm test`（4つの道具を1回ずつ呼ぶ）

## 使い方

ふつうに頼めば、Claude が道具の説明を読んで選ぶ。確実に使わせたいときは「cheap-llm で」と言う。

- 「このページから、開業した年を調べて（cheap-llm で）」
- 「この PDF の結論だけ教えて」
- 「このグラフ、文字が重なったり切れたりしていない？」
- 「README のバナーにする、暗めの製品広告風の写真を作って」

Claude に毎回使わせたいときは、`~/.claude/CLAUDE.md` に書いておく。

```markdown
- Web ページの読み取り・画像の説明・要約や言い換え・長い文章や PDF から探すことは、まず MCP の cheap-llm を使う
- 事実が正しいかの判断は自分でする。cheap-llm が返した引用は、必要なら元のページで確かめる
```

## 気をつけること

- **無料枠の API は、送った内容が学習に使われることがある。** 個人情報・外に出せない資料・自分の計測データなどは送らない
- **正しさの判断は任せない。** 無料のモデルは事実や数字をまちがえやすい。ページやファイルの読み取りは、返ってきた引用を元で確かめる
- 数字の集計・計算は、AI ではなくスクリプトでやる
- **作った画像は、文字・ロゴ・細かい形が崩れやすい。** 機種名やキャッチコピーは絵に描かせず、あとから重ねる。実在の会社や人物に見える絵は作らない

## License

MIT
