#!/usr/bin/env python3
"""Deploy site/ to Cloudflare Pages via Wrangler.

The API token comes from the registered custom.cloudflare connection as a
surrogate; the real credential is swapped in by Muse's egress layer.
Usage: python3 deploy.py
Exit code 0 = deployed and live URL verified.
"""
import os
import re
import subprocess
import sys
import time
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request

ROOT = os.path.dirname(os.path.abspath(__file__))
ACCOUNT_ID = "c2518950ec8e8f9a73d99596ea668a4c"
PROJECT = "yt-clip-player"
WRANGLER_CANDIDATES = [
    os.path.expanduser("~/workspace/trend-site/node_modules/.bin/wrangler"),
    "wrangler",
]


def get_token():
    req = urllib.request.Request(
        "https://api.cloudflare.com/client/v4/user/tokens/verify")
    add_surrogate_to_request(req, "custom.cloudflare",
                             allowed_hosts=["api.cloudflare.com"])
    return req.headers.get("Authorization", "").replace("Bearer ", "", 1)


def wrangler_cmd():
    for c in WRANGLER_CANDIDATES:
        if os.path.exists(c):
            return [c]
    return ["npx", "-y", "wrangler"]


def run(cmd, env, timeout=600):
    p = subprocess.run(cmd, cwd=ROOT, env=env, capture_output=True,
                       text=True, timeout=timeout)
    out = re.sub(r'hsurr:[A-Za-z0-9_\-]+', '[surrogate]', p.stdout + p.stderr)
    return p.returncode, out


def main():
    env = dict(os.environ,
               CLOUDFLARE_API_TOKEN=get_token(),
               CLOUDFLARE_ACCOUNT_ID=ACCOUNT_ID,
               CI="true")
    w = wrangler_cmd()

    # プロジェクトが無ければ作成（既存ならエラーになるが無視してよい）
    rc, out = run(w + ["pages", "project", "create", PROJECT,
                       "--production-branch", "main"], env)
    print("project create:", "ok" if rc == 0 else "already exists or skipped")

    rc, out = run(w + ["pages", "deploy", "site",
                       "--project-name", PROJECT,
                       "--branch", "main",
                       "--commit-dirty=true"], env)
    print("\n".join(out.strip().splitlines()[-8:]))
    if rc != 0:
        print("DEPLOY FAILED")
        return 1

    urls = re.findall(r'https://[a-z0-9.\-]+\.pages\.dev', out)
    live = f"https://{PROJECT}.pages.dev/"
    candidates = list(dict.fromkeys(urls + [live]))
    for url in candidates:
        for attempt in range(6):
            try:
                req = urllib.request.Request(url, headers={
                    "User-Agent": "Mozilla/5.0 (Linux; Android 14) "
                                  "AppleWebKit/537.36 (KHTML, like Gecko) "
                                  "Chrome/126.0 Mobile Safari/537.36"})
                with urllib.request.urlopen(req, timeout=30) as resp:
                    body = resp.read().decode("utf-8", "replace")
                if resp.status == 200 and "YouTube区間プレイヤー" in body:
                    print(f"LIVE OK {url}")
                    return 0
            except Exception as e:
                print(f"check {url} attempt {attempt + 1}: {e}")
            time.sleep(5)
    print("DEPLOYED BUT LIVE CHECK FAILED")
    return 1


if __name__ == "__main__":
    sys.exit(main())
