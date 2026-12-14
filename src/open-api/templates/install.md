# Connect a local Agent to OmniBox

Follow these steps to connect this local Agent to OmniBox (`${OBB_BASE_URL}`). Do not install a CLI and never print or log the API key.

## 1. Check and start

Confirm the guide was fetched from the configured HTTPS origin `${OBB_BASE_URL}`.
Use the shared `~/.secrets/omnibox.env`. If changing servers, confirm with the user
before sending any existing credential to another server. On Windows, first restrict
the secrets and temporary directories to the current account via NTFS ACLs.

Save the Python 3.9+ block below as setup.py in a new private temporary directory.
Keep that directory across turns. Never display .pending, raw API responses or keys.
Run `python3 setup.py start` (Windows: `py -3 setup.py start`).
This checks the existing credential; a verified summary means skip to Step 3.
Only a missing key or HTTP 401 starts a session at `${OBB_BASE_URL}/api/v1/agent-session/start`.
For other failures stop. Send the returned URL and confirmation code immediately.
Ask the user to sign in, compare codes, confirm access and reply “已授权” (“Authorized”)
within 10 minutes. **End the turn now. Do not wait, loop or poll in the background.**

## 2. Finish only after the user replies

Run `python3 setup.py finish` once per explicit confirmation. Never call poll separately.
- pending: tell the user to finish authorization and reply again. End the turn.
- expired or denied: ask whether to start again. Do not restart automatically.
- consumed: check saved credentials and API key management before starting again.
- Verified summary: continue to Step 3. On any error stop; do not claim success.

```python
import json, os, re, sys, tempfile, urllib.request, urllib.error
from pathlib import Path

BASE = "${OBB_BASE_URL}"
ENV = Path.home() / ".secrets" / "omnibox.env"
SESSION = Path(__file__).with_name(".pending")
NAME = "OMNIBOX_OPEN_API_KEY"
ASSIGN = re.compile(r"^\s*(?:export\s+)?OMNIBOX_OPEN_API_KEY\s*=")

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None

def call(route, data=None, key=None):
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Authorization"] = "Bearer " + key
    body = json.dumps(data).encode() if data is not None else None
    req = urllib.request.Request(BASE + route, body, headers)
    with urllib.request.build_opener(NoRedirect()).open(req, timeout=15) as res:
        return json.load(res)

def write(target, text):
    fd, tmp = tempfile.mkstemp(dir=target.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf8", newline="") as f:
            f.write(text)
        os.chmod(tmp, 0o600)
        os.replace(tmp, target)
    finally:
        Path(tmp).unlink(missing_ok=True)

def verify(key):
    info = call("/open/api/v1/api-keys/info", key=key)
    attrs = info["api_key"]["attrs"]
    print(json.dumps({"namespace": info["namespace"]["name"],
        "scope": attrs.get("resource_scope"), "root": attrs.get("root_resource_id"),
        "permissions": attrs["permissions"],
        "remaining_24h": (info.get("open_api_requests_quota") or {}).get("remaining")}))

def read_env():
    if ENV.is_symlink() or ENV.parent.is_symlink():
        sys.exit("Refusing a linked credential path.")
    return ENV.read_bytes().decode("utf8") if ENV.exists() else ""

def main(mode):
    original = read_env()
    ENV.parent.mkdir(mode=0o700, exist_ok=True)
    os.chmod(ENV.parent, 0o700)
    if ENV.exists():
        os.chmod(ENV, 0o600)
    lines = original.splitlines(keepends=True)
    if mode == "start":
        keys = [line.split("=",1)[1].strip().strip("'\x22") for line in lines if ASSIGN.match(line)]
        if keys and keys[-1]:
            try:
                return verify(keys[-1])
            except urllib.error.HTTPError as e:
                if e.code != 401:
                    raise
                print("Existing key expired.")
        result = call("/api/v1/agent-session/start", {})
        write(SESSION, json.dumps({k:result[k] for k in ("session_id","poll_token")}))
        print(BASE + result["login_url"], result["confirm_code"])
        return
    if mode != "finish" or SESSION.is_symlink() or not SESSION.is_file():
        sys.exit("No pending session. Request a new link.")
    reply = call("/api/v1/agent-session/poll", json.loads(SESSION.read_text("utf8")))
    status = reply["status"]
    if status == "pending":
        print("pending")
        return
    if status in ("expired", "denied", "consumed"):
        SESSION.unlink()
        print(status)
        return
    if status != "approved" or not re.fullmatch(r"sk-[a-f0-9]{40}", reply["api_key"]):
        sys.exit("Invalid authorization response.")
    key = reply["api_key"]
    if read_env() != original:
        sys.exit("Credentials changed. Check API keys before restarting.")
    kept = "".join(line for line in lines if not ASSIGN.match(line))
    if kept and not kept.endswith("\n"):
        kept += "\n"
    write(ENV, kept + NAME + "=" + key + "\n")
    SESSION.unlink()
    verify(key)

if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except urllib.error.HTTPError as e:
        sys.exit(f"HTTP {e.code}. Stop and check access before retrying.")
    except Exception:
        sys.exit("Setup failed. Check network and file access. Use start to verify saved credentials.")
```

## 3. Create the local `omnibox-open-api` Skill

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

## 4. Report

After both verification and skill installation succeed, remove the temporary setup files.
Report the verified namespace, scope, permissions and remaining 24-hour quota only.
