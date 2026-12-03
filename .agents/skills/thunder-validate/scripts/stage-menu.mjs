/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const usage = `Usage: node stage-menu.mjs --target <change|flow|whole-app> [--repo DIR] [--base REF] [--files-from FILE] [--no-ci-lookup] [--help]
Prints the validation stage menu as one JSON document on stdout (diagnostics on stderr).
Read-only: runs git (and gh when looking up CI) and writes nothing in the repository. --files-from replaces git with a list of repo-relative paths.`;

const fail = (message) => {
  console.error(`${message}\n${usage}`);
  process.exit(2);
};

const parseArgs = (argv) => {
  const out = { noCi: false };
  const valued = { '--target': 'target', '--repo': 'repo', '--base': 'base', '--files-from': 'filesFrom' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help') { console.log(usage); process.exit(0); }
    if (arg === '--no-ci-lookup') { out.noCi = true; continue; }
    if (!valued[arg] || argv[i + 1] === undefined) fail(`Unknown or incomplete argument: ${arg}`);
    out[valued[arg]] = argv[++i];
  }
  if (!['change', 'flow', 'whole-app'].includes(out.target)) fail('--target must be change, flow or whole-app');
  return out;
};

/** Runs a command and returns trimmed stdout, or null when it fails or times out. */
const tryRun = (cmd, args, cwd, timeout = 8000, env = process.env) => {
  try {
    return execFileSync(cmd, args, { cwd, timeout, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
};

// A menu must never run code or take locks in the checkout it describes: no hooks, no fsmonitor
// program, no optional locks, no split index (which would write a shared index into the real .git).
const gitFlags = ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.splitIndex=false'];
const git = (args, repo, timeout, env) => tryRun('git', [...gitFlags, ...args], repo, timeout, env);

const resolveRepo = (repo) => resolve(repo ?? git(['rev-parse', '--show-toplevel'], process.cwd()) ?? process.cwd());

/** Merge-base of HEAD with `--base`, else origin/main, else main. Null when no default ref resolves; a bad `--base` is a usage error. */
const resolveBase = (repo, requested) => {
  const mergeBase = (ref) => git(['merge-base', ref, 'HEAD'], repo);
  if (requested) return mergeBase(requested) ?? fail(`--base ${requested} has no merge-base with HEAD`);
  return ['origin/main', 'main'].map(mergeBase).find(Boolean) ?? null;
};

/** Files changed since the merge-base (committed, staged, unstaged, untracked-but-not-ignored), or null when git fails. */
const gitChangedFiles = (repo, base) => {
  // -z: without it git quotes and escapes non-ASCII paths, which then match no path rule.
  // --no-renames: a file moved off a sensitive path must still be listed under its old path.
  // `git diff` refreshes stat data and rewrites the index even with optional locks off, so it gets a throwaway copy.
  const scratch = mkdtempSync(join(tmpdir(), 'stage-menu-'));
  try {
    const index = join(scratch, 'index');
    const realIndex = resolve(repo, git(['rev-parse', '--git-path', 'index'], repo) ?? '');
    copyFileSync(realIndex, index);
    // Keep the original's time: git trusts cached stats for files older than the index, and a fresh copy
    // is newer than all of them, which would hide a same-size edit made in the second the index was written.
    const { atime, mtime } = statSync(realIndex);
    utimesSync(index, atime, mtime);
    const paths = (args) => git(args, repo, 30000, { ...process.env, GIT_INDEX_FILE: index })?.split('\0').filter(Boolean) ?? null;
    const diff = paths(['diff', '--name-only', '--no-renames', '-z', base]);
    const untracked = paths(['ls-files', '--others', '--exclude-standard', '-z']);
    return diff && untracked ? [...new Set([...diff, ...untracked])] : null;
  } catch {
    return null;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

// Docs, CI and agent-prompt material never ship in the running app. Prose elsewhere counts only
// outside the shipped trees: translation catalogs and bundled markdown under src/ do reach users.
const shippedTreeRe = /^(?:src|shared|backend|public|src-tauri|cli)\//;
const isNonApp = (p) => /^(?:docs|\.agents|\.claude|\.github)\//.test(p) || (/\.(?:mdx?|txt|rst)$/i.test(p) && !shippedTreeRe.test(p));

// What scripts/performance and docs/internals/development/performance.md exercise; test files are excluded below.
const performanceSensitive = [
  /^src\/(?:app|index)\.tsx$/, // entry bundle and route loading (routeChunkLoaders)
  /^src\/(?:components\/chat|chats)\//, // chat rendering, long-chat scroll, streaming (markdown-benchmark, chat journeys)
  /^src\/(?:ai|content-view|layout)\//, // streaming pipeline and the sidebar/panel transitions the journeys drive
  /^src\/(?:db|dal|search)\//, // local database and the FTS search index (search-index.ts)
  /^src\/components\/(?:sidebar|prompt)/, // sidebar transitions, composer typing, model search
  /^scripts\/performance\//, // the harness itself
  /(?:^|\/)(?:package\.json|bun\.lock|vite\.config\.[cm]?[jt]s)$/, // dependency and build-config changes move bundle size and startup
];
const isTest = (p) => /^e2e\/|(?:^|\/)(?:__tests__|__mocks__|__fixtures__|fixtures)\/|\.(?:test|spec)\.[^/]+$/.test(p);

const stageText = {
  app: ['App running', 'thunder-validate', 'Per-platform PASS/FAIL matrix, break attempts and runtime angles'],
  code: ['Code', 'thunder-deep-review', 'Complexity, architecture, types, packages, tests, legal, plus measured bundle, coverage, lines and licences'],
  performance: ['Performance', 'thunder-performance', 'CPU, memory, re-renders and load time; builds the app twice in production mode and runs alone at the end'],
  crypto: ['Cryptography', 'thunder-red-team', 'Attacks on the end-to-end-encryption claims'],
};

/**
 * Imports the review orchestrator that ships beside this skill; null (with a stderr note) when unavailable.
 * Never from `--repo`: that checkout is the one under validation, and importing its code would run it
 * before the user has chosen anything.
 */
const loadOrchestrator = async () => {
  try {
    return await import(new URL('../../../../.github/scripts/review-orchestrator.mjs', import.meta.url).href);
  } catch (error) {
    console.error(`review-orchestrator unavailable (${error.message}); degrading code/crypto rules`);
    return null;
  }
};

/** True when the `review` job of CI's thunder-deep-review succeeded on HEAD (clean tree, gh present, PR head == HEAD). Never throws. */
const ciCheckPassedOnHead = (repo) => {
  if (git(['status', '--porcelain'], repo) !== '') return false;
  const head = git(['rev-parse', 'HEAD'], repo);
  const raw = tryRun('gh', ['pr', 'view', '--json', 'headRefOid,statusCheckRollup'], repo);
  if (!head || !raw) return false;
  try {
    const pr = JSON.parse(raw);
    return pr.headRefOid === head && (pr.statusCheckRollup ?? []).some((c) => c.workflowName === 'thunder-deep-review' && c.name === 'review' && c.conclusion === 'SUCCESS');
  } catch {
    return false;
  }
};

/** Recommendation and note per stage, as `[recommended, note]`. */
const stageRows = ({ target, repo, files, diffKnown, orchestrator, ci }) => {
  if (target !== 'change') {
    const extra = [false, 'not recommended for this kind of request; select it to add it'];
    return { app: [true, ''], code: extra, performance: extra, crypto: extra };
  }
  if (!diffKnown) {
    // Never present a failed comparison as an empty diff: fall back to the default pair and say why.
    const note = 'could not compute the diff; this recommendation is a default';
    return { app: [true, note], code: [true, note], performance: [false, note], crypto: [false, note] };
  }
  const readContent = (f) => {
    try {
      return readFileSync(join(repo, f), 'utf8');
    } catch {
      return '';
    }
  };
  const lanes = orchestrator?.selectLanes(files.map((filename) => ({ filename })), readContent).lanes;
  const hasCode = lanes ? lanes.some((l) => l !== 'I') : files.some((f) => !isNonApp(f));
  const appOk = files.some((f) => !isNonApp(f));
  // Tests and docs fixtures sit on the same paths but change neither performance nor the E2EE surface.
  const shipped = files.filter((f) => !isNonApp(f) && !isTest(f));
  const e2ee = orchestrator ? shipped.filter(orchestrator.matchesSecurityPath) : [];
  const perf = shipped.filter((f) => performanceSensitive.some((re) => re.test(f)));
  return {
    app: appOk ? [true, ''] : [false, 'this diff cannot change the running app'],
    code: [hasCode, hasCode && ci() ? 'the thunder-deep-review CI check passed on this commit' : ''],
    performance: [perf.length > 0, perf.length ? `diff touches performance-sensitive paths: ${perf.slice(0, 3).join(', ')}` : 'no performance-sensitive path changed'],
    crypto: !orchestrator ? [false, 'E2EE path rules unavailable in this checkout']
      : [e2ee.length > 0, e2ee.length ? `${e2ee.length} changed file(s) on E2EE paths` : 'this diff does not touch E2EE paths'],
  };
};

/** Builds the full menu document. `ci` is a thunk so the lookup only runs when `code` is recommended. */
const buildMenu = ({ target, repo, base, files, diffKnown, orchestrator, ci }) => {
  const rows = stageRows({ target, repo, files, diffKnown, orchestrator, ci });
  const options = Object.entries(stageText).map(([id, [label, owner, description]]) =>
    ({ id, label, owner, description, note: rows[id][1], recommended: rows[id][0] }));
  return {
    question: 'Which stages should this validation run?', multiSelect: true, target, base, changedFiles: diffKnown ? files.length : null,
    options, recommended: options.filter((o) => o.recommended).map((o) => o.id),
  };
};

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  const repo = resolveRepo(args.repo);
  const fromFile = args.filesFrom !== undefined;
  const base = fromFile ? null : resolveBase(repo, args.base);
  const listed = () => readFileSync(args.filesFrom, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  const changed = fromFile ? listed() : base ? gitChangedFiles(repo, base) : null;
  const diffKnown = changed !== null;
  if (!diffKnown) console.error(base ? 'git could not list the changed files' : 'no merge-base with origin/main or main; pass --base <ref> or --files-from <file>');
  const files = changed ?? [];
  const orchestrator = args.target === 'change' && diffKnown ? await loadOrchestrator() : null;
  const ci = () => !fromFile && !args.noCi && ciCheckPassedOnHead(repo);
  console.log(JSON.stringify(buildMenu({ target: args.target, repo, base, files, diffKnown, orchestrator, ci }), null, 2));
};

await main();
