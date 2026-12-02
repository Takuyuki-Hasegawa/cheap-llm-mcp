# cheap-llm-mcp

[日本語](README.md) | English

An MCP server that reduces Claude Code usage. It offloads reading web pages, files, and images, plus simple tasks like summarizing and rewriting, to free LLM APIs (Groq / Gemini / NVIDIA), and returns only short results to Claude.

```
Claude Code ──(tool call)──> cheap-llm-mcp ──> Groq / Gemini / NVIDIA (free tiers)
            <──(short result)──
```

Having Claude read a whole page or image is expensive. Let a free model read it, and let Claude read only the result and make the decisions.

You can watch the usage together with your Claude plan usage in [llm-usage-watch](https://github.com/Takuyuki-Hasegawa/llm-usage-watch), a small desktop widget.

## Tools

| Name | What it does | Order tried |
|---|---|---|
| `cheap_ask` | Summarize, rewrite, classify, translate, format JSON | Groq → Gemini → NVIDIA (long text starts with Gemini) |
| `cheap_fetch_summarize` | Fetch a web page and return only what you asked, with quotes from the original as evidence. Handles legacy encodings like Shift_JIS | Gemini → NVIDIA → Groq |
| `cheap_image_describe` | Describe an image (file or URL). Also useful for checking charts for broken layout | Gemini → NVIDIA |
| `cheap_read_file` | Read a local file (text, Markdown, PDF, logs, CSV, …) and return only what you asked, with quotes | Gemini → NVIDIA → Groq |
| `cheap_image_generate` | Create one image from a text prompt and save it. For README banners and illustrations. `style` picks a look: `product_dark` (dark product-ad photo), `product_light`, `illustration` | Cloudflare Workers AI |

- If a call fails (overload, rate limit, …), it falls back to the next API / model automatically
- Each answer ends with `[via provider / model]`
- Every call is logged to `usage.jsonl` (for Groq, including the limit and remaining count returned with the response)

## Models (as of Dec 2026)

| API | Model | Free tier (approx.) |
|---|---|---|
| Groq | `openai/gpt-oss-120b` | 1,000 requests/day. Very fast. Low tokens-per-minute, so long text is not sent here |
| Gemini | `gemini-3.1-flash-lite`, then `gemini-3.8-flash` | Hundreds to ~1,000 requests/day. Good with long pages and images |
| NVIDIA | `nvidia/nemotron-3.5-super-vl-120b-a12b` | Limited per minute (~40). Reads text and images |
| Cloudflare | `@cf/black-forest-labs/flux-1-schnell` (image generation) | 10,000 Neurons/day; images up to 250 steps/day at 1024×1024 (about 40 images at 6 steps) |

Change models in `PROVIDERS` in `server.mjs`. APIs with an empty key are skipped.

## Requirements

- Node.js 20.12+
- [Claude Code](https://docs.claude.com/en/docs/claude-code) (any MCP-compatible app works)
- An API key for at least one provider
  - Groq: https://console.groq.com/keys
  - Gemini: https://aistudio.google.com/apikey
  - NVIDIA: https://build.nvidia.com
  - Cloudflare (only for image generation): https://dash.cloudflare.com → Profile → API Tokens → template "Workers AI". Put the account ID in `.env` too
- For PDFs only: pdftotext (bundled with Git for Windows; otherwise install Poppler and set `PDFTOTEXT`)

## Install

```
git clone https://github.com/Takuyuki-Hasegawa/cheap-llm-mcp.git
cd cheap-llm-mcp
npm install
copy .env.example .env
```

Put your keys in `.env` (leave unused ones empty):

```
GROQ_API_KEY=gsk_...
GEMINI_API_KEY=AIza...
NVIDIA_API_KEY=nvapi-...
```

Register it with Claude Code (user scope, so it works in every folder; adjust the path):

```
claude mcp add cheap-llm --scope user -- node C:/path/to/cheap-llm-mcp/server.mjs
claude mcp list
```

You should see `cheap-llm: ... ✔ Connected`. It is available in new Claude Code sessions.

Check: `npm test` (calls each of the 4 tools once)

## Usage

Just ask. Claude reads the tool descriptions and picks one. To make sure, say "use cheap-llm".

- "Find the opening year on this page (use cheap-llm)"
- "Just tell me the conclusion of this PDF"
- "Does this chart have overlapping or cut-off text?"

To have Claude use it by default, add this to `~/.claude/CLAUDE.md`:

```markdown
- For reading web pages, describing images, summarizing/rewriting, and searching long text or PDFs, use the cheap-llm MCP first
- Judge correctness yourself. Verify quotes returned by cheap-llm against the original when needed
```

## Cautions

- **Free tiers may use what you send for training.** Don't send personal data, confidential documents, or your own measurement data
- **Don't delegate judgments of correctness.** Free models get facts and numbers wrong more often. Check returned quotes against the source
- Do aggregation and calculations with scripts, not with an LLM
- **Generated images garble text, logos and fine shapes.** Add product names and copy afterwards. Do not make images that look like real companies or people

## License

MIT
