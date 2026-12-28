// A derived site as owners usually configure one: contact methods, a logo, social
// links, company facts and rewritten copy. It also makes the two structural changes an
// owner makes in src/site-routes.ts: it drops Spanish (English only), adds a generic
// About page and configures a header submenu, so a single-language site with an extra page
// and grouped navigation must build and pass. Tests run against its build as well as the
// template's, so neither the layouts only derived sites render nor template wording can
// hide from CI. Sentinel domains only; nothing here is contacted.
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { stringify as stringifyYaml } from 'yaml';
import ts from 'typescript';
import { testBuildEnv, testOfflineEnv } from './site-config.mjs';

export const testBuildDir = '.test-build';
export const templateRoot = `${testBuildDir}/template`;
export const derivedRoot = `${testBuildDir}/derived-site`;

export const testBuildProcessEnv = (baseEnv = process.env) => ({
  ...baseEnv,
  ...testBuildEnv,
  ...testOfflineEnv,
});

const coreStagedEntries = ['src', 'scripts', 'astro.config.mjs', 'wrangler.jsonc', 'tsconfig.json'];

const isPrivateEntry = (source) => {
  const name = basename(source);
  return (
    name === '.git' ||
    name === '.wrangler' ||
    name === '.astro' ||
    name === '.DS_Store' ||
    name.startsWith('.env') ||
    name.startsWith('.dev.vars')
  );
};

const assertOwnedTestBuildDir = (repo) => {
  const buildDir = resolve(repo, testBuildDir);
  let stat;
  try {
    stat = lstatSync(buildDir);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  if (stat.isSymbolicLink())
    throw new Error(`Refusing to clean or stage inside symlinked ${testBuildDir}: ${buildDir}`);
  if (!stat.isDirectory())
    throw new Error(`Refusing to clean or stage inside non-directory ${testBuildDir}: ${buildDir}`);
};

/**
 * Writes a file strictly inside a staged root without traversing symlinked ancestors
 * or following a symlink at `filePath`.
 * @param {string} root
 * @param {string} filePath
 * @param {string | Buffer} content
 */
export function writeOwnedFile(root, filePath, content) {
  // Refuse to write through any symlinked or non-directory ancestor inside `root`
  // so fixture writes can never traverse or mutate an external tree.
  const relDir = relative(root, dirname(filePath));
  if (relDir === '..' || relDir.startsWith(`..${sep}`) || isAbsolute(relDir))
    throw new Error(`Refusing to write outside staged root ${root}: ${filePath}`);
  if (relDir && relDir !== '.') {
    let current = root;
    for (const segment of relDir.split(sep)) {
      current = join(current, segment);
      let stat;
      try {
        stat = lstatSync(current);
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') break;
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new Error(
          `Refusing to write through symlinked or non-directory parent directory: ${current}`,
        );
      if ((stat.mode & 0o700) !== 0o700) chmodSync(current, stat.mode | 0o700);
    }
  }
  mkdirSync(dirname(filePath), { recursive: true });
  rmSync(filePath, { force: true });
  writeFileSync(filePath, content);
}

// Clears only the two test output roots owned by `npm run build:test` without removing
// unrelated files that may exist directly under `.test-build/`.
export function clearTestBuildRoots(repo = '.') {
  assertOwnedTestBuildDir(repo);
  rmSync(resolve(repo, templateRoot), { recursive: true, force: true });
  rmSync(resolve(repo, derivedRoot), { recursive: true, force: true });
}

const isPathInside = (parentDir, candidatePath) => {
  const rel = relative(parentDir, candidatePath);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

const resolveSafePublicFileSymlink = (source, repoPublic, realPublicRoot) => {
  if (!isPathInside(repoPublic, source)) return null;
  const relSource = relative(repoPublic, source);
  if (relSource.split(sep).some((segment) => isPrivateEntry(segment))) return null;
  let realTarget;
  try {
    realTarget = realpathSync(source);
  } catch {
    return null;
  }
  if (!isPathInside(realPublicRoot, realTarget)) return null;
  const relTarget = relative(realPublicRoot, realTarget);
  if (relTarget.split(sep).some((segment) => isPrivateEntry(segment))) return null;
  try {
    return lstatSync(realTarget).isFile() ? realTarget : null;
  } catch {
    return null;
  }
};

const stagedImportRoots = new Set(['src', 'public', 'scripts']);
const coreStagedEntriesSet = new Set(coreStagedEntries);
const excludedConfigImportRoots = new Set([
  testBuildDir,
  'node_modules',
  'dist',
  'test-results',
  'playwright-report',
]);
const jsConfigExtensions = new Set(['.mjs', '.js', '.cjs', '.ts', '.mts', '.cts']);
const configImportSuffixes = [
  '',
  '.mjs',
  '.js',
  '.ts',
  '.mts',
  '.cjs',
  '.cts',
  '.json',
  '/index.mjs',
  '/index.js',
  '/index.ts',
  '/index.mts',
  '/index.cjs',
  '/index.json',
];
const validPackageNamePattern = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

const ensureWritableOwnedTree = (entryPath) => {
  const stat = lstatSync(entryPath);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    if ((stat.mode & 0o700) !== 0o700) chmodSync(entryPath, stat.mode | 0o700);
    for (const child of readdirSync(entryPath)) ensureWritableOwnedTree(join(entryPath, child));
    return;
  }
  if (stat.isFile() && (stat.mode & 0o600) !== 0o600) chmodSync(entryPath, stat.mode | 0o600);
};

const isSafeStagedRelativeTarget = (value, stagedExtraFiles = null) => {
  if (typeof value !== 'string' || !value.startsWith('./') || value.includes('\\')) return false;
  if (value === './package.json') return true;
  if (stagedExtraFiles?.has(value)) return true;
  const segments = value.slice(2).split('/');
  return (
    segments.length >= 2 &&
    stagedImportRoots.has(segments[0]) &&
    segments.every(
      (segment) =>
        segment.length > 0 && segment !== '.' && segment !== '..' && !isPrivateEntry(segment),
    )
  );
};

const isSafeImportTarget = (value, stagedExtraFiles = null) => {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\\')) return false;
  if (value.startsWith('./')) return isSafeStagedRelativeTarget(value, stagedExtraFiles);
  if (value.startsWith('node:')) {
    const builtin = value.slice(5);
    return (
      builtin.length > 0 &&
      builtin
        .split('/')
        .every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
    );
  }
  if (
    value.startsWith('.') ||
    value.startsWith('/') ||
    value.startsWith('#') ||
    value.includes(':')
  )
    return false;
  const segments = value.split('/');
  if (
    value.startsWith('@') &&
    (segments.length < 2 || segments[0].length < 2 || segments[0].startsWith('@.'))
  )
    return false;
  return segments.every(
    (segment) =>
      segment.length > 0 && segment !== '.' && segment !== '..' && !isPrivateEntry(segment),
  );
};

// Validates each `#...` import mapping atomically so conditional objects and fallback arrays
// either keep their exact original branch order or are omitted whole (never silently falling
// through to a later branch when an earlier branch targets an unstaged or private path).
const isSafeImportValue = (value, stagedExtraFiles = null) => {
  if (value === null) return true;
  if (typeof value === 'string') return isSafeImportTarget(value, stagedExtraFiles);
  if (Array.isArray(value))
    return value.length > 0 && value.every((item) => isSafeImportValue(item, stagedExtraFiles));
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const entries = Object.entries(value);
    return (
      entries.length > 0 &&
      entries.every(
        ([key, nested]) =>
          key !== '__proto__' &&
          key !== 'constructor' &&
          key !== 'prototype' &&
          isSafeImportValue(nested, stagedExtraFiles),
      )
    );
  }
  return false;
};

const isSafeExportValue = (value) => {
  if (value === null) return true;
  if (typeof value === 'string') return isSafeStagedRelativeTarget(value);
  if (Array.isArray(value))
    return value.length > 0 && value.every((item) => isSafeExportValue(item));
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const entries = Object.entries(value);
    return (
      entries.length > 0 &&
      entries.every(
        ([key, nested]) =>
          key !== '__proto__' &&
          key !== 'constructor' &&
          key !== 'prototype' &&
          !key.startsWith('.') &&
          isSafeExportValue(nested),
      )
    );
  }
  return false;
};

const isSafeExportSubpathKey = (key) => {
  if (key === '.') return true;
  if (!key.startsWith('./') || key.includes('\\')) return false;
  const segments = key.slice(2).split('/');
  return segments.every(
    (segment) =>
      segment.length > 0 && segment !== '.' && segment !== '..' && !isPrivateEntry(segment),
  );
};

const readSafePackageExports = (rawExports) => {
  if (rawExports === undefined) return undefined;
  if (rawExports === null || typeof rawExports === 'string' || Array.isArray(rawExports))
    return isSafeExportValue(rawExports) ? rawExports : undefined;
  if (typeof rawExports !== 'object' || Object.getPrototypeOf(rawExports) !== Object.prototype)
    return undefined;
  const entries = Object.entries(rawExports);
  if (entries.length === 0) return undefined;
  const hasDotKey = entries.some(([key]) => key.startsWith('.'));
  const hasNonDotKey = entries.some(([key]) => !key.startsWith('.'));
  if (hasDotKey && hasNonDotKey) return undefined;
  if (!hasDotKey) return isSafeExportValue(rawExports) ? rawExports : undefined;
  const safeEntries = [];
  for (const [key, value] of entries) {
    if (!isSafeExportSubpathKey(key)) continue;
    if (isSafeExportValue(value)) safeEntries.push([key, value]);
  }
  return safeEntries.length > 0 ? Object.fromEntries(safeEntries) : undefined;
};

const readRawPackageJson = (repo) => {
  const pkgPath = resolve(repo, 'package.json');
  let stat;
  try {
    stat = lstatSync(pkgPath);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
      return null;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed;
};

const readSafePackageMetadata = (repo, stagedExtraFiles = null) => {
  const parsed = readRawPackageJson(repo);
  if (!parsed) return {};
  const metadata = {};
  if (
    typeof parsed.name === 'string' &&
    parsed.name.length > 0 &&
    parsed.name.length <= 214 &&
    validPackageNamePattern.test(parsed.name)
  )
    metadata.name = parsed.name;
  if (
    typeof parsed.version === 'string' &&
    parsed.version.length > 0 &&
    parsed.version.length <= 128 &&
    /^[!-~]+$/.test(parsed.version)
  )
    metadata.version = parsed.version;
  const rawImports = parsed.imports;
  if (
    rawImports &&
    typeof rawImports === 'object' &&
    !Array.isArray(rawImports) &&
    Object.getPrototypeOf(rawImports) === Object.prototype
  ) {
    const safeEntries = [];
    for (const [key, value] of Object.entries(rawImports)) {
      if (!key.startsWith('#') || key === '#' || key === '#/') continue;
      if (isSafeImportValue(value, stagedExtraFiles)) safeEntries.push([key, value]);
    }
    if (safeEntries.length > 0) metadata.imports = Object.fromEntries(safeEntries);
  }
  const safeExports = readSafePackageExports(parsed.exports);
  if (safeExports !== undefined) metadata.exports = safeExports;
  return metadata;
};

const extractConfigSpecifiers = (filePath, text) => {
  const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const specifiers = [];
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length >= 1 &&
      ts.isStringLiteral(node.arguments[0]) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers.filter(
    (specifier) =>
      (specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('#')) &&
      !specifier.includes('\\') &&
      !specifier.includes('\0'),
  );
};

const resolveSafeLocalConfigImport = (repoRoot, fromFile, specifier) => {
  const cleanSpecifier = specifier.replace(/[?#].*$/, '');
  if (!cleanSpecifier.startsWith('./') && !cleanSpecifier.startsWith('../')) return null;
  const baseDir = dirname(fromFile);
  for (const suffix of configImportSuffixes) {
    const candidate = resolve(baseDir, `${cleanSpecifier}${suffix}`);
    if (!isPathInside(repoRoot, candidate)) continue;
    const relPath = relative(repoRoot, candidate);
    const segments = relPath.split(sep);
    if (
      segments.length === 0 ||
      excludedConfigImportRoots.has(segments[0]) ||
      segments.some((segment) => isPrivateEntry(segment))
    )
      continue;
    let current = repoRoot;
    let safeFile = true;
    for (let index = 0; index < segments.length; index += 1) {
      current = join(current, segments[index]);
      let stat;
      try {
        stat = lstatSync(current);
      } catch {
        safeFile = false;
        break;
      }
      if (stat.isSymbolicLink()) {
        safeFile = false;
        break;
      }
      const isLast = index === segments.length - 1;
      if (isLast ? !stat.isFile() : !stat.isDirectory()) {
        safeFile = false;
        break;
      }
    }
    if (safeFile)
      return {
        candidate,
        relPath,
        alreadyStaged: coreStagedEntriesSet.has(segments[0]),
      };
  }
  return null;
};

const collectSafePackageImportTargets = (repoRoot, value) => {
  const targets = [];
  const pkgAnchor = join(repoRoot, 'package.json');
  const visit = (node) => {
    if (node === null) return true;
    if (typeof node === 'string') {
      if (isSafeImportTarget(node)) {
        if (node.startsWith('./') && node !== './package.json' && !node.includes('*')) {
          const resolved = resolveSafeLocalConfigImport(repoRoot, pkgAnchor, node);
          if (resolved) targets.push({ target: node, resolved });
        }
        return true;
      }
      if (!node.startsWith('./') || node.includes('*') || node.includes('\\')) return false;
      const relSegments = node.slice(2).split('/');
      if (
        relSegments.some(
          (segment) =>
            segment.length === 0 || segment === '.' || segment === '..' || isPrivateEntry(segment),
        )
      )
        return false;
      const resolved = resolveSafeLocalConfigImport(repoRoot, pkgAnchor, node);
      if (!resolved) return false;
      targets.push({ target: node, resolved });
      return true;
    }
    if (Array.isArray(node)) return node.length > 0 && node.every((item) => visit(item));
    if (node && typeof node === 'object' && Object.getPrototypeOf(node) === Object.prototype) {
      const entries = Object.entries(node);
      return (
        entries.length > 0 &&
        entries.every(
          ([key, nested]) =>
            key !== '__proto__' && key !== 'constructor' && key !== 'prototype' && visit(nested),
        )
      );
    }
    return false;
  };
  return visit(value) ? targets : null;
};

const stageAstroConfigImports = (repo, root) => {
  const repoRoot = resolve(repo);
  const configFile = resolve(repoRoot, 'astro.config.mjs');
  const rawPkg = readRawPackageJson(repoRoot);
  const rawImports =
    rawPkg?.imports &&
    typeof rawPkg.imports === 'object' &&
    !Array.isArray(rawPkg.imports) &&
    Object.getPrototypeOf(rawPkg.imports) === Object.prototype
      ? rawPkg.imports
      : null;
  const queue = [configFile];
  const visited = new Set([configFile]);
  const copied = new Set();
  const stagedExtraFiles = new Set();
  const stageAndQueue = (resolved, exactTarget = null) => {
    if (!resolved.alreadyStaged && !copied.has(resolved.relPath)) {
      copied.add(resolved.relPath);
      writeOwnedFile(root, join(root, resolved.relPath), readFileSync(resolved.candidate));
    }
    if (exactTarget && !resolved.alreadyStaged) stagedExtraFiles.add(exactTarget);
    if (!visited.has(resolved.candidate)) {
      visited.add(resolved.candidate);
      queue.push(resolved.candidate);
    }
  };
  while (queue.length > 0) {
    const currentFile = queue.shift();
    if (!currentFile || !jsConfigExtensions.has(extname(currentFile))) continue;
    const text = readFileSync(currentFile, 'utf8');
    for (const specifier of extractConfigSpecifiers(currentFile, text)) {
      if (specifier.startsWith('#')) {
        if (!rawImports || !Object.hasOwn(rawImports, specifier)) continue;
        const targets = collectSafePackageImportTargets(repoRoot, rawImports[specifier]);
        if (!targets) continue;
        for (const { target, resolved } of targets) stageAndQueue(resolved, target);
        continue;
      }
      const resolved = resolveSafeLocalConfigImport(repoRoot, currentFile, specifier);
      if (!resolved) continue;
      stageAndQueue(resolved);
    }
  }
  return stagedExtraFiles;
};

export const testBuildConfigFile = 'astro.test-build.config.mjs';

const confinedAstroConfigSource = `import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import userConfig from './astro.config.mjs';

const root = resolve(fileURLToPath(new URL('./', import.meta.url)));
const realRoot = realpathSync(root);

const isPrivateSegment = (segment) =>
  segment === '.git' ||
  segment === '.wrangler' ||
  segment === '.astro' ||
  segment === '.DS_Store' ||
  segment === '.test-build' ||
  segment === 'node_modules' ||
  segment === 'dist' ||
  segment === 'test-results' ||
  segment === 'playwright-report' ||
  segment.startsWith('.env') ||
  segment.startsWith('.dev.vars');

const isInside = (parent, candidate) => {
  const rel = relative(parent, candidate);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(\`..\${sep}\`) && !isAbsolute(rel);
};

const toPath = (value) => {
  if (value instanceof URL) return fileURLToPath(value);
  if (typeof value !== 'string') return null;
  if (value.startsWith('file://')) return fileURLToPath(value);
  return resolve(root, value);
};

const assertConfinedInputDir = (label, rawValue) => {
  if (rawValue === undefined) return;
  const resolved = toPath(rawValue);
  if (!resolved || !isInside(root, resolved)) {
    throw new Error(
      \`Refusing to build with external \${label} outside staged test root: \${String(rawValue)}\`,
    );
  }
  const rel = relative(root, resolved);
  const segments = rel.split(sep);
  if (segments.some((segment) => isPrivateSegment(segment))) {
    throw new Error(
      \`Refusing to build with private \${label} inside staged test root: \${String(rawValue)}\`,
    );
  }
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        throw new Error(
          \`Refusing to build with missing \${label} inside staged test root: \${String(rawValue)}\`,
          { cause: error },
        );
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(\`Refusing to build with symlinked \${label} path: \${String(rawValue)}\`);
    }
    if (!stat.isDirectory()) {
      throw new Error(
        \`Refusing to build with non-directory \${label} inside staged test root: \${String(rawValue)}\`,
      );
    }
  }
  const realResolved = realpathSync(resolved);
  if (!isInside(realRoot, realResolved)) {
    throw new Error(
      \`Refusing to build with \${label} resolving outside staged test root: \${String(rawValue)}\`,
    );
  }
};

const modeFlagIndex = process.argv.indexOf('--mode');
const mode =
  modeFlagIndex !== -1 && process.argv[modeFlagIndex + 1]
    ? process.argv[modeFlagIndex + 1]
    : 'production';
const raw =
  typeof userConfig === 'function'
    ? await userConfig({ command: 'build', mode })
    : (userConfig ?? {});
if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
  throw new Error('astro.config.mjs must export an object');
}

if (raw.root !== undefined) {
  const configuredRoot = toPath(raw.root);
  if (!configuredRoot || configuredRoot !== root) {
    throw new Error(
      \`Refusing to build with external root outside staged test root: \${String(raw.root)}\`,
    );
  }
}

assertConfinedInputDir('publicDir', raw.publicDir);
assertConfinedInputDir('srcDir', raw.srcDir);
if (
  raw.vite &&
  typeof raw.vite === 'object' &&
  'publicDir' in raw.vite &&
  raw.vite.publicDir !== false
) {
  assertConfinedInputDir('vite.publicDir', raw.vite.publicDir);
}

const outDir = resolve(root, 'dist');
const cacheDir = resolve(root, '.astro/cache');
export default {
  ...raw,
  outDir,
  cacheDir,
  build: {
    ...(raw.build && typeof raw.build === 'object' ? raw.build : {}),
    client: resolve(outDir, 'client'),
    server: resolve(outDir, 'server'),
  },
};
`;

const selectTestBuildConfigFile = (root) => {
  let index = 0;
  while (true) {
    const candidate = index === 0 ? testBuildConfigFile : `astro.test-build.config.${index}.mjs`;
    const candidatePath = join(root, candidate);
    try {
      const stat = lstatSync(candidatePath);
      if (stat.isFile() && readFileSync(candidatePath, 'utf8') === confinedAstroConfigSource) {
        return candidate;
      }
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return candidate;
      }
      throw error;
    }
    index += 1;
  }
};

/**
 * Writes an owned Astro wrapper config inside a staged test root that confines `outDir`,
 * `cacheDir`, `build.client`, and `build.server` to `<root>` and fails closed on
 * external/symlinked `publicDir` / `srcDir` / `root`, returning the CLI flags for
 * `astro sync` / `astro check`.
 * @param {string} root
 * @returns {string[]}
 */
export function astroConfigFlags(root) {
  const configFile = selectTestBuildConfigFile(root);
  writeOwnedFile(root, join(root, configFile), confinedAstroConfigSource);
  return ['--config', configFile];
}

/**
 * Returns the confined CLI flags for `astro build` in a staged test root.
 * @param {string} root
 * @returns {string[]}
 */
export function astroBuildFlags(root) {
  return [...astroConfigFlags(root), '--outDir', resolve(root, 'dist')];
}

const publicDirProbeSentinel = '__ASTRO_PUBLIC_DIR_JSON__';
const astroConfigPublicDirProbe = `import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const modeFlagIndex = process.argv.indexOf('--mode');
const mode =
  modeFlagIndex !== -1 && process.argv[modeFlagIndex + 1]
    ? process.argv[modeFlagIndex + 1]
    : 'production';
const normalize = (value) => {
  if (value === undefined) return { set: false };
  if (value === false) return { set: true, disabled: true };
  if (value instanceof URL) return { set: true, value: fileURLToPath(value) };
  if (typeof value === 'string') return { set: true, value };
  return { set: true, invalid: true, raw: String(value) };
};
const mod = await import(pathToFileURL(resolve('astro.config.mjs')).href);
const exported = mod.default;
const raw =
  typeof exported === 'function'
    ? await exported({ command: 'build', mode })
    : (exported ?? {});
const isPlainObject = raw && typeof raw === 'object' && !Array.isArray(raw);
const vite = isPlainObject ? raw.vite : undefined;
const vitePublic =
  vite && typeof vite === 'object' && !Array.isArray(vite) && 'publicDir' in vite
    ? vite.publicDir
    : undefined;
const payload = {
  publicDir: isPlainObject ? normalize(raw.publicDir) : { set: false },
  vitePublicDir: normalize(vitePublic),
};
process.stdout.write('\\n${publicDirProbeSentinel}' + JSON.stringify(payload) + '\\n');
`;

const isRestrictedInputDirSegment = (segment) =>
  isPrivateEntry(segment) || excludedConfigImportRoots.has(segment);

const readAstroConfigPublicDirs = (root, env = testBuildProcessEnv(), mode = 'production') => {
  const args = ['--input-type=module', '-e', astroConfigPublicDirProbe];
  if (mode && mode !== 'production') args.push('--', '--mode', mode);
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: 'utf8',
    env,
  });
  if (result.error || result.status !== 0) return null;
  const markerIndex = result.stdout.lastIndexOf(publicDirProbeSentinel);
  if (markerIndex === -1) return null;
  const jsonText = result.stdout.slice(markerIndex + publicDirProbeSentinel.length).trim();
  try {
    return JSON.parse(jsonText);
  } catch {
    return null;
  }
};

const resolveConfinedPublicDir = (label, entry, root, repoRoot) => {
  if (entry.invalid || entry.disabled || typeof entry.value !== 'string') {
    throw new Error(
      `Refusing to build with external ${label} outside staged test root: ${entry.raw ?? String(entry.value)}`,
    );
  }
  let resolvedInRoot;
  if (entry.value.startsWith('file://')) {
    try {
      resolvedInRoot = fileURLToPath(entry.value);
    } catch {
      resolvedInRoot = null;
    }
  } else {
    resolvedInRoot = resolve(root, entry.value);
  }
  if (!resolvedInRoot || !isPathInside(root, resolvedInRoot)) {
    throw new Error(
      `Refusing to build with external ${label} outside staged test root: ${entry.value}`,
    );
  }
  const relPath = relative(root, resolvedInRoot);
  const segments = relPath.split(sep);
  if (segments.some((segment) => isRestrictedInputDirSegment(segment))) {
    throw new Error(
      `Refusing to build with private ${label} inside staged test root: ${entry.value}`,
    );
  }
  let current = repoRoot;
  for (const segment of segments) {
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        throw new Error(`Refusing to build with missing ${label}: ${entry.value}`, {
          cause: error,
        });
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to build with symlinked ${label} path: ${entry.value}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`Refusing to build with non-directory ${label}: ${entry.value}`);
    }
  }
  const sourceDir = join(repoRoot, relPath);
  const realRepoRoot = realpathSync(repoRoot);
  const realSourceDir = realpathSync(sourceDir);
  if (!isPathInside(realRepoRoot, realSourceDir)) {
    throw new Error(
      `Refusing to build with ${label} resolving outside staged test root: ${entry.value}`,
    );
  }
  return { relPath, sourceDir, realSourceDir };
};

const resolveConfiguredPublicDirs = (repo, root, { env, mode, publicSourceRepo = repo } = {}) => {
  const repoRoot = resolve(publicSourceRepo);
  const probe = readAstroConfigPublicDirs(root, env, mode);
  const configuredPublic = probe?.publicDir?.set
    ? resolveConfinedPublicDir('publicDir', probe.publicDir, root, repoRoot)
    : null;
  const viteDisabled = Boolean(probe?.vitePublicDir?.set && probe.vitePublicDir.disabled);
  const configuredVitePublic =
    probe?.vitePublicDir?.set && !viteDisabled
      ? resolveConfinedPublicDir('vite.publicDir', probe.vitePublicDir, root, repoRoot)
      : null;

  if (configuredPublic || configuredVitePublic) {
    const byRel = new Map();
    if (configuredPublic) byRel.set(configuredPublic.relPath, configuredPublic);
    if (configuredVitePublic) byRel.set(configuredVitePublic.relPath, configuredVitePublic);
    return {
      effectivePublicDirRel: (configuredVitePublic ?? configuredPublic).relPath,
      publicDirsToStage: [...byRel.values()],
    };
  }

  const defaultSource = resolve(repoRoot, 'public');
  let defaultStat;
  try {
    defaultStat = lstatSync(defaultSource);
  } catch (error) {
    if (
      !probe &&
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return { effectivePublicDirRel: 'public', publicDirsToStage: [] };
    }
    throw error;
  }
  if (defaultStat.isSymbolicLink()) {
    throw new Error(`Refusing to stage symlinked entry "public": ${defaultSource}`);
  }
  if (!defaultStat.isDirectory()) {
    throw new Error(`Refusing to build with non-directory publicDir: ${defaultSource}`);
  }
  return {
    effectivePublicDirRel: 'public',
    publicDirsToStage: [
      {
        relPath: 'public',
        sourceDir: defaultSource,
        realSourceDir: realpathSync(defaultSource),
      },
    ],
  };
};

const stagePublicDirectory = (root, publicDirInfo, { filter } = {}) => {
  const { relPath, sourceDir, realSourceDir } = publicDirInfo;
  const stagedDir = join(root, relPath);
  mkdirSync(dirname(stagedDir), { recursive: true });
  const materializedPublicFiles = [];
  cpSync(sourceDir, stagedDir, {
    recursive: true,
    filter: (source, destination) => {
      if (isPrivateEntry(source) || (filter && !filter('public', source, sourceDir))) return false;
      if (lstatSync(source).isSymbolicLink()) {
        const realTarget = resolveSafePublicFileSymlink(source, sourceDir, realSourceDir);
        if (realTarget) materializedPublicFiles.push({ destination, realTarget });
        return false;
      }
      return true;
    },
  });
  if (existsSync(stagedDir)) ensureWritableOwnedTree(stagedDir);
  for (const { destination, realTarget } of materializedPublicFiles)
    writeOwnedFile(root, destination, readFileSync(realTarget));
};

function stageSiteWithMeta(
  repo,
  targetRoot,
  { filter, assertTestBuildDir = true, env, mode, files, publicSourceRepo } = {},
) {
  if (assertTestBuildDir) assertOwnedTestBuildDir(repo);
  const root = resolve(repo, targetRoot);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const name of coreStagedEntries) {
    const sourceEntry = resolve(repo, name);
    const entryStat = lstatSync(sourceEntry);
    if (entryStat.isSymbolicLink())
      throw new Error(`Refusing to stage symlinked entry "${name}": ${sourceEntry}`);
    const stagedEntry = join(root, name);
    cpSync(sourceEntry, stagedEntry, {
      recursive: true,
      filter: (source) => {
        if (isPrivateEntry(source) || (filter && !filter(name, source, sourceEntry))) return false;
        if (lstatSync(source).isSymbolicLink()) return false;
        return true;
      },
    });
    if (existsSync(stagedEntry)) ensureWritableOwnedTree(stagedEntry);
  }
  const stagedExtraFiles = stageAstroConfigImports(repo, root);
  const safePkg = readSafePackageMetadata(repo, stagedExtraFiles);
  writeOwnedFile(
    root,
    join(root, 'package.json'),
    JSON.stringify({
      ...(safePkg.name ? { name: safePkg.name } : {}),
      ...(safePkg.version ? { version: safePkg.version } : {}),
      type: 'module',
      private: true,
      ...(safePkg.imports ? { imports: safePkg.imports } : {}),
      ...(safePkg.exports !== undefined ? { exports: safePkg.exports } : {}),
    }),
  );
  symlinkSync(resolve(repo, 'node_modules'), join(root, 'node_modules'), 'dir');
  if (files) {
    for (const [file, content] of Object.entries(files)) {
      writeOwnedFile(root, join(root, file), content);
    }
  }
  const { effectivePublicDirRel, publicDirsToStage } = resolveConfiguredPublicDirs(repo, root, {
    env,
    mode,
    publicSourceRepo,
  });
  for (const publicDirInfo of publicDirsToStage) {
    stagePublicDirectory(root, publicDirInfo, { filter });
  }
  return { root, effectivePublicDirRel };
}

function stageSite(repo, targetRoot, options = {}) {
  return stageSiteWithMeta(repo, targetRoot, options).root;
}

// Recreates an isolated copy of the current working copy so `npm run build:test` never
// touches `dist/` or `.wrangler/deploy/config.json` in the checkout.
export function writeTemplateSite(repo = '.') {
  return stageSite(repo, templateRoot);
}

/**
 * Stages an isolated writable copy of a repository into a temporary fixture root using the
 * same allowlist and symlink-safe public staging rules as `writeTemplateSite`, returning the
 * staged root and its resolved private public directory.
 * @param {string} targetRoot
 * @param {string} [repo='.']
 * @param {{ env?: NodeJS.ProcessEnv; mode?: string; files?: Record<string, string | Buffer>; publicSourceRepo?: string }} [options]
 * @returns {{ root: string; publicDir: string }}
 */
export function stageFixtureSite(
  targetRoot,
  repo = '.',
  { env, mode, files, publicSourceRepo } = {},
) {
  const { root, effectivePublicDirRel } = stageSiteWithMeta(repo, targetRoot, {
    assertTestBuildDir: false,
    env,
    mode,
    files,
    publicSourceRepo,
  });
  return { root, publicDir: join(root, effectivePublicDirRel) };
}

const createIdentity = (keptLocales) => ({
  name: 'Northwind Valves',
  description: 'Industrial valve supplier for water utilities',
  contact: {
    email: 'sales@northwind.example.com',
    phone: '+44 20 7946 0000',
    whatsapp: '+44 7700 900123',
  },
  social: {
    linkedin: 'https://www.linkedin.com/company/northwind-valves-example',
    twitter: 'https://x.com/northwind_valves_example',
  },
  company: {
    name: 'Northwind Valves Ltd',
    established: 2004,
    location: { city: 'Leeds', country: 'GB' },
  },
  brandAssets: {
    ogImage: '/brand/share.png',
    favicon: '/brand/favicon.svg',
    logo: { status: 'ready', horizontal: '/brand/logo.svg', width: 160, height: 40 },
  },
  readiness: {
    ownerConfirmedIdentity: false,
    legalReviewed: Object.fromEntries(keptLocales.map((locale) => [locale, false])),
  },
  seo: {
    titleTemplate: '%s | Northwind Valves',
    defaultTitle: 'Northwind Valves',
    defaultDescription: 'Gate, ball and check valves for water utilities.',
  },
});
const logo =
  '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="40" viewBox="0 0 160 40"><rect width="160" height="40" rx="6" fill="#123"/><text x="12" y="26" fill="#fff" font-family="sans-serif" font-size="16">Northwind</text></svg>\n';
const favicon =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#123"/></svg>\n';
// A minimal valid PNG (1x1, opaque) generated here so no template image is reused.
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
};
const header = Buffer.alloc(13);
header.writeUInt32BE(1, 0);
header.writeUInt32BE(1, 4);
header.set([8, 2, 0, 0, 0], 8);
export const minimalPng = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', header),
  chunk('IDAT', deflateSync(Buffer.from([0, 0x11, 0x22, 0x33]))),
  chunk('IEND', Buffer.alloc(0)),
]);
// The template's own brand files, left out so the fixture cannot pass on them.
const templateBrandFiles = ['opengraph-image.png', 'opengraph-image.svg', 'icon.svg'];
const aboutPage = {
  metadata: {
    title: 'About Northwind Valves',
    description: 'A family workshop making valves for water networks.',
    updatedAt: '2026-10-01',
    seo: {
      title: 'About us',
      description: 'Who makes Northwind valves and where they ship from.',
    },
    faq: [
      {
        question: 'How long does an order take?',
        answer: 'Stock sizes ship in five working days.\nMade-to-order valves take six weeks.',
      },
      {
        question: 'Are the valves certified for drinking water?',
        answer: 'Yes, every valve carries WRAS approval.',
      },
    ],
  },
  content:
    '## Our workshop\n\nNorthwind Valves has machined valves in Leeds since 2004.\n\n## Where we ship\n\nWater utilities across the UK. [Ask for a quote](/contact).',
};
// Unwraps `as const`, `satisfies ...`, and parenthesised initialisers in site-routes.ts.
const unwrapExpression = (node) => {
  let current = node;
  while (
    current &&
    (ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isParenthesizedExpression(current))
  )
    current = current.expression;
  return current;
};
const findExportedInitializer = (sourceFile, name) => {
  for (const statement of sourceFile.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      !statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    )
      continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
        const initializer = unwrapExpression(declaration.initializer);
        if (initializer) return initializer;
      }
    }
  }
  throw new Error(`Derived fixture cannot find exported ${name} in site-routes`);
};
const propertyNameText = (name) =>
  ts.isIdentifier(name) ||
  ts.isStringLiteral(name) ||
  ts.isNumericLiteral(name) ||
  ts.isNoSubstitutionTemplateLiteral(name)
    ? name.text
    : null;
const objectStringProperty = (objectLiteral, keyName) => {
  for (const prop of objectLiteral.properties) {
    if (!ts.isPropertyAssignment(prop) || propertyNameText(prop.name) !== keyName) continue;
    const value = unwrapExpression(prop.initializer);
    if (value && (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)))
      return value.text;
  }
  return null;
};
const appendArrayElement = (sourceFile, arrayLiteral, itemText) => {
  if (arrayLiteral.elements.length === 0)
    return {
      start: arrayLiteral.getStart(sourceFile),
      end: arrayLiteral.getEnd(),
      text: `[${itemText}]`,
    };
  if (arrayLiteral.elements.hasTrailingComma) {
    const closeBracket = arrayLiteral.getEnd() - 1;
    return { start: closeBracket, end: closeBracket, text: `\n  ${itemText},\n` };
  }
  const lastEnd = arrayLiteral.elements[arrayLiteral.elements.length - 1].getEnd();
  return { start: lastEnd, end: lastEnd, text: `, ${itemText}` };
};
const removeObjectProperty = (text, prop) => {
  const comma = text.slice(prop.getEnd()).match(/^\s*,/);
  return {
    start: prop.getFullStart(),
    end: prop.getEnd() + (comma ? comma[0].length : 0),
    text: '',
  };
};
const applyEdits = (text, edits) =>
  [...edits]
    .sort((a, b) => b.start - a.start)
    .reduce(
      (result, edit) => result.slice(0, edit.start) + edit.text + result.slice(edit.end),
      text,
    );
/**
 * Replaces the array literal initialiser of an exported binding in a TypeScript file
 * without depending on its type annotation or `as const` / `satisfies` syntax.
 * @param {string} filePath
 * @param {string} text
 * @param {string} name
 * @param {string} replacement
 * @returns {string}
 */
export const replaceExportedArrayInitializer = (filePath, text, name, replacement) => {
  const sourceFile = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const initializer = findExportedInitializer(sourceFile, name);
  if (!ts.isArrayLiteralExpression(initializer))
    throw new Error(`Derived fixture expects ${name} in site-routes to be an array literal`);
  return applyEdits(text, [
    { start: initializer.getStart(sourceFile), end: initializer.getEnd(), text: replacement },
  ]);
};
/**
 * Appends an element to the array literal initialiser of an exported binding in a
 * TypeScript file using the TypeScript AST so comments and formatting cannot break insertion.
 * @param {string} filePath
 * @param {string} text
 * @param {string} name
 * @param {string} itemText
 * @returns {string}
 */
export const appendExportedArrayElement = (filePath, text, name, itemText) => {
  const sourceFile = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const initializer = findExportedInitializer(sourceFile, name);
  if (!ts.isArrayLiteralExpression(initializer))
    throw new Error(`Derived fixture expects ${name} in site-routes to be an array literal`);
  return applyEdits(text, [appendArrayElement(sourceFile, initializer, itemText)]);
};
/**
 * Replaces the object literal initialiser of an exported binding in a TypeScript file
 * without depending on its type annotation or `as const` / `satisfies` syntax.
 * @param {string} filePath
 * @param {string} text
 * @param {string} name
 * @param {string} replacement
 * @returns {string}
 */
export const replaceExportedObjectInitializer = (filePath, text, name, replacement) => {
  const sourceFile = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const initializer = findExportedInitializer(sourceFile, name);
  if (!ts.isObjectLiteralExpression(initializer))
    throw new Error(`Derived fixture expects ${name} in site-routes to be an object literal`);
  return applyEdits(text, [
    { start: initializer.getStart(sourceFile), end: initializer.getEnd(), text: replacement },
  ]);
};
/**
 * When a derived copy drops a locale that `src/site.ts` imports for `Messages` (for example,
 * an `es, en` bilingual site keeping the default `en` type import), point the copy at a kept locale.
 * @param {string} filePath
 * @param {string} removedLocale
 * @param {string} fallbackLocale
 * @param {string} [root]
 * @returns {void}
 */
export const rewriteRemovedLocaleImports = (filePath, removedLocale, fallbackLocale, root) => {
  if (!existsSync(filePath)) return;
  const text = readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const removedSpecifier = `./content/${removedLocale}/messages.json`;
  const replacementSpecifier = `./content/${fallbackLocale}/messages.json`;
  const edits = [];
  for (const statement of sourceFile.statements) {
    if (
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === removedSpecifier
    ) {
      const start = statement.moduleSpecifier.getStart(sourceFile);
      const end = statement.moduleSpecifier.getEnd();
      const quote = text[start] === '"' ? '"' : "'";
      edits.push({ start, end, text: `${quote}${replacementSpecifier}${quote}` });
    }
  }
  if (edits.length > 0) {
    const next = applyEdits(text, edits);
    if (root) writeOwnedFile(root, filePath, next);
    else writeFileSync(filePath, next);
  }
};
const normalizePagePath = (path) => (path.length > 1 ? path.replace(/\/+$/, '') : path);
const pickMenuKey = (existingKeys, preferred) => {
  if (!existingKeys.has(preferred)) return preferred;
  const base = `fixture-${preferred}`;
  if (!existingKeys.has(base)) return base;
  let suffix = 2;
  while (existingKeys.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
};
const pickFixturePage = (existingPages, keptLocales, root) => {
  const existingKeys = new Set(existingPages.map((page) => page.key).filter(Boolean));
  const existingPaths = new Set(
    existingPages
      .map((page) => (page.path !== null ? normalizePagePath(page.path) : null))
      .filter(Boolean),
  );
  const existingContentStems = new Set();
  for (const locale of keptLocales) {
    for (const dir of [
      join(root, 'src/content/pages', locale),
      join(root, 'src/content', locale),
    ]) {
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir)) {
        const dot = entry.indexOf('.');
        existingContentStems.add(dot === -1 ? entry : entry.slice(0, dot));
        existingContentStems.add(parse(entry).name);
      }
    }
  }
  const isFree = (slug) =>
    !existingKeys.has(slug) && !existingPaths.has(`/${slug}`) && !existingContentStems.has(slug);
  if (isFree('about')) return { key: 'about', path: '/about' };
  const fallback = 'fixture-guide';
  if (isFree(fallback)) return { key: fallback, path: `/${fallback}` };
  let suffix = 2;
  while (!isFree(`${fallback}-${suffix}`)) suffix += 1;
  return { key: `${fallback}-${suffix}`, path: `/${fallback}-${suffix}` };
};
// One header submenu with two groups: registered pages and an external catalogue link.
export const derivedMenu = {
  key: 'resources',
  groups: [
    {
      key: 'company',
      links: [
        { page: 'about' },
        { key: 'catalogue', href: 'https://catalogue.northwind.example.com/', external: true },
      ],
    },
    { key: 'legal', links: [{ page: 'terms' }] },
  ],
};
const menuLabels = {
  label: 'Resources',
  groups: { company: 'Company', legal: 'Legal' },
  links: { catalogue: 'Valve catalogue' },
};
const copy = {
  en: {
    messages: {
      'home.metadata.title': 'Northwind Valves — valves for water networks',
      'home.title': 'Valves for water networks',
      'home.description': 'Gate, ball and check valves, shipped from Leeds.',
      'inquiry.form.statusPrefix.success': 'Sent:',
      'inquiry.form.statusPrefix.error': 'Problem:',
      'navigation.contactSales': 'Request a quote',
      'inquiry.form.fullName': 'Your name',
      'inquiry.form.submit': 'Send request',
      'cookie.rejectAll': 'Decline optional cookies',
    },
    pages: { contact: 'Talk to our sales team', privacy: 'Privacy notice', terms: 'Terms of sale' },
  },
};

const setPath = (object, path, value) => {
  const keys = path.split('.');
  const parent = keys.slice(0, -1).reduce((node, key) => node[key], object);
  if (!(keys.at(-1) in parent)) throw new Error(`Derived fixture names a missing key: ${path}`);
  parent[keys.at(-1)] = value;
};

const markdownPage = (metadata, content) =>
  `---\n${stringifyYaml(metadata).trimEnd()}\n---\n\n${content}\n`;

// Recreates the fixture source tree from the current checkout; its build lands in
// `${derivedRoot}/dist`.
export function writeDerivedSite(repo = '.') {
  assertOwnedTestBuildDir(repo);
  const { root, effectivePublicDirRel } = stageSiteWithMeta(repo, derivedRoot, {
    filter: (name, source, sourceRoot) =>
      name !== 'public' || !templateBrandFiles.some((file) => source === resolve(sourceRoot, file)),
  });
  const stagedRoutes = join(root, 'src/site-routes.ts');
  const registry = readFileSync(stagedRoutes, 'utf8');
  const sourceFile = ts.createSourceFile(
    stagedRoutes,
    registry,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const localeTableNode = findExportedInitializer(sourceFile, 'localeTable');
  if (!ts.isObjectLiteralExpression(localeTableNode))
    throw new Error('Derived fixture expects localeTable in site-routes to be an object literal');
  const localeEntries = localeTableNode.properties
    .filter(ts.isPropertyAssignment)
    .map((node) => ({ key: propertyNameText(node.name), node }))
    .filter((entry) => entry.key !== null);
  if (localeEntries.length === 0)
    throw new Error('Derived fixture expects at least one locale in site-routes localeTable');
  const pagesNode = findExportedInitializer(sourceFile, 'pages');
  if (!ts.isArrayLiteralExpression(pagesNode))
    throw new Error('Derived fixture expects pages in site-routes to be an array literal');
  const navMenusNode = findExportedInitializer(sourceFile, 'navMenus');
  if (!ts.isArrayLiteralExpression(navMenusNode))
    throw new Error('Derived fixture expects navMenus in site-routes to be an array literal');

  // Drop the last non-default locale when multiple languages are configured; keep the sole
  // language untouched on single-language derived sites.
  const removedEntry = localeEntries.length > 1 ? localeEntries.at(-1) : null;
  const removedLocale = removedEntry?.key ?? null;
  const keptLocales = (removedEntry ? localeEntries.slice(0, -1) : localeEntries).map(
    ({ key }) => key,
  );
  const existingPages = pagesNode.elements
    .filter(ts.isObjectLiteralExpression)
    .map((element) => ({
      key: objectStringProperty(element, 'key'),
      path: objectStringProperty(element, 'path'),
    }))
    .filter((entry) => entry.key !== null || entry.path !== null);
  const existingAboutPage =
    existingPages.find((page) => page.key === 'about') ??
    existingPages.find((page) => page.path !== null && normalizePagePath(page.path) === '/about');
  // Choose one collision-free synthetic page across registered keys, normalized paths, and
  // existing content files (including unregistered drafts) in every kept locale.
  const fixturePage = pickFixturePage(existingPages, keptLocales, root);
  const menuAboutKey = existingAboutPage?.key ?? fixturePage.key;
  const existingMenuKeys = new Set(
    navMenusNode.elements
      .filter(ts.isObjectLiteralExpression)
      .map((element) => objectStringProperty(element, 'key'))
      .filter((key) => key !== null),
  );
  const fixtureMenu = {
    ...derivedMenu,
    key: pickMenuKey(existingMenuKeys, derivedMenu.key),
    groups: derivedMenu.groups.map((group) => ({
      ...group,
      links: group.links.map((link) =>
        'page' in link && link.page === 'about' ? { ...link, page: menuAboutKey } : link,
      ),
    })),
  };

  const edits = [];
  if (removedEntry) edits.push(removeObjectProperty(registry, removedEntry.node));
  const fixtureNav = existingAboutPage ? '' : " nav: 'main',";
  edits.push(
    appendArrayElement(
      sourceFile,
      pagesNode,
      `{ key: '${fixturePage.key}', path: '${fixturePage.path}', kind: 'content',${fixtureNav} sitemap: true }`,
    ),
  );
  edits.push(appendArrayElement(sourceFile, navMenusNode, JSON.stringify(fixtureMenu)));

  if (removedLocale) {
    rmSync(join(root, 'src/content', removedLocale), { recursive: true, force: true });
    rmSync(join(root, 'src/content/pages', removedLocale), { recursive: true, force: true });
    rmSync(join(root, 'src/content/articles', removedLocale), { recursive: true, force: true });
  }
  writeOwnedFile(root, stagedRoutes, applyEdits(registry, edits));
  if (removedLocale)
    rewriteRemovedLocaleImports(join(root, 'src/site.ts'), removedLocale, keptLocales[0], root);
  for (const locale of keptLocales) {
    const file = join(root, `src/content/pages/${locale}/${fixturePage.key}.md`);
    const mdxFile = join(root, `src/content/pages/${locale}/${fixturePage.key}.mdx`);
    if (!existsSync(file) && !existsSync(mdxFile))
      writeOwnedFile(root, file, markdownPage(aboutPage.metadata, aboutPage.content));
  }
  const identity = createIdentity(keptLocales);
  writeOwnedFile(root, join(root, 'src/site-data.json'), JSON.stringify(identity, null, 2));
  for (const [path, bytes] of [
    [identity.brandAssets.logo.horizontal, logo],
    [identity.brandAssets.favicon, favicon],
    [identity.brandAssets.ogImage, minimalPng],
  ]) {
    const file = join(root, effectivePublicDirRel, path);
    writeOwnedFile(root, file, bytes);
  }
  for (const locale of keptLocales) {
    const file = join(root, `src/content/${locale}/messages.json`);
    const messages = JSON.parse(readFileSync(file, 'utf8'));
    if (locale in copy) {
      for (const [path, value] of Object.entries(copy[locale].messages))
        setPath(messages, path, value);
    }
    const existingMenus =
      messages.navigation.menus && typeof messages.navigation.menus === 'object'
        ? messages.navigation.menus
        : {};
    messages.navigation.menus = { ...existingMenus, [fixtureMenu.key]: menuLabels };
    writeOwnedFile(root, file, JSON.stringify(messages, null, 2));
    if (locale in copy) {
      for (const [page, title] of Object.entries(copy[locale].pages)) {
        for (const ext of ['md', 'mdx']) {
          rmSync(join(root, `src/content/pages/${locale}/${page}.${ext}`), { force: true });
        }
        writeOwnedFile(
          root,
          join(root, `src/content/pages/${locale}/${page}.md`),
          markdownPage(
            {
              title,
              description: `${identity.name} ${page} page.`,
              updatedAt: '2026-10-01',
              seo: { title, description: `${title} — ${identity.name}` },
            },
            `## ${title}\n\n${identity.name} owner-written ${page} copy.`,
          ),
        );
      }
    }
  }
  // Publish a frozen derived-site article with a custom slug while template drafts stay unpublished.
  for (const locale of keptLocales) {
    const fixtureDir = resolve(repo, 'tests/fixtures/articles', locale);
    if (existsSync(fixtureDir)) {
      const targetDir = join(root, 'src/content/articles', locale);
      mkdirSync(targetDir, { recursive: true });
      cpSync(fixtureDir, targetDir, { recursive: true });
    }
  }
  return root;
}
