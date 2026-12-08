// Answers a three-question card in a real browser with only the keyboard: letter keys choose, ↑/↓ move between
// questions, Enter sends; the reply reaches @ultimate in the message's own numbering, with the note field's text after it.
// The card opens with the picks chosen; Send turns into Undo over the undo window, holding Send for a second sends at
// once, and leaving the page inside the undo window still sends the answer.
import { join } from 'node:path'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux'
import type { JsonValue } from '@earendil-works/chord/json'
import { ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable'
import type { ConversationId } from '@earendil-works/pi-durable'
import { chromium } from 'playwright-core'
import { afterEach, expect, it, onTestFinished } from 'vitest'
import { browserBinary } from '../../../browser/server.ts'
import { Messages } from '../../../messages/api.ts'
import { context } from '../../../../server/harness.ts'
import { prebuiltServer, post, removeTemp, temp, until } from '../../../../test/helpers.ts'
import { within } from '../../../../lib/timers.ts'

const questions: JsonValue[] = [
  {
    text: 'Branch starts in the context',
    kind: 'choice',
    ref: '1',
    options: [
      { label: 'one-line intent plus breadcrumb', key: 'a', recommended: true },
      { label: 'drop them, rely on abstracts', key: 'b' },
      { label: 'leave as is', key: 'c' },
    ],
  },
  {
    text: "Boxer's copied agents/ultimate.md",
    kind: 'choice',
    ref: '2',
    options: [
      { label: 'assess a way to add tools without forking it', key: 'a', recommended: true },
      { label: 'leave it', key: 'b' },
    ],
  },
  {
    text: 'Land it',
    kind: 'choice',
    ref: '3',
    options: [
      { label: 'yes', key: 'a', recommended: true },
      { label: 'no, change something first', key: 'b' },
    ],
  },
]

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close()
})

async function openCard(browserMarks?: string[]) {
  const home = await temp('ultimate-questions-keys-')
  cleanup.push(() => removeTemp(home))
  const server = await prebuiltServer({
    localSetup: false,
    userHome: home,
    home: join(home, 'state'),
    port: 0,
  })
  cleanup.push(() => server.close())
  // @ultimate asks the user the three decisions on each input, and acknowledges anything else.
  const route: FauxResponseFactory = (transcript) => {
    server.host.faux!.appendResponses([route])
    const last = transcript.messages.at(-1)!
    return last.role === 'user' && last.content === 'ask'
      ? fauxAssistantMessage(
          [fauxToolCall('message', { to: 'user', text: 'The preview is ready.', questions })],
          {
            stopReason: 'toolUse',
          },
        )
      : fauxAssistantMessage('Noted.')
  }
  server.host.faux!.setResponses([route])
  const { data } = await post(server, '/api/extensions/subagents/actions/standing', {
    args: { name: 'ultimate' },
  })
  const ultimate = data.result as ConversationId
  const conversation = (await server.harness.conversation(ultimate, context))!
  expect((await conversation.agent(context)).model?.provider).toBe(
    server.host.faux!.getModel().provider,
  )
  await (await conversation.submit({ type: 'input', content: 'ask' }, context)).wait(context)
  const log = () => server.harness.snapshot(Messages, ROOT_CONVERSATION_ID, context)
  const ask = async () => (await log())?.messages.findLast((m) => m.to === 'user' && m.reply)
  await until(async () => !!(await ask()))
  const asked = (await ask())!

  const browser = await chromium.launch({
    executablePath: await browserBinary(),
    headless: true,
    // Keep the profile in the test's TMPDIR, but let Chromium put its singleton socket in the short system temp path.
    env: { ...process.env, TMPDIR: undefined },
  })
  cleanup.push(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  if (browserMarks) {
    const devtools = await browser.newBrowserCDPSession()
    const traces = new Map<number, string>()
    const finished = Promise.withResolvers<void>()
    const known = new Set([
      'q84-armed',
      'q84-pagehide',
      'q84-fetch-keepalive',
      'q84-fetch-ordinary',
    ])
    devtools.on('Tracing.dataCollected', ({ value }) => {
      for (const entry of value as { name?: string; ts?: number }[]) {
        if (traces.size < 16 && typeof entry.ts === 'number' && entry.name && known.has(entry.name))
          traces.set(entry.ts, entry.name)
      }
    })
    devtools.once('Tracing.tracingComplete', () => finished.resolve())
    await devtools.send('Tracing.start', {
      categories: 'blink.user_timing',
      transferMode: 'ReportEvents',
    })
    cleanup.push(async () => {
      try {
        await within(
          1500,
          devtools.send('Tracing.end').then(() => finished.promise),
          () => new Error('trace not finished'),
        )
        browserMarks.push(...[...traces].toSorted(([a], [b]) => a - b).map(([, name]) => name))
      } catch {
        browserMarks.push('trace-unavailable')
      }
    })
    await page.addInitScript((origin) => {
      if (location.origin !== origin) return
      addEventListener('pagehide', () => performance.mark('q84-pagehide'), { once: true })
      const original = window.fetch
      window.fetch = function (this: Window, ...args: Parameters<typeof fetch>) {
        const [input, init] = args
        if (input === '/api/extensions/questions/actions/answer' && init?.method === 'POST')
          performance.mark(init.keepalive ? 'q84-fetch-keepalive' : 'q84-fetch-ordinary')
        return original.apply(this, args)
      }
      performance.mark('q84-armed')
    }, server.url)
  }
  await page.goto(`${server.url}/?conversation=${ultimate}`)
  const card = page.locator(`[data-questions-card="message:${asked.id}"]`)
  await card.locator('fieldset').nth(2).waitFor()
  return { conversation, log, ask, asked, page, card, server }
}

it('answers a decisions card with letters, arrows and Enter', async () => {
  const { conversation, log, ask, asked, page, card } = await openCard()
  // The composer takes focus on desktop and keeps its keys; the card takes them once the user leaves it.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  // The picks are already chosen. Question 1: b; down to 2: a; down to 3: b; back up twice and change 1 to c.
  const selected = card.locator('button[aria-current="true"]')
  expect(await selected.count()).toBe(3)
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('b')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('a')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('b')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('c')
  expect(await selected.allTextContents()).toEqual([
    expect.stringContaining('leave as is'),
    expect.stringContaining('assess a way to add tools'),
    expect.stringContaining('no, change something first'),
  ])
  // `/` opens the note field without choosing anything; Enter there sends, past the undo window.
  await page.keyboard.press('/')
  await page.keyboard.type('Also rename the tab.')
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('And soon.')
  await page.keyboard.press('Enter')
  // Send becomes Undo and fills over the undo window by itself, without a @starting-style transition; the picks stay.
  const undo = card.getByRole('button', { name: 'Undo' })
  const fill = undo.locator('[data-fill]')
  await page.waitForTimeout(500)
  const width = await fill.evaluate((node) => node.getBoundingClientRect().width)
  const full = await undo.evaluate((node) => node.getBoundingClientRect().width)
  expect(width).toBeGreaterThan(0)
  expect(width).toBeLessThan(full * 0.8)
  expect(await selected.count()).toBe(3)
  // Undo keeps the picks and the note; sending again opens a new window.
  await undo.click()
  const send = card.getByRole('button', {
    name: `Send: answer to message ${asked.id}`,
    exact: true,
  })
  await send.waitFor()
  expect(await card.locator('textarea[data-note]').inputValue()).toBe(
    'Also rename the tab.\nAnd soon.',
  )
  expect(await selected.count()).toBe(3)
  await send.click()
  await undo.waitFor()
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  await page.keyboard.press('Enter')
  const answer = async () =>
    (await log())?.messages.find((m) => m.re === asked.id && m.from === 'user')
  await until(async () => !!(await answer()))
  expect((await answer())!.text).toBe(
    "1c. Branch starts in the context: leave as is\n\n2a. Boxer's copied agents/ultimate.md: assess a way to add tools without forking it\n\n3b. Land it: no, change something first\n\nNote: Also rename the tab.\nAnd soon.",
  )
  await card.waitFor({ state: 'detached' })
  // @ultimate's turn on the answer must end first: an ask submitted while it runs steers into that turn, which
  // then answers "Noted." instead of asking again.
  await until(async () => (await answer())!.state === 'answered')

  // A fresh card opens with the picks chosen: holding Send for a second sends at once, with no undo window.
  await (await conversation.submit({ type: 'input', content: 'ask' }, context)).wait(context)
  await until(async () => (await ask())!.id !== asked.id)
  const second = (await ask())!
  const next = page.locator(`[data-questions-card="message:${second.id}"]`)
  await next.locator('fieldset').nth(2).waitFor()
  const sendNext = next.getByRole('button', {
    name: `Send: answer to message ${second.id}`,
    exact: true,
  })
  await page.clock.install()
  const browserNow = await page.evaluate(() => Date.now())
  await page.clock.pauseAt(browserNow + 10_000)
  const box = (await sendNext.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  // Let exactly 400 ms of browser time pass, even if the test driver stalls.
  await page.mouse.down()
  await page.clock.runFor(400)
  await page.mouse.up()
  await next.getByRole('button', { name: 'Undo' }).click()
  await page.clock.resume()
  await sendNext.waitFor()
  const picked = async () =>
    (await log())?.messages.find((m) => m.re === second.id && m.from === 'user')
  const held = Date.now()
  await page.mouse.down()
  await until(async () => !!(await picked()))
  expect(Date.now() - held).toBeLessThan(2500)
  await page.mouse.up()
  await page.waitForTimeout(500)
  expect(
    (await log())?.messages.filter((m) => m.re === second.id && m.from === 'user'),
  ).toHaveLength(1)
  expect((await picked())!.text).toMatch(/^1a\. .+\n\n2a\. .+\n\n3a\. Land it: yes$/)
})

it.each([
  ['inside the undo window', false],
  ['after the timer fires but before the request reaches the server', true],
])('sends one answer when the page is left %s', async (_label, timerFirst) => {
  const events: [phase: string, ...ids: number[]][] = []
  let dropped = 0
  let received = 0
  let polled: number | null = null
  let savedCount: number | null = null
  let beforeCleanupCount: number | null = null
  const browserMarks: string[] = []
  const mark = (phase: string, ...ids: number[]) => {
    if (events.length < 32) events.push([phase, ...ids])
    else dropped++
  }
  onTestFinished(() => {
    console.info(
      '[questions-navigation]',
      JSON.stringify({
        case: timerFirst ? 'timer-first' : 'undo-window',
        received,
        polled,
        savedCount,
        beforeCleanupCount,
        events,
        dropped,
        browserMarks,
      }),
    )
  })

  const { log, asked, page, card, server } = await openCard(browserMarks)
  const answers = async () =>
    (await log())?.messages.filter((m) => m.re === asked.id && m.from === 'user') ?? []
  cleanup.push(async () => {
    mark('teardown-started')
    if (polled !== null) return
    try {
      beforeCleanupCount = (await answers()).length
    } catch {
      mark('teardown-count-unavailable')
    }
  })
  mark('card-ready', asked.id)
  server.http.prependListener('request', (request, response) => {
    if (request.method !== 'POST' || request.url !== '/api/extensions/questions/actions/answer')
      return
    const id = ++received
    mark('ingress', id)
    request.once('end', () => mark('request-complete', id))
    response.once('finish', () => mark('http-finish', id, response.statusCode))
    response.once('close', () => mark('http-close', id, Number(response.writableFinished)))
  })
  const invoke = server.extensions.invoke
  server.extensions.invoke = (...call) => {
    const [extension, action, args, signal, , caller] = call
    if (
      extension !== 'questions' ||
      action !== 'answer' ||
      caller !== 'ui' ||
      !args ||
      typeof args !== 'object' ||
      !('messageId' in args) ||
      args.messageId !== asked.id
    )
      return invoke(...call)
    mark('action-admitted', asked.id)
    const work = invoke(...call)
    void work.then(
      (result) => {
        if (result && typeof result === 'object' && 'id' in result && typeof result.id === 'number')
          mark('action-reply', asked.id, result.id)
        else mark('action-no-id', asked.id)
      },
      () => mark('action-rejected', asked.id, Number(signal.aborted)),
    )
    return work
  }
  const requests: string[] = []
  const cd = timerFirst ? await page.context().newCDPSession(page) : undefined
  if (cd) {
    cd.on('Fetch.requestPaused', ({ requestId }) => requests.push(requestId))
    await cd.send('Fetch.enable', {
      patterns: [{ urlPattern: '*/api/extensions/questions/actions/answer' }],
    })
  }
  await card
    .getByRole('button', { name: `Send: answer to message ${asked.id}`, exact: true })
    .click()
  await card.getByRole('button', { name: 'Undo' }).waitFor()
  mark('undo-appeared', asked.id)
  // Let the timer fire, but don't let its request reach the server before pagehide.
  if (cd) await until(() => requests.length > 0)
  await page.goto('about:blank')
  mark('navigated')
  if (cd) await cd.send('Fetch.continueRequest', { requestId: requests[0] })
  try {
    await until(async () => (polled = (await answers()).length) > 0)
  } finally {
    mark('poll-ended')
  }
  const saved = await answers()
  savedCount = saved.length
  if (saved[0]) mark('durable-reply', asked.id, saved[0].id)
  expect(saved).toHaveLength(1)
  expect(saved[0].text).toMatch(/^1a\. .+\n\n2a\. .+\n\n3a\. Land it: yes$/)
  expect(requests).toHaveLength(timerFirst ? 1 : 0)
})
