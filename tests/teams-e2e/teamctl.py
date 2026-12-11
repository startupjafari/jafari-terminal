#!/usr/bin/env python3
"""Browser-side helper of tests/teams-e2e/run.sh.

Does what a person does in a browser, against the Team Server's real HTTP
API: the local sign-in steps (initial password -> new password -> TOTP
enrolment -> code), the cookie session with its CSRF token, admin calls, and
the page a Terminal's `verification_url` leads to. Standard library only.

State (session cookie, CSRF token, the authenticator secrets of the people
this "browser" enrolled) lives in $TEAMCTL_STATE (a JSON file).

  teamctl.py signin  <email> <initial-password> <new-password>
  teamctl.py again   <email> <password>               (a later sign-in: password + TOTP)
  teamctl.py approve <email> <initial-password> <new-password> <verification-url> <user-code>
  teamctl.py api     <METHOD> <path> [json-body]      (cookie + CSRF)
  teamctl.py raw     <METHOD> <path> [json-body] [--cookie] [--header K:V]...
  teamctl.py page    <url-or-path> [--cookie]

`api` prints the JSON answer and fails on a non-2xx status. `raw` prints
`<status>` on the first line and the body after it, and never fails.
"""

import base64
import hashlib
import hmac
import json
import os
import struct
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = os.environ["TEAMCTL_URL"].rstrip("/")
STATE_FILE = os.environ["TEAMCTL_STATE"]
COOKIE = "jts_session"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def load_state():
    try:
        with open(STATE_FILE, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return {}


def save_state(state):
    with open(STATE_FILE, "w", encoding="utf-8") as f:
        json.dump(state, f)
    os.chmod(STATE_FILE, 0o600)


def totp(secret_b32, at=None):
    """RFC 6238, SHA-1, 6 digits, 30 s."""
    key = base64.b32decode(secret_b32 + "=" * (-len(secret_b32) % 8), casefold=True)
    counter = int((at if at is not None else time.time()) // 30)
    digest = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code = struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF
    return f"{code % 1_000_000:06d}"


def request(method, path, body=None, headers=None, cookie=None):
    """Returns (status, headers, text)."""
    url = path if path.startswith("http") else BASE + path
    data = None
    hdrs = dict(headers or {})
    if body is not None:
        data = json.dumps(body).encode()
        hdrs["Content-Type"] = "application/json"
    if cookie:
        hdrs["Cookie"] = f"{COOKIE}={cookie}"
    req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    try:
        with OPENER.open(req, timeout=20) as resp:
            return resp.status, resp.headers, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read().decode("utf-8", "replace")


def session_cookie(headers):
    for value in headers.get_all("Set-Cookie") or []:
        name, _, rest = value.partition("=")
        if name.strip() == COOKIE:
            return rest.split(";", 1)[0]
    return None


def die(message):
    print(f"teamctl: {message}", file=sys.stderr)
    sys.exit(1)


def local_login(email, initial_password, new_password, login_id):
    """The multi-step local sign-in. Returns (final answer, headers)."""

    def attempt(password, code=None):
        status, headers, text = request(
            "POST",
            "/api/v1/auth/local",
            {"email": email, "password": password, "totp": code, "login": login_id},
        )
        if status != 200:
            die(f"local login of {email}: HTTP {status} {text}")
        return json.loads(text), headers

    if email in load_state().get("totp", {}):
        # Somebody who is already set up: password and a code, nothing else.
        return attempt(new_password, next_code(email))
    answer, headers = attempt(initial_password)
    password = initial_password
    if answer["status"] == "password_change_required":
        status, _, text = request(
            "POST",
            "/api/v1/auth/local/password",
            {
                "email": email,
                "currentPassword": initial_password,
                "newPassword": new_password,
                "totp": None,
            },
        )
        if status != 204:
            die(f"password change of {email}: HTTP {status} {text}")
        password = new_password
        answer, headers = attempt(password)
    else:
        die(f"{email}: an initial password must be changed first, got {answer['status']}")
    if answer["status"] != "totp_enroll_required":
        die(f"{email}: expected totp_enroll_required, got {answer['status']}")
    enrollment = answer["totpEnrollment"]
    if not enrollment["otpauthUrl"].startswith("otpauth://totp/"):
        die(f"{email}: unexpected otpauth URL")
    # A second factor is not optional: without a code nothing is granted.
    if session_cookie(headers):
        die(f"{email}: a session cookie before the second factor")
    answer, headers = attempt(password, totp(enrollment["secret"]))
    state = load_state()
    state.setdefault("totp", {})[email] = {
        "secret": enrollment["secret"],
        "usedStep": int(time.time() // 30),
    }
    save_state(state)
    return answer, headers


def next_code(email):
    """A code of the authenticator enrolled earlier; never the same one twice
    (the server refuses a replayed code)."""
    state = load_state()
    entry = state.get("totp", {}).get(email)
    if not entry:
        die(f"{email} has not enrolled an authenticator in this browser")
    while int(time.time() // 30) <= entry["usedStep"]:
        time.sleep(1)
    entry["usedStep"] = int(time.time() // 30)
    save_state(state)
    return totp(entry["secret"])


def cmd_again(email, password):
    """A later browser sign-in of somebody who is already set up."""
    status, headers, text = request(
        "POST",
        "/api/v1/auth/local",
        {"email": email, "password": password, "totp": next_code(email), "login": None},
    )
    if status != 200:
        die(f"sign-in of {email}: HTTP {status} {text}")
    answer = json.loads(text)
    cookie = session_cookie(headers)
    if answer["status"] != "ok" or not cookie or not answer.get("csrfToken"):
        die(f"sign-in of {email} did not end with a session: {answer}")
    state = load_state()
    state.update({"cookie": cookie, "csrf": answer["csrfToken"]})
    save_state(state)
    print(json.dumps({"status": answer["status"]}))


def cmd_signin(email, initial_password, new_password):
    answer, headers = local_login(email, initial_password, new_password, None)
    cookie = session_cookie(headers)
    if answer["status"] != "ok" or not cookie or not answer.get("csrfToken"):
        die(f"sign-in of {email} did not end with a session: {answer}")
    state = load_state()
    state.update({"cookie": cookie, "csrf": answer["csrfToken"]})
    save_state(state)
    # The same token is served to a page that was loaded later.
    status, _, text = request("GET", "/api/v1/auth/csrf", cookie=cookie)
    if status != 200 or json.loads(text)["csrfToken"] != answer["csrfToken"]:
        die("GET /api/v1/auth/csrf does not answer the session's CSRF token")
    print(json.dumps({"status": answer["status"]}))


def cmd_approve(email, initial_password, new_password, verification_url, user_code):
    parsed = urllib.parse.urlparse(verification_url)
    if parsed.path != "/login":
        die(f"verification_url does not lead to /login: {verification_url}")
    login_id = urllib.parse.parse_qs(parsed.query).get("login", [""])[0]
    if not login_id:
        die(f"no login id in {verification_url}")
    status, headers, page = request("GET", verification_url)
    if status != 200 or "text/html" not in headers.get("Content-Type", ""):
        die(f"the verification page answered HTTP {status}")
    # The page asks for the code; it must never show it (a link somebody
    # else sent would otherwise carry everything needed to approve it).
    if user_code in page or user_code.replace("-", "") in page:
        die("the verification page shows the user code of the client")
    if 'id="approve-code"' not in page:
        die("the verification page has no field for the code")
    if "<script>" in page or "'unsafe-inline'" in headers.get("Content-Security-Policy", ""):
        die("the verification page allows inline script")
    answer, headers = local_login(email, initial_password, new_password, login_id)
    # Proving who you are approves nothing: a separate, explicit answer with
    # the code typed from the app does.
    if answer["status"] != "confirm_required" or not answer.get("approvalToken"):
        die(f"signing in as {email} for a pending login: expected confirm_required, got {answer}")
    if session_cookie(headers):
        die("approving a Terminal login must not create a browser session")

    def confirm(code):
        return request(
            "POST",
            "/api/v1/auth/login/approve",
            {
                "login": login_id,
                "approve": True,
                "userCode": code,
                "approvalToken": answer["approvalToken"],
            },
        )

    status, _, text = confirm("XXXX-XXXX")
    if status != 400:
        die(f"a wrong code was not refused: HTTP {status} {text}")
    status, headers, text = confirm(user_code.lower().replace("-", " "))
    if status != 204:
        die(f"approving as {email}: HTTP {status} {text}")
    if session_cookie(headers):
        die("approving a Terminal login must not create a browser session")
    status, _, text = confirm(user_code)
    if 200 <= status < 300:
        die("the approval token worked twice")
    print(json.dumps({"status": "approved", "loginId": login_id}))


def cmd_api(method, path, body=None):
    state = load_state()
    if "cookie" not in state:
        die("not signed in: run signin first")
    headers = {}
    if method.upper() not in ("GET", "HEAD"):
        headers["x-csrf-token"] = state["csrf"]
    status, _, text = request(
        method.upper(), path, json.loads(body) if body else None, headers, state["cookie"]
    )
    if not 200 <= status < 300:
        die(f"{method} {path}: HTTP {status} {text}")
    print(text if text else "{}")


def cmd_raw(method, path, *rest):
    state = load_state()
    body, cookie, headers = None, None, {}
    args = list(rest)
    while args:
        arg = args.pop(0)
        if arg == "--cookie":
            cookie = state.get("cookie")
        elif arg == "--header":
            key, _, value = args.pop(0).partition(":")
            headers[key] = value.replace("@csrf", state.get("csrf", ""))
        else:
            body = json.loads(arg)
    status, resp_headers, text = request(method.upper(), path, body, headers, cookie)
    location = resp_headers.get("Location")
    print(status if not location else f"{status} {location}")
    print(text)


def cmd_page(url, *rest):
    state = load_state()
    cookie = state.get("cookie") if "--cookie" in rest else None
    status, headers, text = request("GET", url, cookie=cookie)
    location = headers.get("Location")
    print(status if not location else f"{status} {location}")
    print(text)


def main():
    commands = {
        "signin": cmd_signin,
        "again": cmd_again,
        "approve": cmd_approve,
        "api": cmd_api,
        "raw": cmd_raw,
        "page": cmd_page,
    }
    if len(sys.argv) < 2 or sys.argv[1] not in commands:
        die(__doc__)
    commands[sys.argv[1]](*sys.argv[2:])


if __name__ == "__main__":
    main()
