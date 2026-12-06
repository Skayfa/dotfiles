import { expect, mock, test, type TestBody } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Pilotage } from '../types'
import { FILE, REVIEW_TIMEOUT_MS, STALL_MS, cutErrors, endingsOf, stalled, drift, drop, finish, finishAll, finishable, frozenEdits, go, parse, parseVerdict, serialize, start, statut, statusMoves, suspend } from '../hooks/rules.ts'

const NOW = Date.parse('2026-11-21T10:00:00Z')

const base = (): Pilotage => ({
  version: 1,
  projet: { nom: 'demo', promesse: 'p', maj: '2026-11-21' },
  jalons: [
    { id: 'M1', titre: 'Contrat', resultat: 'r', statut: 'a_venir' },
    { id: 'M2', titre: 'Domaine', resultat: 'r', statut: 'a_venir' },
  ],
  scopes: [{ id: 'contrat', titre: 'Contrat', verdict: 'v', garder: [], couper: [], repousser: [] }],
  taches: [
    { id: 'CON-01', scope: 'contrat', jalon: 'M1', titre: 'Schéma boîte', resultat: 'r', criteres: ['a', 'b'], priorite: 'P0', taille: 'S', risque_donnees: true, invariant: 'annuler restaure l’état', depend_de: [], bloque_par: [], statut: 'backlog', depuis: '2026-11-21', chemins: ['contracts/schemas/v1/boite.schema.json'] },
    { id: 'CON-02', scope: 'contrat', jalon: 'M1', titre: 'Schéma entrée', resultat: 'r', criteres: ['a'], priorite: 'P0', taille: 'S', risque_donnees: false, depend_de: ['CON-01'], bloque_par: [], statut: 'backlog', depuis: '2026-11-21' },
    { id: 'CON-03', scope: 'contrat', jalon: 'M1', titre: 'Rappel', resultat: 'r', criteres: ['a'], priorite: 'P1', taille: 'S', risque_donnees: false, depend_de: [], bloque_par: ['Q-01'], statut: 'backlog', depuis: '2026-11-21' },
  ],
  questions: [{ id: 'Q-01', question: 'CloudKit ou Supabase ?', enjeu: 'synchro', options: ['CloudKit', 'Supabase'], bloque: ['CON-03'], statut: 'ouverte', decision: '', date: '' }],
  journal: [],
})

const ok = <T,>(m: T | { refus: string }): T => {
  if (typeof m === 'object' && m !== null && 'refus' in m) throw new Error(m.refus)
  return m as T
}

test('a task waits for the go, its dependencies and its questions', () => {
  const p = base()
  expect(statut(p, p.taches[0])).toBe('backlog')
  expect(statut(p, p.taches[2])).toBe('bloque')
  expect('refus' in start(p, 'CON-01', NOW)).toBe(true)
  const g = ok(go(p, 'M1', NOW)).file
  expect(statut(g, g.taches[0])).toBe('pret')
  expect(statut(g, g.taches[1])).toBe('backlog')
  expect(g.taches[0].statut).toBe('pret')
  expect(g.jalons[0].statut).toBe('en_cours')
})

test('finishing needs the proof and every criterion, then unlocks what follows', () => {
  const g = ok(go(base(), 'M1', NOW)).file
  const s = ok(start(g, 'CON-01', NOW))
  expect(s.said).toContain('invariant')
  expect((finish(s.file, 'CON-01', '', [1, 2], NOW) as { refus: string }).refus).toContain('preuve')
  expect((finish(s.file, 'CON-01', 'make test-domain vert', [1], NOW) as { refus: string }).refus).toContain('2. b')
  expect((finish(s.file, 'CON-01', 'make test-domain vert', [1, 2], NOW) as { refus: string }).refus).toContain('relecture locale')
  expect((finish(s.file, 'CON-01', 'make test-domain vert', [1, 2], NOW, { verdict: 'BLOQUANT', texte: 'perte' }) as { refus: string }).refus).toContain('BLOQUANT')
  const f = ok(finish(s.file, 'CON-01', 'make test-domain vert', [1, 2], NOW, { verdict: 'OK', texte: 'inverse testé' }))
  expect(f.file.taches[0].relecture).toBe('OK · inverse testé')
  expect(f.said).toContain('CON-02')
  expect(f.file.taches[0].statut).toBe('fait')
})

test('the work in progress is capped', () => {
  let p = ok(go(base(), 'M1', NOW)).file
  p = { ...p, projet: { ...p.projet, wip_max: 1 }, questions: [] , taches: p.taches.map(t => ({ ...t, bloque_par: [] })) }
  p = ok(start(p, 'CON-01', NOW)).file
  expect((start(p, 'CON-03', NOW) as { refus: string }).refus).toContain('maximum')
})

test('the file check names broken references', () => {
  const p = base()
  p.taches[1].depend_de = ['CON-99']
  expect(parse(serialize(p)).errors.join()).toContain('CON-99')
  expect(parse('{').data).toBeNull()
})

test('a bad cut is named: cycle, shared path without order, size L, no criteria, no invariant', () => {
  const p = base()
  p.projet.zones_liees = [['contracts/', 'apple/Packages/Generated/']]
  p.taches[2].chemins = ['apple/Packages/Generated/Boite.swift']
  p.taches[1].criteres = []
  p.taches[1].taille = 'L'
  const errors = cutErrors(p).join('\n')
  expect(errors).toContain('CON-01 et CON-03 écrivent contracts/')
  expect(errors).toContain('CON-02 : aucun critère')
  expect(errors).toContain('CON-02 : taille L')
  p.taches[0].invariant = ''
  p.taches[0].depend_de = ['CON-02']
  const more = cutErrors(p).join('\n')
  expect(more).toContain('CON-01 : touche aux données sans invariant')
  expect(more).toContain('CON-01 : cycle')
  // ordered tasks may share a path
  const q = base()
  q.taches[1].chemins = ['contracts/schemas/v1/boite.schema.json']
  expect(cutErrors(q)).toEqual([])
})

test('two sessions: paths in progress are locked, a held task is not touched, a stopped one is taken over', () => {
  let p = ok(go(base(), 'M1', NOW)).file
  p = { ...p, questions: [], taches: p.taches.map(t => ({ ...t, bloque_par: [] })) }
  p.taches[2].chemins = ['contracts/schemas/v1/']
  p = ok(start(p, 'CON-01', NOW, 'A')).file
  expect((start(p, 'CON-03', NOW, 'B') as { refus: string }).refus).toContain('CON-01 (en cours)')
  expect((finish(p, 'CON-01', 'ok', [1, 2], NOW, { verdict: 'OK', texte: '' }, 'B') as { refus: string }).refus).toContain('autre session')
  expect((start(p, 'CON-01', NOW, 'B') as { refus: string }).refus).toContain('reprendre')
  p = ok(start(p, 'CON-01', NOW, 'B', true)).file
  expect(p.taches[0].tenue_par).toBe('B')
  expect(ok(finish(p, 'CON-01', 'ok', [1, 2], NOW, { verdict: 'OK', texte: '' }, 'B')).file.taches[0].tenue_par).toBeUndefined()
})

// A chain CON-01 → CON-02 → CON-04 → CON-05 in one scope, plus CON-06 in another scope after CON-01.
const chain = (): Pilotage => {
  const p = ok(go(base(), 'M1', NOW)).file
  const t = (id: string, after: string, scope = 'contrat') => ({ ...p.taches[1], id, scope, depend_de: [after], chemins: ['contracts/schemas/v1/'] })
  return {
    ...p,
    projet: { ...p.projet, wip_max: 5 },
    scopes: [...p.scopes, { id: 'domaine', titre: 'Domaine', verdict: 'v', garder: [], couper: [], repousser: [] }],
    questions: [],
    taches: [...p.taches.map(x => ({ ...x, bloque_par: [], chemins: x.id === 'CON-03' ? [] : ['contracts/schemas/v1/'] })), t('CON-04', 'CON-02'), t('CON-05', 'CON-04'), { ...t('CON-06', 'CON-01', 'domaine'), chemins: ['domain/'] }],
  }
}
const refus = (m: unknown) => (m as { refus: string }).refus

test('a stacked lot: a task starts on unfinished ones the same session holds, same scope, at most 3', () => {
  let p = chain()
  expect(refus(start(p, 'CON-02', NOW, 'A'))).toContain('n’est pas prête')
  p = ok(start(p, 'CON-01', NOW, 'A')).file
  expect(refus(start(p, 'CON-02', NOW, 'B'))).toContain('pas tenue en cours par cette session')
  expect(refus(start(p, 'CON-06', NOW, 'A'))).toContain('CON-01 hors du thème domaine')
  const s = ok(start(p, 'CON-02', NOW, 'A'))
  expect(s.said).toContain('Lot empilé sur CON-01')
  p = ok(start(s.file, 'CON-04', NOW, 'A')).file
  expect(refus(start(p, 'CON-05', NOW, 'A'))).toContain('4 tâches, le maximum est 3')
  expect(p.journal.at(-1)?.statut).toBe('en_cours')
  expect(cutErrors(p)).toEqual([])
})

test('a stacked lot still keeps the other locks: question, go, wip, a foreign path in progress', () => {
  const c = chain()
  c.taches[1].chemins = ['contracts/schemas/v1/', 'apple/x/']
  let p = ok(start(c, 'CON-01', NOW, 'A')).file
  const q = { ...p, questions: [{ id: 'Q-02', question: 'q', enjeu: 'e', options: [], bloque: ['CON-02'], statut: 'ouverte' as const, decision: '', date: '' }] }
  expect(refus(start(q, 'CON-02', NOW, 'A'))).toContain('Q-02')
  expect(refus(start({ ...p, projet: { ...p.projet, wip_max: 1 } }, 'CON-02', NOW, 'A'))).toContain('maximum')
  const other = { ...p, taches: [...p.taches, { ...p.taches[2], id: 'CON-09', bloque_par: [], depend_de: [], statut: 'pret' as const, chemins: ['apple/x/y.swift'] }] }
  p = ok(start(other, 'CON-09', NOW, 'B')).file
  expect(refus(start(p, 'CON-02', NOW, 'A'))).toContain('CON-09 (en cours)')
})

test('a stacked task finishes after the ones below it, or with them in one call, in dependency order', () => {
  let p = ok(start(chain(), 'CON-01', NOW, 'A')).file
  p = ok(start(p, 'CON-02', NOW, 'A')).file
  expect(refus(finish(p, 'CON-02', 'ok', [1], NOW, undefined, 'A'))).toContain('empilée sur CON-01')
  expect('task' in finishable(p, 'CON-02', 'ok', [1], 'A', new Set(['CON-01', 'CON-02']))).toBe(true)
  expect(refus(suspend(p, 'CON-01', 'priorité', NOW, 'A'))).toContain('CON-02 est empilée sur CON-01')
  const review = { verdict: 'OK', texte: '' }
  const f = ok(finishAll(p, [{ id: 'CON-02', preuve: 'ok', covered: [1], review }, { id: 'CON-01', preuve: 'ok', covered: [1, 2], review }], NOW, 'A'))
  expect(f.file.taches.filter(t => ['CON-01', 'CON-02'].includes(t.id)).map(t => t.statut)).toEqual(['fait', 'fait'])
  expect(f.file.journal.filter(j => j.statut === 'fait').map(j => j.tache)).toEqual(['CON-01', 'CON-02'])
})

test('a dropped task no longer holds what follows it', () => {
  let p = ok(go(base(), 'M1', NOW)).file
  expect((drop(p, 'CON-01', '', NOW) as { refus: string }).refus).toContain('pourquoi')
  const d = ok(drop(p, 'CON-01', 'Q-02 : non', NOW))
  expect(d.said).toContain('CON-02')
  p = d.file
  expect(statusMoves(base(), p)).toContain('CON-01 backlog → abandonne')
})

test('only status moves are seen as moves', () => {
  const p = base()
  const reworded = { ...p, taches: p.taches.map(t => ({ ...t, titre: `${t.titre} v2`, statut: 'pret' as const })) }
  expect(statusMoves(p, reworded)).toEqual([])
  const cheated = { ...p, taches: p.taches.map(t => (t.id === 'CON-01' ? { ...t, statut: 'fait' as const } : t)) }
  expect(statusMoves(p, cheated)).toEqual(['CON-01 backlog → fait'])
})

// --- the mod in a session ----------------------------------------------------------------------

const PANE = {
  plugin: 'pilote',
  component: 'Pane',
  requestId: 'pilote',
  props: { title: 'Pilotage', isFocused: false, bodyColumns: 70, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
} as const

type Run = { argv: readonly string[]; init?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } }
type Opts = { onRead?: (n: number) => void; run?: (r: Run) => unknown }

function world(on: On, files: Record<string, string>, prompts: string[] = [], opts: Opts = {}) {
  let reads = 0
  mock.store(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__pilote__${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  const rel = (path: string) => path.replace(/^\/p\//, '')
  on('fs.stat', (_, e) => {
    const f = files[rel(e.path)]
    return f === undefined ? ({ deny: 'ENOENT' } as never) : { value: { kind: 'file' as const, size: f.length, mtimeMs: f.length, isLink: false } }
  })
  on('fs.read', (_, e) => (opts.onRead?.(++reads), files[rel(e.path)] === undefined ? { deny: 'ENOENT' } : { value: files[rel(e.path)] }) as never)
  on('fs.write', (_, e) => ((files[rel(e.path)] = e.text), { value: undefined }))
  on('prompt.submit', (_, e) => (prompts.push(e.text), { text: e.text }) as never)
  on('tool.call', () => ({ result: 'edited' }) as never)
  on('session.id', () => ({ value: 'sess-1' }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('process.run', (_, e) => (opts.run?.(e) ?? { value: { exitCode: 0, stdout: '/p/.git\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }) as never)
  return { files, prompts }
}

test('the tools keep the gates and write the file', async ($, on) => {
  mock.clock(on, { now: NOW })
  const { files } = world(on, { [FILE]: serialize(base()) })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })

  const early = await $.tool.call({ tool: 'mcp__pilote__tache_demarrer', id: 'CON-01' })
  expect(early.deny).toContain('go M1')

  const typed = await $.command.run({ command: 'go', args: 'm1', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } } as never)
  expect(typed.text).toContain('Go M1')
  const started = await $.tool.call({ tool: 'mcp__pilote__tache_demarrer', id: 'CON-01' })
  expect(String(started.result)).toContain('CON-01 en cours')
  expect(JSON.parse(files[FILE]).taches[0].statut).toBe('en_cours')

  const done = await $.tool.call({ tool: 'mcp__pilote__tache_terminer', id: 'CON-01', preuve: 'tests verts', criteres_couverts: [1, 2], relecture_verdict: 'OK', relecture: 'rien' })
  expect(String(done.result)).toContain('Prêtes maintenant : CON-02')
})

test('a go sent by a plugin is refused', async ($, on) => {
  mock.clock(on, { now: NOW })
  const { files } = world(on, { [FILE]: serialize(base()) })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const sent = await $.command.run({ command: 'go', args: 'M1', origin: { kind: 'plugin', name: 'x' }, presentation: { isFullscreen: false, columns: 100 } } as never)
  expect(sent.text).toContain('à la main')
  expect(JSON.parse(files[FILE]).jalons[0].go).toBeUndefined()
})

test('an edit that moves a status is refused, a reword passes', async ($, on) => {
  mock.clock(on, { now: NOW })
  world(on, { [FILE]: serialize(base()) })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const text = serialize(base())
  const cheat = await $.tool.call({ tool: 'Write', file_path: `/p/${FILE}`, content: text.replace('"statut": "backlog"', '"statut": "fait"') })
  expect(cheat.deny).toContain('outils pilote')
  const broken = await $.tool.call({ tool: 'Edit', file_path: `/p/${FILE}`, old_string: '"version": 1,', new_string: '"version": 1', replace_all: false })
  expect(broken.deny).toContain('illisible')
  const reword = await $.tool.call({ tool: 'Edit', file_path: `/p/${FILE}`, old_string: 'Schéma boîte', new_string: 'Schéma de la boîte', replace_all: false })
  expect(reword.deny).toBeUndefined()
})

test('the pane shows what waits for the owner, and its buttons act', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const { files, prompts } = world(on, { [FILE]: serialize(base()) })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  await clock.settle()

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /Q-01 CloudKit/ }))?.text).toContain('bloque 1')
    expect(await ui.find({ type: 'Text', text: /M1 Contrat attend ton go/ })).toBeDefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'act:answer:Q-01' })
  expect(prompts.at(-1)).toContain('question_trancher')

  await ui.press({ key: 'act:go:M1' })
  expect(JSON.parse(files[FILE]).jalons[0].go).toBeUndefined()
  await ui.press({ key: 'yes:go:M1' })
  expect(JSON.parse(files[FILE]).jalons[0].go).toBe('2026-11-21')

  await ui.press({ key: 'act:start:CON-01' })
  expect(prompts.at(-1)).toContain('tache_demarrer')
  await ui.unmount()
})

test('no file, no pane and no method section', async ($, on) => {
  mock.clock(on, { now: NOW })
  world(on, {})
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text' }))?.text).toContain('Pas de')
  await ui.unmount()
})

test('a move made while another session wrote keeps both', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files: Record<string, string> = { [FILE]: serialize(base()) }
  let after = -1
  // The other session gives the go after this session's first read, before its write.
  world(on, files, [], { onRead: () => { if (after >= 0 && ++after === 2) files[FILE] = serialize(ok(go(base(), 'M1', NOW)).file) } })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  after = 0
  const asked = await $.tool.call({ tool: 'mcp__pilote__question_poser', question: 'Où ?', enjeu: 'x', options: ['a'], bloque: [] })
  expect(String(asked.result)).toContain('Q-02')
  const now = JSON.parse(files[FILE])
  expect(now.jalons[0].go).toBe('2026-11-21')
  expect(now.questions.map((q: { id: string }) => q.id)).toEqual(['Q-01', 'Q-02'])
})

test('a worktree copy of the file is refused, the main one is the truth', async ($, on) => {
  mock.clock(on, { now: NOW })
  world(on, { [FILE]: serialize(base()) })
  await $.session.start({ cwd: '/p-wt/feat-1', surface: 'terminal', isInteractive: true })
  const copy = await $.tool.call({ tool: 'Edit', file_path: `/p-wt/feat-1/${FILE}`, old_string: 'Schéma boîte', new_string: 'x', replace_all: false })
  expect(copy.deny).toContain('copie')
  const state = await $.tool.call({ tool: 'mcp__pilote__pilotage_etat' })
  expect(String(state.result)).toContain('demo')
})

// --- INF-11: the mod verifies instead of recording -------------------------------------------

// CON-01 in progress in this session ('sess-1'), with the project's gate and reviewer as given.
const inProgress = (projet: Partial<Pilotage['projet']> = {}): Pilotage => {
  const p = ok(start(ok(go(base(), 'M1', NOW)).file, 'CON-01', NOW, 'sess-1')).file
  return { ...p, projet: { ...p.projet, ...projet } }
}
const out = (exitCode: number, stdout: string, stderr = '') => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })
const FINISH = { tool: 'mcp__pilote__tache_terminer', id: 'CON-01', preuve: 'tests verts', criteres_couverts: [1, 2], relecture_verdict: 'OK', relecture: 'déclaré' } as const

test('tache_terminer runs the gate itself, in the main checkout with the task paths, and records its output', async ($, on) => {
  mock.clock(on, { now: NOW })
  const runs: Run[] = []
  const { files } = world(on, { [FILE]: serialize(inProgress({ verification: 'make check' })) }, [], {
    run: r => (r.argv[0] === 'make' ? (runs.push(r), out(0, 'zone domaine: check.d/domaine.sh\nmake check: ok, 42 s total.\n')) : undefined),
  })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const done = await $.tool.call(FINISH)
  expect(String(done.result)).toContain('gate (run by the mod): make check · exit 0')
  expect(runs[0].argv).toEqual(['make', 'check'])
  expect(runs[0].init?.cwd).toBe('/p')
  expect(runs[0].init?.env?.PILOTE_CHEMINS).toBe('contracts/schemas/v1/boite.schema.json')
  const t = JSON.parse(files[FILE]).taches[0]
  expect(t.statut).toBe('fait')
  expect(t.preuve).toContain('tests verts')
  expect(t.preuve).toContain('make check: ok, 42 s total.')
})

test('a failing gate refuses to finish and leaves the task in progress', async ($, on) => {
  mock.clock(on, { now: NOW })
  const { files } = world(on, { [FILE]: serialize(inProgress({ verification: 'make check' })) }, [], {
    run: r => (r.argv[0] === 'make' ? out(1, 'make check: FAILED, 3 s total.\n', 'domaine: 2 tests failed') : undefined),
  })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const done = await $.tool.call(FINISH)
  expect(done.deny).toContain('the gate failed')
  expect(done.deny).toContain('exit 1')
  expect(done.deny).toContain('2 tests failed')
  expect(JSON.parse(files[FILE]).taches[0].statut).toBe('en_cours')
})

test('a gate that times out or cannot start is a refusal, never a pass', async ($, on) => {
  mock.clock(on, { now: NOW })
  let why = 'timed out after 600000 ms'
  const { files } = world(on, { [FILE]: serialize(inProgress({ verification: 'make check' })) }, [], {
    run: r => (r.argv[0] === 'make' ? { deny: why } : undefined),
  })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  expect((await $.tool.call(FINISH)).deny).toContain('did not finish within 10 min')
  why = 'spawn make ENOENT'
  expect((await $.tool.call(FINISH)).deny).toContain('could not run')
  expect(JSON.parse(files[FILE]).taches[0].statut).toBe('en_cours')
})

test('without projet.verification the proof stays declared, and the result says so', async ($, on) => {
  mock.clock(on, { now: NOW })
  world(on, { [FILE]: serialize(inProgress()) })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const done = await $.tool.call(FINISH)
  expect(String(done.result)).toContain('No projet.verification')
  expect(String(done.result)).toContain('No projet.relecteur')
})

// The reviewer: spawned by the mod, its verdict read from its own answer. The kit keeps the agent id
// to the engine (a hook that answers a spawn started none), so the agent is found by its description.
function spawner(on: On, spawns: { prompt: string; subagentType?: string; subagent_type?: string; description?: string }[], deny: () => string | undefined, listed = () => true) {
  on('agent.spawn', (_, e) => (spawns.push(e), deny() ? { deny: deny() } : { model: 'm' }) as never)
  on('agent.list', () => ({ value: listed() ? spawns.map(s => ({ id: 'ag-1', description: s.description, type: 'reviewer-agent' })) : [] }) as never)
}

function reviewWorld(on: On, answer: string | null) {
  const spawns: { prompt: string; subagentType?: string; subagent_type?: string; description?: string }[] = []
  spawner(on, spawns, () => undefined)
  const w = world(on, { [FILE]: serialize(inProgress({ relecteur: 'reviewer-agent' })) }, [], {
    run: r => (r.argv.includes('diff') ? out(0, '+ a line\n') : r.argv.includes('rev-list') ? out(0, 'abc123\n') : r.argv.includes('ls-files') ? out(0, '') : undefined),
  })
  return { ...w, spawns, answer }
}

async function finishWithReview($: Parameters<TestBody>[0], clock: { settle: () => Promise<void> }, answer: string | null, declared = 'OK') {
  const call = $.tool.call({ ...FINISH, relecture_verdict: declared })
  await clock.settle()
  if (answer !== null) await $.turn.complete({ answer, durationMs: 1, isAborted: false, turnId: 't-1', agentId: 'ag-1', reason: 'answer' })
  return call
}

test('the review verdict comes from the reviewer the mod spawns, not from the declared field', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const { files, spawns } = reviewWorld(on, null)
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const refused = await finishWithReview($, clock, '- BLOQUANT a value is overwritten (A.swift:12)\nverdict: BLOQUANT', 'OK')
  expect(refused.deny).toContain('review BLOQUANT')
  expect(spawns[0].subagentType ?? spawns[0].subagent_type).toBe('reviewer-agent')
  expect(spawns[0].prompt).toContain('+ a line')
  expect(spawns[0].prompt).toContain('annuler restaure l’état')
  expect(JSON.parse(files[FILE]).taches[0].statut).toBe('en_cours')
  const passed = await finishWithReview($, clock, '- OK inverse tested\nverdict: OK', 'BLOQUANT')
  expect(String(passed.result)).toContain('review: OK')
  const t = JSON.parse(files[FILE]).taches[0]
  expect(t.statut).toBe('fait')
  expect(t.relecture).toContain('reviewer-agent, agent ag-1')
})

test('a reviewer with no verdict line, no answer, no id, or one that cannot start is a refusal', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  let deny: string | undefined
  let listed = true
  spawner(on, [], () => deny, () => listed)
  const { files } = world(on, { [FILE]: serialize(inProgress({ relecteur: 'reviewer-agent' })) }, [], { run: r => (r.argv[0] === 'git' && !r.argv.includes('--git-common-dir') ? out(0, '') : undefined) })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  expect((await finishWithReview($, clock, 'Looks fine to me.')).deny).toContain('no `verdict')
  const silent = $.tool.call(FINISH)
  await clock.settle()
  await clock.advance(REVIEW_TIMEOUT_MS)
  expect((await silent).deny).toContain('no answer within 20 min')
  const failed = $.tool.call(FINISH)
  await clock.settle()
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't-2', agentId: 'ag-1', reason: 'error' })
  expect((await failed).deny).toContain('ended without an answer')
  listed = false
  expect((await $.tool.call(FINISH)).deny).toContain('no agent id to wait for')
  deny = 'unknown agent type'
  expect((await $.tool.call(FINISH)).deny).toContain('could not start (unknown agent type)')
  expect(JSON.parse(files[FILE]).taches[0].statut).toBe('en_cours')
})

// --- a batch: several tasks, one gate -----------------------------------------------------------

const RAPPEL = 'contracts/schemas/v1/rappel.schema.json'
// CON-01 (data, its own path) and CON-03 (its own path) both in progress in this session.
const twoInProgress = (projet: Partial<Pilotage['projet']> = {}, chemins03: string[] = [RAPPEL]): Pilotage => {
  let p = ok(go(base(), 'M1', NOW)).file
  p = { ...p, questions: [], taches: p.taches.map(t => (t.id === 'CON-03' ? { ...t, bloque_par: [], chemins: chemins03 } : t)) }
  p = ok(start(ok(start(p, 'CON-01', NOW, 'sess-1')).file, 'CON-03', NOW, 'sess-1')).file
  return { ...p, projet: { ...p.projet, ...projet } }
}
const END01 = { id: 'CON-01', preuve: 'tests 01 verts', criteres_couverts: [1, 2], relecture_verdict: 'OK', relecture: 'déclaré' }
const END03 = { id: 'CON-03', preuve: 'tests 03 verts', criteres_couverts: [1] }
const BATCH = { tool: 'mcp__pilote__tache_terminer', taches: [END01, END03] } as const
const statuses = (files: Record<string, string>) => JSON.parse(files[FILE]).taches.filter((t: { id: string }) => t.id !== 'CON-02').map((t: { statut: string }) => t.statut)

test('a batch finishes every task with one gate over the union of their paths, its output in each proof', async ($, on) => {
  mock.clock(on, { now: NOW })
  const runs: Run[] = []
  const { files } = world(on, { [FILE]: serialize(twoInProgress({ verification: 'make check' })) }, [], {
    run: r => (r.argv[0] === 'make' ? (runs.push(r), out(0, 'make check: ok, 50 s total.\n')) : undefined),
  })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const done = await $.tool.call(BATCH)
  expect(runs.length).toBe(1)
  expect(runs[0].init?.env?.PILOTE_CHEMINS).toBe(`contracts/schemas/v1/boite.schema.json\n${RAPPEL}`)
  expect(runs[0].init?.env?.PILOTE_TACHE).toBe('CON-01 CON-03')
  expect(String(done.result)).toContain('CON-01 terminée')
  expect(String(done.result)).toContain('CON-03 terminée')
  const [t1, , t3] = JSON.parse(files[FILE]).taches
  expect([t1.statut, t3.statut]).toEqual(['fait', 'fait'])
  expect(t1.preuve).toContain('tests 01 verts')
  expect(t3.preuve).toContain('tests 03 verts')
  for (const t of [t1, t3]) expect(t.preuve).toContain('make check: ok, 50 s total.')
})

test('one refused task in a batch finishes none, and the gate does not run', async ($, on) => {
  mock.clock(on, { now: NOW })
  const runs: Run[] = []
  const { files } = world(on, { [FILE]: serialize(twoInProgress({ verification: 'make check' })) }, [], {
    run: r => (r.argv[0] === 'make' ? (runs.push(r), out(0, 'ok\n')) : undefined),
  })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const done = await $.tool.call({ ...BATCH, taches: [END01, { ...END03, criteres_couverts: [] }] })
  expect(done.deny).toContain('CON-03 : Critères non couverts')
  expect(done.deny).toContain('Aucune tâche terminée')
  expect(runs.length).toBe(0)
  expect(statuses(files)).toEqual(['en_cours', 'en_cours'])
})

test('a task with no paths is refused in a batch: the union would not check it', async ($, on) => {
  mock.clock(on, { now: NOW })
  const runs: Run[] = []
  const { files } = world(on, { [FILE]: serialize(twoInProgress({ verification: 'make check' }, [])) }, [], {
    run: r => (r.argv[0] === 'make' ? (runs.push(r), out(0, 'ok\n')) : undefined),
  })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  expect((await $.tool.call(BATCH)).deny).toContain('CON-03 : pas de chemins')
  expect(runs.length).toBe(0)
  expect(statuses(files)).toEqual(['en_cours', 'en_cours'])
})

test('without a gate, a task with no paths may join a batch: no union to miss it', async ($, on) => {
  mock.clock(on, { now: NOW })
  const { files } = world(on, { [FILE]: serialize(twoInProgress({}, [])) })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const done = await $.tool.call(BATCH)
  expect(String(done.result)).toContain('No projet.verification')
  expect(statuses(files)).toEqual(['fait', 'fait'])
})

test('a red gate finishes no task of the batch', async ($, on) => {
  mock.clock(on, { now: NOW })
  const runs: Run[] = []
  const { files } = world(on, { [FILE]: serialize(twoInProgress({ verification: 'make check' })) }, [], {
    run: r => (r.argv[0] === 'make' ? (runs.push(r), out(2, 'make check: FAILED, 9 s total.\n', 'domaine: 1 test failed')) : undefined),
  })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const done = await $.tool.call(BATCH)
  expect(runs.length).toBe(1)
  expect(done.deny).toContain('the gate failed')
  expect(done.deny).toContain('Aucune tâche terminée')
  expect(statuses(files)).toEqual(['en_cours', 'en_cours'])
})

test('a review refused for one task of the batch finishes none, after one gate', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const runs: Run[] = []
  spawner(on, [], () => undefined)
  const { files } = world(on, { [FILE]: serialize(twoInProgress({ verification: 'make check', relecteur: 'reviewer-agent' })) }, [], {
    run: r => (r.argv[0] === 'make' ? (runs.push(r), out(0, 'ok\n')) : r.argv[0] === 'git' && !r.argv.includes('--git-common-dir') ? out(0, '') : undefined),
  })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const call = $.tool.call(BATCH)
  await clock.settle()
  await $.turn.complete({ answer: '- BLOQUANT a value is lost\nverdict: BLOQUANT', durationMs: 1, isAborted: false, turnId: 't-1', agentId: 'ag-1', reason: 'answer' })
  const done = await call
  expect(runs.length).toBe(1)
  expect(done.deny).toContain('CON-01 : Refused: review BLOQUANT')
  expect(done.deny).toContain('Aucune tâche terminée')
  expect(statuses(files)).toEqual(['en_cours', 'en_cours'])
})

test('a batch of one behaves as the flat call', async ($, on) => {
  mock.clock(on, { now: NOW })
  const runs: Run[] = []
  const { files } = world(on, { [FILE]: serialize(inProgress({ verification: 'make check' })) }, [], {
    run: r => (r.argv[0] === 'make' ? (runs.push(r), out(0, 'make check: ok, 42 s total.\n')) : undefined),
  })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const { tool: _, ...flat } = FINISH
  const done = await $.tool.call({ tool: FINISH.tool, taches: [flat] })
  expect(String(done.result)).toContain('CON-01 terminée')
  expect(String(done.result)).toContain('gate (run by the mod): make check · exit 0')
  expect(runs[0].init?.env?.PILOTE_TACHE).toBe('CON-01')
  expect(runs[0].init?.env?.PILOTE_CHEMINS).toBe('contracts/schemas/v1/boite.schema.json')
  const t = JSON.parse(files[FILE]).taches[0]
  expect(t.statut).toBe('fait')
  expect(t.preuve).toContain('make check: ok, 42 s total.')
})

test('the tool input is one task or a list, never both, never a task twice', () => {
  expect(endingsOf({ id: 'CON-01', preuve: 'p', criteres_couverts: [1] })).toEqual({ ends: [{ id: 'CON-01', preuve: 'p', covered: [1], review: { verdict: '', texte: '' } }] })
  expect((endingsOf({}) as { refus: string }).refus).toContain('Donne id')
  expect((endingsOf({ id: 'CON-01', taches: [END03] }) as { refus: string }).refus).toContain('pas les deux')
  expect((endingsOf({ taches: [] }) as { refus: string }).refus).toContain('liste non vide')
  expect((endingsOf({ taches: [END03, END03] }) as { refus: string }).refus).toContain('deux fois : CON-03')
})

test('the verdict is the last verdict line, made worse by any item marked worse', () => {
  expect(parseVerdict('- OK a\n- OK b\nverdict: OK')).toBe('OK')
  expect(parseVerdict('- A_CORRIGER no test for the inverse\n**Verdict : OK**')).toBe('A_CORRIGER')
  expect(parseVerdict('verdict: BLOQUANT\n...\nverdict: OK')).toBe('OK')
  expect(parseVerdict('Everything is OK.')).toBeNull()
})

test('an edit may not change the terms of a task in progress; notes and follow-up stay free', async ($, on) => {
  mock.clock(on, { now: NOW })
  const p = inProgress({ verification: 'make check' })
  world(on, { [FILE]: serialize(p) })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const write = async (change: (q: Pilotage) => void) => {
    const q = JSON.parse(serialize(p)) as Pilotage
    change(q)
    return $.tool.call({ tool: 'Write', file_path: `/p/${FILE}`, content: serialize(q) })
  }
  expect((await write(q => { q.taches[0].criteres = ['a'] })).deny).toContain('CON-01.criteres (in progress)')
  expect((await write(q => { q.taches[0].risque_donnees = false })).deny).toContain('CON-01.risque_donnees')
  expect((await write(q => { q.taches[0].invariant = '' })).deny).toContain('CON-01.invariant')
  expect((await write(q => { q.taches[0].depend_de = ['CON-03'] })).deny).toContain('CON-01.depend_de')
  expect((await write(q => { q.taches[0].bloque_par = ['Q-01'] })).deny).toContain('CON-01.bloque_par')
  expect((await write(q => { q.projet.verification = 'true' })).deny).toContain('projet.verification')
  expect((await write(q => { q.journal.push({ date: '2026-11-21', texte: 'CON-02 terminée' }) })).deny).toContain('journal')
  expect((await write(q => { q.taches[0].notes = 'reworded'; q.taches[0].suivi = [{ date: '2026-11-21', fait: 'a', reste: 'b', suivant: 'c' }] })).deny).toBeUndefined()
  expect((await write(q => { q.taches[1].criteres = ['a', 'b'] })).deny).toBeUndefined()
})

test('a status changed outside the mod is flagged in the pane and in pilotage_etat', async ($, on) => {
  mock.clock(on, { now: NOW })
  const p = inProgress()
  expect(drift(p)).toEqual([])
  // A shell write: CON-01 done and CON-02 in progress, with no move of the mod.
  const shell = { ...p, taches: p.taches.map(t => (t.id === 'CON-01' ? { ...t, statut: 'fait' as const } : t.id === 'CON-02' ? { ...t, statut: 'en_cours' as const } : t)) }
  expect(drift(shell)).toEqual([
    'CON-01 is fait but the journal\'s last move left it en_cours: changed outside the mod?',
    'CON-02 is en_cours but no move in the journal put it there: changed outside the mod?',
  ])
  world(on, { [FILE]: serialize(shell) })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const state = await $.tool.call({ tool: 'mcp__pilote__pilotage_etat' })
  expect(String(state.result)).toContain('CON-01 is fait but')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /incohérence/ }))?.text).toContain('changed outside the mod')
  await ui.unmount()
})

test('the moves the mod makes are recorded in the journal by task and status', () => {
  const p = inProgress()
  expect(p.journal.at(-1)).toEqual({ date: '2026-11-21', texte: 'CON-01 démarrée', tache: 'CON-01', statut: 'en_cours' })
  expect(frozenEdits(p, p)).toEqual([])
})

// --- a held task nothing works on ---------------------------------------------------------------

const held = (): Pilotage => {
  const p = base()
  p.jalons[0].go = '2026-11-21'
  p.taches[0] = { ...p.taches[0], statut: 'en_cours', tenue_par: 'sess-1', debut: '2026-11-21', depuis: '2026-11-21' }
  return p
}

test('a held task is stalled once its agents are gone and nothing moved for 15 min, once until the owner writes', () => {
  const p = held()
  const quiet = { busy: false, lastActivity: NOW, delegated: true }
  expect(stalled(p, 'sess-1', quiet, NOW + STALL_MS - 1, new Set())).toEqual([])
  expect(stalled(p, 'sess-1', { ...quiet, busy: true }, NOW + STALL_MS, new Set())).toEqual([])
  expect(stalled(p, 'sess-1', { ...quiet, delegated: false }, NOW + STALL_MS, new Set())).toEqual([])
  expect(stalled(p, 'sess-2', quiet, NOW + STALL_MS, new Set())).toEqual([])
  expect(stalled(p, 'sess-1', quiet, NOW + STALL_MS, new Set()).map(t => t.id)).toEqual(['CON-01'])
  p.taches[0].suivi = [{ date: '2026-11-21', fait: 'a', reste: 'b', suivant: 'c' }]
  expect(stalled(p, 'sess-1', quiet, NOW + 3 * STALL_MS, new Set(['CON-01']))).toEqual([])
})

test('the session holding a stalled task is woken once; its reply does not re-arm it, the owner does', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const { prompts } = world(on, { [FILE]: serialize(held()) })
  let agents: { status: string }[] = [{ status: 'running' }]
  on('agent.list', () => ({ value: agents }) as never)
  on('turn.start', (_, e) => ({ turnId: e.turnId }) as never)
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const woke = () => prompts.filter(x => x.includes('plus aucun agent ne tourne'))

  await clock.advance(STALL_MS + 10_000)
  expect(woke()).toEqual([])

  agents = []
  await clock.advance(10_000)
  expect(woke().length).toBe(1)
  expect(woke()[0]).toContain('CON-01')

  // The wake's reply: a turn and a note. Later silence does not wake it again.
  await $.turn.start({ turnId: 't1' } as never)
  await $.tool.call({ tool: 'mcp__pilote__tache_note', id: 'CON-01', fait: 'a', reste: 'b', suivant: 'c' })
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: 'ok', text: 'ok', durationMs: 1, isAborted: false } as never)
  await clock.advance(3 * STALL_MS)
  expect(woke().length).toBe(1)

  // The owner writes and delegates again: the next silence wakes it once more.
  await $.prompt.submit({ text: 'continue' })
  agents = [{ status: 'running' }]
  await clock.advance(5_000)
  agents = []
  await clock.advance(STALL_MS + 10_000)
  expect(woke().length).toBe(2)
})

// --- an attestation: a gate already green is not run again ---------------------------------------

const ATTESTED = { verification: 'make check', attestation: 'tools/attested.sh' }
const COVERED = 'zone contrat: make check green at 9111c80.\nattestation: make check green at 9111c80 for every needed zone; not rerun.\n'
// The project's commands, by their first word: the attestation answers `att`, the gate `gate`.
const commands = (runs: Run[], att: () => unknown, gate: () => unknown = () => out(0, 'make check: ok, 42 s total.\n')) => (r: Run) =>
  r.argv[0] === 'tools/attested.sh' ? (runs.push(r), att()) : r.argv[0] === 'make' ? (runs.push(r), gate()) : undefined

test('an attestation that covers the task skips the gate, and the proof says the gate was not rerun', async ($, on) => {
  mock.clock(on, { now: NOW })
  const runs: Run[] = []
  const { files } = world(on, { [FILE]: serialize(inProgress(ATTESTED)) }, [], { run: commands(runs, () => out(0, COVERED)) })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const done = await $.tool.call(FINISH)
  expect(runs.map(r => r.argv.join(' '))).toEqual(['tools/attested.sh'])
  expect(runs[0].init?.cwd).toBe('/p')
  expect(runs[0].init?.env?.PILOTE_CHEMINS).toBe('contracts/schemas/v1/boite.schema.json')
  expect(runs[0].init?.env?.PILOTE_TACHE).toBe('CON-01')
  expect(String(done.result)).toContain('gate attestation (accepted by the mod, gate not rerun): tools/attested.sh · exit 0')
  expect(String(done.result)).not.toContain('run by the mod')
  const t = JSON.parse(files[FILE]).taches[0]
  expect(t.statut).toBe('fait')
  expect(t.preuve).toContain('tests verts')
  expect(t.preuve).toContain('gate attestation (accepted by the mod, gate not rerun)')
  expect(t.preuve).toContain('make check green at 9111c80 for every needed zone')
  expect(t.preuve).not.toContain('run by the mod')
})

test('an attestation that does not cover refuses at once, runs no gate, and says what to run', async ($, on) => {
  mock.clock(on, { now: NOW })
  const runs: Run[] = []
  let code = 1
  const fresh = serialize(inProgress(ATTESTED))
  const { files } = world(on, { [FILE]: fresh }, [], {
    run: commands(runs, () => out(code, 'attestation: not covered (at 9111c80: contrat (no attestation)).\n')),
  })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  for (code of [1, 3, 2]) {
    runs.length = 0
    files[FILE] = fresh
    const done = await $.tool.call(FINISH)
    expect(runs.map(r => r.argv.join(' '))).toEqual(['tools/attested.sh'])
    expect(String(done.deny)).toContain('no green gate covers')
    expect(String(done.deny)).toContain(`tools/attested.sh · exit ${code}`)
    expect(String(done.deny)).toContain('contrat (no attestation)')
    expect(JSON.parse(files[FILE]).taches[0].statut).toBe('en_cours')
  }
})

test('an attestation with no zone to judge runs the gate instead of refusing', async ($, on) => {
  mock.clock(on, { now: NOW })
  const runs: Run[] = []
  const { files } = world(on, { [FILE]: serialize(inProgress(ATTESTED)) }, [], {
    run: commands(runs, () => out(1, 'zones needed: none.\nattestation: no needed zone has a check plugin, nothing to attest: the gate itself says so.\n')),
  })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const done = await $.tool.call(FINISH)
  expect(runs.map(r => r.argv[0])).toEqual(['tools/attested.sh', 'make'])
  expect(String(done.result)).toContain('no zone needs a gate plugin')
  expect(JSON.parse(files[FILE]).taches[0].statut).toBe('fait')
})

test('an attestation command that times out or cannot start runs the gate: never a pass, never a refusal', async ($, on) => {
  mock.clock(on, { now: NOW })
  const runs: Run[] = []
  let why = ''
  const fresh = serialize(inProgress(ATTESTED))
  const { files } = world(on, { [FILE]: fresh }, [], { run: commands(runs, () => ({ deny: why })) })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  for (why of ['timed out after 60000 ms', 'spawn tools/attested.sh ENOENT']) {
    runs.length = 0
    files[FILE] = fresh
    const done = await $.tool.call(FINISH)
    expect(runs.map(r => r.argv[0])).toEqual(['tools/attested.sh', 'make'])
    expect(String(done.result)).toContain('no gate attestation')
    expect(String(done.result)).toContain('gate (run by the mod)')
    expect(JSON.parse(files[FILE]).taches[0].statut).toBe('fait')
  }
})

test('one attestation covers a batch: the union of its paths, its answer in each proof', async ($, on) => {
  mock.clock(on, { now: NOW })
  const runs: Run[] = []
  const { files } = world(on, { [FILE]: serialize(twoInProgress(ATTESTED)) }, [], { run: commands(runs, () => out(0, COVERED)) })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  await $.tool.call(BATCH)
  expect(runs.map(r => r.argv[0])).toEqual(['tools/attested.sh'])
  expect(runs[0].init?.env?.PILOTE_CHEMINS).toBe(`contracts/schemas/v1/boite.schema.json\n${RAPPEL}`)
  expect(runs[0].init?.env?.PILOTE_TACHE).toBe('CON-01 CON-03')
  const [t1, , t3] = JSON.parse(files[FILE]).taches
  expect([t1.statut, t3.statut]).toEqual(['fait', 'fait'])
  for (const t of [t1, t3]) expect(t.preuve).toContain('make check green at 9111c80 for every needed zone')
})

test('without projet.verification an attestation command is never run', async ($, on) => {
  mock.clock(on, { now: NOW })
  const runs: Run[] = []
  world(on, { [FILE]: serialize(inProgress({ attestation: 'tools/attested.sh' })) }, [], { run: commands(runs, () => out(0, COVERED)) })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const done = await $.tool.call(FINISH)
  expect(runs).toEqual([])
  expect(String(done.result)).toContain('No projet.verification')
  expect(String(done.result)).not.toContain('attestation')
})

test('an accepted attestation replaces the gate only: the reviewer still runs', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const runs: Run[] = []
  const spawns: { prompt: string; subagentType?: string; subagent_type?: string; description?: string }[] = []
  spawner(on, spawns, () => undefined)
  const project = commands(runs, () => out(0, COVERED))
  const { files } = world(on, { [FILE]: serialize(inProgress({ ...ATTESTED, relecteur: 'reviewer-agent' })) }, [], {
    run: r => project(r) ?? (r.argv[0] === 'git' && !r.argv.includes('--git-common-dir') ? out(0, '') : undefined),
  })
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const done = await finishWithReview($, clock, '- OK inverse tested\nverdict: OK')
  expect(spawns.length).toBe(1)
  expect(runs.map(r => r.argv[0])).toEqual(['tools/attested.sh'])
  expect(String(done.result)).toContain('review: OK')
  expect(JSON.parse(files[FILE]).taches[0].statut).toBe('fait')
})

test('projet.attestation survives a rewrite of the file and is frozen, even from unset, once a gate is set', () => {
  const p = inProgress(ATTESTED)
  expect(parse(serialize(p)).data?.projet.attestation).toBe('tools/attested.sh')
  expect(frozenEdits(p, { ...p, projet: { ...p.projet, attestation: 'true' } })).toEqual(['projet.attestation'])
  const { attestation: _, ...without } = p.projet
  expect(frozenEdits(p, { ...p, projet: without })).toEqual(['projet.attestation'])
  // The one-edit bypass: a gate is set, no attestation yet, an edit adds a command that always says yes.
  const gated = inProgress({ verification: 'make check' })
  expect(frozenEdits(gated, { ...gated, projet: { ...gated.projet, attestation: 'true' } })).toEqual(['projet.attestation'])
  // No gate, nothing to skip: the key is as free as verification itself.
  const free = inProgress()
  expect(frozenEdits(free, { ...free, projet: { ...free.projet, attestation: 'tools/attested.sh' } })).toEqual([])
})
