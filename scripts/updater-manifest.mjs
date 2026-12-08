#!/usr/bin/env node
// Assembles the files of a GitHub release from the «Release build» artifacts
// (ADR-0036): every installer under its release asset name, the updater
// signatures, SHA256SUMS and `latest.json` — the feed the app reads at
// https://github.com/startupjafari/jafari-terminal/releases/latest/download/latest.json
//
//   node scripts/updater-manifest.mjs <artifacts-dir> <out-dir> [--mac-arch aarch64]
//
// Publishing stays manual: upload everything in <out-dir> to the release
// `v<version>` (docs/release/RELEASE_CHECKLIST.md). GitHub turns spaces in
// asset names into dots, so the files are renamed that way here and the
// URLs in latest.json point at those names.
import {
  copyFileSync,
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
export const assetName = (name) => name.replace(/ /g, ".");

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

export function buildRelease({
  artifacts,
  out,
  version,
  notes,
  macArch = "aarch64",
  date,
}) {
  mkdirSync(out, { recursive: true });
  const files = walk(artifacts);
  const platforms = {};
  const sums = [];
  // The bundler keeps its own tools (linuxdeploy*.AppImage) beside the bundles.
  const installers = files.filter(
    (f) => INSTALLER.test(f) && !basename(f).startsWith("linuxdeploy"),
  );
  for (const file of installers) {
    const name = assetName(basename(file));
    copyFileSync(file, join(out, name));
    sums.push(
      `${createHash("sha256").update(readFileSync(file)).digest("hex")}  ${name}`,
    );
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
  const manifest = { version, notes, pub_date: date, platforms };
  writeFileSync(
    join(out, "latest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  writeFileSync(join(out, "SHA256SUMS.txt"), `${sums.sort().join("\n")}\n`);
  return manifest;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const flag = args.indexOf("--mac-arch");
  const macArch = flag >= 0 ? args.splice(flag, 2)[1] : "aarch64";
  const [artifacts, out] = args;
  if (!artifacts || !out) {
    console.error(
      "usage: updater-manifest.mjs <artifacts-dir> <out-dir> [--mac-arch aarch64]",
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
    date: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  });
  console.log(
    `latest.json for ${version}: ${Object.keys(m.platforms).join(", ")}`,
  );
  if (!notes) console.warn(`warning: CHANGELOG.md has no section [${version}]`);
}
