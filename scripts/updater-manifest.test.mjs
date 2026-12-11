// node --test scripts/updater-manifest.test.mjs
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRelease } from "./updater-manifest.mjs";

const V = "1.0.0";

/** A fake «Release build» artifact tree: files with their content = their name. */
function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "updater-manifest-"));
  for (const f of files) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), f);
  }
  return root;
}

const LINUX = [
  "jafari-terminal-Linux/deb/Jafari Terminal_1.0.0_amd64.deb",
  "jafari-terminal-Linux/deb/Jafari Terminal_1.0.0_amd64.deb.sig",
  "jafari-terminal-Linux/rpm/Jafari Terminal-1.0.0-1.x86_64.rpm",
  "jafari-terminal-Linux/rpm/Jafari Terminal-1.0.0-1.x86_64.rpm.sig",
  "jafari-terminal-Linux/appimage/Jafari Terminal_1.0.0_amd64.AppImage",
  "jafari-terminal-Linux/appimage/Jafari Terminal_1.0.0_amd64.AppImage.sig",
  "jafari-terminal-Linux/appimage/linuxdeploy-x86_64.AppImage",
  "jafari-terminal-Linux/SHA256SUMS-Linux.txt",
];
const WINDOWS = [
  "jafari-terminal-Windows/nsis/Jafari Terminal_1.0.0_x64-setup.exe",
  "jafari-terminal-Windows/nsis/Jafari Terminal_1.0.0_x64-setup.exe.sig",
  "jafari-terminal-Windows/msi/Jafari Terminal_1.0.0_x64_en-US.msi",
  "jafari-terminal-Windows/msi/Jafari Terminal_1.0.0_x64_en-US.msi.sig",
];
const TEAM = [
  "jafari-team-agent_1.0.0_amd64.deb",
  "jafari-team-agent-1.0.0-1.x86_64.rpm",
  "jafari-team-agent-1.0.0-linux-x86_64.tar.gz",
  "jafari-team-server-1.0.0.spdx.json",
  "jafari-team-gateway-1.0.0.spdx.json",
];

const build = (artifacts, opts = {}) => {
  const out = mkdtempSync(join(tmpdir(), "updater-out-"));
  const manifest = buildRelease({
    artifacts,
    out,
    version: V,
    notes: "notes",
    date: "2026-12-12T00:00:00Z",
    ...opts,
  });
  return { out, manifest };
};

test("Linux and Windows without macOS: feed, team files and checksums of everything", () => {
  const { out, manifest } = build(tree([...LINUX, ...WINDOWS]), {
    extras: [tree(TEAM)],
  });
  assert.deepEqual(Object.keys(manifest.platforms).sort(), [
    "linux-x86_64",
    "linux-x86_64-appimage",
    "linux-x86_64-deb",
    "linux-x86_64-rpm",
    "windows-x86_64",
    "windows-x86_64-msi",
    "windows-x86_64-nsis",
  ]);
  assert.equal(
    manifest.platforms["windows-x86_64"].url,
    "https://github.com/startupjafari/jafari-terminal/releases/download/v1.0.0/Jafari.Terminal_1.0.0_x64-setup.exe",
  );
  const files = readdirSync(out).sort();
  // The team's deb/rpm are release files, not updater targets.
  for (const f of TEAM) assert.ok(files.includes(f), f);
  assert.ok(!files.some((f) => f.startsWith("linuxdeploy")));
  assert.ok(!files.some((f) => f.includes(" ")));
  const sums = readFileSync(join(out, "SHA256SUMS.txt"), "utf8")
    .trim()
    .split("\n");
  const named = sums.map((l) => l.split("  ")[1]);
  assert.deepEqual(
    named,
    files.filter((f) => f !== "SHA256SUMS.txt"),
  );
  assert.ok(named.includes("latest.json"));
  for (const line of sums) {
    const [hash, name] = line.split("  ");
    const actual = createHash("sha256")
      .update(readFileSync(join(out, name)))
      .digest("hex");
    assert.equal(hash, actual, name);
  }
});

test("a missing OS is refused, macOS is not required by default", () => {
  assert.throws(() => build(tree(LINUX)), /no windows target/);
  assert.throws(() => build(tree(WINDOWS)), /no linux target/);
  assert.doesNotThrow(() => build(tree(LINUX), { requiredOs: ["linux"] }));
});

test("unsigned installers are refused", () => {
  const unsigned = [...LINUX, ...WINDOWS].filter((f) => !f.endsWith(".sig"));
  assert.throws(() => build(tree(unsigned)), /no signed updater artifacts/);
});

test("pre-release agent packages get names GitHub keeps", () => {
  const { out } = build(tree([...LINUX, ...WINDOWS]), {
    extras: [tree(["jafari-team-agent_1.0.1~rc.1-1_amd64.deb"])],
  });
  assert.ok(
    readdirSync(out).includes("jafari-team-agent_1.0.1.rc.1-1_amd64.deb"),
  );
});

test("a team file may not take the name of an installer", () => {
  const clash = tree(["Jafari.Terminal_1.0.0_amd64.deb"]);
  assert.throws(
    () => build(tree([...LINUX, ...WINDOWS]), { extras: [clash] }),
    /two release files/,
  );
});
