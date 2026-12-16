# Connect a local Agent to OmniBox

Follow these steps to connect this local Agent to OmniBox (`${OBB_BASE_URL}`). Do not install a CLI and never print or log the API key.

## 1. Check and start

Confirm the guide was fetched from the configured HTTPS endpoint `${OBB_OPEN_API_BASE_URL}/v1/install.md` or its same-site alias `${OBB_BASE_URL}/open/api/v1/install.md`.
Use the shared `~/.secrets/omnibox.env`. If changing servers, confirm with the user
before sending any existing credential to another server. On Windows, first restrict
the secrets and temporary directories to the current account via NTFS ACLs.

Use curl first or GNU Wget as fallback. No Python, jq or CLI installation.
Save only the relevant block in a new private, user-only temporary directory. Keep
that directory across turns and run from it. Never display .pending, raw responses
or keys. Never enable tracing. Stop on any command failure.

- macOS, Linux or WSL: save setup.sh and run `sh setup.sh start`.
- Windows: save setup.ps1 and run `.\setup.ps1 start` in PowerShell, with curl.exe or GNU wget.exe.
This checks the existing credential; a verified summary means skip to Step 3.
Only a missing key or HTTP 401 starts a session at `${OBB_BASE_URL}/api/v1/agent-session/start`.
For other failures stop. Send the returned URL and confirmation code immediately.
Ask the user to sign in, compare codes, confirm access and reply “已授权” (“Authorized”)
within 10 minutes. **End the turn now. Do not wait, loop or poll in the background.**

## 2. Finish only after the user replies

Run `sh setup.sh finish` or `.\setup.ps1 finish` once per explicit confirmation. Never call poll separately.
- pending: tell the user to finish authorization and reply again. End the turn.
- expired or denied: ask whether to start again. Do not restart automatically.
- consumed: check saved credentials and API key management before starting again.
- Verified summary: continue to Step 3. On any error stop; do not claim success.

### macOS, Linux, WSL

```sh
#!/bin/sh
set +x
set -eu
umask 077
base='${OBB_BASE_URL}'
dir="$HOME/.secrets"
envfile="$dir/omnibox.env"
state=./.pending
[ ! -L "$dir" ] && [ ! -L "$envfile" ] && [ ! -L "$state" ] || exit 1
mkdir -p "$dir"
chmod 700 "$dir"
tmp=$(mktemp -d "$dir/.connect.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
if [ -f "$envfile" ]; then chmod 600 "$envfile"; cp "$envfile" "$tmp/original"; else : > "$tmp/original"; fi
request() {
  url="$1"
  if command -v curl >/dev/null; then
    shift
    status=$(curl -q -sS --max-time 20 -w '%{http_code}' -o "$tmp/out" "$@" "$url")
  else
    if [ "$2" = -H ] && [ "$3" = "@$tmp/header" ]; then
      sed 's/^/header = /' "$tmp/header" > "$tmp/config"
      set -- "--config=$tmp/config"
    else
      set -- --header='Content-Type: application/json' "--post-file=${5#@}"
    fi
    rc=0
    wget --tries=1 --timeout=20 --max-redirect=0 -S -O "$tmp/out" "$@" "$url" 2>"$tmp/http" || rc=$?
    status=$(awk '/^  HTTP\//{s=$2} END{print s}' "$tmp/http")
    [ "$rc" = 0 ] || [ "$status" = 401 ] || exit 1
  fi
}
verify() {
  printf 'Authorization: Bearer %s\n' "$key" > "$tmp/header"
  request '${OBB_OPEN_API_BASE_URL}/v1/api-keys/info/summary' -H "@$tmp/header"
  case "$status" in
    200) cat "$tmp/out"; exit 0;;
    401) [ "$1" = start ] || exit 1;;
    *) echo "Verification failed: HTTP $status"; exit 1;;
  esac
}
case "$1" in
  start)
    key=$(sed -nE 's/^[[:space:]]*(export[[:space:]]+)?OMNIBOX_OPEN_API_KEY[[:space:]]*=[[:space:]]*//p' "$tmp/original" | tail -1 | tr -d '\r"\047')
    if [ -n "$key" ]; then
      printf '%s\n' "$key" | grep -Eq '^sk-[0-9a-f]{40}$' || exit 1
      verify start
    fi
    printf '{}' > "$tmp/body"
    request "$base/api/v1/agent-session/start/text" -H 'Content-Type: application/json' --data-binary "@$tmp/body"
    [ "$status" = 201 ] || exit 1
    sed -n '3p' "$tmp/out" > "$state"
    printf '%s' "$base"
    head -2 "$tmp/out";;
  finish)
    request "$base/api/v1/agent-session/poll/env" -H 'Content-Type: application/json' --data-binary "@$state"
    [ "$status" = 201 ] || exit 1
    line=$(cat "$tmp/out")
    case "$line" in
      pending) echo pending; exit 0;;
      expired|denied|consumed) rm -f "$state"; echo "$line"; exit 0;;
    esac
    [ "$(wc -l < "$tmp/out" | tr -d ' ')" = 1 ] && grep -Eq '^OMNIBOX_OPEN_API_KEY=sk-[a-f0-9]{40}$' "$tmp/out" || exit 1
    key=${line#*=}
    awk '!/^[[:space:]]*(export[[:space:]]+)?OMNIBOX_OPEN_API_KEY[[:space:]]*=/' "$tmp/original" > "$tmp/new"
    cat "$tmp/out" >> "$tmp/new"
    [ ! -e "$envfile" ] || cmp -s "$envfile" "$tmp/original" || exit 1
    mv "$tmp/new" "$envfile"
    rm -f "$state"
    verify finish;;
  *) exit 1;;
esac
```

### Windows PowerShell

```powershell
param([ValidateSet('start','finish')][string]$Mode)
$ErrorActionPreference = 'Stop'
$base = '${OBB_BASE_URL}'
$dir = Join-Path $HOME '.secrets'
$file = Join-Path $dir 'omnibox.env'
$state = Join-Path $PSScriptRoot '.pending'
$utf8 = [Text.UTF8Encoding]::new($false)
[void][IO.Directory]::CreateDirectory($dir)
foreach ($p in @($dir,$file,$state)) {
  if ((Test-Path -LiteralPath $p) -and ((Get-Item -Force -LiteralPath $p).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Linked paths not supported' }
}
$tmp = Join-Path $dir ([IO.Path]::GetRandomFileName())
[void][IO.Directory]::CreateDirectory($tmp)
$outfile = Join-Path $tmp 'response'
function Request-Once($url,$bodyFile,$key) {
  $header = Join-Path $tmp 'header'
  if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
    $options = @('-q','-sS','--max-time','20','-o',$outfile,'-w','%{http_code}')
    if ($key) {
      [IO.File]::WriteAllText($header,"Authorization: Bearer $key",$utf8)
      $options += @('-H',"@$header")
    } else { $options += @('-H','Content-Type: application/json','--data-binary',"@$bodyFile") }
    $code = & curl.exe @options $url
    if ($LASTEXITCODE -ne 0) { throw 'Network error' }
    return $code
  }
  $options = @('--tries=1','--timeout=20','--max-redirect=0','-S','-O',$outfile)
  if ($key) {
    [IO.File]::WriteAllText($header,"header = Authorization: Bearer $key",$utf8)
    $options += "--config=$header"
  } else { $options += @('--header=Content-Type: application/json',"--post-file=$bodyFile") }
  $log = Join-Path $tmp 'http'
  $ErrorActionPreference = 'Continue'
  & wget.exe @options $url 2>$log
  $rc = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  $code = [regex]::Match([IO.File]::ReadAllText($log),'HTTP/\S+\s+(\d{3})').Groups[1].Value
  if ($rc -ne 0 -and $code -ne '401') { throw 'Request failed' }
  return $code
}
try {
  $original = if ([IO.File]::Exists($file)) { [IO.File]::ReadAllText($file) } else { '' }
  $pattern = '(?m)^[ \t]*(?:export[ \t]+)?OMNIBOX_OPEN_API_KEY[ \t]*=[ \t]*([^\r\n]*)\r?\n?'
  $entries = [regex]::Matches($original,$pattern)
  if ($Mode -eq 'start') {
    if ($entries.Count) {
      $key = $entries[-1].Groups[1].Value.Trim().Trim([char]34,[char]39)
      if ($key -cnotmatch '^sk-[a-f0-9]{40}$') { throw 'Invalid key format' }
      $code = Request-Once '${OBB_OPEN_API_BASE_URL}/v1/api-keys/info/summary' $null $key
      if ($code -eq '200') { [IO.File]::ReadAllText($outfile); return }
      if ($code -ne '401') { throw "Verification failed: $code" }
    }
    $body = Join-Path $tmp 'body'
    [IO.File]::WriteAllText($body,'{}',$utf8)
    if ((Request-Once "$base/api/v1/agent-session/start/text" $body) -ne '201') { throw 'Start failed' }
    $rows = [IO.File]::ReadAllLines($outfile)
    if ($rows.Count -ne 3) { throw 'Invalid session' }
    [IO.File]::WriteAllText($state,$rows[2],$utf8)
    $base + $rows[0]
    $rows[1]
    return
  }
  if ((Request-Once "$base/api/v1/agent-session/poll/env" $state) -ne '201') { throw 'Request failed' }
  $line = [IO.File]::ReadAllText($outfile).Trim()
  if ($line -eq 'pending') { 'pending'; return }
  if ($line -in @('expired','consumed','denied')) { [IO.File]::Delete($state); $line; return }
  if ($line -cnotmatch '^OMNIBOX_OPEN_API_KEY=(sk-[a-f0-9]{40})$') { throw 'Invalid response' }
  $key = $Matches[1]
  $new = Join-Path $tmp 'new'
  $rest = [regex]::Replace($original,$pattern,'')
  if ($rest -and !$rest.EndsWith([Environment]::NewLine)) { $rest += [Environment]::NewLine }
  [IO.File]::WriteAllText($new,$rest+$line+[Environment]::NewLine,$utf8)
  if ([IO.File]::Exists($file)) {
    if ([IO.File]::ReadAllText($file) -cne $original) { throw 'Credentials changed' }
    [IO.File]::Replace($new,$file,$null)
  } else { [IO.File]::Move($new,$file) }
  [IO.File]::Delete($state)
  if ((Request-Once '${OBB_OPEN_API_BASE_URL}/v1/api-keys/info/summary' $null $key) -ne '200') { throw 'Verification failed' }
  [IO.File]::ReadAllText($outfile)
} finally { Remove-Item -LiteralPath $tmp -Recurse -Force }
```

## 3. Create the local `omnibox-open-api` Skill

Create `omnibox-open-api/SKILL.md` in the host's skill directory (default `~/.agents/skills/`, or `~/.claude/skills/` / `~/.codex/skills/` / `~/.openclaw/skills/`). Ask before overwriting if it already exists:

```markdown
---
name: omnibox-open-api
description: Search, read, save, and manage resources or ask AI in 小黑 OmniBox.
---
Before each use, fetch ${OBB_OPEN_API_BASE_URL}/v1/SKILL.md without credentials.
Cache the content and ETag locally; send If-None-Match when cached and reuse on 304.
If fetching fails transiently, warn and fall back to the local cache.
Read OMNIBOX_OPEN_API_KEY from ~/.secrets/omnibox.env (Windows: %USERPROFILE%\.secrets\omnibox.env)
and send it as Bearer token only to ${OBB_OPEN_API_BASE_URL}/v1/.
Never source the env file with shell tracing, print the key, or echo api_key.value.
Confirm exact targets with the user before any DELETE operation.
On 401 ask to reauthorize; on 403 explain missing permissions; on 429 report quota reset time.
```

## 4. Report

After both verification and skill installation succeed, remove the temporary setup files.
Report the verified namespace, scope, permissions and remaining 24-hour quota only.
