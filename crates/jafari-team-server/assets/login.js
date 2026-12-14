// Login page of Jafari Team Server. Talks only to this origin's JSON API.

// Every page of the server: the web admin's theme and the brand panel's dots.
(function () {
  "use strict";
  // The theme the person chose in the web admin (same origin, app/theme.ts);
  // without one the CSS follows the OS.
  try {
    var theme = localStorage.getItem("jafari-team-admin.theme");
    if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  } catch (e) { /* storage unavailable: the OS preference */ }
  // The dots light up around the pointer (the web admin's BrandPanel). CSSOM,
  // not a style attribute: the page's CSP allows no inline style.
  var brand = document.getElementById("brand");
  if (!brand) return;
  function at(x, y) {
    brand.style.setProperty("--mx", x);
    brand.style.setProperty("--my", y);
  }
  brand.addEventListener("pointermove", function (e) {
    var r = brand.getBoundingClientRect();
    at(e.clientX - r.left + "px", e.clientY - r.top + "px");
  });
  brand.addEventListener("pointerleave", function () { at("-9999px", "-9999px"); });
})();

(function () {
  "use strict";
  var app = document.getElementById("app");
  if (!app) return;
  var loginId = app.dataset.login || null;
  var csrf = app.dataset.csrf || "";
  // After a local sign-in for a pending login: lets this page answer it once.
  var approvalToken = null;
  var errorBox = document.getElementById("error");
  // The page's language (the server picks it, http/lang.rs); English when absent.
  var messages = {};
  try { messages = JSON.parse(app.dataset.msg || "{}"); } catch (e) { messages = {}; }
  function m(key, english) { return messages[key] || english; }
  // An API error in the page's language where its code is known, else the server's text.
  function apiError(r, key, english, codes) {
    var code = r.data && r.data.code;
    if (code === "rate_limited") return m("rateLimited", "Too many attempts. Try again later.");
    if (codes && codes[code]) return m(codes[code][0], codes[code][1]);
    return (r.data && r.data.message) || m(key, english);
  }
  var SIGN_IN_CODES = { unauthorized: ["badCredentials", "Wrong email, password or code."] };

  function show(id) {
    ["signin", "newpassword", "done"].forEach(function (name) {
      var el = document.getElementById(name);
      if (el) el.hidden = name !== id;
    });
  }
  function fail(message) {
    if (errorBox) errorBox.textContent = message || "";
  }
  function done(title, text) {
    var t = document.getElementById("done-title");
    var p = document.getElementById("done-text");
    if (t) t.textContent = title;
    if (p) p.textContent = text;
    ["signin-box", "signin", "newpassword", "approve"].forEach(function (name) {
      var el = document.getElementById(name);
      if (el) el.hidden = true;
    });
    var d = document.getElementById("done");
    if (d) d.hidden = false;
    fail("");
  }
  function post(path, body, headers) {
    return fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: Object.assign({ "Content-Type": "application/json" }, headers || {}),
      body: JSON.stringify(body),
    }).then(function (res) {
      if (res.status === 204) return { ok: true, data: null };
      return res.json().then(
        function (data) { return { ok: res.ok, data: data }; },
        function () { return { ok: res.ok, data: null }; }
      );
    });
  }
  // WebAuthn: the server sends byte values as base64url.
  function fromB64url(text) {
    var b64 = text.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    var raw = atob(b64);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out.buffer;
  }
  function toB64url(buffer) {
    var bytes = new Uint8Array(buffer);
    var raw = "";
    for (var i = 0; i < bytes.length; i++) raw += String.fromCharCode(bytes[i]);
    return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  // The challenge of the last password step, for an account with keys.
  var keyChallenge = null;

  function busy(form, on) {
    Array.prototype.forEach.call(form.querySelectorAll("button"), function (b) { b.disabled = on; });
  }

  var signin = document.getElementById("signin");
  if (signin) {
    signin.addEventListener("submit", function (ev) {
      ev.preventDefault();
      fail("");
      busy(signin, true);
      var totp = signin.elements.totp.value.trim();
      post("/api/v1/auth/local", {
        email: signin.elements.email.value.trim(),
        password: signin.elements.password.value,
        totp: totp || null,
        login: loginId,
      }).then(function (r) {
        busy(signin, false);
        if (!r.ok) return fail(apiError(r, "signInFailed", "Sign-in failed.", SIGN_IN_CODES));
        var status = r.data.status;
        if (status === "confirm_required") {
          // Signed in; nothing is approved yet. Show the confirmation screen.
          approvalToken = r.data.approvalToken;
          var box = document.getElementById("signin-box");
          if (box) box.hidden = true;
          var confirmBox = document.getElementById("approve");
          if (confirmBox) confirmBox.hidden = false;
          var codeInput = document.getElementById("approve-code");
          if (codeInput) codeInput.focus();
        } else if (status === "ok") {
          window.location.assign("/");
        } else if (status === "totp_required") {
          document.getElementById("totp-row").hidden = false;
          keyChallenge = r.data.webauthn || null;
          var keyButton = document.getElementById("webauthn");
          if (keyButton) keyButton.hidden = !(keyChallenge && window.PublicKeyCredential);
          signin.elements.totp.focus();
        } else if (status === "totp_enroll_required") {
          document.getElementById("totp-row").hidden = false;
          document.getElementById("enroll").hidden = false;
          document.getElementById("enroll-secret").textContent = r.data.totpEnrollment.secret;
          document.getElementById("enroll-url").textContent = r.data.totpEnrollment.otpauthUrl;
          signin.elements.totp.focus();
        } else if (status === "password_change_required") {
          show("newpassword");
          document.getElementById("newpassword").elements.next.focus();
        }
      }, function () { busy(signin, false); fail(m("unreachable", "The server cannot be reached.")); });
    });
  }

  var keyButton = document.getElementById("webauthn");
  if (keyButton && signin) {
    keyButton.addEventListener("click", function () {
      if (!keyChallenge) return;
      fail("");
      var o = keyChallenge.publicKey;
      var options = {
        challenge: fromB64url(o.challenge),
        rpId: o.rpId,
        timeout: o.timeout,
        userVerification: o.userVerification,
        allowCredentials: o.allowCredentials.map(function (c) {
          return { type: c.type, id: fromB64url(c.id) };
        }),
      };
      // One challenge, one attempt: a new one comes with the next password step.
      keyChallenge = null;
      keyButton.hidden = true;
      busy(signin, true);
      navigator.credentials.get({ publicKey: options }).then(function (cred) {
        return post("/api/v1/auth/local/webauthn", {
          email: signin.elements.email.value.trim(),
          login: loginId,
          credential: {
            id: toB64url(cred.rawId),
            response: {
              clientDataJSON: toB64url(cred.response.clientDataJSON),
              authenticatorData: toB64url(cred.response.authenticatorData),
              signature: toB64url(cred.response.signature),
            },
          },
        });
      }).then(function (r) {
        busy(signin, false);
        if (!r.ok) {
          return fail(apiError(r, "keyRejected", "The security key was not accepted.", SIGN_IN_CODES));
        }
        if (r.data.status === "confirm_required") {
          approvalToken = r.data.approvalToken;
          var box = document.getElementById("signin-box");
          if (box) box.hidden = true;
          var confirmBox = document.getElementById("approve");
          if (confirmBox) confirmBox.hidden = false;
        } else if (r.data.status === "ok") {
          window.location.assign("/");
        } else if (r.data.status === "password_change_required") {
          show("newpassword");
        }
      }, function () {
        busy(signin, false);
        fail(m("keyNoAnswer", "The security key did not answer. Sign in again, or type the authenticator code."));
      });
    });
  }

  var newpassword = document.getElementById("newpassword");
  if (newpassword && signin) {
    newpassword.addEventListener("submit", function (ev) {
      ev.preventDefault();
      fail("");
      var next = newpassword.elements.next.value;
      if (next !== newpassword.elements.repeat.value) return fail(m("passwordsDiffer", "The passwords do not match."));
      busy(newpassword, true);
      post("/api/v1/auth/local/password", {
        email: signin.elements.email.value.trim(),
        currentPassword: signin.elements.password.value,
        newPassword: next,
        totp: null,
      }).then(function (r) {
        busy(newpassword, false);
        if (!r.ok) return fail(apiError(r, "passwordNotChanged", "The password was not changed."));
        signin.elements.password.value = next;
        show("signin");
        signin.requestSubmit();
      }, function () { busy(newpassword, false); fail(m("unreachable", "The server cannot be reached.")); });
    });
  }

  var confirmForm = document.getElementById("confirm");
  function answer(approve) {
    fail("");
    var code = confirmForm ? confirmForm.elements.code.value.trim() : "";
    if (approve && !code) return fail(m("typeCode", "Type the code your app shows."));
    var body = { login: loginId, approve: approve, userCode: approve ? code : null };
    var headers = {};
    if (approvalToken) body.approvalToken = approvalToken;
    else headers["X-CSRF-Token"] = csrf;
    if (confirmForm) busy(confirmForm, true);
    post("/api/v1/auth/login/approve", body, headers)
      .then(function (r) {
        if (confirmForm) busy(confirmForm, false);
        if (!r.ok) {
          return fail(apiError(r, "answerFailed", "The request could not be answered.", {
            conflict: ["requestGone", "This sign-in request has expired or was already answered."],
          }));
        }
        if (approve) {
          done(m("approvedTitle", "Approved"), m("approvedText", "You can close this tab and return to the app."));
        } else {
          done(m("deniedTitle", "Denied"), m("deniedText", "The sign-in request was refused. You can close this tab."));
        }
      }, function () {
        if (confirmForm) busy(confirmForm, false);
        fail(m("unreachable", "The server cannot be reached."));
      });
  }
  var deny = document.getElementById("approve-no");
  if (confirmForm) {
    confirmForm.addEventListener("submit", function (ev) {
      ev.preventDefault();
      answer(true);
    });
  }
  if (deny) deny.addEventListener("click", function () { answer(false); });

  var signout = document.getElementById("signout");
  if (signout) {
    signout.addEventListener("click", function () {
      post("/api/v1/auth/logout", {}, { "X-CSRF-Token": csrf }).then(function () {
        window.location.reload();
      });
    });
  }
})();
