#!/usr/bin/env python3
"""Member side of tests/teams-e2e/gateway.sh: a person gets a team user
certificate the way a Terminal does, without the Terminal.

  gwmember.py cert <email> <initial-password> <new-password> <dir>
  gwmember.py ticket <dir> <server> <os-user> [<gateway-id>]

Starts a login (`/api/v1/auth/login/start`), approves it in a "browser"
(teamctl.py: password change, TOTP enrolment, the code), polls for the
bearer session, generates a device key with ssh-keygen, registers the
device, signs the proof with `ssh-keygen -Y sign` and asks for a
certificate. Writes <dir>/id_ed25519, <dir>/id_ed25519-cert.pub, the
bearer session of that device in <dir>/session (0600) and prints the issued
certificate's JSON (serial, principals, …).

`ticket` asks the Team Server, with that same device's session, for a
one-time connection ticket through the gateway (TD-042,
POST /api/v1/me/gateway-tickets) and prints its JSON: what a person using
plain `ssh` does before pasting the ticket at the gateway's prompt.
Standard library plus OpenSSH's ssh-keygen only.

Environment: TEAMCTL_URL, TEAMCTL_STATE (this person's browser state).
"""

import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

# Leave no __pycache__ next to the scripts.
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import teamctl  # noqa: E402  (same directory)

BASE = os.environ["TEAMCTL_URL"].rstrip("/")


def call(method, path, body=None, token=None):
    headers = {}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(BASE + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.status, json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def die(message):
    print(f"gwmember: {message}", file=sys.stderr)
    sys.exit(1)


def cmd_cert(email, initial, new, directory):
    os.makedirs(directory, exist_ok=True)
    status, started = call("POST", "/api/v1/auth/login/start", {"client": "cli", "clientVersion": "gw-e2e"})
    if status != 200:
        die(f"login start: HTTP {status} {started}")
    # The browser: sign in (password change + TOTP) and approve with the code.
    saved = sys.stdout
    sys.stdout = open(os.devnull, "w")
    try:
        teamctl.cmd_approve(email, initial, new, started["verificationUrl"], started["userCode"])
    finally:
        sys.stdout.close()
        sys.stdout = saved
    session = None
    for _ in range(60):
        status, polled = call("POST", "/api/v1/auth/login/poll", {"pollToken": started["pollToken"]})
        if status == 200 and polled.get("status") == "approved":
            session = polled["session"]
            break
        time.sleep(0.5)
    if not session:
        die("the login was not approved")
    token = session["token"]
    session_file = os.path.join(directory, "session")
    fd = os.open(session_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(token)
    key = os.path.join(directory, "id_ed25519")
    if os.path.exists(key):
        os.remove(key)
        os.remove(key + ".pub")
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", email, "-f", key], check=True)
    with open(key + ".pub", encoding="utf-8") as f:
        public_key = f.read().strip()
    status, device = call(
        "POST", "/api/v1/devices", {"name": "gw-e2e", "platform": "linux", "publicKey": public_key}, token
    )
    if status != 200:
        die(f"device registration: HTTP {status} {device}")
    status, nonce = call("POST", "/api/v1/certificates/nonce", None, token)
    if status != 200:
        die(f"nonce: HTTP {status} {nonce}")
    message = f"jafari-team-device-proof-v1\n{session['id']}\n{device['id']}\n{nonce['nonce']}"
    signed = subprocess.run(
        ["ssh-keygen", "-q", "-Y", "sign", "-f", key, "-n", "jafari-team-device-proof-v1"],
        input=message.encode(),
        capture_output=True,
        check=True,
    )
    status, issued = call(
        "POST",
        "/api/v1/certificates",
        {"deviceId": device["id"], "nonce": nonce["nonce"], "proof": signed.stdout.decode()},
        token,
    )
    if status != 200:
        die(f"certificate: HTTP {status} {issued}")
    with open(key + "-cert.pub", "w", encoding="utf-8") as f:
        f.write(issued["certificate"].strip() + "\n")
    issued["deviceId"] = device["id"]
    print(json.dumps(issued))


def cmd_ticket(directory, server, os_user, gateway=None):
    with open(os.path.join(directory, "session"), encoding="utf-8") as f:
        token = f.read().strip()
    body = {"serverId": server, "osUser": os_user}
    if gateway:
        body["gatewayId"] = gateway
    status, ticket = call("POST", "/api/v1/me/gateway-tickets", body, token)
    if status != 200:
        die(f"gateway ticket: HTTP {status} {ticket}")
    print(json.dumps(ticket))


def main():
    if len(sys.argv) == 6 and sys.argv[1] == "cert":
        cmd_cert(*sys.argv[2:])
    elif len(sys.argv) in (5, 6) and sys.argv[1] == "ticket":
        cmd_ticket(*sys.argv[2:])
    else:
        die(__doc__)


if __name__ == "__main__":
    main()
