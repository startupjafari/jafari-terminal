#!/usr/bin/env python3
"""A browser for the OIDC check (oidc.sh), standard library only.

Follows redirects and keeps cookies like a browser, fills Keycloak's login
form, and lands back on the Team Server's callback.

  oidc_browser.py web     <team-url> <user> <password>
      sign in to the web admin through the IdP; prints /api/v1/me
  oidc_browser.py approve <team-url> <user> <password> <verification-url> <user-code>
      sign in through the IdP from the page a Terminal opened, then enter
      the code the Terminal shows and approve

Trust: SSL_CERT_FILE (the test CA).
"""

import html.parser
import http.cookiejar
import json
import sys
import urllib.parse
import urllib.request


class FormParser(html.parser.HTMLParser):
    """The first <form> with its action and its input fields."""

    def __init__(self):
        super().__init__()
        self.action = None
        self.fields = {}
        self.links = []
        self._in_form = False

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "form" and self.action is None:
            self.action = a.get("action")
            self._in_form = True
        elif tag == "input" and self._in_form and a.get("name"):
            self.fields[a["name"]] = a.get("value") or ""
        elif tag == "a" and a.get("href"):
            self.links.append(a["href"])

    def handle_endtag(self, tag):
        if tag == "form":
            self._in_form = False


def die(message):
    print(f"oidc_browser: {message}", file=sys.stderr)
    sys.exit(1)


class Browser:
    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        self.visited = []

    def go(self, url, data=None, headers=None):
        body = None
        hdrs = dict(headers or {})
        if isinstance(data, dict):
            body = urllib.parse.urlencode(data).encode()
            hdrs["Content-Type"] = "application/x-www-form-urlencoded"
        req = urllib.request.Request(url, data=body, headers=hdrs, method="POST" if body else "GET")
        try:
            with self.opener.open(req, timeout=30) as resp:
                self.visited.append(resp.geturl())
                return resp.status, resp.geturl(), resp.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            self.visited.append(e.geturl())
            return e.code, e.geturl(), e.read().decode("utf-8", "replace")

    def cookie(self, name):
        for c in self.jar:
            if c.name == name:
                return c.value
        return None

    def idp_sign_in(self, start_url, user, password):
        """start_url → IdP login form → credentials → back at the callback."""
        status, url, page = self.go(start_url)
        if status != 200 or "kc-form-login" not in page:
            die(f"expected the IdP's login form, got HTTP {status} at {url}")
        form = FormParser()
        form.feed(page)
        action = urllib.parse.urljoin(url, form.action)
        fields = dict(form.fields)
        fields.update({"username": user, "password": password})
        status, url, page = self.go(action, fields)
        if status != 200 or "/auth/oidc/callback" not in url:
            die(f"the IdP did not send us back to the callback: HTTP {status} at {url}: {page[:300]}")
        if not self.cookie("jts_session"):
            die(f"no session cookie after the callback: {page[:300]}")
        return page

    def api(self, base, method, path, body=None):
        headers = {}
        if method != "GET":
            _, _, text = self.go(base + "/api/v1/auth/csrf")
            headers["x-csrf-token"] = json.loads(text)["csrfToken"]
        req = urllib.request.Request(
            base + path,
            data=json.dumps(body).encode() if body is not None else None,
            headers={**headers, "Content-Type": "application/json"},
            method=method,
        )
        try:
            with self.opener.open(req, timeout=30) as resp:
                return resp.status, resp.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode()


def cmd_web(base, user, password):
    b = Browser()
    b.idp_sign_in(base + "/auth/oidc/start", user, password)
    status, text = b.api(base, "GET", "/api/v1/me")
    if status != 200:
        die(f"/api/v1/me: HTTP {status} {text}")
    me = json.loads(text)
    admin_status, _ = b.api(base, "GET", "/api/v1/admin/members")
    print(json.dumps({
        "me": me,
        "adminMembers": admin_status,
        "hosts": sorted({urllib.parse.urlparse(u).netloc for u in b.visited}),
    }))


def cmd_approve(base, user, password, verification_url, user_code):
    b = Browser()
    status, url, page = b.go(verification_url)
    if status != 200:
        die(f"the verification page: HTTP {status}")
    login_id = urllib.parse.parse_qs(urllib.parse.urlparse(verification_url).query)["login"][0]
    parser = FormParser()
    parser.feed(page)
    sso = [link for link in parser.links if link.startswith("/auth/oidc/start")]
    if not sso:
        die("the verification page offers no single sign-on link")
    page = b.idp_sign_in(urllib.parse.urljoin(base, sso[0].replace("&amp;", "&")), user, password)
    # The callback's own page leads back to the confirmation page.
    status, url, page = b.go(f"{base}/login?login={login_id}")
    if status != 200 or 'id="approve-code"' not in page:
        die(f"no confirmation page after signing in: HTTP {status}")
    status, text = b.api(
        base, "POST", "/api/v1/auth/login/approve",
        {"login": login_id, "approve": True, "userCode": user_code},
    )
    if status != 204:
        die(f"approve: HTTP {status} {text}")
    print(json.dumps({"approved": True, "sso": sso[0]}))


def main():
    if len(sys.argv) < 2:
        die(__doc__)
    {"web": cmd_web, "approve": cmd_approve}[sys.argv[1]](*sys.argv[2:])


if __name__ == "__main__":
    main()
