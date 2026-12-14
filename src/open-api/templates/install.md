# Connect a local Agent to OmniBox

Follow these steps to connect this local Agent to OmniBox (`${OBB_BASE_URL}`). Do not install a CLI and never print or log the API key.

## 1. Check existing credentials

Check whether `~/.secrets/omnibox.env` (Windows: `%USERPROFILE%\.secrets\omnibox.env`) already contains `OMNIBOX_OPEN_API_KEY`.

If present, verify it with `GET ${OBB_BASE_URL}/open/api/v1/api-keys/info` (`Authorization: Bearer <key>`, free of quota):
- On HTTP 200: skip Step 2 and Step 3, keep the existing key, and proceed to Step 4.
- On HTTP 401: inform the user the saved key expired and continue to Step 2.
- On network/5xx errors: stop and report the error without overwriting the saved key.

## 2. Start an authorization session

Call `POST ${OBB_BASE_URL}/api/v1/agent-session/start` with body `{}`.

Keep `session_id` and `poll_token` in memory (or a private temp file), and **immediately send the user**:
- Authorization link: `${OBB_BASE_URL}` + `login_url`
- Confirmation code: `confirm_code`

Tell the user to open the link, sign in if needed, verify `confirm_code` matches, choose a namespace and permissions, and click Authorize.

## 3. Poll and save the API key silently

Poll `POST ${OBB_BASE_URL}/api/v1/agent-session/poll` with `{"session_id": "...", "poll_token": "..."}` (every 3s; if background polling is not supported or times out, ask the user to reply "已授权" after approving and poll again).

When `status == "approved"`, save `OMNIBOX_OPEN_API_KEY` into `~/.secrets/omnibox.env` without printing the key to stdout or chat. Example Python 3 helper:

```python
import json, os, urllib.request
from pathlib import Path

BASE = "${OBB_BASE_URL}"
ENV_FILE = Path.home() / ".secrets" / "omnibox.env"

def save_key(api_key: str) -> None:
    ENV_FILE.parent.mkdir(mode=0o700, exist_ok=True)
    os.chmod(ENV_FILE.parent, 0o700)
    lines = ENV_FILE.read_text("utf8").splitlines() if ENV_FILE.exists() else []
    lines = [l for l in lines if not l.lstrip().startswith(("OMNIBOX_OPEN_API_KEY=", "export OMNIBOX_OPEN_API_KEY="))]
    lines.append(f"OMNIBOX_OPEN_API_KEY={api_key}")
    ENV_FILE.write_text("\n".join(lines) + "\n", "utf8")
    os.chmod(ENV_FILE, 0o600)

def verify_and_print_summary(api_key: str) -> None:
    req = urllib.request.Request(f"{BASE}/open/api/v1/api-keys/info", headers={"Authorization": f"Bearer {api_key}"})
    with urllib.request.urlopen(req, timeout=15) as r:
        info = json.load(r)
    attrs = info["api_key"]["attrs"]
    print(json.dumps({
        "namespace": info["namespace"]["name"],
        "scope": attrs.get("resource_scope"),
        "permissions": attrs.get("permissions"),
        "remaining_24h": (info.get("open_api_requests_quota") or {}).get("remaining"),
    }, ensure_ascii=False))
```

On Windows, restrict `%USERPROFILE%\.secrets` to the current user via NTFS ACLs.
If `status` is `denied`, `expired`, or `consumed`, tell the user and ask before starting a new session.

## 4. Create the local `omnibox-open-api` Skill

Create `omnibox-open-api/SKILL.md` in the host's skill directory (default `~/.agents/skills/`, or `~/.claude/skills/` / `~/.codex/skills/` / `~/.openclaw/skills/`). Ask before overwriting if it already exists:

```markdown
---
name: omnibox-open-api
description: Search, read, save, and manage resources or ask AI in 小黑 OmniBox.
---
Before each use, fetch ${OBB_BASE_URL}/open/api/v1/SKILL.md without credentials.
Cache the content and ETag locally; send If-None-Match when cached and reuse on 304.
If fetching fails transiently, warn and fall back to the local cache.
Read OMNIBOX_OPEN_API_KEY from ~/.secrets/omnibox.env (Windows: %USERPROFILE%\.secrets\omnibox.env)
and send it as Bearer token only to ${OBB_BASE_URL}/open/api/v1/.
Never source the env file with shell tracing, print the key, or echo api_key.value.
Confirm exact targets with the user before any DELETE operation.
On 401 ask to reauthorize; on 403 explain missing permissions; on 429 report quota reset time.
```

## 5. Verify and report

Run `verify_and_print_summary` (never echo `api_key.value`) and tell the user setup succeeded with the connected namespace, scope, permissions, and remaining 24-hour quota.
