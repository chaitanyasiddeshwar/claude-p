# claude-p

Run **Claude Code** against **local models (llama.cpp)** and **any OpenRouter model**, as a separate `claude-p` command. Your normal `claude` command and Anthropic account are left alone.

- `claude-p` starts with whichever model you used last.
- Switch models inside Claude Code with **`/model`**. The picker lists the local model plus every OpenRouter model, with context size and price.
- Search the long list with **`/models <words>`**, for example `/models deepseek` or `/models free`.
- The local model is whatever server you run yourself (llama.cpp's `llama-server`, or anything else that speaks the Anthropic Messages API). claude-p only needs its URL.
- **Thinking** from self-hosted models can't render inline in Claude Code's TUI: it only displays thinking whose signature decodes as an Anthropic "narration" envelope (it fails closed on anything else), which a self-hosted model can't produce. The thinking is still used for context. To *see* it live, the router tees it to `thinking.log`, and claude-p shows it two ways:

- **In-TUI pane (default).** On a self-hosted launch, a small bundled plugin opens a **Thinking** pane beside the chat that streams the model's reasoning. It tails the newest line automatically; focus the pane (Tab) and use the wheel or the arrow / PageUp/PageDown / Home / End keys to scroll back through earlier thinking — the header shows `⏸ paused` while you're scrolled up, and resumes tailing (`● live`) when you return to the bottom. Close it any time; reopen with **`/thinkingwindow`** (or **`/thinking`**). Turn it off with `"thinkingPane": false` in config.json or `CLAUDE_P_NO_THINK_PANE=1`.
- **Separate window (fallback).** When the pane is off, claude-p instead opens a **"claude-p thinking" window** (classic console, not Windows Terminal). One window serves all sessions and closes when the last one exits. Turn it off with `"thinkingWindow": false` or `CLAUDE_P_NO_THINK_WINDOW=1`.

Neither opens for `-p` runs, or when you start on an OpenRouter model and switch to a local one with `/model`; in that case run `claude-p --thinking` (or `thinking.cmd`) yourself. Set `CLAUDE_P_NO_THINK_LOG=1` to disable the tee entirely.

Windows only for now (PowerShell + cmd).

- A **status line** under the prompt shows context usage, e.g. `vast  ·  72k/131k ctx (55%)`. claude-p sets it in its own config on launch (only if you haven't set your own). It reads the window from `CLAUDE_CODE_MAX_CONTEXT_TOKENS`, so it matches the self-hosted server's real size.

## How it works

```
claude-p.ps1 ──starts──> router.js (127.0.0.1:8099, Anthropic-compatible)
     │                      ├─ model "local"  ──> localUrl, e.g. 127.0.0.1:8080 (/v1/messages)
     └─ runs `claude` with  └─ anything else  ──> https://openrouter.ai/api     (Anthropic-compatible)
        ANTHROPIC_BASE_URL=router, CLAUDE_CONFIG_DIR=./config
```

- `claude-p` uses its own Claude Code config dir (`./config`, gitignored), so `/model` choices and sessions stay separate from your regular `claude`. Skills, plugins, agents and your user `CLAUDE.md` are shared with `~/.claude` through links.
- Model ids that don't contain "claude"/"anthropic" are shown as `via-claude/<id>`, because Claude Code's model discovery only keeps ids that match those words. The router strips the prefix.
- Background ("haiku") calls use the model you're currently on.

## Requirements

- Windows 10/11, PowerShell 5.1+
- [Node.js](https://nodejs.org) 18+
- [Claude Code](https://docs.claude.com/en/docs/claude-code) (`npm i -g @anthropic-ai/claude-code`)
- For local models: a running server that speaks the Anthropic Messages API (`/v1/messages`), e.g. a recent [llama.cpp](https://github.com/ggml-org/llama.cpp/releases) `llama-server`
- For OpenRouter models: an [OpenRouter API key](https://openrouter.ai/keys)

## Install

```powershell
git clone git@github.com:chaitanyasiddeshwar/claude-p.git $HOME\.claude-p
cd $HOME\.claude-p
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

The installer:
1. writes `config.json` (asks for your local model server's URL);
2. optionally saves your OpenRouter key to `openrouter.key`;
3. puts a `claude-p.cmd` shim in `%USERPROFILE%\.local\bin` and adds that folder to your PATH if needed.

`config.json` and `openrouter.key` are gitignored. The installer never overwrites them.

### Local model

Start your local server the way you normally do. For example:

```
llama-server -m your-model.gguf -c 65536 -ngl 99 --jinja --port 8080
```

claude-p doesn't start or stop it. It sends `local` requests to `localUrl`. With llama-server, claude-p also reads the context size from `/props`, so Claude Code knows when to compact.

## Usage

```
claude-p                         # last-used model
claude-p --model via-claude/local
claude-p --model via-claude/deepseek/deepseek-v4-flash
claude-p --refresh-models        # re-download the OpenRouter model list (otherwise cached 12h)
claude-p --effort low            # any normal claude flags pass through
```

Inside a session: `/model` to switch, `/models <words>` to search.

## Configuration

`config.json` (see `config.example.json`). Environment variables override it.

| key | env var | default | meaning |
|---|---|---|---|
| `localUrl` | `CLAUDE_P_LOCAL_URL` | `http://127.0.0.1:8080` | base URL of your local model server (http or https, optional path) |
| `routerPort` | `CLAUDE_P_ROUTER_PORT` | 8099 | router port |
| (file `openrouter.key`) | `OPENROUTER_API_KEY` | none | OpenRouter key |
| (file `local.key`) | `CLAUDE_P_LOCAL_API_KEY` | none | API key for the local server, sent as `Authorization: Bearer` (e.g. llama-server `--api-key` on a remote GPU) |
| `servers` | none | none | more self-hosted servers, see below |
| `localCtx` | none | live probe | fallback context (tokens) for `local` when its `/props` probe fails |
| `webSearch` | `CLAUDE_P_NO_WEB_SEARCH=1` (off) | `{ "engine": "auto" }` | local web search for Claude Code's `WebSearch` tool, see [Web search](#web-search) |
| (files `brave.key`, `tavily.key`) | none | none | optional search API keys (gitignored) |

### More self-hosted servers

Besides `local`, you can add named servers. Each one appears in `/model` as `via-claude/<name>`:

```json
"servers": {
  "vast": { "url": "https://llm.example.com", "keyFile": "vast.key" }
}
```

`model` (optional) is the model id sent to that server in place of the server's name. Use it for servers that reject unknown model ids, such as Magnitude (`"url": "http://127.0.0.1:10100/inference/anthropic", "model": "<id from magnitude models list>"`). `keyFile` (default `<name>.key`, relative to this folder, gitignored) holds that server's API key. It is sent as `Authorization: Bearer` and only to that server. Names may only contain letters, digits, `-` and `_`.

Add `"ctx"` (tokens) to a server, and `localCtx` for `local`, so claude-p sets the context window correctly even when the server isn't reachable at launch. Without it, an unreachable self-hosted server makes Claude Code assume a 1M window and overflow the real one.

**Context limit and `/model`:** Claude Code reads the context window once, at launch, from `CLAUDE_CODE_MAX_CONTEXT_TOKENS`. claude-p sets it from the launch model's server (live `/props`, else `ctx`). Switching with `/model` **mid-session does not change it**. So if you launch on a self-hosted model (e.g. 131k) and switch to a 1M OpenRouter model, you stay capped at 131k; switching the other way would overflow. To change the limit, relaunch with `--model <id>`. Switching among models with the same window (e.g. `local` and `vast`, both 131k) is always fine.

**Images with a text-only model:** If a message carries an image (a pasted screenshot, an image-returning tool) the router strips `image`/`document` blocks before forwarding to a self-hosted server and replaces them with a text placeholder, so a text-only model (e.g. a coder model with no `mmproj`) doesn't 500. A server whose live `/props` reports `modalities.vision` (llama-server with `--mmproj`, Strata with a picture reader) keeps its images automatically. For a multimodal server without `/props` (e.g. Magnitude), add `"vision": true` to its entry; `"vision": false` always strips.

Debug: set `CLAUDE_P_DEBUG=1` before starting the router to save the last `/v1/messages` request body to `last-request.json`, or `CLAUDE_P_DEBUG_DIR=<folder>` to keep every request body (numbered). The router log is `router.log`.

The context size shown in `/model` and used at launch comes from the server's `/props` (llama-server and Strata both serve it); the name shown is its `model_alias` (llama-server `-a`, Strata's model id) when it has one, else the model file name.

## Web search

Claude Code's `WebSearch` tool works in claude-p, for every model (self-hosted and OpenRouter): **the router runs the search on this machine.**

`WebSearch` is an Anthropic *server-side* tool. For each search, Claude Code sends a side request whose only tool is `{"type":"web_search_20250305"}` and whose prompt is "Perform a web search for the query: …", and expects the API to search and answer with `server_tool_use` + `web_search_tool_result` blocks. A self-hosted server can't do that (it answers with no results). The router recognizes that side request, searches, and answers in Anthropic's shape, so the main model gets `Links: [...]` plus the result snippets, as with Anthropic's own search. (`WebFetch` already runs in Claude Code itself and needs nothing.)

Engines, in the order `"engine": "auto"` (the default) tries them:

| engine | needs | notes |
|---|---|---|
| `browser` | Chrome or Edge installed | **default.** Searches Google, then Bing, then DuckDuckGo in a real browser window (see below) |
| `brave` | `brave.key` (Brave Search API key, [api-dashboard.search.brave.com](https://api-dashboard.search.brave.com)) | used first when the key file exists |
| `tavily` | `tavily.key` ([app.tavily.com](https://app.tavily.com), free tier) | next when the key file exists |
| `searxng` | `"searxngUrl"` in `webSearch` (your own SearXNG, `format: json` enabled) | next when set |
| `duckduckgo` | nothing | keyless fallback. Good results, but it blocks an IP for some minutes after a handful of quick searches |

```json
"webSearch": { "engine": "auto", "maxResults": 8, "searxngUrl": "http://127.0.0.1:8888" }
```

**The browser engine** (`browser-search.js`). On the first search the router starts Chrome (else Edge) with its own profile, `browser-profile\` in this folder (gitignored), and the DevTools protocol on `127.0.0.1:9223`. Chrome refuses remote control of your everyday profile, so it is a separate one; sign in to Google there once if you want. The window starts minimized, each site gets its own tab, and the query is **typed** into the site's search box: search engines serve unrelated or spam results to a fresh profile that jumps straight to a `/search?q=` URL, but normal results to a typed query. When a site shows a captcha or consent page, the window comes up with that tab so you can deal with it; meanwhile searches go on to the next site, and that site is used again once its tab has left the captcha. Solve Google's captcha once and the profile keeps the cookie. The browser closes when the router does (the last claude-p session exits). About 1-4 s per search.

```json
"webSearch": { "engine": "auto", "browser": { "sites": ["google", "bing", "duckduckgo"], "port": 9223, "exe": "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" } }
```

`"engine"` can also be a list, which sets exactly which engines are used and in what order. For example, `"engine": ["browser", "brave", "tavily"]` with `"browser": { "sites": ["google", "bing"] }` leaves DuckDuckGo out entirely; `brave`/`tavily` in a list count only when their key file exists.

An engine that rate-limits or times out is paused for 5 minutes and the next one is tried; when none works, the model is told search is unavailable and not to keep retrying. `allowed_domains` / `blocked_domains` are honored. Each search is logged in `router.log` and shown in the thinking pane. `"webSearch": false` (or `CLAUDE_P_NO_WEB_SEARCH=1`) turns this off and passes the side request through as before. Bing's HTML page was tried and dropped: without a browser session it serves unrelated or spam results.

Alternatively, an MCP search server gives the model its own search tools. Example (DuckDuckGo, no API key; needs [`uv`](https://docs.astral.sh/uv/)):

```
# writes to claude-p's own config dir, not your main `claude`
set CLAUDE_CONFIG_DIR=%USERPROFILE%\.claude-p\config    # PowerShell: $env:CLAUDE_CONFIG_DIR=...
claude mcp add ddg-search --scope user -- uvx duckduckgo-mcp-server
```

The model then has `search` / `fetch_content` tools it can call. (For OpenRouter models only, you can instead append `:online` to the model id to use OpenRouter's own server-side search.)

## Plugins only in claude-p (example: rea for reverse engineering)

claude-p's `config\plugins` is a junction to `~\.claude\plugins`, so plugin *files* are shared, but whether a plugin is *enabled* is per profile (`enabledPlugins` in each `settings.json`). Install with `CLAUDE_CONFIG_DIR` pointed at claude-p and the plugin is on in claude-p only:

```powershell
$env:CLAUDE_CONFIG_DIR = "$env:USERPROFILE\.claude-p\config"
claude plugin marketplace add morluto/rea
claude plugin install rea@rea
Remove-Item Env:CLAUDE_CONFIG_DIR
```

Notes for [rea](https://github.com/morluto/rea) (MCP server + `reverse-engineer-anything` skill):

- Needs Node `^22.23.4 || ^24.22.1 || >=26.12.1`. With nvm-windows, switch with `nvm install` / `nvm use`; don't run the Node MSI, which writes into nvm's active version folder.
- Don't use `npx rea-agents setup` for Claude. It registers rea in `~\.claude.json` and copies the skill into `~\.claude\skills`, which claude-p shares, so rea would also appear in your main `claude`.
- For the CLI from any folder: `npm install --global rea-agents`. Native analysis engines are found through user env vars: `GHIDRA_INSTALL_DIR` (Ghidra 12.1.x), `JAVA_HOME` (JDK 21+), `REA_JADX_MCP_JAR`, `REA_APKTOOL_COMMAND`, `REA_RIZIN_COMMAND`, `REA_ADB_PATH`. Check with `rea doctor --json`. The `registration:*` drift entries are expected when you skip `rea setup`.
- rea advertises about 255 tools (~80k tokens of schemas). Claude Code defers MCP tools behind `ToolSearch` through the router, so they aren't sent with every request. If a model handles that badly, set `REA_MCP_TOOL_CATALOG_PROFILE=hot-cold` before launching claude-p: rea then starts with 5 tools and loads the rest on demand.

## Using a cloud GPU as "local"

Run llama-server on a rented GPU (Vast.ai, RunPod, ...) and either tunnel it:

```
ssh -p <port> root@<host> -L 8080:localhost:8080
```

or set `localUrl` to its public address (e.g. a Cloudflare Tunnel hostname). If you expose it to the internet, start llama-server with `--api-key` and put the same key in `local.key`.

## License

MIT. See [LICENSE](LICENSE).
