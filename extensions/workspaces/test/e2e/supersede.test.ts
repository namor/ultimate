import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable'
import { afterEach, expect, it, vi } from 'vitest'
import { git } from '../../../../lib/git.ts'
import type { ExtensionHost } from '../../../../server/extensions.ts'
import { context, prepareHarness } from '../../../../server/harness.ts'
import type { OpenHost } from '../../../../server/harness.ts'
import { Metadata } from '../../../../server/metadata.ts'
import { temp, until } from '../../../../test/helpers.ts'
import * as advance from '../../advance.ts'
import { pullRequestText } from '../../pull-request.ts'
import { waits } from '../../delivery.ts'
import type { Delivery } from '../../delivery.ts'
import { SubmissionLanded } from '../../api.ts'
import workspaceExtension, { actions } from '../../server.ts'
import { Workspaces, workspaces } from '../../workspaces.ts'

const settings = {
  repository: 'example/my-app',
  remote: 'origin',
  base: 'main',
  checks: ['test -f change.txt'],
  requiredChecks: ['verify'],
}

async function configureDelivery(directory: string, projectRoot: string, repository: string) {
  const personal = join(directory, '.ultimate')
  await mkdir(personal, { recursive: true })
  await writeFile(
    join(personal, 'settings.json'),
    JSON.stringify({ delivery: { [projectRoot]: { ...settings, repository } } }),
  )
}

const openedHosts: OpenHost[] = []
afterEach(async () => {
  for (const opened of openedHosts.splice(0)) await opened.close()
  vi.restoreAllMocks()
})

async function fixture() {
  const directory = await temp('ultimate-supersede-')
  const projectRoot = join(directory, 'project')
  await mkdir(projectRoot)
  await git(projectRoot, 'init', '-b', 'main')
  await git(projectRoot, 'config', 'user.email', 'test@example.com')
  await git(projectRoot, 'config', 'user.name', 'Test')
  await git(projectRoot, 'commit', '--allow-empty', '-m', 'base')
  const prepared = await prepareHarness({
    projectRoot,
    home: join(directory, 'state'),
    userHome: directory,
    ultimateRoot: projectRoot,
  })
  let opened: OpenHost
  const resources = new Map<string, unknown>()
  const emit = vi.fn<(...args: unknown[]) => void>()
  const host = {
    ...prepared,
    harness: () => opened.harness,
    metadata: Metadata,
    implement: () => {},
    emit,
    doc: () => undefined,
    need: () => ({ subject: async () => undefined, setStanding: async () => {} }),
    want: () => undefined,
    projectSettings: async () => ({}),
    extensions: () => [{ name: 'workspaces', enabled: true }],
    resource<T>(key: string, create: () => T): T {
      if (!resources.has(key)) resources.set(key, create())
      return resources.get(key) as T
    },
    onOpen: () => {},
    onClose: () => {},
  } as unknown as ExtensionHost
  prepared.registry.install(workspaceExtension(host))
  opened = await prepared.open()
  openedHosts.push(opened)
  const { harness } = opened
  const service = workspaces(host)
  const conversation = () =>
    harness.createConversation({ ownership: { kind: 'ownerless' } }, context)
  const { id } = await conversation()
  await harness.commit(async (tx) => {
    await tx.appendEntry(id, { kind: 'test.submit-point' })
    await service.create(tx, id, projectRoot)
  }, context)
  await service.ready(id, context)
  const workspace = (await service.get(id, context))!
  const commit = async (text: string) => {
    await writeFile(join(workspace.path, 'change.txt'), text)
    await git(workspace.path, 'add', 'change.txt')
    await git(workspace.path, 'commit', '-m', text)
    return git(workspace.path, 'rev-parse', 'HEAD^{tree}')
  }
  const tree = await commit('first tip')
  // Test submit's transaction without letting the asynchronous lander consume the queue.
  harness.hold()
  return {
    host,
    emit,
    harness,
    service,
    id,
    workspace,
    commit,
    tree,
    conversation,
    directory,
    projectRoot,
  }
}

async function blockedDelivery(mergeIntent: boolean, runtimeChanged = false) {
  const { harness, service, id, workspace, commit, tree, conversation, directory, projectRoot } =
    await fixture()
  const other = await conversation()
  const { id: oldId } = await service.submit(id, 'None', context)
  await harness.commit(async (tx) => {
    const index = await tx.doc(Workspaces, ROOT_CONVERSATION_ID)
    const entry = index.queue.find((item) => item.id === oldId)!
    const at = (await tx.appendEntry(other.id, { kind: 'test.submit-point' })).id
    index.queue.push({ ...entry, id: 'unrelated', conversationId: other.id, at, state: 'queued' })
    entry.state = 'waiting'
    entry.delivery = {
      settings,
      risk: 'high',
      review: 'first tip review',
      baseline: workspace.base,
      candidate: entry.tip,
      tree,
      branch: 'ultimate-delivery/test',
      checkedAt: Date.now(),
      runtime: runtimeChanged ? 'old-runtime' : advance.deliveryRuntime(),
      stage: 'blocked',
      cause: runtimeChanged ? 'runtime' : 'check-failed',
      resumeStage: 'ci',
      reason: runtimeChanged
        ? 'Local verification ran on another runtime'
        : 'Required GitHub check verify: failure',
      pr: 33,
      url: 'https://github.com/example/my-app/pull/33',
      publishApproved: true,
      approvals: [{ action: 'publish', at: Date.now(), by: 'user' }],
      wake: { block: 1, to: 'branch' },
      ...(mergeIntent ? { mergeIntent } : {}),
    }
  }, context)
  const assessment = {
    risk: 'low' as const,
    review: 'reviewer #9 approved',
    reviewedTree: runtimeChanged ? tree : await commit('replacement tip'),
  }
  const snapshot = async () => (await harness.snapshot(Workspaces, ROOT_CONVERSATION_ID, context))!
  const resubmit = async () => {
    const { id: newId } = await service.submit(id, 'None', context, assessment)
    return { index: await snapshot(), oldId, newId, assessment }
  }
  return { resubmit, snapshot, directory, projectRoot }
}

it('supersedes a delivery blocked by required CI without asking the user to stop it (PR #33)', async () => {
  const { index, oldId, newId, assessment } = await (await blockedDelivery(false)).resubmit()
  expect(index.queue.map((item) => item.id)).toEqual(['unrelated', newId])
  const result = index.results[oldId]
  expect(result).toMatchObject({ outcome: 'failed', delivery: { pr: 33 } })
  expect(result.reason?.startsWith(`Superseded by ${newId}`)).toBe(true)
  expect(result.reason).toContain('its PR is closed')
  expect(index.closing).toContainEqual(
    expect.objectContaining({ repository: 'example/my-app', pr: 33 }),
  )
  const replacement = index.queue.find((item) => item.id === newId)!
  expect(replacement).toMatchObject({ state: 'queued', assessment })
  // Approvals live on the delivery, so a fresh entry with no delivery has none.
  expect(replacement.delivery).toBeUndefined()
  expect(index.queue.filter(({ delivery }) => delivery && waits(delivery)?.on === 'user')).toEqual(
    [],
  )
})

it('rebuilds with the renewed review and without the public copy its owner withdrew', async () => {
  const { harness, service, id, workspace, tree, directory, projectRoot } = await fixture()
  const remote = join(directory, 'remote.git')
  await git(directory, 'clone', '--bare', projectRoot, remote)
  await git(projectRoot, 'remote', 'add', 'origin', remote)
  vi.spyOn(advance, 'github').mockReturnValue(
    async () => ({ commit: { sha: workspace.base } }) as never,
  )
  const old = {
    risk: 'low' as const,
    review: 'original review',
    reviewedTree: await git(projectRoot, 'rev-parse', 'HEAD^{tree}'),
    pullRequest: { title: 'Withdrawn title', body: 'Withdrawn wording' },
  }
  await service.submit(id, 'None', context, old)
  await harness.commit(async (tx) => {
    const entry = (await tx.doc(Workspaces, ROOT_CONVERSATION_ID)).queue[0]
    entry.deliveryConfig = settings
  }, context)
  const snapshot = () => harness.snapshot(Workspaces, ROOT_CONVERSATION_ID, context)
  harness.release()
  await until(async () => (await snapshot())?.queue[0]?.delivery?.stage === 'review')
  harness.hold()
  const initial = (await snapshot())!.queue[0].delivery!
  await configureDelivery(directory, projectRoot, settings.repository)
  const revised = { risk: 'high' as const, review: 'renewed review', reviewedTree: tree }
  await service.submit(id, 'None', context, revised)
  const renewed = (await snapshot())!.queue[0].delivery!
  expect(renewed).toMatchObject({
    candidate: initial.candidate,
    tree,
    stage: 'publish',
    changes: {
      commits: { count: 1, items: ['first tip'] },
      paths: { count: 1, items: ['change.txt'] },
    },
  })
  expect(renewed.pullRequest).toBeUndefined()
  // Resume at the durable checkpoint after the stale candidate was discarded.
  await harness.commit(async (tx) => {
    const entry = (await tx.doc(Workspaces, ROOT_CONVERSATION_ID)).queue[0]
    delete entry.delivery
    entry.rebuilds = 1
    entry.state = 'queued'
  }, context)
  harness.release()
  await until(async () => !!(await snapshot())?.queue[0]?.delivery)
  const rebuilt = (await snapshot())!.queue[0].delivery!
  expect(rebuilt).toMatchObject({
    review: revised.review,
    risk: revised.risk,
    stage: 'publish',
    tree,
  })
  expect(rebuilt.publishApproved).toBeUndefined()
  const payload = pullRequestText(rebuilt)
  expect(payload.title).not.toContain('Withdrawn')
  expect(payload.body).not.toContain('Withdrawn')
  expect(payload.body).toContain('Risk: high')
  expect(payload.body).toContain(rebuilt.candidate)
  expect(payload.body).toContain(tree)
})

it('supersedes a runtime-blocked delivery on the same tip and clears its active approvals', async () => {
  const { resubmit, snapshot, directory, projectRoot } = await blockedDelivery(false, true)
  const before = await snapshot()
  await configureDelivery(directory, projectRoot, 'example/other-app')
  await expect(resubmit()).rejects.toThrow('acceptanceReview')
  expect(await snapshot()).toEqual(before)
  await configureDelivery(directory, projectRoot, settings.repository)
  const { index, oldId, newId, assessment } = await resubmit()
  const old = index.results[oldId]
  expect(newId).not.toBe(oldId)
  expect(old.delivery?.approvals).toEqual([
    { action: 'publish', at: expect.any(Number), by: 'user' },
  ])
  const replacement = index.queue.find((item) => item.id === newId)!
  expect(replacement).toMatchObject({
    tip: old.tip,
    state: 'queued',
    assessment,
    deliveryConfig: settings,
  })
  expect(replacement.acceptanceReview).toBeUndefined()
  expect(index.closing).toContainEqual(
    expect.objectContaining({ repository: settings.repository, pr: 33 }),
  )
  expect(replacement.delivery).toBeUndefined()
  expect(replacement.approvals).toBeUndefined()
})

it('queues the replacement behind a delivery with an uncertain merge', async () => {
  const { index, oldId, newId } = await (await blockedDelivery(true)).resubmit()
  expect(index.queue.map((item) => item.id)).toEqual([oldId, 'unrelated', newId])
  expect(index.queue[2].state).toBe('queued')
  expect(index.results[oldId]).toBeUndefined()
})

it.each(['parked', 'stopped'] as const)(
  'reconciles a %s delivery without changing the reported GitHub outcome',
  async (kind) => {
    const { host, emit, harness, service, id, workspace, tree, projectRoot } = await fixture()
    const { id: submission, lander } = await service.submit(id, 'None', context)
    const baseline = workspace.base
    const candidate = await git(projectRoot, 'commit-tree', tree, '-m', 'checked candidate')
    const merged = await git(
      projectRoot,
      'commit-tree',
      tree,
      '-p',
      baseline,
      '-p',
      candidate,
      '-m',
      'manual merge',
    )
    const later = await git(projectRoot, 'commit-tree', tree, '-p', merged, '-m', 'newer main')
    const baselineTree = await git(projectRoot, 'rev-parse', `${baseline}^{tree}`)
    const wrongTreeMerge = await git(
      projectRoot,
      'commit-tree',
      baselineTree,
      '-p',
      baseline,
      '-p',
      candidate,
      '-m',
      'merge with a different tree',
    )
    const repository = 'example/my-app'
    const branch = `ultimate-delivery/${submission}`
    const url = `https://github.com/${repository}/pull/7`
    const delivery: Delivery = {
      settings: {
        repository,
        remote: 'origin',
        base: 'main',
        checks: ['verify'],
        requiredChecks: ['verify'],
      },
      risk: 'medium',
      review: 'review of the fixture tree',
      baseline,
      candidate,
      tree,
      branch,
      checkedAt: 1,
      runtime: advance.deliveryRuntime(),
      stage: 'merge',
      pr: 7,
      url,
      ...(kind === 'parked' ? { stage: 'blocked', resumeStage: 'ci', cause: 'check-failed' } : {}),
    }
    if (kind === 'stopped') {
      delivery.approvals = [{ action: 'stop', by: 'user', candidate, at: 2 }]
      await git(projectRoot, 'merge', '--ff-only', later)
    }
    await harness.commit(async (tx) => {
      const index = await tx.doc(Workspaces, ROOT_CONVERSATION_ID)
      const entry = index.queue[0]
      if (kind === 'parked') {
        entry.state = 'waiting'
        entry.delivery = delivery
        return
      }
      index.queue = []
      index.items[String(id)].landed = later
      index.results[submission] = {
        outcome: 'failed',
        reason: 'Stopped by user',
        delivery,
        target: 'main',
        tip: entry.tip,
        lander,
        steps: [],
        at: entry.at,
        conversationId: id,
        divergence: 'None',
      }
    }, context)
    const repo = { full_name: repository }
    const requests: string[] = []
    let remoteTip = baseline
    let reportedMerge = merged
    let open = kind === 'parked'
    let conclusion = open ? 'failure' : 'success'
    const api: advance.Github = async (path, method = 'GET') => {
      expect(method).toBe('GET')
      requests.push(path)
      if (path === `repos/${repository}/pulls/7`)
        return {
          number: 7,
          state: open ? 'open' : 'closed',
          merged: !open,
          merge_commit_sha: open ? null : reportedMerge,
          head: { sha: candidate, ref: branch, repo },
          base: { ref: 'main', sha: baseline, repo },
        } as never
      if (path.endsWith('/protection'))
        return {
          enforce_admins: { enabled: true },
          required_pull_request_reviews: { required_approving_review_count: 0 },
          required_status_checks: { strict: true, checks: [{ context: 'verify', app_id: 1 }] },
        } as never
      if (path === `repos/${repository}/commits/${candidate}/check-runs?filter=latest&per_page=100`)
        return {
          total_count: 1,
          check_runs: [
            {
              name: 'verify',
              head_sha: candidate,
              status: 'completed',
              conclusion,
              app: { id: 1, slug: 'github-actions' },
            },
          ],
        } as never
      if (path === `repos/${repository}/git/matching-refs/heads/main`)
        return [{ ref: 'refs/heads/main', object: { type: 'commit', sha: remoteTip } }] as never
      if (path === `repos/${repository}/git/ref/heads/main`)
        return { ref: 'refs/heads/main', object: { type: 'commit', sha: remoteTip } } as never
      throw new Error(`Unexpected ${path}`)
    }
    const observe = advance.observePullOutcome
    vi.spyOn(advance, 'observePullOutcome').mockImplementation(
      (source, saved, signal, _api, now, refreshOpen) =>
        observe(source, saved, signal, api, now, refreshOpen),
    )
    const reconcile = () =>
      actions.reconcile({ id: submission, candidate, tree }, {
        host,
        conversationId: id,
        origin: 'agent',
        signal: new AbortController().signal,
      } as never)
    const snapshot = async () =>
      (await harness.snapshot(Workspaces, ROOT_CONVERSATION_ID, context))!
    const refreshParked = async () => {
      const parked = await snapshot()
      await expect(reconcile()).resolves.toMatchObject({
        status: 'unchanged',
        evidence: {
          base: baseline,
          passed: false,
          checks: [{ name: 'verify', conclusion: 'failure' }],
        },
      })
      expect(await snapshot()).toEqual(parked)
      conclusion = 'success'
      await expect(reconcile()).resolves.toMatchObject({
        status: 'queued',
        evidence: { base: baseline, passed: true },
      })
      const refreshed = (await snapshot()).queue[0].delivery!
      expect(refreshed.stage).toBe('merge')
      expect(refreshed.mergeApproved).toBeUndefined()
      open = false
    }
    if (kind === 'parked') await refreshParked()
    const before = await snapshot()
    await expect(reconcile()).rejects.toThrow('GitHub target does not contain')
    expect(await snapshot()).toEqual(before)
    reportedMerge = remoteTip = wrongTreeMerge
    await expect(reconcile()).rejects.toThrow('must match the verified tree')
    expect(await snapshot()).toEqual(before)
    expect(emit.mock.calls.filter(([, event]) => event === SubmissionLanded)).toHaveLength(0)
    reportedMerge = merged
    remoteTip = kind === 'parked' ? merged : later
    const verifyReplacementAndRecreation = async () => {
      const unrelated = await git(
        projectRoot,
        'commit-tree',
        tree,
        '-p',
        baseline,
        '-m',
        'unrelated target',
      )
      await git(projectRoot, 'reset', '--hard', unrelated)
      await git(projectRoot, 'replace', unrelated, later)
      await git(projectRoot, 'merge-base', '--is-ancestor', merged, 'refs/heads/main')
      await expect(reconcile()).rejects.toThrow('local target does not contain')
      expect(await snapshot()).toEqual(before)
      expect(await git(projectRoot, 'rev-parse', 'refs/heads/main')).toBe(unrelated)
      expect(emit.mock.calls).toEqual([])
      await git(projectRoot, 'replace', '-d', unrelated)
      await git(projectRoot, 'reset', '--hard', later)
      await service.discard(id, context)
      harness.release()
      await service.ready(id, context)
      expect((await service.get(id, context))?.state).toBe('ready')
      expect((await service.get(id, context))?.landed).toBeUndefined()
    }
    if (kind === 'stopped') await verifyReplacementAndRecreation()
    expect(await reconcile()).toEqual({ status: kind === 'parked' ? 'queued' : 'landed' })
    if (kind === 'parked') {
      harness.release()
      await until(async () => (await snapshot()).results[submission]?.outcome === 'landed')
    }
    const after = await snapshot()
    expect(after.results[submission]).toMatchObject({
      outcome: 'landed',
      sha: merged,
      base: baseline,
      pr: url,
    })
    expect(after.results[submission].delivery?.mergeIntent).toBeUndefined()
    expect(after.results[submission].delivery?.mergeApproved).toBeUndefined()
    expect(after.results[submission].delivery?.publishApproved).toBeUndefined()
    expect(after.results[submission].delivery?.approvals).toEqual(delivery.approvals)
    expect(after.results[submission].pushed).toBeUndefined()
    expect(after.items[String(id)].landed).toBe(kind === 'parked' ? merged : undefined)
    expect(await git(projectRoot, 'rev-parse', 'refs/heads/main')).toBe(
      kind === 'parked' ? merged : later,
    )
    const requestCount = requests.length
    expect(await reconcile()).toEqual({ status: 'landed' })
    expect(requests).toHaveLength(requestCount)
    expect(emit.mock.calls.filter(([, event]) => event === SubmissionLanded)).toEqual([
      [
        expect.anything(),
        SubmissionLanded,
        expect.objectContaining({ submission, sha: merged, target: 'main' }),
      ],
    ])
  },
)

it('returns the retained unmerged close without another read or report', async () => {
  const { harness, emit, service, id, workspace, tree } = await fixture()
  const { id: submission, lander } = await service.submit(id, 'None', context)
  const reason = 'Delivery PR was closed without merging'
  const candidate = await git(workspace.path, 'rev-parse', 'HEAD')
  await harness.commit(async (tx) => {
    const index = await tx.doc(Workspaces, ROOT_CONVERSATION_ID)
    const [entry] = index.queue.splice(0, 1)
    index.results[submission] = {
      ...entry,
      lander,
      outcome: 'failed',
      reason,
      delivery: {
        settings: {
          repository: 'example/my-app',
          remote: 'origin',
          base: 'main',
          checks: ['verify'],
          requiredChecks: ['verify'],
        },
        candidate,
        tree,
        baseline: workspace.base,
        branch: `ultimate-delivery/${submission}`,
        pr: 7,
        stage: 'closed',
        cause: 'closed',
        reason,
        risk: 'medium',
        review: 'fixture',
        runtime: advance.deliveryRuntime(),
        checkedAt: 1,
      },
    }
  }, context)
  const observe = vi
    .spyOn(advance, 'observePullOutcome')
    .mockRejectedValue(new Error('Unexpected GitHub read'))
  const signal = new AbortController().signal
  const reconcile = () =>
    service.reconcileDelivery({ id: submission, candidate, tree }, [id], signal, context)
  const snapshot = () => harness.snapshot(Workspaces, ROOT_CONVERSATION_ID, context)
  const before = await snapshot()
  expect(await reconcile()).toEqual({ status: 'closed' })
  expect(await reconcile()).toEqual({ status: 'closed' })
  expect(observe).not.toHaveBeenCalled()
  expect(await snapshot()).toEqual(before)
  expect(emit.mock.calls).toEqual([])
})
