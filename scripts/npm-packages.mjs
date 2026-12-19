// The npm packages of CEA's integration (#274, #302, #322, docs/releasing-npm-packages.md): their
// release metadata, the staged pack and the ordered publication of the missing versions. Mirrored
// unchanged into the public release mirror (mirror/manifest.json), whose publish workflow runs it;
// scripts/npm-release.mjs adds the steps that need this repository. Commands:
//   check          validates the publication metadata of the release manifests: one shared version,
//                  repository naming the public release mirror and the package directory
//   pack <dir>     packs the built and tested packages into <dir> without running their scripts
//                  again, so the tarballs hold exactly the tested dist/, each with its published
//                  manifest (without the repository-only condition cea-source)
//   tag <tag>      requires <tag> to be v<version> of the release packages and of release.json, the
//                  version list of the mirror's snapshot, before the mirror builds and publishes (#323)
//   publish <dir>  publishes the missing versions from the tarballs in <dir> with --ignore-scripts in
//                  dependency order and skips versions already on npm, so that a rerun after a
//                  partial release completes it. Always with --provenance: only the public release
//                  mirror publishes, and npm generates provenance only from a public repository.
// Authentication is npm's: trusted publishing (OIDC) when configured, otherwise NODE_AUTH_TOKEN.
// Imports only Node.js built-ins: the publish job never runs node_modules code.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

/** Dependency order: a package comes after every package it depends on. */
export const releasePackages = Object.freeze([
  { name: '@initia-group/cea-conformance', directory: 'packages/conformance' },
  { name: '@initia-group/cea-relying-party', directory: 'packages/relying-party' },
  { name: '@initia-group/cea-mcp', directory: 'apps/mcp' },
]);

/** The public release mirror that holds the packages' source at the same paths (ADR 0008). */
export const mirrorRepository = 'initia-group/cea-integration';
/** Its public HTTPS clone URL, read without credentials. */
export const mirrorUrl = `https://github.com/${mirrorRepository}.git`;
const mirrorRepositoryUrl = new RegExp(`^(?:git\\+)?https://github\\.com/${mirrorRepository.replace(/[.-]/g, '\\$&')}(?:\\.git)?$`);

/** The Node.js minimum and the operating systems every released package declares. */
export const nodeMinimum = '>=22.12.0';
export const supportedPlatforms = Object.freeze(['darwin', 'linux']);

/**
 * Export conditions that exist for the repository only: `cea-source` maps a package to its
 * TypeScript sources, which the tarball does not contain (#311). The published manifest drops them.
 */
export const repositoryConditions = Object.freeze(['cea-source']);

const withoutRepositoryConditions = value => (value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).filter(([condition]) => !repositoryConditions.includes(condition))
    .map(([key, target]) => [key, withoutRepositoryConditions(target)]))
  : value);

/** The manifest as it is published: the repository manifest without repository-only export conditions. */
export function publishedManifest(manifest) {
  return manifest.exports === undefined ? manifest : { ...manifest, exports: withoutRepositoryConditions(manifest.exports) };
}

const targetsOf = value => (typeof value === 'string' ? [value]
  : Array.isArray(value) ? value.flatMap(targetsOf)
    : value && typeof value === 'object' ? Object.values(value).flatMap(targetsOf) : []);

/** Every file a published manifest points to, by field: its export targets and its executables. */
function manifestTargets(manifest) {
  return [
    ...targetsOf(manifest.exports).map(target => ({ field: 'exports', target })),
    ...targetsOf(manifest.bin).map(target => ({ field: 'bin', target })),
  ];
}

const packagePath = path => posix.normalize(path).replace(/^\.\//, '').replace(/\/$/, '');

/** npm packs package.json and the `files` entries (directories with their contents). */
function inPackedFiles(target, files) {
  const path = packagePath(target);
  return path === 'package.json' || (files ?? []).map(packagePath).some(entry => path === entry || path.startsWith(`${entry}/`));
}

export function readReleasePackages(base = root) {
  return releasePackages.map(({ name, directory }) => {
    const manifest = JSON.parse(readFileSync(join(base, directory, 'package.json'), 'utf8'));
    if (manifest.name !== name) throw new Error(`${directory}/package.json is ${manifest.name}, expected ${name}`);
    return { name, directory, version: manifest.version, manifest };
  });
}

// One version for all packages: the release tag v<version> names exactly that set (2026-12-18, #320).
function sharedVersionProblem(packages) {
  return new Set(packages.map(pkg => pkg.manifest.version)).size > 1
    ? `the release packages must share one version, found ${packages.map(pkg => `${pkg.name}@${pkg.manifest.version}`).join(', ')}`
    : null;
}

/** The one version the release packages share; differing versions are refused. */
export function releaseVersion(packages) {
  const problem = sharedVersionProblem(packages);
  if (problem) throw new Error(problem);
  return packages[0].manifest.version;
}

/** Problems that would publish a package without its license, built sources or a reproducible dependency. */
export function checkManifests(packages) {
  const problems = [];
  const versionProblem = sharedVersionProblem(packages);
  if (versionProblem) problems.push(versionProblem);
  const released = new Map();
  const names = new Set(packages.map(pkg => pkg.name));
  for (const pkg of packages) {
    const { manifest } = pkg;
    const problem = text => problems.push(`${pkg.name}: ${text}`);
    if (!/^\d+\.\d+\.\d+$/.test(manifest.version ?? '')) problem('version must be a release version');
    if (manifest.private) problem('must not be private');
    if (manifest.license !== 'MIT') problem('license must be MIT');
    if (manifest.publishConfig?.access !== 'public') problem('publishConfig.access must be public');
    // The source is public in the release mirror, at the same path as here (product decision of 2026-12-18, #320).
    if (manifest.repository?.directory !== pkg.directory || !mirrorRepositoryUrl.test(manifest.repository?.url ?? '')) {
      problem(`repository must name ${mirrorRepository} and the package directory ${pkg.directory}`);
    }
    // require() of ES modules needs Node.js 22.12 (product decision of 2026-12-18, #311).
    if (manifest.engines?.node !== nodeMinimum) problem(`engines.node must be ${nodeMinimum}`);
    // 0.1.0 supports macOS and Linux only; Windows comes later (product decision of 2026-12-18, #311).
    if (JSON.stringify(manifest.os) !== JSON.stringify(supportedPlatforms)) problem(`os must be ${JSON.stringify(supportedPlatforms)}`);
    // npm runs prepack before `npm pack` and `npm publish`: a package never ships without a fresh dist/.
    if (manifest.scripts?.prepack !== 'npm run build') problem('scripts.prepack must be npm run build');
    for (const file of ['dist', 'README.md', 'LICENSE']) {
      if (!manifest.files?.includes(file)) problem(`files must include ${file}`);
    }
    for (const { field, target } of manifestTargets(publishedManifest(manifest))) {
      if (!inPackedFiles(target, manifest.files)) problem(`${field} target ${target} is not in the packed files`);
    }
    for (const [dependency, range] of Object.entries(manifest.dependencies ?? {})) {
      if (!names.has(dependency)) continue;
      const target = packages.find(other => other.name === dependency);
      if (range !== target.version) problem(`dependency ${dependency} must be exactly ${target.version}`);
      else if (!released.has(dependency)) problem(`dependency ${dependency} must be released before it`);
    }
    released.set(pkg.name, pkg.version);
  }
  return problems;
}

export const specOf = pkg => `${pkg.name}@${pkg.version}`;

/** True when npm knows the exact version; a 404 means missing, any other failure is an error. */
export async function isPublished(pkg, npm) {
  const result = await npm(['view', specOf(pkg), 'version', '--json']);
  if (result.status === 0) return result.stdout.trim() !== '';
  if (/\bE404\b/.test(result.stderr)) return false;
  throw new Error(`npm view ${specOf(pkg)} failed: ${result.stderr.trim()}`);
}

export async function missingPackages(packages, npm) {
  const missing = [];
  for (const pkg of packages) if (!(await isPublished(pkg, npm))) missing.push(pkg);
  return missing;
}

/** The file name npm pack writes: `@scope/name` at `1.2.3` becomes `scope-name-1.2.3.tgz`. */
export function tarballName(pkg) {
  return `${pkg.name.replace(/^@/, '').replace('/', '-')}-${pkg.version}.tgz`;
}

/**
 * Copies what npm packs of a built package into `staging`, with the published manifest, and checks that
 * every target of that manifest is there.
 */
function stagePackage(pkg, base, staging) {
  const source = join(base, pkg.directory);
  const manifest = publishedManifest(JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')));
  writeFileSync(join(staging, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const entry of manifest.files) {
    if (existsSync(join(source, entry))) cpSync(join(source, entry), join(staging, entry), { recursive: true });
  }
  for (const { field, target } of manifestTargets(manifest)) {
    if (!existsSync(join(staging, packagePath(target)))) {
      throw new Error(`${specOf(pkg)}: ${field} target ${target} is missing from the package; build it first`);
    }
  }
}

/**
 * Packs each package from its built dist/ with its published manifest: a staging copy holds the
 * manifest without repository-only conditions and the packed files, so the repository manifest stays
 * unchanged. Scripts do not run, so nothing is rebuilt after the tests.
 */
export async function packTarballs({ packages, npm, destination, base = root, log = console.log }) {
  mkdirSync(destination, { recursive: true });
  for (const pkg of packages) {
    const staging = mkdtempSync(join(tmpdir(), 'cea-npm-pack-'));
    try {
      stagePackage(pkg, base, staging);
      const result = await npm(['pack', '--ignore-scripts', '--pack-destination', destination], { cwd: staging });
      if (result.status !== 0) throw new Error(`npm pack of ${specOf(pkg)} failed: ${result.stderr.trim()}`);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    const tarball = join(destination, tarballName(pkg));
    if (!existsSync(tarball)) throw new Error(`npm pack of ${specOf(pkg)} did not write ${tarball}`);
    log(`Packed ${specOf(pkg)} as ${tarball}`);
  }
}

/** Publishes the tested tarballs; the first missing tarball or failed publication stops the release. */
export async function publishMissing({ packages, npm, provenance, tarballs, exists = existsSync, log = console.log }) {
  for (const pkg of packages) {
    if (await isPublished(pkg, npm)) {
      log(`${specOf(pkg)} is already on npm; skipped`);
      continue;
    }
    const tarball = join(tarballs, tarballName(pkg));
    if (!exists(tarball)) throw new Error(`The tarball of ${specOf(pkg)} is missing: ${tarball}`);
    const args = ['publish', tarball, '--ignore-scripts', '--access', 'public', ...(provenance ? ['--provenance'] : [])];
    log(`Publishing ${specOf(pkg)} from ${tarball}${provenance ? ' with provenance' : ' without provenance'}`);
    const result = await npm(args);
    if (result.status !== 0) throw new Error(`npm publish of ${specOf(pkg)} failed: ${result.stderr.trim()}`);
    log(`Published ${specOf(pkg)}`);
  }
}

/**
 * Problems that keep the tag from naming this release: it must be v<version> of the packages, and
 * release.json, the version list the snapshot was assembled with, must list exactly these versions.
 */
export function checkReleaseTag({ tag, packages, release }) {
  const version = packages[0].version;
  const problems = [];
  if (tag !== `v${version}`) problems.push(`the tag ${JSON.stringify(tag)} must be v${version}, the version of the release packages`);
  if (release?.version !== version || JSON.stringify(release?.packages) !== JSON.stringify(packages.map(specOf))) {
    problems.push(`release.json must list ${packages.map(specOf).join(', ')}`);
  }
  return problems;
}

/** Runs npm from the repository root (or a package directory relative to it); output is echoed. */
export function runNpm(args, { cwd = '.' } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('npm', args, { cwd: resolve(root, cwd), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; process.stdout.write(chunk); });
    child.stderr.on('data', chunk => { stderr += chunk; process.stderr.write(chunk); });
    child.on('error', reject);
    child.on('close', status => resolvePromise({ status, stdout, stderr }));
  });
}

/** The directory argument of `pack` and `publish`, resolved against the working directory. */
const directoryArgument = (command, directory) => {
  if (!directory) throw new Error(`Usage: node scripts/npm-packages.mjs ${command} <tarball directory>`);
  return resolve(directory);
};

/** Reads the release manifests and refuses incomplete publication metadata. */
export function checkedReleasePackages(base = root) {
  const packages = readReleasePackages(base);
  const problems = checkManifests(packages);
  if (problems.length > 0) throw new Error(`Release metadata is incomplete:\n${problems.join('\n')}`);
  return packages;
}

async function main([command, argument]) {
  const packages = checkedReleasePackages();
  if (command === 'check') {
    console.log(`Release metadata complete: ${packages.map(specOf).join(', ')}`);
  } else if (command === 'pack') {
    await packTarballs({ packages, npm: runNpm, destination: directoryArgument(command, argument) });
  } else if (command === 'tag') {
    const tag = argument ?? '';
    const file = join(root, 'release.json');
    const release = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
    const problems = checkReleaseTag({ tag, packages, release });
    if (problems.length > 0) throw new Error(`The tag does not name this release:\n${problems.join('\n')}`);
    console.log(`The tag ${tag} names the release ${packages.map(specOf).join(', ')}`);
  } else if (command === 'publish') {
    await publishMissing({ packages, npm: runNpm, provenance: true, tarballs: directoryArgument(command, argument) });
  } else {
    throw new Error('Usage: node scripts/npm-packages.mjs check|tag <tag>|pack <dir>|publish <dir>');
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
