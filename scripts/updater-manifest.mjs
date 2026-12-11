#!/usr/bin/env node
// Assembles the files of a GitHub release from the «Release build» artifacts
// (ADR-0036): every installer under its release asset name, the updater
// signatures, `latest.json` — the feed the app reads at
// https://github.com/startupjafari/jafari-terminal/releases/latest/download/latest.json
// — the other release files (`--extra`: agent packages, image SBOMs) and
// SHA256SUMS.txt over every file of the release.
//
//   node scripts/updater-manifest.mjs <artifacts-dir> <out-dir>
//        [--extra <dir>]… [--require linux,windows] [--mac-arch aarch64]
//
// --require names the OSes the feed must cover (default linux,windows: what
// 1.0.0 ships; macOS is not released yet). The release workflow signs
// SHA256SUMS.txt and puts everything in <out-dir> into a draft release
// `v<version>` (docs/release/RELEASE_CHECKLIST.md). GitHub turns spaces (and
// other unusual characters) in asset names into dots, so the files are renamed
// that way here — spaces, and the `~` of a pre-release deb/rpm of the agent —
// and latest.json and SHA256SUMS.txt name exactly what the release will hold.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = "startupjafari/jafari-terminal";

/** Updater targets of an installer, by its file name (`{os}-{arch}-{bundle}`, then `{os}-{arch}`). */
export function targetsOf(name, macArch = "aarch64") {
  if (name.endsWith(".AppImage"))
    return ["linux-x86_64-appimage", "linux-x86_64"];
  if (name.endsWith(".deb")) return ["linux-x86_64-deb"];
  if (name.endsWith(".rpm")) return ["linux-x86_64-rpm"];
  if (name.endsWith("-setup.exe"))
    return ["windows-x86_64-nsis", "windows-x86_64"];
  if (name.endsWith(".msi")) return ["windows-x86_64-msi"];
  if (name.endsWith(".app.tar.gz"))
    return [`darwin-${macArch}-app`, `darwin-${macArch}`];
  return [];
}

/** The release asset name GitHub will give the file. */
export const assetName = (name) => name.replace(/[ ~]/g, ".");

/** The `## [X.Y.Z]` section of CHANGELOG.md, without its heading. */
export function releaseNotes(changelog, version) {
  const lines = changelog.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
  if (start < 0) return "";
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines
    .slice(start + 1, end < 0 ? undefined : end)
    .join("\n")
    .trim();
}

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const INSTALLER = /\.(AppImage|deb|rpm|exe|msi|dmg)$|\.app\.tar\.gz$/;

/** The updater targets of an OS, one of which latest.json must have. */
const OS_TARGET = {
  linux: "linux-x86_64",
  windows: "windows-x86_64",
  macos: "darwin-",
};

export function buildRelease({
  artifacts,
  out,
  version,
  notes,
  macArch = "aarch64",
  date,
  extras = [],
  requiredOs = ["linux", "windows"],
}) {
  mkdirSync(out, { recursive: true });
  const files = walk(artifacts);
  const platforms = {};
  // The bundler keeps its own tools (linuxdeploy*.AppImage) beside the bundles.
  const installers = files.filter(
    (f) => INSTALLER.test(f) && !basename(f).startsWith("linuxdeploy"),
  );
  for (const file of installers) {
    const name = assetName(basename(file));
    copyFileSync(file, join(out, name));
    const sig = files.find((f) => f === `${file}.sig`);
    if (!sig) continue;
    copyFileSync(sig, join(out, `${name}.sig`));
    const entry = {
      signature: readFileSync(sig, "utf8").trim(),
      url: `https://github.com/${REPO}/releases/download/v${version}/${encodeURIComponent(name)}`,
    };
    for (const t of targetsOf(basename(file), macArch)) platforms[t] = entry;
  }
  if (Object.keys(platforms).length === 0) {
    throw new Error(
      "no signed updater artifacts (*.sig): was TAURI_SIGNING_PRIVATE_KEY set for the build?",
    );
  }
  for (const os of requiredOs) {
    const prefix = OS_TARGET[os];
    if (!prefix) throw new Error(`unknown OS in --require: ${os}`);
    if (!Object.keys(platforms).some((t) => t.startsWith(prefix))) {
      throw new Error(
        `latest.json has no ${os} target: its installers or their *.sig are missing`,
      );
    }
  }
  // Agent packages, SBOMs: release files as they are, not in the feed.
  for (const dir of extras) {
    for (const file of walk(dir)) {
      const name = assetName(basename(file));
      if (existsSync(join(out, name))) {
        throw new Error(`two release files named ${name}`);
      }
      copyFileSync(file, join(out, name));
    }
  }
  const manifest = { version, notes, pub_date: date, platforms };
  writeFileSync(
    join(out, "latest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  // Every file of the release (the feed and the signatures included); the
  // workflow signs this list.
  const sums = readdirSync(out)
    .filter((n) => !n.startsWith("SHA256SUMS.txt"))
    .sort()
    .map(
      (n) =>
        `${createHash("sha256")
          .update(readFileSync(join(out, n)))
          .digest("hex")}  ${n}`,
    );
  writeFileSync(join(out, "SHA256SUMS.txt"), `${sums.join("\n")}\n`);
  return manifest;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const take = (name) => {
    const found = [];
    for (let i = args.indexOf(name); i >= 0; i = args.indexOf(name)) {
      found.push(args.splice(i, 2)[1]);
    }
    return found;
  };
  const macArch = take("--mac-arch").pop() ?? "aarch64";
  const extras = take("--extra");
  const required = take("--require").pop();
  const requiredOs = required ? required.split(",").filter(Boolean) : undefined;
  const [artifacts, out] = args;
  if (!artifacts || !out || args.length !== 2) {
    console.error(
      "usage: updater-manifest.mjs <artifacts-dir> <out-dir> [--extra <dir>]… [--require linux,windows] [--mac-arch aarch64]",
    );
    process.exit(2);
  }
  const conf = JSON.parse(
    readFileSync(join(root, "apps/desktop/src-tauri/tauri.conf.json"), "utf8"),
  );
  const version = conf.version;
  const notes = releaseNotes(
    readFileSync(join(root, "CHANGELOG.md"), "utf8"),
    version,
  );
  const m = buildRelease({
    artifacts,
    out,
    version,
    notes,
    macArch,
    extras,
    requiredOs,
    date: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  });
  console.log(
    `latest.json for ${version}: ${Object.keys(m.platforms).join(", ")}`,
  );
  if (!notes) console.warn(`warning: CHANGELOG.md has no section [${version}]`);
}
