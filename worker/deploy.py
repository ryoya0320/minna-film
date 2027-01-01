#!/usr/bin/env python3
"""Deploy みんなフィルム API Worker + KV via Cloudflare API (custom.cloudflare connector).
No secrets in this file: auth is injected by the connector credential helper."""
import json, pathlib, sys, urllib.request, uuid

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

API = "https://api.cloudflare.com/client/v4"
ALLOWED = ["api.cloudflare.com"]
SCRIPT_NAME = "minna-film-api"
KV_TITLE = "MINNA_FILM"
WORKER_JS = pathlib.Path(__file__).with_name("worker.js")

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")

opener = urllib.request.build_opener(NoRedirect())

def call(method, path, body=None, headers=None, raw=False):
    data = body
    hdrs = dict(headers or {})
    if body is not None and not raw:
        data = json.dumps(body).encode()
        hdrs["Content-Type"] = "application/json"
    req = urllib.request.Request(API + path, data=data, method=method)
    for k, v in hdrs.items():
        req.add_header(k, v)
    add_surrogate_to_request(req, "custom.cloudflare", allowed_hosts=ALLOWED)
    try:
        with opener.open(req, timeout=60) as resp:
            return read_json_response(resp)
    except urllib.error.HTTPError as e:
        try:
            return json.loads(e.read().decode())
        except Exception:
            raise

def main():
    accounts = call("GET", "/accounts")
    if not accounts.get("success") or not accounts.get("result"):
        print("accounts failed", json.dumps(accounts)[:500]); sys.exit(1)
    acct = accounts["result"][0]["id"]
    print("account:", accounts["result"][0].get("name"))

    sub = call("GET", f"/accounts/{acct}/workers/subdomain")
    subdomain = (sub.get("result") or {}).get("subdomain") if sub.get("success") else None
    print("subdomain:", subdomain)
    if not subdomain:
        print("no workers.dev subdomain"); sys.exit(1)

    # KV namespace (reuse if exists)
    ns_list = call("GET", f"/accounts/{acct}/storage/kv/namespaces?per_page=100")
    ns_id = None
    for ns in (ns_list.get("result") or []):
        if ns.get("title") == KV_TITLE:
            ns_id = ns["id"]; break
    if not ns_id:
        created = call("POST", f"/accounts/{acct}/storage/kv/namespaces", {"title": KV_TITLE})
        print("create KV:", created.get("success"))
        if not created.get("success"):
            print(json.dumps(created)[:800]); sys.exit(1)
        ns_id = created["result"]["id"]
    print("KV namespace ready:", ns_id[:6] + "…")

    metadata = {
        "main_module": "worker.js",
        "compatibility_date": "2026-01-01",
        "bindings": [
            {"type": "kv_namespace", "name": "MINNA", "namespace_id": ns_id},
            {"type": "durable_object_namespace", "name": "AUTH", "class_name": "AuthStore"},
        ],
        "migrations": {"old_tag": "v1", "new_tag": "v1", "steps": []},
    }
    # 管理者コードのハッシュはリポジトリ外のファイルから読み、secret bindingで渡す
    import os
    admin_hash = os.environ.get("MINNA_ADMIN_HASH", "")
    secret_file = pathlib.Path.home() / "workspace/projects/.minna-film-admin.json"
    if not admin_hash and secret_file.exists():
        try:
            admin_hash = json.loads(secret_file.read_text()).get("sha256", "")
        except Exception:
            admin_hash = ""
    if admin_hash:
        metadata["bindings"].append(
            {"type": "secret_text", "name": "ADMIN_CODE_HASH", "text": admin_hash})
        print("admin secret binding: set")
    else:
        print("admin secret binding: NOT set (admin disabled)")
    boundary = uuid.uuid4().hex
    body = b""
    body += f"--{boundary}\r\nContent-Disposition: form-data; name=\"metadata\"\r\nContent-Type: application/json\r\n\r\n".encode() + json.dumps(metadata).encode() + b"\r\n"
    body += f"--{boundary}\r\nContent-Disposition: form-data; name=\"worker.js\"; filename=\"worker.js\"\r\nContent-Type: application/javascript+module\r\n\r\n".encode() + WORKER_JS.read_bytes() + b"\r\n"
    body += f"--{boundary}--\r\n".encode()
    up = call("PUT", f"/accounts/{acct}/workers/scripts/{SCRIPT_NAME}", body,
              {"Content-Type": f"multipart/form-data; boundary={boundary}"}, raw=True)
    print("upload script:", up.get("success"))
    if not up.get("success"):
        print(json.dumps(up)[:1000]); sys.exit(1)

    en = call("POST", f"/accounts/{acct}/workers/scripts/{SCRIPT_NAME}/subdomain", {"enabled": True})
    print("enable subdomain route:", en.get("success"))
    print("WORKER_URL:", f"https://{SCRIPT_NAME}.{subdomain}.workers.dev")

if __name__ == "__main__":
    main()
