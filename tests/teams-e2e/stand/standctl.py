#!/usr/bin/env python3
"""Helper of the manual test stand (`./deploy.sh … teams`, docs/teams/TEST_STAND.md).

  standctl.py totp <state.json> <email>
      The current TOTP code of somebody the stand's "browser" enrolled, the
      seconds it is still good for, and the secret (to add the account to a
      real authenticator app). Reads the state only; marks nothing as used.

  standctl.py cert <email> <password> <dir> <device-name>
      A person gets a team user certificate the way a Terminal does (login
      started, approved in the "browser" with password + TOTP and the code,
      device key from ssh-keygen, proof of possession), for plain OpenSSH.
      Writes <dir>/id_ed25519 and <dir>/id_ed25519-cert.pub; the key is kept
      and the device reused on a later call. Prints the certificate's JSON.
      Keeps the device-bound session in <dir>/session.json for `ticket`.
      Environment: TEAMCTL_URL, TEAMCTL_STATE (that person's browser state).

  standctl.py ticket <dir> <server> <os-user>
      A one-time connection ticket for the gateway (POST
      /api/v1/me/gateway-tickets with the session `cert` kept), printed alone:
      plain ssh asks for it after the certificate. Environment: TEAMCTL_URL.

  standctl.py typed <cols> <rows> <program> [args…]
      Runs the program on a pseudo-terminal of that size and types the lines
      of standard input into it the way a person would (key by key, a pause
      after each line), then `exit`. For a recorded SSH session that is
      worth watching. STANDCTL_SECRET, when set, is typed first without
      the pauses (an answer to a prompt before the session, such as the
      gateway ticket). Exits with the program's status.

Standard library, OpenSSH's ssh-keygen and ../teamctl.py only.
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
HERE = os.path.dirname(os.path.abspath(__file__))


def die(message):
    print(f"standctl: {message}", file=sys.stderr)
    sys.exit(1)


def cmd_totp(state_file, email):
    os.environ.setdefault("TEAMCTL_URL", "http://127.0.0.1:1")
    os.environ["TEAMCTL_STATE"] = state_file
    sys.path.insert(0, os.path.dirname(HERE))
    import teamctl  # noqa: E402

    entry = teamctl.load_state().get("totp", {}).get(email)
    if not entry:
        die(f"{email} has no authenticator in {state_file}")
    now = time.time()
    print(
        json.dumps(
            {
                "code": teamctl.totp(entry["secret"], now),
                "validForSecs": 30 - int(now) % 30,
                "next": teamctl.totp(entry["secret"], now + 30),
                "secret": entry["secret"],
            }
        )
    )


def cmd_cert(email, password, directory, device_name):
    sys.path.insert(0, os.path.dirname(HERE))
    import teamctl  # noqa: E402

    base = os.environ["TEAMCTL_URL"].rstrip("/")

    def call(method, path, body=None, token=None):
        headers = {}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        if token:
            headers["Authorization"] = f"Bearer {token}"
        req = urllib.request.Request(base + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return resp.status, json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}")

    os.makedirs(directory, exist_ok=True)
    status, started = call("POST", "/api/v1/auth/login/start", {"client": "cli", "clientVersion": "stand"})
    if status != 200:
        die(f"login start: HTTP {status} {started}")
    saved = sys.stdout
    sys.stdout = open(os.devnull, "w")
    try:
        # The person is set up already: password and a code, then the user code.
        teamctl.cmd_approve(email, password, password, started["verificationUrl"], started["userCode"])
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
    fd = os.open(os.path.join(directory, "session.json"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump({"token": token}, f)
    key = os.path.join(directory, "id_ed25519")
    if not os.path.exists(key):
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", email, "-f", key], check=True)
    with open(key + ".pub", encoding="utf-8") as f:
        public_key = f.read().strip()
    status, device = call(
        "POST", "/api/v1/devices", {"name": device_name, "platform": "linux", "publicKey": public_key}, token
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


def cmd_ticket(directory, server, os_user):
    with open(os.path.join(directory, "session.json"), encoding="utf-8") as f:
        token = json.load(f)["token"]
    body = json.dumps({"serverId": server, "osUser": os_user}).encode()
    req = urllib.request.Request(
        os.environ["TEAMCTL_URL"].rstrip("/") + "/api/v1/me/gateway-tickets",
        data=body,
        method="POST",
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            print(json.loads(resp.read())["ticket"])
    except urllib.error.HTTPError as e:
        die(f"gateway ticket: HTTP {e.code} {e.read().decode(errors='replace')}")


def cmd_typed(cols, rows, argv):
    import fcntl
    import pty
    import select
    import struct
    import termios

    lines = sys.stdin.read().splitlines()
    pid, fd = pty.fork()
    if pid == 0:
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", int(rows), int(cols), 0, 0))
        os.execvp(argv[0], argv)

    def drain(seconds):
        """Reads what the program prints for that long; False once it is gone."""
        end = time.time() + seconds
        while True:
            left = end - time.time()
            if left <= 0:
                return True
            ready, _, _ = select.select([fd], [], [], left)
            if ready:
                try:
                    if not os.read(fd, 65536):
                        return False
                except OSError:
                    return False

    alive = drain(2.5)
    secret = os.environ.get("STANDCTL_SECRET")
    if secret and alive:
        os.write(fd, secret.encode() + b"\r")
        alive = drain(2.5)
    for line in lines + ["exit"]:
        if not alive:
            break
        for ch in line:
            os.write(fd, ch.encode())
            alive = drain(0.04)
        os.write(fd, b"\r")
        alive = drain(1.5)
    if alive:
        drain(15)
    _, status = os.waitpid(pid, 0)
    sys.exit(os.waitstatus_to_exitcode(status))


def main():
    if len(sys.argv) >= 5 and sys.argv[1] == "typed":
        cmd_typed(sys.argv[2], sys.argv[3], sys.argv[4:])
    elif len(sys.argv) == 4 and sys.argv[1] == "totp":
        cmd_totp(*sys.argv[2:])
    elif len(sys.argv) == 6 and sys.argv[1] == "cert":
        cmd_cert(*sys.argv[2:])
    elif len(sys.argv) == 5 and sys.argv[1] == "ticket":
        cmd_ticket(*sys.argv[2:])
    else:
        die(__doc__)


if __name__ == "__main__":
    main()
