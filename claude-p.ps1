# claude-p: Claude Code via a local router -> your local model server (via-claude/local) or OpenRouter (everything else).
# Uses the model you picked last time; switch with /model inside Claude Code.
# Usage: claude-p [--refresh-models] [any claude args, e.g. --model via-claude/local]
$ErrorActionPreference = 'Stop'
$dir        = $PSScriptRoot
$cfgDir     = Join-Path $dir 'config'        # Claude Code config dir for claude-p (gitignored: holds sessions/credentials)
$settings   = Join-Path $cfgDir 'settings.json'
$cache      = Join-Path $dir 'models.json'
$userCfg    = $null
try { $userCfg = Get-Content (Join-Path $dir 'config.json') -Raw | ConvertFrom-Json } catch {}
$routerPort = if ($env:CLAUDE_P_ROUTER_PORT) { [int]$env:CLAUDE_P_ROUTER_PORT } elseif ($userCfg -and $userCfg.routerPort) { [int]$userCfg.routerPort } else { 8099 }
$router     = "http://127.0.0.1:$routerPort"
$defaultModel = 'via-claude/local'

# --thinking: self-hosted models' thinking can't render in Claude Code's TUI (it needs an Anthropic-signed
# envelope). The router tees live thinking to thinking.log; this watches it. Run it in a second terminal.
# claude-p opens this viewer by itself (CLAUDE_P_THINK_AUTO=1) for self-hosted models; see "thinking window" below.
$thinkPid = Join-Path $dir 'thinking.pid'
if ($args -contains '--thinking') {
    $log = Join-Path $dir 'thinking.log'
    if (-not (Test-Path $log)) { New-Item -ItemType File $log -Force | Out-Null }
    $auto = $env:CLAUDE_P_THINK_AUTO -eq '1'
    try { $Host.UI.RawUI.WindowTitle = 'claude-p thinking' } catch {}
    # Widen the console: conhost opens this at a tiny default width, which wraps the
    # streamed thinking to ~1 word per line (reads vertically). Grow the buffer first
    # (WindowSize can't exceed it), then the window, clamped to the physical max.
    try {
        $ui = $Host.UI.RawUI
        $w = [Math]::Min(120, $ui.MaxPhysicalWindowSize.Width)
        $h = [Math]::Min(45,  $ui.MaxPhysicalWindowSize.Height)
        $ui.BufferSize = New-Object Management.Automation.Host.Size($w, 9000)
        $ui.WindowSize = New-Object Management.Automation.Host.Size($w, $h)
    } catch {}
    if ($auto) { [IO.File]::WriteAllText($thinkPid, "$PID") }   # so the last claude-p session can close it
    Write-Host "Watching $log  (Ctrl+C to stop). Thinking appears here as the model streams it." -ForegroundColor Cyan
    if ($auto) { Write-Host "Opened by claude-p; closes when the last claude-p session exits." -ForegroundColor DarkGray }
    Get-Content -Path $log -Tail $(if ($auto) { 0 } else { 20 }) -Wait -Encoding UTF8
    exit 0
}

$ClaudeArgs = @()
foreach ($a in $args) {
    if ($a -eq '--refresh-models') { Remove-Item $cache -ErrorAction SilentlyContinue; Remove-Item (Join-Path $cfgDir 'cache\gateway-models.json') -ErrorAction SilentlyContinue }
    else { $ClaudeArgs += $a }
}

# ---- separate config dir so /model choices don't touch the regular `claude` ----
if (-not (Test-Path $cfgDir)) {
    New-Item -ItemType Directory -Force $cfgDir | Out-Null
    $main = Join-Path $env:USERPROFILE '.claude'
    $s = @{}
    $mainSettings = Join-Path $main 'settings.json'
    if (Test-Path $mainSettings) {
        $obj = Get-Content $mainSettings -Raw | ConvertFrom-Json
        foreach ($p in $obj.PSObject.Properties) { $s[$p.Name] = $p.Value }
    }
    $s['model'] = $defaultModel
    $s["showThinkingSummaries"] = $true
    $s | ConvertTo-Json -Depth 10 | Set-Content $settings -Encoding utf8
    # Share skills, plugins and user CLAUDE.md with the main config.
    foreach ($d in 'skills', 'plugins', 'agents', 'commands') {
        $src = Join-Path $main $d
        if (Test-Path $src) { cmd /c mklink /J "$(Join-Path $cfgDir $d)" "$src" | Out-Null }
    }
    $md = Join-Path $main 'CLAUDE.md'
    if (Test-Path $md) { cmd /c mklink /H "$(Join-Path $cfgDir 'CLAUDE.md')" "$md" | Out-Null }
}

# ---- /models slash command (kept in sync with the repo copy on every launch) ----
$cmdDir = Join-Path $cfgDir 'commands'
$cmdIsJunction = (Test-Path $cmdDir) -and ((Get-Item $cmdDir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)
if (-not $cmdIsJunction) {   # never write into the main ~/.claude/commands through the junction
    New-Item -ItemType Directory -Force $cmdDir | Out-Null
    $modelsJs = (Join-Path $dir 'bin\models.js') -replace '\\', '/'
    $text = (Get-Content (Join-Path $dir 'commands\models.md') -Raw).Replace('{{MODELS_JS}}', $modelsJs)
    $dst = Join-Path $cmdDir 'models.md'
    if (-not (Test-Path $dst) -or (Get-Content $dst -Raw) -ne $text) { [IO.File]::WriteAllText($dst, $text) }
}

# ---- status line: show context usage below the prompt (only if the user hasn't set their own) ----
try {
    $sobj = if (Test-Path $settings) { Get-Content $settings -Raw | ConvertFrom-Json } else { [pscustomobject]@{} }
    $slJs = (Join-Path $dir 'bin\statusline.js') -replace '\\', '/'
    $wantCmd = "node `"$slJs`""
    $cur = $sobj.PSObject.Properties['statusLine']
    # Set it when absent, or refresh the one we installed before (command points at our statusline.js).
    if (-not $cur -or ($cur.Value.type -eq 'command' -and "$($cur.Value.command)" -like '*statusline.js*' -and "$($cur.Value.command)" -ne $wantCmd)) {
        $sl = [pscustomobject]@{ type = 'command'; command = $wantCmd; padding = 0 }
        if ($cur) { $sobj.statusLine = $sl } else { $sobj | Add-Member -NotePropertyName statusLine -NotePropertyValue $sl }
        $sobj | ConvertTo-Json -Depth 10 | Set-Content $settings -Encoding utf8
    }
} catch {}

# ---- figure out the saved model (for the context-window hint) ----
$model = $defaultModel
try {
    $raw = Get-Content $settings -Raw
    $m = ($raw | ConvertFrom-Json).model
    if ($m -match '^(via-claude|claude-p)/local/') {
        # Older claude-p had two local entries; there is now just one.
        $raw = $raw -replace [regex]::Escape("`"$m`""), "`"$defaultModel`""
        [IO.File]::WriteAllText($settings, $raw)
        $m = $defaultModel
    }
    if ($m) { $model = $m }
} catch {}
for ($i = 0; $i -lt $ClaudeArgs.Count - 1; $i++) { if ($ClaudeArgs[$i] -eq '--model') { $model = $ClaudeArgs[$i + 1] } }
$model = $model -replace '\[1m\]$', '' -replace '^(via-claude|claude-p)/', ''

# ---- start the router if needed ----
function Test-Router { try { (Invoke-WebRequest "$router/health" -UseBasicParsing -TimeoutSec 2).StatusCode -eq 200 } catch { $false } }
if (-not (Test-Router)) {
    $env:CLAUDE_P_START_MODEL = $model
    Start-Process -FilePath 'node' -ArgumentList "`"$(Join-Path $dir 'router.js')`"" -WindowStyle Hidden | Out-Null
    for ($i = 0; $i -lt 50 -and -not (Test-Router); $i++) { Start-Sleep -Milliseconds 200 }
    if (-not (Test-Router)) { throw "Router failed to start; see $dir\router.log" }
}
$null = Invoke-WebRequest "$router/attach" -Method Post -UseBasicParsing

# ---- context window for the starting model ----
# Ask the router first: it answers for self-hosted servers (local, vast, ...) and says 404 for OpenRouter models.
$ctx = $null
$selfHosted = $false
try {
    $p = Invoke-RestMethod "$router/local/ctx?model=$([uri]::EscapeDataString($model))" -TimeoutSec 15
    $selfHosted = $true
    $ctx = [int]$p.n_ctx
    if ($p.live) { Write-Host "Self-hosted model '$model': $($p.model), $ctx tokens context" }
    else { Write-Host "Self-hosted model '$model': server not reachable yet; using configured $ctx tokens context" }
} catch {
    $code = 0; try { $code = [int]$_.Exception.Response.StatusCode } catch {}
    if ($code -ne 404) {
        $selfHosted = $true
        $msg = $_.ErrorDetails.Message
        try { $msg = ($msg | ConvertFrom-Json).error } catch {}
        Write-Warning "Model '$model': $(if ($msg) { $msg } else { $_ }). Start that server, or switch with /model."
    }
}
if (-not $selfHosted -and (Test-Path $cache)) {
    $hit = (Get-Content $cache -Raw -Encoding utf8 | ConvertFrom-Json) | ForEach-Object { $_ } | Where-Object { $_.id -eq $model } | Select-Object -First 1
    if ($hit -and $hit.context_length) { $ctx = [int]$hit.context_length }
}
# A self-hosted server must never fall through to Claude Code's 1M default (it would overflow the real window).
if ($selfHosted -and (-not $ctx)) { $ctx = 131072; Write-Warning "No context size for '$model'; defaulting to $ctx. Set `"ctx`" for it in config.json." }
# Claude Code reads CLAUDE_CODE_MAX_CONTEXT_TOKENS once, now. Switching between a self-hosted model and a
# larger-context OpenRouter model with /model mid-session does NOT update it; relaunch to change the limit.

# ---- environment for this process only ----
Remove-Item Env:ANTHROPIC_API_KEY, Env:ANTHROPIC_MODEL, Env:ANTHROPIC_DEFAULT_OPUS_MODEL, Env:ANTHROPIC_DEFAULT_SONNET_MODEL, Env:CLAUDE_CODE_SUBAGENT_MODEL -ErrorAction SilentlyContinue
$env:CLAUDE_CONFIG_DIR             = $cfgDir
$env:ANTHROPIC_BASE_URL            = $router
$env:ANTHROPIC_AUTH_TOKEN          = 'claude-p'
$env:ANTHROPIC_API_KEY             = ''
$env:ANTHROPIC_DEFAULT_HAIKU_MODEL = 'current'   # background calls follow whatever model you're on
$env:ANTHROPIC_SMALL_FAST_MODEL    = 'current'
$env:CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = '1'
$env:ENABLE_CLAUDEAI_MCP_SERVERS   = 'false'
if ($ctx) { $env:CLAUDE_CODE_MAX_CONTEXT_TOKENS = "$ctx" } else { Remove-Item Env:CLAUDE_CODE_MAX_CONTEXT_TOKENS -ErrorAction SilentlyContinue }

$isPrint = ($ClaudeArgs -contains '-p') -or ($ClaudeArgs -contains '--print')

# ---- thinking pane (in-TUI, preferred) ----
# The `thinking-pane` mod tails thinking.log into a pane beside the chat (no separate window to lose).
# Loaded via --plugin-dir for self-hosted, interactive sessions; reopen it with /thinkingwindow.
# Opt out: config.json "thinkingPane": false, or CLAUDE_P_NO_THINK_PANE=1 (then the conhost window is used instead).
$thinkPaneDir = Join-Path $dir 'mods\thinking-pane'
$wantThinkPane = $selfHosted -and -not $isPrint -and -not $env:CLAUDE_P_NO_THINK_PANE -and (Test-Path $thinkPaneDir) -and
                 -not ($userCfg -and $userCfg.PSObject.Properties['thinkingPane'] -and $userCfg.thinkingPane -eq $false)
if ($wantThinkPane) { $ClaudeArgs += @('--plugin-dir', $thinkPaneDir) }

# ---- thinking window (fallback) ----
# When the pane is off, open a separate viewer window that tails thinking.log instead (Claude Code can't
# render a self-hosted model's thinking inline; see CLAUDE.md). One window serves all sessions; it closes
# when the last session exits. Classic conhost, not Windows Terminal. Opt out: config.json "thinkingWindow": false,
# or CLAUDE_P_NO_THINK_WINDOW=1.
function Get-ThinkViewer {
    try { $vp = [int](Get-Content $thinkPid -Raw -ErrorAction Stop).Trim(); return Get-Process -Id $vp -ErrorAction Stop } catch { return $null }
}
$wantThinkWin = $selfHosted -and -not $isPrint -and -not $wantThinkPane -and -not $env:CLAUDE_P_NO_THINK_WINDOW -and
                -not ($userCfg -and $userCfg.PSObject.Properties['thinkingWindow'] -and $userCfg.thinkingWindow -eq $false)
if ($wantThinkWin -and -not (Get-ThinkViewer)) {
    try {
        $env:CLAUDE_P_THINK_AUTO = '1'   # inherited by the viewer only; removed again below
        Start-Process -FilePath 'conhost.exe' -ArgumentList "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" --thinking" | Out-Null
    } catch { Write-Warning "Could not open the thinking window: $_. Run 'claude-p --thinking' in another terminal." }
    finally { Remove-Item Env:CLAUDE_P_THINK_AUTO -ErrorAction SilentlyContinue }
}

Write-Host "claude-p -> $model  (switch with /model)" -ForegroundColor Green
try {
    & claude @ClaudeArgs
    $code = $LASTEXITCODE
} finally {
    $left = $null
    try { $left = (Invoke-WebRequest "$router/detach" -Method Post -UseBasicParsing -TimeoutSec 15).Content } catch {}
    # Last session gone: close the auto-opened thinking window (a manual `claude-p --thinking` writes no pid file).
    # Count live claude-p launcher processes rather than trusting the router's attach count, which drifts
    # when a session's window is closed with X (no detach).
    $others = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ProcessId -ne $PID -and "$($_.CommandLine)" -like '*claude-p.ps1*' -and "$($_.CommandLine)" -notlike '*--thinking*' })
    if ($others.Count -eq 0 -or "$left".Trim() -eq '0') {
        $v = Get-ThinkViewer
        if ($v) { Stop-Process -Id $v.Id -Force -ErrorAction SilentlyContinue }
        Remove-Item $thinkPid -ErrorAction SilentlyContinue
    }
}
exit $code
