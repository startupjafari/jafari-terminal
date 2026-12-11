#!/usr/bin/env node
// Third-party notices for the installers (ADR-0040). MIT, BSD, ISC and Apache-2.0
// ask that their notice and licence text go along with the binaries; this writes
// them, with LICENSE and NOTICE, to apps/desktop/src-tauri/licenses/, which
// tauri.release.conf.json bundles. Run by scripts/build-release.sh; generated,
// not committed (it follows Cargo.lock and pnpm-lock.yaml by itself).
//
//   node scripts/third-party-notices.mjs [--target desktop|team|agent|gateway]
//                                        [--out <dir>] [--cargo-metadata <file>]
//
// What ships, by target:
//   desktop (default)  Rust crates the desktop app and the `jafari` CLI link, and
//                      the production npm packages of the desktop front end;
//   team               Rust crates `jafari-team-server` and `jafari-team-agent`
//                      link, and the production npm packages of the web admin
//                      (apps/team-admin) the Team Server image serves. Default
//                      output: deploy/team-server/licenses/ (generated, not committed).
//   agent              Rust crates `jafari-team-agent` links (deb/rpm and the
//                      single-host agent archive); no npm packages. Default
//                      output: dist/team-agent/licenses/.
//   gateway            Rust crates `jafari-team-gateway` links (its image); no npm
//                      packages. Default output: dist/team-gateway/licenses/.
// --cargo-metadata reads `cargo metadata --format-version 1 --locked` from a file
// instead of running cargo: a build without Rust (a container stage) passes what
// a Rust stage wrote, with the crates' licence files at the same paths.
// Rust: normal dependencies, all targets; build scripts and proc-macros run only
// at build time.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TARGETS = {
  desktop: {
    product: "Jafari Terminal",
    crates: ["jafari-terminal-desktop", "jafari-terminal-cli"],
    npm: "@jafari-terminal/desktop",
    out: "apps/desktop/src-tauri/licenses",
  },
  team: {
    product: "Jafari Team Server and agent",
    crates: ["jafari-team-server", "jafari-team-agent"],
    npm: "@jafari-terminal/team-admin",
    out: "deploy/team-server/licenses",
  },
  agent: {
    product: "Jafari Team agent",
    crates: ["jafari-team-agent"],
    npm: null,
    out: "dist/team-agent/licenses",
  },
  gateway: {
    product: "Jafari Team gateway",
    crates: ["jafari-team-gateway"],
    npm: null,
    out: "dist/team-gateway/licenses",
  },
};
const targetArg = process.argv.indexOf("--target");
const TARGET_NAME = targetArg > 0 ? process.argv[targetArg + 1] : "desktop";
const TARGET = TARGETS[TARGET_NAME];
if (!TARGET) {
  throw new Error(
    `unknown --target ${TARGET_NAME}; expected ${Object.keys(TARGETS).join(" or ")}`,
  );
}
const outArg = process.argv.indexOf("--out");
const OUT =
  outArg > 0 ? resolve(process.argv[outArg + 1]) : join(ROOT, TARGET.out);
const metaArg = process.argv.indexOf("--cargo-metadata");
const CARGO_METADATA = metaArg > 0 ? resolve(process.argv[metaArg + 1]) : null;
/** Workspace packages that ship as binaries. */
const SHIPPED_CRATES = TARGET.crates;
const LICENSE_FILE =
  /^(licen[cs]e|copying|notice|copyright|unlicense)([-._].*)?$/i;
/**
 * Standard texts for packages that publish no licence file of their own (the licence
 * named in their metadata applies as written). Apache-2.0 is the repository's LICENSE;
 * the others are kept in scripts/license-texts/.
 */
const STANDARD = {
  "Apache-2.0": join(ROOT, "LICENSE"),
  MIT: join(ROOT, "scripts/license-texts/MIT.txt"),
  Zlib: join(ROOT, "scripts/license-texts/Zlib.txt"),
  "BSD-3-Clause": join(ROOT, "scripts/license-texts/BSD-3-Clause.txt"),
  "MPL-2.0": join(ROOT, "scripts/license-texts/MPL-2.0.txt"),
};
/** SPDX ids in an expression; the old `MIT/Apache-2.0` form counts as `OR`. */
const spdxIds = (expr) =>
  expr
    .split(/\s+(?:OR|AND|WITH)\s+|\/|[()]/)
    .map((s) => s.trim())
    .filter(Boolean);

const run = (cmd, args, cwd = ROOT) =>
  execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    shell: process.platform === "win32",
  });

function licenseTexts(dir, declared) {
  const names = existsSync(dir)
    ? readdirSync(dir).filter((f) => LICENSE_FILE.test(f))
    : [];
  if (declared && !names.includes(declared) && existsSync(join(dir, declared)))
    names.push(declared);
  return names
    .sort()
    .map((f) => ({ file: f, text: readFileSync(join(dir, f), "utf8").trim() }));
}

// ── Rust ──────────────────────────────────────────────────────────────────────
function rustPackages() {
  const meta = JSON.parse(
    CARGO_METADATA
      ? readFileSync(CARGO_METADATA, "utf8")
      : run("cargo", ["metadata", "--format-version", "1", "--locked"]),
  );
  const byId = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const members = new Set(meta.workspace_members);
  const start = meta.packages
    .filter((p) => SHIPPED_CRATES.includes(p.name))
    .map((p) => p.id);
  if (start.length !== SHIPPED_CRATES.length) {
    throw new Error(`workspace crates not found: ${SHIPPED_CRATES.join(", ")}`);
  }
  const seen = new Set();
  const queue = [...start];
  while (queue.length) {
    const id = queue.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const dep of nodes.get(id)?.deps ?? []) {
      const linked = dep.dep_kinds.some((k) => k.kind === null);
      const pkg = byId.get(dep.pkg);
      const procMacro = pkg?.targets.some((t) => t.kind.includes("proc-macro"));
      if (linked && !procMacro) queue.push(dep.pkg);
    }
  }
  return [...seen]
    .filter((id) => !members.has(id))
    .map((id) => byId.get(id))
    .map((p) => ({
      ecosystem: "Rust",
      name: p.name,
      version: p.version,
      license:
        p.license ?? (p.license_file ? `see ${p.license_file}` : "UNKNOWN"),
      url: p.repository ?? p.homepage ?? `https://crates.io/crates/${p.name}`,
      texts: licenseTexts(dirname(p.manifest_path), p.license_file),
    }));
}

// ── JavaScript ────────────────────────────────────────────────────────────────
function jsPackages() {
  if (!TARGET.npm) return [];
  const raw = run("pnpm", [
    "--filter",
    TARGET.npm,
    "licenses",
    "list",
    "--prod",
    "--json",
  ]);
  const out = [];
  for (const [license, pkgs] of Object.entries(JSON.parse(raw))) {
    for (const p of pkgs) {
      const versions = p.versions ?? [p.version];
      const paths = p.paths ?? (p.path ? [p.path] : []);
      versions.forEach((version, i) => {
        if (p.name.startsWith("@jafari-terminal/")) return;
        out.push({
          ecosystem: "npm",
          name: p.name,
          version,
          license,
          url: p.homepage ?? `https://www.npmjs.com/package/${p.name}`,
          texts: licenseTexts(paths[i] ?? paths[0]),
        });
      });
    }
  }
  return out;
}

// ── Output ────────────────────────────────────────────────────────────────────
const pkgs = [...rustPackages(), ...jsPackages()].sort(
  (a, b) =>
    a.ecosystem.localeCompare(b.ecosystem) ||
    a.name.localeCompare(b.name) ||
    a.version.localeCompare(b.version),
);

// Identical texts are printed once (most Apache-2.0 copies are byte-for-byte the same).
const textId = new Map();
const textList = [];
for (const p of pkgs) {
  p.refs = p.texts.map(({ file, text }) => {
    const hash = createHash("sha256").update(text).digest("hex");
    if (!textId.has(hash)) {
      textId.set(hash, textList.length + 1);
      textList.push({ text, users: [] });
    }
    const n = textId.get(hash);
    textList[n - 1].users.push(`${p.name} ${p.version} (${file})`);
    return n;
  });
}

const missing = pkgs.filter((p) => p.texts.length === 0);
const lines = [
  `# Third-party notices — ${TARGET.product}`,
  "",
  `${TARGET.product} is licensed under the Apache License, Version 2.0 (see LICENSE and`,
  "NOTICE). It includes the third-party software listed below, each under its own",
  "license. The license texts follow the list; a package's entry names the texts that",
  "apply to it.",
  "",
  `Generated by scripts/third-party-notices.mjs: ${pkgs.length} packages.`,
  "",
  "## Packages",
  "",
  "| Package | Version | License | Source | Texts |",
  "|---|---|---|---|---|",
  ...pkgs.map(
    (p) =>
      `| ${p.ecosystem}: ${p.name} | ${p.version} | ${p.license.replaceAll("|", "/")} | ${p.url} | ${
        p.refs.length
          ? p.refs.map((n) => `[${n}](#text-${n})`).join(", ")
          : spdxIds(p.license)
              .filter((id) => STANDARD[id])
              .map((id) => `[standard ${id}](#standard-${id.toLowerCase()})`)
              .join(", ") || "none published"
      } |`,
  ),
  "",
  "## License texts",
  "",
];
for (const [i, { text, users }] of textList.entries()) {
  lines.push(
    `<a id="text-${i + 1}"></a>`,
    `### Text ${i + 1}`,
    "",
    `Used by: ${users.join(", ")}`,
    "",
  );
  lines.push("```text", text.replaceAll("```", "'''"), "```", "");
}

// MPL-2.0 (file-level copyleft): recipients must be told where the source is.
const mpl = pkgs.filter((p) => spdxIds(p.license).includes("MPL-2.0"));
if (mpl.length) {
  lines.push(
    "## Source of MPL-2.0 packages",
    "",
    "These packages are used unmodified under the Mozilla Public License 2.0. Their",
    "source code is available from their repositories and from crates.io:",
    "",
    ...mpl.map(
      (p) =>
        `- ${p.name} ${p.version}: ${p.url} (https://crates.io/crates/${p.name}/${p.version})`,
    ),
    "",
  );
}
const used = new Set(missing.flatMap((p) => spdxIds(p.license)));
lines.push(
  "## Standard license texts",
  "",
  "For packages that publish no license file of their own.",
  "",
);
for (const [id, file] of Object.entries(STANDARD)) {
  // MPL-2.0 always goes with its packages (their source note points here).
  if (!used.has(id) && !(id === "MPL-2.0" && mpl.length)) continue;
  lines.push(`<a id="standard-${id.toLowerCase()}"></a>`, `### ${id}`, "");
  lines.push("```text", readFileSync(file, "utf8").trim(), "```", "");
}
const unresolved = missing.filter(
  (p) => !spdxIds(p.license).some((id) => STANDARD[id]),
);
if (unresolved.length) {
  throw new Error(
    `no license text for: ${unresolved.map((p) => `${p.name} ${p.version} (${p.license})`).join(", ")}` +
      " — add its standard text to scripts/license-texts/ and STANDARD",
  );
}

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "THIRD_PARTY_NOTICES.md"), lines.join("\n"));
copyFileSync(join(ROOT, "LICENSE"), join(OUT, "LICENSE"));
copyFileSync(join(ROOT, "NOTICE"), join(OUT, "NOTICE"));
console.log(
  `third-party notices: ${pkgs.length} packages, ${textList.length} distinct texts, ` +
    `${missing.length} without a license file in the package → ${OUT}`,
);
if (process.argv.includes("--verbose") && missing.length) {
  console.log(
    missing
      .map((p) => `  ${p.ecosystem}: ${p.name} ${p.version} (${p.license})`)
      .join("\n"),
  );
}
