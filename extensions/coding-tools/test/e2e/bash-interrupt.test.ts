import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux'
import { afterAll, beforeAll, expect, it } from 'vitest'
import codingTools, { actions, changes } from '../../server.ts'
import { context, prepareHarness } from '../../../../server/harness.ts'
import type { OpenHost } from '../../../../server/harness.ts'
import { LiveDoc } from '@earendil-works/pi-durable'
import { eventHost, idleNeed, temp, until } from '../../../../test/helpers.ts'

const faux = fauxProvider()
let directory: string
let opened: OpenHost
beforeAll(async () => {
  directory = await temp('ultimate-bash-interrupt-')
  const prepared = await prepareHarness({
    ultimateRoot: directory,
    home: join(directory, 'home'),
    userHome: directory,
    faux,
  })
  prepared.registry.install(
    codingTools({
      home: prepared.home,
      images: prepared.images,
      need: idleNeed,
      emit: eventHost(() => opened.harness, 'coding-tools').emit,
      notice: () => {},
      onOpen: () => {},
      react: () => {},
    }),
  )
  opened = await prepared.open()
})
afterAll(async () => {
  await opened?.close()
})

/**
 * Run one bash call; once its command has touched `$READY`, queue `input` (a steer or a follow-up) when given. Returns the call's
 * result text, the user messages in order, and how long the run took.
 */
const cancel = (callId?: string) =>
  actions
    .cancel(callId === undefined ? {} : { callId }, {
      host: { harness: () => opened.harness },
      conversationId: opened.root.id,
    } as Parameters<typeof actions.cancel>[1])
    .catch((error: Error) => error.message)

async function run(args: Record<string, unknown>, input?: 'steer' | 'followUp' | 'cancel') {
  const root = (await opened.harness.conversation(opened.root.id, context))!
  const cancels: (string | null)[] = []
  let callId: string | undefined
  const started = join(directory, `started-${Math.random()}`)
  const command = `READY='${started}'; ${String(args.command)}`
  const route: FauxResponseFactory = (transcript) => {
    faux.appendResponses([route])
    const last = transcript.messages.at(-1)
    return last?.role === 'user' && last.content === 'Run'
      ? fauxAssistantMessage([fauxToolCall('bash', { ...args, command })], {
          stopReason: 'toolUse',
        })
      : fauxAssistantMessage('Complete')
  }
  faux.setResponses([route])
  const begin = performance.now()
  const first = await root.submit({ type: 'input', content: 'Run' }, context)
  const queued: { wait(context: unknown): Promise<unknown> }[] = []
  if (input) {
    await until(() => existsSync(started))
    if (input === 'cancel') {
      const live = await opened.harness.snapshot(LiveDoc, root.id, context)
      callId = live?.tools?.find((slot) => slot.name === 'bash')?.callId
      cancels.push(await cancel('unknown'), await cancel(callId))
    } else
      queued.push(
        await root.submit({ type: 'input', content: `a ${input}`, whenBusy: input }, context),
      )
  }
  await first.wait(context)
  // A finished call cannot be cancelled any more.
  if (callId) cancels.push(await cancel(callId))
  const ms = performance.now() - begin
  await Promise.all(queued.map((handle) => handle.wait(context)))
  const view = await root.context(context)
  const result = view.entries.filter((entry) => entry.kind === 'pi.tool-result').at(-1)?.model?.[0]
  const messages = view.messages
  return {
    result: JSON.stringify(result),
    isError: result?.role === 'toolResult' && result.isError,
    users: messages.filter((m) => m.role === 'user').map((m) => m.content),
    ms,
    cancels,
  }
}

it('ends an interruptible call when a steer arrives, kills it, and lets the run go on', async () => {
  const pid = join(directory, 'pid')
  const { result, isError, users, ms } = await run(
    {
      command: `echo $$ > '${pid}'; echo polling; touch "$READY"; sleep 30`,
      interruptible: true,
    },
    'steer',
  )
  expect(ms).toBeLessThan(15000)
  expect(isError).toBe(false)
  expect(result).toMatch(/polling(\\n)+\[Interrupted by a steering message after \d+(ms|\.\ds|s)/)
  expect(users.at(-1)).toBe('a steer')
  const shell = Number(await readFile(pid, 'utf8'))
  expect(() => process.kill(shell, 0)).toThrow('ESRCH')
})

it('ends any call the user cancels, kills it, and lets the run go on', async () => {
  const pid = join(directory, 'cancel-pid')
  const { result, isError, cancels, ms } = await run(
    { command: `echo $$ > '${pid}'; echo working; touch "$READY"; sleep 30` },
    'cancel',
  )
  expect(cancels).toEqual(['That bash call is not running', null, 'That bash call is not running'])
  expect(ms).toBeLessThan(15000)
  expect(isError).toBe(false)
  expect(result).toMatch(/working(\\n)+\[Cancelled by the user after \d+(ms|\.\ds|s)/)
  const shell = Number(await readFile(pid, 'utf8'))
  expect(() => process.kill(shell, 0)).toThrow('ESRCH')
  expect((await opened.harness.snapshot(LiveDoc, opened.root.id, context))?.run).toBeUndefined()
})

it('keeps the notice when the output fills the retained window', async () => {
  const { result } = await run(
    { command: 'seq 1 5000; touch "$READY"; sleep 30', interruptible: true },
    'steer',
  )
  // The steer can land before the pipe is drained, so the output may stop short of 5000; the notice still comes last.
  expect(result).toMatch(/\d(\\n)+\[Interrupted by a steering message after/)
})

it('lets an unmarked call finish when a steer arrives', async () => {
  const { result } = await run({ command: 'touch "$READY"; sleep 1; echo finished' }, 'steer')
  expect(result).toContain('finished')
  expect(result).not.toContain('Interrupted')
})

it('lets an interruptible call finish when a follow-up arrives', async () => {
  const { result } = await run(
    { command: 'touch "$READY"; sleep 1; echo finished', interruptible: true },
    'followUp',
  )
  expect(result).toContain('finished')
  expect(result).not.toContain('Interrupted')
})

it('refuses an interruptible call that changes things', async () => {
  const marker = join(directory, 'ran')
  const { result, isError } = await run({
    command: `touch '${marker}'; git push origin main`,
    interruptible: true,
  })
  expect(isError).toBe(true)
  expect(result).toContain('changes things (push)')
  expect(existsSync(marker)).toBe(false)
  for (const poll of [
    'for i in 1 2; do gh pr checks 28; sleep 30; done',
    'until git merge-base --is-ancestor abc origin/main; do sleep 20; git fetch; done',
    'until [ -f /tmp/install-done ] || [ -f install.done ]; do sleep 10; done',
    'git log --grep=commit; sleep 5',
  ])
    expect(changes(poll)).toBeUndefined()
  for (const command of [
    'git commit -m x',
    'git \\\npush origin main',
    'git -C repo push',
    'pnpm install',
    'php artisan migrate:fresh',
    'sleep 5 && git merge x',
  ])
    expect(changes(command)).toBeDefined()
})
