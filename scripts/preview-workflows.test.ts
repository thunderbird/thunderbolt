/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, describe, expect, it } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { evaluate, interpolate, loadWorkflow, matchesPaths, type ExpressionContext } from './workflows/workflow-file'

type Step = {
  name?: string
  if?: string
  uses?: string
  run?: string
  env?: { [name: string]: string }
  with?: { only_update?: boolean; message?: string; number?: string; 'persist-credentials'?: boolean }
}

type Concurrency = { group: string; 'cancel-in-progress': boolean }

type Job = {
  name?: string
  needs?: string | string[]
  if?: string
  uses?: string
  with?: { [input: string]: string }
  concurrency?: Concurrency
  secrets?: { [name: string]: string }
  steps?: Step[]
}

type Workflow = {
  on: { [event: string]: { types?: string[]; paths?: string[]; inputs?: object } | null }
  concurrency: Concurrency
  jobs: { [name: string]: Job | undefined }
}

const repoRoot = join(import.meta.dir, '..')

const workflowSource = readFileSync(join(repoRoot, '.github/workflows/preview-deploy.yml'), 'utf8')
const workflow = loadWorkflow<Workflow>('preview-deploy.yml')
const { jobs } = workflow

const fakeBin = mkdtempSync(join(tmpdir(), 'preview-workflow-'))
afterAll(() => rmSync(fakeBin, { recursive: true, force: true }))

// Answers `gh pr view` from FAKE_HEAD_*.
writeFileSync(
  join(fakeBin, 'gh'),
  `#!/bin/sh
case "$*" in
  *headRefOid*) echo "$FAKE_HEAD_SHA" ;;
  *headRepository*) echo "$FAKE_HEAD_REPO" ;;
esac
`,
)
chmodSync(join(fakeBin, 'gh'), 0o755)

/** Runs a workflow `run:` script the way Actions does (`bash -e`), with `gh` stubbed. */
const runScript = (script: string, env: Record<string, string>) => {
  const outputFile = join(fakeBin, `output-${crypto.randomUUID()}`)
  writeFileSync(outputFile, '')
  const result = Bun.spawnSync(['bash', '-e', '-c', script], {
    env: {
      ...process.env,
      ...env,
      PATH: `${fakeBin}:${process.env.PATH}`,
      GITHUB_OUTPUT: outputFile,
    },
  })
  const outputs = Object.fromEntries(
    readFileSync(outputFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('=', 2) as [string, string]),
  )
  return { exitCode: result.exitCode, outputs }
}

const resolveScript = jobs.resolve?.steps?.find((step) => step.run?.includes('INPUT_HEAD_SHA'))?.run ?? ''

const eventHeadSha = 'a'.repeat(40)
const dispatchHeadSha = 'b'.repeat(40)

/** Runs resolve; a fork dispatch passes the current head as the reviewed SHA unless told otherwise. */
const resolveDispatch = (headRepo: string, reviewedSha = headRepo === 'acme/repo' ? '' : dispatchHeadSha) =>
  runScript(resolveScript, {
    BASE_REPO: 'acme/repo',
    PR_NUM: '42',
    INPUT_HEAD_SHA: reviewedSha,
    FAKE_HEAD_SHA: dispatchHeadSha,
    FAKE_HEAD_REPO: headRepo,
  })

/** What the jobs after resolve see for PR 42, running resolve only when its own `if` does. */
const contextFor = (
  event: string,
  headRepo: string | null,
  {
    draft = false,
    cancelled = false,
    reviewedSha,
  }: { draft?: boolean; cancelled?: boolean; reviewedSha?: string } = {},
) => {
  const isPullRequest = event === 'pull_request'
  const context = {
    'github.event_name': event,
    'github.repository': 'acme/repo',
    'github.event.pull_request.number': isPullRequest ? 42 : null,
    'github.event.pull_request.draft': isPullRequest ? draft : null,
    'github.event.pull_request.head.sha': isPullRequest ? eventHeadSha : null,
    'github.event.pull_request.head.repo.full_name': isPullRequest ? headRepo : null,
    'inputs.pr_number': isPullRequest ? null : '42',
    'cancelled()': cancelled,
  }
  if (evaluate(jobs.resolve?.if ?? 'true', context) !== true) {
    return { ...context, 'needs.resolve.result': 'skipped' }
  }
  const { exitCode, outputs } = resolveDispatch(headRepo ?? '', reviewedSha)
  return {
    ...context,
    'needs.resolve.result': exitCode === 0 ? 'success' : 'failure',
    'needs.resolve.outputs.head_sha': outputs.head_sha ?? null,
    'needs.resolve.outputs.is_fork': outputs.is_fork ?? null,
  }
}

const laterJobs = ['publish', 'deploy', 'smoke', 'comment']

/** The jobs after resolve that run, each given that the one before it succeeded. */
const jobsRun = (context: ExpressionContext) =>
  laterJobs.filter(
    (name) =>
      evaluate(jobs[name]?.if ?? 'false', {
        ...context,
        'needs.publish.result': 'success',
        'needs.deploy.result': 'success',
      }) === true,
  )

describe('preview deploy trust policy', () => {
  it.each([
    ['pull_request', 'acme/repo', true, false],
    ['pull_request', 'someone/fork', false, false],
    // The fork was deleted.
    ['pull_request', null, false, false],
    ['workflow_dispatch', 'acme/repo', true, false],
    ['workflow_dispatch', 'someone/fork', true, true],
  ])('routes %s from %s', (event, headRepo, publishes, forkPreview) => {
    const context = contextFor(event, headRepo)
    expect(jobsRun(context).includes('publish')).toBe(publishes)
    expect(evaluate(jobs.deploy?.with?.fork_preview ?? '', context)).toBe(forkPreview)
  })

  it('publishes nothing for a draft PR', () => {
    expect(jobsRun(contextFor('pull_request', 'acme/repo', { draft: true }))).not.toContain('publish')
  })

  it.each([
    ['pull_request', 'acme/repo'],
    ['workflow_dispatch', 'acme/repo'],
    ['workflow_dispatch', 'someone/fork'],
  ])('deploys on %s from %s', (event, headRepo) => {
    expect(jobsRun(contextFor(event, headRepo))).toEqual(laterJobs)
  })

  it.each([
    ['no reviewed SHA', 'someone/fork', ''],
    ['a fork PR that moved past the reviewed SHA', 'someone/fork', eventHeadSha],
    ['a same-repo PR that moved past the given SHA', 'acme/repo', eventHeadSha],
  ])('fails a dispatch with %s', (_, headRepo, reviewedSha) => {
    const { exitCode, outputs } = resolveDispatch(headRepo, reviewedSha)
    expect(exitCode).not.toBe(0)
    expect(outputs.head_sha).toBeUndefined()
    expect(jobsRun(contextFor('workflow_dispatch', headRepo, { reviewedSha }))).not.toContain('publish')
  })

  it('stops every later job once a newer push cancels the run', () => {
    expect(jobsRun(contextFor('pull_request', 'acme/repo', { cancelled: true }))).toEqual([])
    expect(jobsRun(contextFor('workflow_dispatch', 'someone/fork', { cancelled: true }))).toEqual([])
  })

  it('resolve runs no action', () => {
    expect(jobs.resolve?.uses).toBeUndefined()
    expect(jobs.resolve?.steps?.filter((step) => step.uses)).toEqual([])
  })

  it.each([
    ['pull_request', 'acme/repo', eventHeadSha],
    ['workflow_dispatch', 'someone/fork', dispatchHeadSha],
  ])('builds, tags and names everything after the PR and its head SHA on %s', (event, headRepo, headSha) => {
    const context = contextFor(event, headRepo)
    expect(interpolate(jobs.publish?.with?.ref ?? '', context)).toBe(headSha)
    expect(interpolate(jobs.publish?.with?.tag_override ?? '', context)).toBe(`pr-42-${headSha}`)

    // A missing PR number can point the comment or the smoke tests at the wrong deployment.
    expect(interpolate(jobs.comment?.steps?.[0]?.with?.number ?? '', context)).toBe('42')
    const names = workflowSource.match(/[a-z-]*pr-\$\{\{.+?\}\}/g) ?? []
    expect(new Set(names.map((name) => interpolate(name, context)))).toEqual(
      new Set([
        'pr-42',
        'preview-pr-42',
        'thunderbolt-pr-42',
        'app-pr-42',
        'api-pr-42',
        'auth-pr-42',
        'powersync-pr-42',
        'admin-pr-42',
      ]),
    )
  })

  it.each([
    ['a preview', jobs.publish?.with?.platforms ?? '', false],
    ['a push to main', null, true],
    ['a multi-arch build', 'linux/amd64,linux/arm64', true],
  ])('installs arm64 emulation for %s only when it builds arm64', (_, platforms, installs) => {
    const { publish } = loadWorkflow<Workflow>('images-publish.yml').jobs
    const qemu = publish?.steps?.find((step) => step.uses?.startsWith('docker/setup-qemu-action@'))
    expect(evaluate(qemu?.if ?? 'true', { 'inputs.platforms': platforms })).toBe(installs)
  })

  it('makes a new push start a new run', () => {
    expect(workflow.on.pull_request?.types).toEqual(expect.arrayContaining(['synchronize', 'reopened']))
    expect(workflow.concurrency['cancel-in-progress']).toBe(true)
  })

  // Every run that can deploy shares one group, so a push cancels them all, dispatched ones included.
  it.each([
    ['a same-repo pull_request', 'deploy', 'pull_request', 'acme/repo'],
    ['a dispatch', 'deploy', 'workflow_dispatch', null],
    ['the no-op fork pull_request', 'fork', 'pull_request', 'someone/fork'],
  ])('puts %s in the %s group', (_, group, event, headRepo) => {
    const dispatch = event === 'workflow_dispatch'
    expect(
      interpolate(workflow.concurrency.group, {
        'github.event_name': event,
        'github.event.pull_request.number': dispatch ? null : 42,
        'inputs.pr_number': dispatch ? '42' : null,
        'github.event.pull_request.head.repo.full_name': headRepo,
        'github.repository': 'acme/repo',
      }),
    ).toBe(`preview-pr-42-${group}`)
  })

  it.each(readdirSync(join(repoRoot, '.github/workflows')).filter((file) => file.endsWith('.yml')))(
    '%s does not trigger on pull_request_target',
    (file) => {
      const on: unknown = loadWorkflow<Workflow>(file).on
      const events = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {})
      expect(events).not.toContain('pull_request_target')
    },
  )
})

describe('checkout credentials', () => {
  const workflowFiles = readdirSync(join(repoRoot, '.github/workflows')).filter((file) => file.endsWith('.yml'))
  const checkouts = workflowFiles.flatMap((file) =>
    Object.entries(loadWorkflow<Workflow>(file).jobs).flatMap(([job, definition]) =>
      (definition?.steps ?? [])
        .filter((step) => step.uses?.startsWith('actions/checkout@'))
        .map((step) => ({ at: `${file} ${job}`, persists: step.with?.['persist-credentials'] !== false })),
    ),
  )

  // Only jobs that push or tag with git keep the token in .git/config.
  it('keeps credentials only in the jobs that push', () => {
    expect(
      checkouts
        .filter((checkout) => checkout.persists)
        .map((checkout) => checkout.at)
        .sort(),
    ).toEqual(['create-version-tag.yml create_tag', 'evals.yml scheduled-full', 'version-bump.yml version_bump'])
  })
})

/**
 * The preview Dockerfiles and every build-context source they copy in. Reads single-line `COPY`
 * only, so an `ADD` or a `RUN --mount=type=bind` source would need adding here.
 */
const dockerfileInputs = () => {
  const dockerfiles = readdirSync(join(repoRoot, 'deploy/docker'))
    .filter((name) => name.endsWith('.Dockerfile'))
    .map((name) => `deploy/docker/${name}`)
  const sources = dockerfiles.flatMap((dockerfile) =>
    readFileSync(join(repoRoot, dockerfile), 'utf8')
      .split('\n')
      .filter((line) => /^COPY\s/.test(line) && !line.includes('--from='))
      .flatMap((line) =>
        line
          .split(/\s+/)
          .slice(1, -1)
          .filter((arg) => !arg.startsWith('--')),
      ),
  )
  return [...dockerfiles, ...sources]
}

describe('preview deploy path gate', () => {
  const paths = workflow.on.pull_request?.paths ?? []

  it('gates pull_request on the preview inputs and keeps dispatch as the override', () => {
    expect(paths.length).toBeGreaterThan(0)
    expect(workflow.on.workflow_dispatch?.inputs).toHaveProperty('pr_number')
  })

  it.each(dockerfileInputs())('deploys when %s changes', (source) => {
    const file = statSync(join(repoRoot, source)).isDirectory() ? `${source}/x` : source
    expect(matchesPaths(paths, file)).toBe(true)
  })

  it.each([
    ['src/a.ts', true],
    ['backend/drizzle/0001.sql', true],
    ['docs/x.md', true],
    ['web/src/a.astro', true],
    ['deploy/pulumi/index.ts', true],
    ['.github/workflows/stack-deploy.yml', true],
    ['e2e/preview-smoke.spec.ts', true],
    ['src/a.test.ts', false],
    ['src/x/__snapshots__/a.test.ts.snap', false],
    ['backend/src/a.test.ts', false],
    ['e2e/a.spec.ts', false],
    ['.github/workflows/ci.yml', false],
    ['cli/src/a.ts', false],
    ['src-tauri/src/main.rs', false],
    ['deploy/k8s/values.yaml', false],
    ['README.md', false],
    ['.claude/x', false],
  ])('a change to %s deploys a preview: %p', (file, deploys) => {
    expect(matchesPaths(paths, file)).toBe(deploys)
  })
})

describe('release image path gate', () => {
  const paths = loadWorkflow<Workflow>('images-publish.yml').on.push?.paths ?? []

  it.each(dockerfileInputs())('rebuilds the images on main when %s changes', (source) => {
    const file = statSync(join(repoRoot, source)).isDirectory() ? `${source}/x` : source
    expect(matchesPaths(paths, file)).toBe(true)
  })
})

describe('preview teardown', () => {
  it('tears down same-repo PRs on close and leaves fork PRs to the hourly cleanup', () => {
    const teardown = loadWorkflow<Workflow>('preview-destroy.yml')
    expect(teardown.on.pull_request?.types).toEqual(['closed'])
    const runs = (event: string, headRepo: string | null) =>
      evaluate(teardown.jobs['resolve-pr']?.if ?? 'true', {
        'github.event_name': event,
        'github.event.pull_request.head.repo.full_name': headRepo,
        'github.repository': 'acme/repo',
      }) === true
    expect(runs('pull_request', 'acme/repo')).toBe(true)
    expect(runs('pull_request', 'someone/fork')).toBe(false)
    expect(runs('workflow_dispatch', null)).toBe(true)
  })

  it('only rewrites an existing preview comment', () => {
    const comment = loadWorkflow<Workflow>('preview-destroy.yml').jobs.comment?.steps?.find((step) =>
      step.uses?.startsWith('marocchino/sticky-pull-request-comment@'),
    )
    expect(comment?.with?.only_update).toBe(true)
  })

  it('says the cleanup took over when a newer destroy of the same stack supersedes this one', () => {
    const comment = loadWorkflow<Workflow>('preview-destroy.yml').jobs.comment
    expect(comment?.if).not.toContain('needs.destroy.result')
    expect(comment?.steps?.[0]?.with?.message).toContain(
      "needs.destroy.result == 'cancelled' && '**Preview teardown handed to the hourly cleanup**",
    )
  })

  it('destroys with the current Cloudflare token, not the one saved when the stack was deployed', () => {
    const steps = loadWorkflow<Workflow>('stack-deploy.yml').jobs.destroy?.steps ?? []
    const tokenStep = steps.find((step) => step.name === 'Use the current Cloudflare token')
    expect(tokenStep?.env?.INPUT_CLOUDFLARE_API_TOKEN).toBe('${{ secrets.CLOUDFLARE_API_TOKEN }}')
    const refresh = steps.find((step) => step.name === 'Refresh')
    const destroy = steps.find((step) => step.name === 'Destroy')
    expect(refresh?.run).toContain('pulumi refresh')
    for (const step of [refresh, destroy]) {
      expect(step?.run).toContain('${RUN_PROGRAM:+"--run-program"}')
      expect(step?.env?.RUN_PROGRAM).toBe('${{ steps.config.outputs.run_program }}')
    }
    expect(steps.indexOf(tokenStep!)).toBeLessThan(steps.indexOf(refresh!))
    expect(steps.indexOf(refresh!)).toBeLessThan(steps.indexOf(destroy!))

    const callers = [
      loadWorkflow<Workflow>('preview-destroy.yml').jobs.destroy,
      loadWorkflow<Workflow>('preview-cleanup.yml').jobs['destroy-orphans'],
    ]
    for (const caller of callers) {
      expect(caller?.secrets?.CLOUDFLARE_API_TOKEN).toBe('${{ secrets.CLOUDFLARE_API_TOKEN }}')
    }
  })

  describe('restoring the config before a destroy', () => {
    const tokenScript =
      loadWorkflow<Workflow>('stack-deploy.yml').jobs.destroy?.steps?.find(
        (step) => step.name === 'Use the current Cloudflare token',
      )?.run ?? ''

    // Answers `stack history` from FAKE_PULUMI_HISTORY and keeps `config set` values as files in FAKE_PULUMI_STATE.
    writeFileSync(
      join(fakeBin, 'pulumi'),
      `#!/bin/bash
if [ "$1 $2" = "stack history" ]; then
  [ -n "$FAKE_PULUMI_HISTORY_FAILS" ] && exit 1
  cat "$FAKE_PULUMI_HISTORY"
  exit 0
fi
op=$2
shift 2
pos=()
while [ $# -gt 0 ]; do
  case "$1" in
    -s) shift 2 ;;
    --non-interactive|--secret) shift ;;
    --) shift; pos+=("$@"); break ;;
    *) pos+=("$1"); shift ;;
  esac
done
file="$FAKE_PULUMI_STATE/\${pos[0]#thunderbolt-enterprise:}"
if [ "$op" = get ]; then [ -f "$file" ]; exit; fi
printf '%s' "\${pos[1]}" > "$file"
`,
    )
    chmodSync(join(fakeBin, 'pulumi'), 0o755)

    const plain = (value: string) => ({ value, secret: false })
    const branding = '{\n  "name": "Acme\\tCo"\n}'

    /** Runs the step against a stubbed history and returns its outputs and the config it set. */
    const restore = (history: unknown, env: Record<string, string> = {}) => {
      const dir = mkdtempSync(join(tmpdir(), 'pulumi-state-'))
      const historyFile = join(dir, 'history.json')
      const state = join(dir, 'state')
      mkdirSync(state)
      writeFileSync(historyFile, JSON.stringify(history))
      const result = runScript(tokenScript, {
        INPUT_STACK_NAME: 'preview-pr-1532',
        INPUT_CLOUDFLARE_API_TOKEN: 'new-token',
        FAKE_PULUMI_HISTORY: historyFile,
        FAKE_PULUMI_STATE: state,
        ...env,
      })
      const config = Object.fromEntries(readdirSync(state).map((key) => [key, readFileSync(join(state, key), 'utf8')]))
      rmSync(dir, { recursive: true, force: true })
      return { ...result, config }
    }

    it('takes the newest deploy past failed destroys, keeps values exact and skips secrets', () => {
      const { exitCode, outputs, config } = restore([
        { kind: 'destroy', result: 'failed', config: {} },
        {
          kind: 'update',
          result: 'succeeded',
          config: {
            'thunderbolt-enterprise:version': plain('pr-1532-new'),
            'thunderbolt-enterprise:cloudflareZoneId': plain('zone'),
            'thunderbolt-enterprise:branding': plain(branding),
            'thunderbolt-enterprise:ghcrToken': { value: '[secret]', secret: true },
          },
        },
        { kind: 'update', result: 'succeeded', config: { 'thunderbolt-enterprise:version': plain('pr-1532-old') } },
      ])
      expect(exitCode).toBe(0)
      expect(outputs.run_program).toBe('true')
      expect(config).toEqual({
        version: 'pr-1532-new',
        cloudflareZoneId: 'zone',
        branding,
        cloudflareApiToken: 'new-token',
        adminHostname: 'admin-pr-1532.preview.thunderbolt.io',
      })
    })

    it('destroys from state alone when the stack never deployed', () => {
      const { exitCode, outputs, config } = restore([{ kind: 'destroy', result: 'failed', config: {} }])
      expect(exitCode).toBe(0)
      expect(outputs.run_program).toBe('')
      expect(config).toEqual({})
    })

    it('fails instead of restoring part of the config when an entry cannot be read', () => {
      const { exitCode, outputs } = restore([
        { kind: 'update', result: 'succeeded', config: { 'thunderbolt-enterprise:version': 'not-an-object' } },
      ])
      expect(exitCode).not.toBe(0)
      expect(outputs.run_program).toBeUndefined()
    })

    it('fails instead of guessing when the history cannot be read', () => {
      const { exitCode, outputs } = restore([], { FAKE_PULUMI_HISTORY_FAILS: '1' })
      expect(exitCode).not.toBe(0)
      expect(outputs.run_program).toBeUndefined()
    })
  })

  it('queues deploys and destroys of the same stack instead of racing them', () => {
    const { deploy, destroy } = loadWorkflow<Workflow>('stack-deploy.yml').jobs
    const perStack = { group: 'pulumi-stack-${{ inputs.stack_name }}', 'cancel-in-progress': false }
    expect(deploy?.concurrency).toEqual(perStack)
    expect(destroy?.concurrency).toEqual(perStack)
  })
})
