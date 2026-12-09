// Login page of Jafari Team Server. Talks only to this origin's JSON API.
(function () {
  "use strict";
  var app = document.getElementById("app");
  if (!app) return;
  var loginId = app.dataset.login || null;
  var csrf = app.dataset.csrf || "";
  var errorBox = document.getElementById("error");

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
    ["signin", "newpassword", "approve"].forEach(function (name) {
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
        if (!r.ok) return fail((r.data && r.data.message) || "Sign-in failed.");
        var status = r.data.status;
        if (status === "approved") {
          done("Signed in", "You can close this tab and return to the app.");
        } else if (status === "ok") {
          window.location.assign("/");
        } else if (status === "totp_required") {
          document.getElementById("totp-row").hidden = false;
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
      }, function () { busy(signin, false); fail("The server cannot be reached."); });
    });
  }

  var newpassword = document.getElementById("newpassword");
  if (newpassword && signin) {
    newpassword.addEventListener("submit", function (ev) {
      ev.preventDefault();
      fail("");
      var next = newpassword.elements.next.value;
      if (next !== newpassword.elements.repeat.value) return fail("The passwords do not match.");
      busy(newpassword, true);
      post("/api/v1/auth/local/password", {
        email: signin.elements.email.value.trim(),
        currentPassword: signin.elements.password.value,
        newPassword: next,
        totp: null,
      }).then(function (r) {
        busy(newpassword, false);
        if (!r.ok) return fail((r.data && r.data.message) || "The password was not changed.");
        signin.elements.password.value = next;
        show("signin");
        signin.requestSubmit();
      }, function () { busy(newpassword, false); fail("The server cannot be reached."); });
    });
  }

  function answer(approve) {
    fail("");
    post("/api/v1/auth/login/approve", { login: loginId, approve: approve }, { "X-CSRF-Token": csrf })
      .then(function (r) {
        if (!r.ok) return fail((r.data && r.data.message) || "The request could not be answered.");
        if (approve) done("Approved", "You can close this tab and return to the app.");
        else done("Denied", "The sign-in request was refused. You can close this tab.");
      }, function () { fail("The server cannot be reached."); });
  }
  var approve = document.getElementById("approve-yes");
  var deny = document.getElementById("approve-no");
  if (approve) approve.addEventListener("click", function () { answer(true); });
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
