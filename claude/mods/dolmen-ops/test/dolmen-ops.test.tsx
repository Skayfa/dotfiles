import { expect, test, type TestBody } from 'claude-code/testing'
import type { On } from 'claude-code'
import { HOME, NOW, ROOT, START, TYPED, page, ran, world } from './world.ts'

const TICKETS = '/v1/data_sources/1280ffb8-c088-8185-8688-000b4b3beb07/query'
const MR = { iid: 2962, title: '[ET-4449][ET-4481] Compétences', draft: true, source_branch: 'ET-4449-ET-4481-competences', author: { username: 'younes.b' }, web_url: 'u', updated_at: '2026-10-30T09:00:00Z' }
const NOTES = 'NEW_NOTES:1:romain\nstate=opened pipeline=success pending=0 failed=- conflicts=false draft=true open_threads=1 draft_notes=0\nab12cd34 romain app/x.tsx:3 | encodage ?'

// Notion answers by ticket number; glab and mrwatch by URL.
function dolmen(pages: Record<number, ReturnType<typeof page>>, digest = NOTES) {
  return (argv: string[], body: unknown) => {
    const url = argv.find(a => a.startsWith('URL='))?.slice(4)
    if (url === TICKETS) {
      const n = (body as { filter?: { unique_id?: { equals: number } } })?.filter?.unique_id?.equals
      return { stdout: JSON.stringify({ object: 'list', results: n && pages[n] ? [pages[n]] : [] }) }
    }
    if (url?.startsWith('/v1/pages/')) return { stdout: '{"object":"page"}' }
    if (argv[0] === 'glab' && argv[2]?.includes('scope=created_by_me')) return { stdout: JSON.stringify([MR]) }
    if (argv.includes('-mr')) return { stdout: digest }
    if (argv[0] === 'git' && argv.includes('rev-parse')) return { stdout: `${ROOT}/.git` }
    return {}
  }
}

test('/ticket opens one lot for two tickets of one scope: claims, branch, worktree, worked by an agent of this session', async ($, on) => {
  const { calls } = world(on, { answer: dolmen({ 4449: page(4449, 'Archiver une compétence', { priority: 'High' }), 4481: page(4481, 'Export PDF fiche de poste', { priority: 'High' }) }) })
  await $.session.start(START)
  const out = await $.command.run({ command: 'ticket', args: 'ET-4449 ET-4481', ...TYPED })
  expect(out.text).toContain('Lot ET-4449-ET-4481-archiver-une-competence-export-pdf')
  expect(out.text).toContain("L'agent du lot démarre dans ce worktree, dans cette session")
  expect(calls.some(c => c.argv[0] === 'ccw')).toBe(false)
  expect(ran(calls, 'tmux', 'new-window')).toBe(false)
  expect(ran(calls, 'task', 'dew-claim', 'ID=ET-4449')).toBe(true)
  expect(ran(calls, 'task', 'dew-claim', 'ID=ET-4481')).toBe(true)
  expect(calls.some(c => c.argv.includes('worktree') && c.argv.includes('--no-track') && c.argv.some(a => a.startsWith(`${HOME}/ET-4449-ET-4481`)))).toBe(true)
  expect(calls.some(c => c.argv.includes('push'))).toBe(false)
})

test('/ticket stops before claiming when a Critical would join a lot, unless forced', async ($, on) => {
  const { calls } = world(on, { answer: dolmen({ 4449: page(4449, 'a', { priority: 'High' }), 4236: page(4236, 'b', { priority: 'Critical' }) }) })
  await $.session.start(START)
  expect((await $.command.run({ command: 'ticket', args: 'ET-4449 ET-4236', ...TYPED })).text).toContain('Critical sort seul')
  expect(ran(calls, 'task', 'dew-claim')).toBe(false)
  expect((await $.command.run({ command: 'ticket', args: 'ET-4449 ET-4236 force', ...TYPED })).text).toContain('Lot ET-4449-ET-4236')
})

const LOT = `${HOME}/ET-4449-ET-4481-competences`

// git status answers the lot's branch in its worktree, main elsewhere.
function withBranch(answer: ReturnType<typeof dolmen>) {
  return (argv: string[], body: unknown) =>
    argv.includes('status') ? { stdout: argv.includes(LOT) ? '## ET-4449-ET-4481-competences...origin/ET-4449-ET-4481-competences' : '## main...origin/main' } : answer(argv, body)
}

test('the session of a lot wakes once on a new thread of its own MR, and its tickets move to Merge request', async ($, on) => {
  const { calls, prompts, clock, notes } = world(on, { cwd: LOT, answer: withBranch(dolmen({ 4449: page(4449, 'a', { status: 'In Progress' }), 4481: page(4481, 'b', { status: 'Merge request' }) })) })
  await $.session.start({ ...START, cwd: LOT })
  await clock.advance(2 * 60_000 + 10)
  await clock.settle()
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain('!2962')
  expect(prompts[0]).toContain('romain app/x.tsx:3 | encodage ?')
  expect(prompts[0]).toContain('babysit-mr-empowill')
  expect(notes).toHaveLength(0)
  await clock.advance(2 * 60_000)
  await clock.settle()
  expect(prompts).toHaveLength(1)
  expect(calls.filter(c => c.argv.includes('URL=/v1/pages/page-4449') && c.argv.includes('METHOD=PATCH'))).toHaveLength(1)
  expect(calls.some(c => c.argv.includes('URL=/v1/pages/page-4481'))).toBe(false)
})

test('the Lead with no agent for a lot does not wake: it says the pane’s Traiter starts one', async ($, on) => {
  const { prompts, clock, notes } = world(on, { answer: withBranch(dolmen({})) })
  await $.session.start(START)
  await clock.advance(2 * 60_000 + 10)
  await clock.settle()
  expect(prompts).toHaveLength(0)
  expect(notes[0]).toContain('!2962 NEW_NOTES:1:romain → « Traiter » dans le panneau Dolmen')
})

test('leaving Draft is allowed only after a /pret typed by Younes, for that MR', async ($, on) => {
  world(on, { answer: dolmen({}) })
  on('tool.call', (_, e) => ({ result: { stdout: 'ok', stderr: '', interrupted: false } }))
  await $.session.start(START)
  expect((await $.tool.call({ tool: 'Bash', command: 'glab mr update 2962 --ready' })).deny).toContain('pret')
  expect((await $.command.run({ command: 'pret', args: '2962', ...TYPED, origin: { kind: 'sdk' } })).text).toContain('tapé par toi')
  expect((await $.command.run({ command: 'pret', args: '2962', ...TYPED })).text).toContain('verify')
  expect((await $.tool.call({ tool: 'Bash', command: 'glab mr update 2962 --ready' })).deny).toBeUndefined()
  expect((await $.tool.call({ tool: 'Bash', command: 'glab mr update 2963 --ready' })).deny).toContain('pret')
})

test('/pret refuses a red MR', async ($, on) => {
  world(on, { answer: dolmen({}, 'state=opened pipeline=failed pending=0 failed=test-go conflicts=false draft=true open_threads=0 draft_notes=0') })
  await $.session.start(START)
  expect((await $.command.run({ command: 'pret', args: '2962', ...TYPED })).text).toContain("n'est pas prête")
})

test('test output is trimmed in Dolmen, and outside Dolmen the mod stays quiet', async ($, on) => {
  const seen: string[] = []
  const files: Record<string, string> = {}
  world(on, { files, answer: argv => (argv.includes('rev-parse') ? { stdout: '/w/other/.git' } : {}) })
  on('tool.call', (_, e) => {
    if (e.tool === 'Bash') seen.push(e.command)
    return { result: { stdout: 'ok', stderr: '', interrupted: false } }
  })
  await $.session.start({ ...START, cwd: '/w/other' })
  await $.tool.call({ tool: 'Bash', command: 'git add -A' })
  expect(seen).toEqual(['git add -A'])
})

test('task test-pkg runs wrapped in a Dolmen session', async ($, on) => {
  const seen: string[] = []
  world(on, { answer: dolmen({}) })
  on('tool.call', (_, e) => {
    if (e.tool === 'Bash') seen.push(e.command)
    return { result: { stdout: 'ok', stderr: '', interrupted: false } }
  })
  await $.session.start(START)
  await $.tool.call({ tool: 'Bash', command: 'task test-pkg PKG=./go/api/syn/...' })
  expect(seen[0]).toContain('dolmen-ops: full log')
})

test('/etat answers at once, and from what the background read, ranks the bugs by SLO and shows MRs, DEW and quota', async ($, on) => {
  const base = dolmen({})
  const { clock } = world(on, {
    answer: (argv, body) => {
      const url = argv.find(a => a.startsWith('URL='))?.slice(4) ?? ''
      if (argv[0] === 'git' && argv.includes('user.email')) return { stdout: 'younes.b@empowill.com' }
      if (url.startsWith('/v1/users')) return { stdout: JSON.stringify({ object: 'list', results: [{ id: 'me', type: 'person', person: { email: 'younes.b@empowill.com' } }] }) }
      if (url.includes('27f0ffb8')) {
        return { stdout: JSON.stringify({ object: 'list', results: [{ id: 'scope-comp', url: 's', created_time: '', properties: { Name: { type: 'title', title: [{ plain_text: 'Compétence & postes' }] }, Maintainer: { type: 'people', people: [{ id: 'me' }] } } }] }) }
      }
      if (url === TICKETS && (body as { filter?: { and?: unknown } })?.filter?.and) {
        return { stdout: JSON.stringify({ object: 'list', results: [page(4236, 'Autorisation de conduite', { priority: 'Critical', assignees: ['me'], created: '2026-09-29T09:00:00Z' }), page(4481, 'Export PDF', { priority: 'High', created: '2026-10-28T09:00:00Z' })] }) }
      }
      if (argv[0] === 'task' && argv[1] === 'dew') return { stdout: 'ET-3945  High  -  Frontend  Simple  Champs personnalisés  https://n/b' }
      return base(argv, body)
    },
  })
  await $.session.start(START)
  expect((await $.command.run({ command: 'etat', args: '', ...TYPED })).text).toContain('Premier chargement')
  await clock.advance(10)
  await clock.settle()
  const out = (await $.command.run({ command: 'etat', args: '', ...TYPED })).text ?? ''
  expect(out).toContain('ET-4236 Autorisation de conduite : Critical · 23 j / 3 j · À TOI')
  expect(out).toContain('ET-4481 Export PDF : High · 2 j / 15 j · personne')
  expect(out.indexOf('ET-4236 Autorisation')).toBeLessThan(out.indexOf('ET-4481 Export'))
  expect(out).toContain('!2962 ET-4449 + ET-4481 : ● vert · 1 fil · Draft')
  expect(out).toContain('ET-3945 Champs personnalisés : High · Simple')
  expect(out).toContain('Quota semaine : 42 %')
})

test('in a lot session, /plan hands its prompt to the model once the command has answered', async ($, on) => {
  const { prompts, clock } = world(on, { cwd: LOT, answer: withBranch(dolmen({})) })
  await $.session.start({ ...START, cwd: LOT })
  expect((await $.command.run({ command: 'plan', args: '', ...TYPED })).text).toContain("part à l'agent")
  await clock.advance(10)
  expect(prompts[0]).toContain('grill')
})

test('from the Lead, /plan asks the session to start the lot agent with its Agent tool, and keeps its id', async ($, on) => {
  const { prompts, clock, spawned, sent } = world(on, { dirs: { [HOME]: ['ET-4449-ET-4481-competences'] }, answer: withBranch(dolmen({})) })
  await $.session.start(START)
  expect((await $.command.run({ command: 'plan', args: 'ET-4481', ...TYPED })).text).toContain("La session lance l'agent du lot ET-4449-ET-4481-competences")
  await clock.advance(10)
  await clock.settle()
  // No spawn by the plugin (the auto mode classifier refuses it): the model gets the brief.
  expect(spawned).toHaveLength(0)
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain('outil Agent')
  expect(prompts[0]).toContain('« Lot ET-4449+ET-4481 »')
  expect(prompts[0]).toContain('uniquement dans ' + LOT)
  expect(prompts[0]).toContain('grill')
  // The model's spawn of that agent: its id becomes the lot's, so the next command goes to it.
  await $.agent.spawn({ prompt: 'brief', description: 'Lot ET-4449+ET-4481' } as never) // the kit fills the rest
  expect((await $.command.run({ command: 'note', args: 'ET-4481', ...TYPED })).text).toContain('→ agent du lot')
  expect(sent.at(-1)?.to).toBe('ag-1')
})

test('from the Lead, a lot with an agent gets its commands and its MR events, and shows in Lots en cours', async ($, on) => {
  // The id the engine returned when it started the lot's agent (a test's spawn starts none).
  const { clock, sent, notes } = world(on, { agents: [{ id: 'ag-1', status: 'idle' }], store: { lotAgents: { 'ET-4449-ET-4481-competences': 'ag-1' } }, dirs: { [HOME]: ['ET-4449-ET-4481-competences'] }, answer: withBranch(dolmen({})) })
  await $.session.start(START)
  expect((await $.command.run({ command: 'note', args: '', ...TYPED })).text).toContain('→ agent du lot')
  expect(sent.at(-1)?.text).toContain('État')
  await clock.advance(2 * 60_000)
  await clock.settle()
  expect(sent.some(m => m.text.includes('!2962') && m.text.includes('babysit-mr-empowill'))).toBe(true)
  expect(notes).toHaveLength(0)
  await $.command.run({ command: 'etat', args: '', ...TYPED })
  await clock.advance(10)
  await clock.settle()
  const etat = (await $.command.run({ command: 'etat', args: '', ...TYPED })).text ?? ''
  expect(etat).toContain('ET-4449-ET-4481-competences : agent : attend ta réponse · !2962')
})

test('outside Dolmen, another mod’s /panneau goes past this mod', async ($, on) => {
  world(on, { answer: argv => (argv.includes('rev-parse') ? { stdout: '/w/seafightcopy/.git' } : {}) })
  on('command.run', (_, e) => ({ text: `beneath: ${e.command}` }))
  await $.session.start({ ...START, cwd: '/w/seafightcopy' })
  expect((await $.command.run({ command: 'panneau', args: '', ...TYPED })).text).toBe('beneath: panneau')
})

// --- a lot agent that stopped while nothing moves (ET-4436, 2026-11-02) -------------------------------

// The Lead with lot ET-4449+ET-4481 and its agent ag-1, whose worktree last committed an hour ago.
function stalledWorld(on: On, o: { status?: 'idle' | 'running' | 'waiting'; busy?: boolean } = {}) {
  const base = withBranch(dolmen({}))
  const store: Record<string, unknown> = { lotAgents: { 'ET-4449-ET-4481-competences': 'ag-1' } }
  const w = world(on, {
    agents: [{ id: 'ag-1', status: o.status ?? 'waiting' }],
    store,
    liveStore: true,
    dirs: { [HOME]: ['ET-4449-ET-4481-competences'] },
    answer: (argv, body) =>
      argv[0] === 'lsof' ? { stdout: o.busy ? `p4242\nn${LOT}\np1\nn/` : 'p1\nn/' }
      : argv.includes('--porcelain') ? { stdout: '' }
      : argv.includes('--format=%ct') ? { stdout: String(Math.floor((NOW - 3_600_000) / 1000)) }
      : base(argv, body),
  })
  return { ...w, store }
}
const told = (prompts: string[]) => prompts.filter(p => p.includes('dolmen-ops : un agent de lot est arrêté'))

test('a lot agent stopped 15 min with nothing moving in its worktree is told to the Lead once, and its row says it', async ($, on) => {
  const { prompts, clock, notes } = stalledWorld(on)
  await $.session.start(START)
  await clock.advance(14 * 60_000)
  await clock.settle()
  expect(told(prompts)).toHaveLength(0)
  await clock.advance(4 * 60_000 + 10) // the hand-off goes out a moment after the tick
  await clock.settle()
  expect(told(prompts)).toHaveLength(1)
  expect(told(prompts)[0]).toContain('ET-4449-ET-4481-competences')
  expect(told(prompts)[0]).toContain('SendMessage')
  expect(notes.some(n => n.includes('agent arrêté'))).toBe(true)
  await clock.advance(30 * 60_000)
  await clock.settle()
  expect(told(prompts)).toHaveLength(1)
  await $.command.run({ command: 'etat', args: '', ...TYPED })
  await clock.advance(10)
  await clock.settle()
  expect((await $.command.run({ command: 'etat', args: '', ...TYPED })).text).toContain('arrêté, rien ne bouge depuis')
})

// The store is shared by every session of the Mac: another one, which does not see this agent, writes it empty.
test('a stop told once stays told when another session empties the shared store', async ($, on) => {
  const { prompts, clock, store } = stalledWorld(on, { status: 'idle' })
  await $.session.start(START)
  await clock.advance(18 * 60_000 + 10)
  await clock.settle()
  expect(told(prompts)).toHaveLength(1)
  for (let i = 0; i < 5; i++) {
    store.stalledTold = []
    await clock.advance(2 * 60_000)
    await clock.settle()
  }
  expect(told(prompts)).toHaveLength(1)
})

test('an agent whose worktree has a process running, or that works, is not told', async ($, on) => {
  const busy = stalledWorld(on, { busy: true })
  await $.session.start(START)
  await busy.clock.advance(40 * 60_000 + 10)
  await busy.clock.settle()
  expect(told(busy.prompts)).toHaveLength(0)
})

test('an agent at work is never told', async ($, on) => {
  const working = stalledWorld(on, { status: 'running' })
  await $.session.start(START)
  await working.clock.advance(40 * 60_000 + 10)
  await working.clock.settle()
  expect(told(working.prompts)).toHaveLength(0)
})

// A merged lot's worktree as `/menage` reads it: clean, its HEAD in main or not, its head, and the MRs GitLab merged
// from its branch, with the commits HEAD is an ancestor of.
const SQUASHED = 'ET-4436-parcours'
function lotGit(o: { inMain?: boolean; head: string; merged: string[]; ancestorOf?: string[] }) {
  return (argv: string[]) => {
    if (argv.includes('status')) return { stdout: `## ${SQUASHED}...origin/${SQUASHED}` }
    if (argv.includes('--git-common-dir')) return { stdout: `${ROOT}/.git` }
    const i = argv.indexOf('--is-ancestor')
    if (i >= 0) return { exitCode: argv[i + 2] === 'origin/main' ? (o.inMain ? 0 : 1) : (o.ancestorOf ?? []).includes(argv[i + 2]!) ? 0 : 1 }
    if (argv.includes('--abbrev-ref')) return { stdout: SQUASHED }
    if (argv.includes('rev-parse')) return { stdout: o.head }
    if (argv[0] === 'glab') return { stdout: JSON.stringify(o.merged.map(sha => ({ sha }))) }
    return {}
  }
}

async function menage($: TestBody, on: On, git: Parameters<typeof lotGit>[0]) {
  const { calls } = world(on, { dirs: { [HOME]: [SQUASHED] }, answer: lotGit(git) })
  await $.session.start(START)
  const out = await $.command.run({ command: 'menage', args: '', ...TYPED })
  return { text: out.text ?? '', calls }
}

test('/menage sees a lot merged with its commits, without asking GitLab', async ($, on) => {
  const { text, calls } = await menage($, on, { inMain: true, head: 'abc', merged: [] })
  expect(text).toContain(`mergé, propre : ${SQUASHED}`)
  expect(calls.some(c => c.argv[0] === 'glab' && c.argv.some(a => a.includes('state=merged')))).toBe(false)
})

test('/menage sees a squash-merged lot: GitLab merged an MR from its branch at its head', async ($, on) => {
  const { text, calls } = await menage($, on, { head: 'abc', merged: ['abc'] })
  expect(text).toContain(`mergé, propre : ${SQUASHED}`)
  expect(calls.some(c => c.argv[0] === 'glab' && c.argv.some(a => a.includes(`state=merged&source_branch=${SQUASHED}`)))).toBe(true)
})

test('/menage sees a lot behind the head of its merged MR', async ($, on) => {
  const { text } = await menage($, on, { head: 'old', merged: ['abc'], ancestorOf: ['abc'] })
  expect(text).toContain(`mergé, propre : ${SQUASHED}`)
})

test('/menage keeps a lot with commits after its merged MR, or with no merged MR', async ($, on) => {
  expect((await menage($, on, { head: 'new', merged: ['abc'] })).text).toBe('Rien à nettoyer.')
})

test('/menage keeps a lot with no MR merged from its branch', async ($, on) => {
  expect((await menage($, on, { head: 'abc', merged: [] })).text).toBe('Rien à nettoyer.')
})
