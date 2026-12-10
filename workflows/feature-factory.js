export const meta = {
  name: 'feature-factory',
  description: 'Build a feature from a PRD via a gated multi-agent loop: decompose → critique the plan → implement slice-by-slice → run the project quality gates → adversarial review → fix, looping until every gate is green and every acceptance criterion is checked. Stack-agnostic: gates, conventions, and review dimensions are supplied via args (resolved from a profile by the build-feature skill).',
  phases: [
    { title: 'Decompose', detail: 'Read PRD + code, produce a sliced plan with acceptance criteria' },
    { title: 'Critique plan', detail: 'One pass hardens the plan (architecture, requirements, test strategy) before any code is written' },
    { title: 'Art direction', detail: 'When the plan has UI slices: an art director sets the visual direction and checkable visual criteria' },
    { title: 'Implement', detail: 'One agent per slice: dependent slices serialized, independent slices in parallel worktrees' },
    { title: 'Merge', detail: 'Apply worktree-isolated slices back to the main tree, fast-gating each' },
    { title: 'Gate', detail: 'Run the project quality gates' },
    { title: 'Audit', detail: 'Verify planned tests actually ran + changes stayed in scope' },
    { title: 'Acceptance', detail: 'Drive the running app (mobile-mcp) through the PRD acceptance criteria' },
    { title: 'Review', detail: 'Adversarial review by dimension, each finding verified' },
    { title: 'Fix', detail: 'Address confirmed findings + gate failures, then re-gate' },
  ],
}

// ---- args (resolved config, supplied by the build-feature skill) ----------
// Workflow({ scriptPath: '~/.claude/workflows/feature-factory.js', args: {
//   prd: 'path/to/prd.md', maxRounds: 3,
//   gates: { fast, snapshot?, e2e? }, gateNotes: {...},
//   conventions: '...', reviewDimensions: [{key, ask}], procedures: {...},
//   localExec: true, localModel: 'qwen3-coder:30b',   // optional, see below
//   artDirection: 'auto' | true | false,              // optional, see Art direction
// }})
// args may arrive as a parsed object, a JSON string, or a bare PRD path string.
let cfg = args || {}
if (typeof cfg === 'string') {
  const s = cfg.trim()
  if (s.startsWith('{')) {
    try { cfg = JSON.parse(s) } catch (e) { throw new Error('feature-factory: args looks like JSON but failed to parse — ' + e.message) }
  } else {
    cfg = { prd: cfg }
  }
}
const PRD = cfg.prd
const MAX_ROUNDS = cfg.maxRounds || 3
if (!PRD) throw new Error('feature-factory: args.prd (path to the PRD markdown) is required')

const gates = cfg.gates || {}
const gateNotes = cfg.gateNotes || {}
const GATE_ORDER = ['fast', 'snapshot', 'e2e']
const activeGates = GATE_ORDER.filter(k => gates[k])
if (!gates.fast) throw new Error('feature-factory: args.gates.fast (the build+unit command) is required')

const CONVENTIONS = cfg.conventions ||
  'Match the surrounding code\'s naming, comment density, and idiom. Read neighboring files before adding anything. No new dependencies without strong justification.'

// Some repos keep the build tool in a subdir (e.g. Gradle root in android/).
const WORKDIR = cfg.workdir && cfg.workdir !== '.' ? cfg.workdir : null
const WORKDIR_NOTE = WORKDIR
  ? `\nRun build / gate / gradle commands from the \`${WORKDIR}/\` directory: that is the build-tool root, and commands run from the repo root will not find the build files.`
  : ''

// Optional local-model execution (cfg.localExec, e.g. via the delegate-local
// MCP server backed by Ollama). Off by default — when unset, sliceImplPrompt
// below is byte-identical to before, so this cannot change behavior or
// resume-cache keys for existing runs. When on, the IMPLEMENT-phase agent is
// told to delegate each slice's actual code-writing to the local model
// (mcp__delegate-local__delegate_to_local_agent) instead of writing it
// itself — but that agent still owns verification (fast gate, acceptance
// criteria) and falls back to implementing directly if the local dispatch
// doesn't land. Architecture (Decompose/Critique) and correctness gating
// (Gate/Audit/Review/Fix) always stay on the session model; only bounded,
// already-scoped Implement-phase execution is eligible for local delegation.
const LOCAL_EXEC = !!cfg.localExec
const LOCAL_EXEC_MODEL_ARG = cfg.localModel ? `, model: "${cfg.localModel}"` : ''

// Optional model overrides.
// - cfg.model (legacy, e.g. 'fable'): applies to the VERIFICATION-LOOP agents
//   only (gate, audit, accept, review, verify, fix), as before.
// - cfg.models (per-role map): keys are label prefixes — plan, art, impl,
//   merge, gate, audit, accept, review, verify, fix — and win over cfg.model.
// Roles named in neither inherit the session model. Opts are part of the
// resume cache key, so setting a role's model invalidates that role's cached
// agents on resume; leaving both unset preserves the old caching behavior
// exactly (withModel returns opts untouched).
const MODEL = cfg.model || null
const MODELS = cfg.models || {}
const VERIFY_ROLES = new Set(['gate', 'audit', 'accept', 'review', 'verify', 'fix'])
const withModel = (o) => {
  const prefix = String(o.label || '').split(':')[0]
  const role = ({ 'decompose-prd': 'plan', 'harden-plan': 'plan', 'art-direct': 'art' })[prefix] || prefix
  const m = MODELS[role] || (VERIFY_ROLES.has(prefix) ? MODEL : null)
  return m ? { ...o, model: m } : o
}

const dimensions = (cfg.reviewDimensions && cfg.reviewDimensions.length) ? cfg.reviewDimensions : [
  { key: 'correctness', ask: 'Logic bugs, edge cases, null/empty/error handling, state that fails to reset between operations.' },
  { key: 'conventions', ask: 'Fits existing module structure and patterns, no dead code, no needless new dependencies.' },
  { key: 'test-coverage', ask: 'The added tests actually prove the acceptance criteria; nothing critical is left untested.' },
]

// ---- schemas --------------------------------------------------------------
const PLAN_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['summary', 'slices', 'risks'],
  properties: {
    summary: { type: 'string', description: 'One-paragraph description of what will be built' },
    slices: {
      type: 'array',
      description: 'Ordered, independently-buildable increments. Order matters: earlier slices are dependencies of later ones.',
      items: {
        type: 'object', additionalProperties: false, required: ['id', 'title', 'intent', 'files', 'acceptance'],
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          intent: { type: 'string', description: 'What this slice does and why' },
          files: { type: 'array', items: { type: 'string' }, description: 'Files/modules expected to be created or edited' },
          acceptance: { type: 'array', items: { type: 'string' }, description: 'Checkable acceptance criteria, each tied to a PRD requirement' },
          tests: { type: 'array', items: { type: 'string' }, description: 'Tests this slice must add or update' },
          independent: { type: 'boolean', description: 'true ONLY if this slice touches no file any other slice touches (tests included), depends on no other slice\'s changes, AND no other slice depends on its changes — it will be implemented concurrently in an isolated git worktree and merged back' },
          ui: { type: 'boolean', description: 'true if this slice creates or visibly changes user-facing UI (screens, components, layout, styling, motion, copy placement). These slices get the art director\'s brief.' },
        },
      },
    },
    risks: { type: 'array', items: { type: 'string' } },
  },
}

// Unattended agents need a channel for problems that are not the code's fault
// (missing tool, dead credential, no device, a command that fails for
// environmental reasons). Without one they either work around it silently or
// stop; with one, the problem reaches the human in the final result.
const ENV_PROBLEMS = { type: 'array', items: { type: 'string' }, description: 'Problems with the task or environment that are not code defects (missing tool or file, broken credential, unavailable device, a command failing for reasons unrelated to the change). Empty if none.' }
const ENV_NOTE = `\nIf something in the environment is broken (missing tool or file, broken credential, unavailable device, a command failing for reasons unrelated to the change), report it in envProblems rather than working around it silently; a human reads that list.`

const IMPL_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['sliceId', 'status', 'filesTouched', 'notes'],
  properties: {
    sliceId: { type: 'string' },
    status: { type: 'string', enum: ['done', 'partial', 'blocked'] },
    fastGatePassed: { type: 'boolean' },
    filesTouched: { type: 'array', items: { type: 'string' } },
    notes: { type: 'string', description: 'What was done, what remains, any gate output worth surfacing' },
    envProblems: ENV_PROBLEMS,
  },
}

const GATE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['green', 'results'],
  properties: {
    green: { type: 'boolean', description: 'true only if every required gate passed (or was legitimately skipped)' },
    results: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['gate', 'status', 'detail'],
        properties: {
          gate: { type: 'string' },
          status: { type: 'string', enum: ['pass', 'fail', 'skipped'] },
          detail: { type: 'string', description: 'Failure summary, or why skipped / what needs human review' },
        },
      },
    },
    envProblems: ENV_PROBLEMS,
  },
}

// The art director's output: a direction the implementers build to, and
// checkable visual criteria the final art-direction review judges against.
const ART_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['direction', 'system', 'surfaces', 'criteria'],
  properties: {
    direction: { type: 'string', description: 'The visual intent in a short paragraph: mood, hierarchy, what the eye should land on first, and how it fits the existing product.' },
    system: { type: 'string', description: 'The existing design-system pieces to use, by file path and name: tokens (color, type scale, spacing, radius, elevation), components, motion conventions. New tokens only with a reason.' },
    surfaces: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['surface', 'notes'],
        properties: {
          surface: { type: 'string', description: 'Screen, component or state (include empty / loading / error states)' },
          notes: { type: 'string', description: 'Layout, hierarchy, type, color, spacing, motion and copy placement for this surface; cite the mockup file when one exists.' },
        },
      },
    },
    criteria: { type: 'array', items: { type: 'string' }, description: 'Checkable visual criteria a reviewer can judge from a screenshot or rendered snapshot (e.g. "primary action is the only filled button on the screen"; "list rows use the spacing-md token, not literals").' },
  },
}

const REVIEW_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['dimension', 'findings'],
  properties: {
    dimension: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['title', 'file', 'severity', 'why'],
        properties: {
          title: { type: 'string' },
          file: { type: 'string' },
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
          why: { type: 'string' },
        },
      },
    },
  },
}

const VERDICT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['real', 'reason'],
  properties: { real: { type: 'boolean' }, reason: { type: 'string' } },
}

const ACCEPTANCE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['platform', 'deviceAvailable', 'results'],
  properties: {
    platform: { type: 'string' },
    deviceAvailable: { type: 'boolean', description: 'false if no emulator/simulator was available, or the mobile-mcp tools were not connected' },
    results: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['criterion', 'status', 'evidence'],
        properties: {
          criterion: { type: 'string' },
          status: { type: 'string', enum: ['pass', 'fail', 'blocked'], description: "blocked = could not be exercised (app didn't launch / device or mobile-mcp unavailable); never mark pass without observing the expected state on screen" },
          evidence: { type: 'string', description: 'the exact on-screen element text/label observed, or why it failed / was blocked' },
        },
      },
    },
  },
}

const AUDIT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['unmetTests', 'scopeIssues'],
  properties: {
    unmetTests: {
      type: 'array',
      description: 'Planned tests / test-backed acceptance criteria that are NOT actually satisfied — file missing, OR present but the gate reported it NO-SOURCE / skipped so it never executed.',
      items: {
        type: 'object', additionalProperties: false, required: ['test', 'reason'],
        properties: { test: { type: 'string' }, reason: { type: 'string', description: 'e.g. "file absent" or "exists but NO-SOURCE — never ran under the gate"' } },
      },
    },
    scopeIssues: {
      type: 'array',
      description: 'Files changed on the branch that fall OUTSIDE the plan\'s declared files/modules.',
      items: {
        type: 'object', additionalProperties: false, required: ['file', 'justified', 'why'],
        properties: {
          file: { type: 'string' },
          justified: { type: 'boolean', description: 'true = a necessary, in-style incidental fix (e.g. a compile/render fix); false = unreviewed churn or scope creep (e.g. re-recorded snapshot goldens with no matching source change).' },
          why: { type: 'string' },
        },
      },
    },
  },
}

// ---- Phase 1: Decompose ---------------------------------------------------
phase('Decompose')
const plan = await agent(
  `Read the PRD at "${PRD}" and the relevant parts of this codebase, then produce an ordered, sliced implementation plan.
CONVENTIONS:
${CONVENTIONS}

Each slice must be independently buildable (the fast gate "${gates.fast}" must be able to pass at the end of each slice). Tie every acceptance criterion to a specific PRD requirement. Prefer 3–7 slices; a feature is one coherent narrative, so keep slices sequential where they share modules. If a slice's files (tests included) are FULLY disjoint from every other slice's AND no dependency runs in EITHER direction (it needs nothing from any other slice, and no other slice needs anything from it, at compile time or runtime), mark it independent: true — it will be implemented concurrently in an isolated git worktree and merged back. When in doubt leave it false: a wrong true costs a merge conflict, a wrong false only costs wall-clock. Set ui: true on every slice that creates or visibly changes user-facing UI; those slices get an art director's brief.${WORKDIR_NOTE} Return the structured plan.`,
  withModel({ label: 'decompose-prd', phase: 'Decompose', schema: PLAN_SCHEMA }),
)
log(`Plan: ${plan.slices.length} slices — ${plan.slices.map(s => s.id).join(', ')}`)

// ---- Phase 2: Critique the plan (one pass) --------------------------------
// One agent checks the plan against the PRD and codebase and returns the
// revised plan directly. This replaced a 3-agent lens panel + a separate
// harden agent: the panel re-read the same PRD and code three times and the
// harden step re-read it again, for the same three questions one agent with
// the codebase in context answers in one pass.
phase('Critique plan')
const hardenPrompt = `Check this implementation plan against the PRD at "${PRD}" and the codebase, then return the revised plan. A slice that is wrong here costs a full implement→gate→fix round later, so this is the cheapest place to catch it. Check:
- Architecture: does each slice fit the existing module boundaries, DI, app shell and platform split?
- Requirements: does every PRD requirement map to a slice and an acceptance criterion, read correctly?
- Test strategy: will the planned tests prove the criteria under the available gates (${activeGates.join(', ')})? Make untestable criteria testable and add missing test hooks.
- Flags: re-check each slice's independent flag under the disjointness rule (no file, tests included, shared with another slice; no cross-slice dependency either way) and clear it wherever there is overlap. Re-check each slice's ui flag (true when it creates or visibly changes user-facing UI).
Keep the slice structure where it is sound.
CONVENTIONS:
${CONVENTIONS}
PLAN:
${JSON.stringify(plan, null, 2)}`
let hardenedPlan = await agent(hardenPrompt, withModel({ label: 'harden-plan', phase: 'Critique plan', schema: PLAN_SCHEMA }))

// agent() returns null when the subagent dies on a terminal API error (e.g. an
// auth blip) — observed 2026-07-06 killing a whole run. Retry once before
// falling back to the unhardened plan.
if (!hardenedPlan) {
  log('⚠ harden-plan agent returned null (infra failure); retrying once')
  hardenedPlan = await agent(hardenPrompt, withModel({ label: 'harden-plan:retry', phase: 'Critique plan', schema: PLAN_SCHEMA }))
}

// Guard: the harden step occasionally returns a DEGENERATE placeholder plan
// (e.g. summary "probe" with a single stub slice {id:"s1",title:"t",intent:"i",
// acceptance:["a"]}), which would silently collapse the whole build to one stub
// slice. Detect that and fall back to the original decompose plan.
const _isStubPlan = (p) =>
  !p || !Array.isArray(p.slices) || p.slices.length === 0 ||
  p.slices.some(s =>
    !s.title || String(s.title).trim().length <= 2 ||
    !s.intent || String(s.intent).trim().length <= 2 ||
    !Array.isArray(s.acceptance) || s.acceptance.length === 0 ||
    s.acceptance.every(a => String(a || '').trim().length <= 2))
if (_isStubPlan(hardenedPlan) || hardenedPlan.slices.length < plan.slices.length) {
  log(`⚠ harden-plan returned a degenerate/collapsed plan (${((hardenedPlan || {}).slices || []).length} slice(s) vs decompose's ${plan.slices.length}); keeping the original decompose plan`)
  hardenedPlan = plan
}

// ---- Phase 2b: Art direction (UI slices only) ------------------------------
// Any UI the factory builds gets an art director: one agent that sets the
// visual direction BEFORE code is written, grounded in the existing design
// system and the PRD's mockups, and emits checkable visual criteria. The same
// criteria drive one art-direction review at the end (see Review), rather
// than an intermediate design review after every slice.
// cfg.artDirection: 'auto' (default) = run when any slice has ui: true;
// true = always; false = never.
const ART_MODE = cfg.artDirection === undefined ? 'auto' : cfg.artDirection
const uiSlices = hardenedPlan.slices.filter(s => s.ui)
let artBrief = null
if (ART_MODE === true || (ART_MODE !== false && uiSlices.length)) {
  phase('Art direction')
  artBrief = await agent(
    `You are the art director for this feature. Implementers will build the UI to your brief, and a final review will judge the rendered UI against your criteria, so the brief has to be specific enough to build from and to check from a screenshot.
PRD: "${PRD}" (read it, and open every mockup, art-direction file, golden sample or design asset it or the CONVENTIONS below point to; an approved mockup or art-direction file is the authority, so adopt it rather than redesign it).
UI SLICES:
${(uiSlices.length ? uiSlices : hardenedPlan.slices).map(s => `- ${s.id}: ${s.title} — ${s.intent} (files: ${s.files.join(', ')})`).join('\n')}
CONVENTIONS:
${CONVENTIONS}

Before writing the brief, study how the product looks today: find the design system (theme, tokens, type scale, spacing, color, components, motion conventions) by reading the code, and look at existing screens near where this feature lives, including recorded snapshots or screenshots if the repo has them. The new UI should look like it belongs to this product, with clear hierarchy and deliberate choices for every state (empty, loading, error, success), not framework defaults. Prefer existing tokens and components; name a new one only with a reason.${WORKDIR_NOTE}`,
    withModel({ label: 'art-direct', phase: 'Art direction', schema: ART_SCHEMA }),
  )
  if (artBrief) log(`Art direction: ${artBrief.surfaces.length} surface(s), ${artBrief.criteria.length} visual criteria`)
  else log('⚠ art-direct agent returned no result; UI slices proceed on conventions + mockups alone')
}
const artBriefText = artBrief ? `ART DIRECTION (from the art director; build the UI to this, and a final review will check the rendered result against the criteria):
DIRECTION: ${artBrief.direction}
DESIGN SYSTEM TO USE: ${artBrief.system}
SURFACES:
${artBrief.surfaces.map(s => `- ${s.surface}: ${s.notes}`).join('\n')}
VISUAL CRITERIA:
${artBrief.criteria.map((c, i) => `  ${i + 1}. ${c}`).join('\n')}` : ''

// Plan-only mode: stop after the plan is hardened (dry run / preview). No code
// is written, no gates run.
if (cfg.planOnly) {
  return {
    prd: PRD,
    planOnly: true,
    plan: hardenedPlan,
    artDirection: artBrief,
    note: 'Plan-only dry run — no code was written and no gates were run. Re-run without planOnly to build.',
  }
}

// ---- Phase 3: Implement — serial chain + parallel worktree slices ----------
// Dependent slices run SERIAL in the main tree: they share modules, and the
// fast gate needs one consistent tree. Slices the plan marked `independent`
// (file-disjoint from every other slice) run CONCURRENTLY, each in its own
// git worktree, and are merged back — re-proving the fast gate — before the
// full gates. Each slice self-fixes until the fast gate is green.
phase('Implement')
const serialSlices = hardenedPlan.slices.filter(s => !s.independent)
const indepSlices = hardenedPlan.slices.filter(s => s.independent)
if (indepSlices.length) log(`Parallel worktree slice(s): ${indepSlices.map(s => s.id).join(', ')} — serial chain: ${serialSlices.map(s => s.id).join(', ') || '(none)'}`)

// LOCAL_EXEC note: only the code-writing step is offered to the local model.
// Scope (EXPECTED FILES), done-condition (acceptance + fast gate), and a hard
// cap on blind retries are stated explicitly, per the empirical thresholds
// that make local dispatches reliable (see delegate-local's BEST-PRACTICES.md
// — oversized/unscoped dispatches are what causes ReadTimeout and drift).
// The calling agent is NEVER let off the hook for verification: it still owns
// running the fast gate and judging the result before reporting done.
const localExecNote = (slice) => !LOCAL_EXEC ? '' : `

LOCAL EXECUTION (args.localExec is on for this run): the user wants code-writing offloaded to a local model to save tokens, via the \`mcp__delegate-local__delegate_to_local_agent\` tool. Delegate when the slice has enough code to be worth a dispatch; for a change of a few lines, write it yourself. When you delegate, call it with:
  agent_name: "${slice.id}"
  workdir: this working tree's absolute path (\`pwd\`)${LOCAL_EXEC_MODEL_ARG}
  task: a self-contained brief that states — the intent below, "Your scope: ${slice.files.join(', ')}. Do NOT read or modify anything outside this scope; if you need more, stop and ask" — and the fast-gate command "${gates.fast}" to run before reporting done.
If the file/line count implied by this slice is large, split it into 2-3 smaller \`delegate_to_local_agent\` calls (max ~3 files each) rather than one oversized dispatch.
After it returns, you STILL do the verification below yourself — read the diff, run the fast gate, check it against the acceptance criteria. If the dispatch timed out, came back incomplete, or the result doesn't satisfy the acceptance criteria after ONE retry with a tighter scope, stop delegating and implement the rest of the slice yourself directly. You are accountable for the final result regardless of who wrote the first draft.`

const sliceImplPrompt = (slice) => `Implement slice "${slice.id}: ${slice.title}" in the CURRENT working tree.
CONVENTIONS:
${CONVENTIONS}
INTENT: ${slice.intent}
EXPECTED FILES: ${slice.files.join(', ')}
ACCEPTANCE CRITERIA (must all hold when you are done):
${slice.acceptance.map((a, i) => `  ${i + 1}. ${a}`).join('\n')}
TESTS TO ADD/UPDATE: ${(slice.tests || []).join(', ') || '(decide what proves the criteria)'}
${slice.ui && artBriefText ? `\n${artBriefText}\n` : ''}${localExecNote(slice)}
Read neighboring files first and match their style. After editing, run the fast gate:
    ${gates.fast}${WORKDIR_NOTE}
Fix anything red and re-run until it passes. Skip the heavier gates here; a later phase runs the full suite. If you add user-facing UI, add the test hook / testTag the way the codebase does.
Leave every change uncommitted: the Review phase reads the uncommitted diff, so a committed slice becomes invisible to review.${ENV_NOTE}
Report your result.`

// Extra contract for worktree-isolated slices: stay strictly in-scope, and
// report where the work lives so the merge agent can find it (worktreePath is
// required by the widened schema).
const INDEP_NOTE = `

ISOLATION: you are in your OWN git worktree (an isolated checkout of this repo); a later step merges your work into the main tree. Stay STRICTLY within the expected files and their tests — out-of-scope edits jeopardize the merge. When done, report the absolute path of your checkout's repo root (from \`pwd\`) as worktreePath, and do NOT remove the worktree yourself.`
const IMPL_INDEP_SCHEMA = {
  ...IMPL_SCHEMA,
  required: [...IMPL_SCHEMA.required, 'worktreePath'],
  properties: { ...IMPL_SCHEMA.properties, worktreePath: { type: 'string', description: 'Absolute path of the isolated git worktree this slice was implemented in' } },
}

// agent() returns null (not throw) when a subagent dies on a terminal API
// error — e.g. a connection dropped mid-response or a usage-limit wall — after
// its retries. Observed 2026-07-07 crashing the run at `res.status`. Synthesize
// a 'blocked' result (carrying the sliceId the final map needs) so one flaky
// slice can't kill the whole build: its partial edits stay on disk and the
// later Gate→Review→Fix loop verifies and completes the slice.
const blockedResult = (slice, where) => ({
  sliceId: slice.id, status: 'blocked', fastGatePassed: false, filesTouched: [],
  notes: `impl agent died on a terminal API error (null result); slice may be partially implemented${where} — the gate/review/fix loop must verify and complete it.`,
})

const implResults = []
// One barrier over the serial chain + every independent slice: wall-clock is
// max(chain, slowest independent), and the main tree is only ever edited by
// one agent at a time. Merges must NOT start before this barrier — a merge's
// fast-gate run would otherwise compile the serial chain's half-written code.
const implSettled = await parallel([
  async () => {
    for (const slice of serialSlices) {
      // Per-slice catch: a thrown agent() (background-and-end-turn on the long
      // fast gate, budget exhaustion) must not silently truncate the chain —
      // parallel() would swallow the thunk's throw into a null.
      let res = null
      try {
        res = await agent(sliceImplPrompt(slice), withModel({ label: `impl:${slice.id}`, phase: 'Implement', schema: IMPL_SCHEMA }))
      } catch (e) {
        log(`⚠ impl:${slice.id} threw (${String((e && e.message) || e).slice(0, 100)}); marking blocked and continuing the chain`)
      }
      const safeRes = res || blockedResult(slice, '')
      implResults.push(safeRes)
      log(`Slice ${slice.id}: ${safeRes.status}${safeRes.fastGatePassed === false ? ' (fast gate NOT green)' : ''}`)
      if (safeRes.status === 'blocked') log(`⚠ ${slice.id} blocked: ${safeRes.notes}`)
    }
    return true
  },
  ...indepSlices.map(slice => () =>
    agent(sliceImplPrompt(slice) + INDEP_NOTE, withModel({ label: `impl:${slice.id}`, phase: 'Implement', isolation: 'worktree', schema: IMPL_INDEP_SCHEMA }))),
])

// Belt for thunk-level failures the per-slice catch can't see: if the serial
// chain died early, keep every unattempted slice visible to the report and the
// fix loop instead of letting it vanish.
if (implSettled[0] !== true) {
  log('⚠ serial implementation chain aborted early; marking unattempted slices blocked')
  for (const slice of serialSlices) {
    if (!implResults.some(r => r.sliceId === slice.id)) {
      implResults.push({ ...blockedResult(slice, ''), notes: 'serial chain aborted before this slice ran; not attempted — the gate/review/fix loop must implement or surface it.' })
    }
  }
}

// ---- Phase 3b: merge worktree slices back into the main tree ---------------
// Serial among themselves (they all edit the main tree), after the barrier.
if (indepSlices.length) {
  phase('Merge')
  for (let i = 0; i < indepSlices.length; i++) {
    const slice = indepSlices[i]
    const impl = implSettled[i + 1] // [0] is the serial-chain thunk
    if (!impl) {
      implResults.push(blockedResult(slice, ' in an orphaned worktree (check `git worktree list`)'))
      log(`⚠ ${slice.id} blocked: impl agent died in its worktree`)
      continue
    }
    const mergePrompt = `Merge independently-implemented slice "${slice.id}: ${slice.title}" from its isolated git worktree into the MAIN working tree (your current directory).
WORKTREE: ${impl.worktreePath || '(not reported — find it via `git worktree list`: the checkout whose changes match the files below)'}
IMPLEMENTER'S REPORT: status=${impl.status}; files: ${(impl.filesTouched || []).join(', ') || '(none listed)'}; notes: ${impl.notes}

STEPS:
1. Sanity-check the worktree (exists, is a git checkout, \`git -C <wt> status\` shows the expected changes). An UNCHANGED worktree is auto-removed by the runtime — so if it is missing or clean AND the implementer reported done with little/no file work, verify the expected end state already holds in the main tree and report status=done with a "nothing to merge" note. Otherwise, if the work is genuinely absent, report status=blocked with what you found.
2. Extract its diff: \`git -C <wt> add -A && git -C <wt> diff --binary HEAD > <temp file>\`.
3. Apply it to the main tree from the repo root: \`git apply --3way <patch>\` (fall back to plain \`git apply\` if 3way balks on binaries). Conflicting hunks that are ONLY re-recorded snapshot/golden images with no source change in this slice: keep the MAIN tree's version and drop those hunks. Resolve any real conflict by hand, preserving both slices' intent. SAFETY: if a conflict's main-tree side contains uncommitted work the factory did not make this run (the user's pre-existing edits), that work MUST survive — never revert or delete it.
4. Run the fast gate and fix integration fallout until green:
    ${gates.fast}${WORKDIR_NOTE}
5. Remove the worktree: \`git worktree remove --force <wt>\` (if removal fails, say so in notes).
Do NOT git-commit anything — the Review phase reads the uncommitted diff.
Report with sliceId "${slice.id}": status=done ONLY if the slice's changes are fully present in the main tree and the fast gate is green.`
    // Same throw mode as the Gate step (agent backgrounds the long fast gate and
    // ends its turn without StructuredOutput): retry once foreground-only, then
    // degrade to blocked — never let one merge kill the workflow mid-tree.
    let merged = null
    try {
      merged = await agent(mergePrompt, withModel({ label: `merge:${slice.id}`, phase: 'Merge', schema: IMPL_SCHEMA }))
    } catch (e) {
      log(`⚠ merge:${slice.id} threw (${String((e && e.message) || e).slice(0, 100)}); retrying with foreground-only instruction`)
      try {
        merged = await agent(mergePrompt + `
IMPORTANT: run every command in the FOREGROUND and wait for it to complete — do NOT background commands, and do NOT end your turn before reporting results via StructuredOutput.`,
          withModel({ label: `merge:${slice.id}:retry`, phase: 'Merge', schema: IMPL_SCHEMA }))
      } catch (e2) {
        log(`⚠ merge:${slice.id} retry also threw; marking blocked`)
      }
    }
    const safeMerged = merged || {
      sliceId: slice.id, status: 'blocked', fastGatePassed: false, filesTouched: [],
      notes: `merge agent failed; the slice's work may still be unmerged in its worktree (${impl.worktreePath || 'path unknown'}) — the gate/review/fix loop must verify and complete the merge.`,
    }
    implResults.push(safeMerged)
    log(`Merge ${slice.id}: ${safeMerged.status}${safeMerged.fastGatePassed === false ? ' (fast gate NOT green)' : ''}`)
  }
}

// ---- Phases 4–6: Gate → Review → Fix, loop until green --------------------
const gateList = activeGates
  .map((k, i) => `${i + 1}. ${k}: ${gates[k]}${gateNotes[k] ? `\n   NOTE: ${gateNotes[k]}` : ''}`)
  .join('\n')

// Plan-derived expectations for the audit: what tests must actually run, and
// which files the change is allowed to touch.
const declaredTests = [...new Set(hardenedPlan.slices.flatMap(s => s.tests || []))]
const declaredFiles = [...new Set(hardenedPlan.slices.flatMap(s => s.files || []))]
// Paths the scope guard must ignore: factory infrastructure and known pre-existing
// noise (e.g. env-nondeterministic baselines). Repo overlay can extend via cfg.scopeIgnore.
const scopeIgnore = ['.claude/', ...(cfg.scopeIgnore || [])]
// Optional acceptance verification: drive the running app per platform via mobile-mcp.
const acceptanceTargets = cfg.acceptance ? Object.entries(cfg.acceptance) : []
const allAcceptance = [...new Set(hardenedPlan.slices.flatMap(s => s.acceptance || []))]

// The art director's criteria become one more review dimension, judged once
// per round on the finished UI rather than after every slice.
const reviewDimensions = artBrief ? [...dimensions, {
  key: 'art-direction',
  ask: `Judge the RENDERED UI, not just the code, against the art director's brief below. Look at it: open recorded snapshot/screenshot images in the diff, or render the changed screens (run the app, a preview, Storybook, or a browser/simulator if the repo supports it) and capture screenshots. Report each visual criterion the result misses, plus anything that reads as unfinished: framework-default styling, broken hierarchy, inconsistent spacing or type, literals where tokens exist, unstyled empty/loading/error states. If you could not render anything, say so in a finding rather than passing it from source alone.
${artBriefText}`,
}] : dimensions

// Environment problems reported by any agent, surfaced in the result.
const envProblems = []
const noteEnv = (who, r) => { for (const p of ((r && r.envProblems) || [])) envProblems.push(`[${who}] ${p}`) }

let round = 0
let gate = null
let confirmed = []
let minorFindings = []
let auditBlockers = []
let audit = { unmetTests: [], scopeIssues: [] }
let acceptance = []
let acceptanceBlockers = []
while (round < MAX_ROUNDS) {
  round++

  // -- Gate --
  phase('Gate')
  const gatePrompt = `Run the project quality gates below, in order, and report structured results per gate from the ACTUAL command output. Read repo docs if a command is unclear.
${gateList}${WORKDIR_NOTE}
green=true only if every gate is 'pass' or a legitimate 'skipped'. Report pass only for a command you ran and saw pass: the loop trusts this result to decide whether the feature is done.${ENV_NOTE}`
  try {
    gate = await agent(gatePrompt, withModel({ label: `gate:round-${round}`, phase: 'Gate', schema: GATE_SCHEMA }))
  } catch (e) {
    // Observed failure mode: an agent backgrounds a long gate command, arms a
    // Monitor, and ends its turn "until the run finishes" — but ending the turn
    // without StructuredOutput is terminal and kills the whole workflow. Retry
    // once with an explicit foreground-only instruction. The primary prompt is
    // kept byte-identical so resumes still cache-hit prior successful rounds.
    log(`⚠ gate agent failed (${String((e && e.message) || e).slice(0, 100)}); retrying with foreground-only instruction`)
    gate = await agent(gatePrompt + `
IMPORTANT: run every gate command in the FOREGROUND and wait for it to complete — do NOT background commands, do NOT use Monitor/wait-for-notification patterns, and do NOT end your turn before all gates have finished and you have reported results via StructuredOutput. Long-running commands are expected; simply wait for them.`,
      withModel({ label: `gate:round-${round}:retry`, phase: 'Gate', schema: GATE_SCHEMA }))
  }
  // agent() returns null (not throw) when a subagent dies on a terminal API
  // error — e.g. a usage-limit wall or an infra blip. Observed 2026-07-07
  // crashing the run at `gate.results`. Treat a missing result as a failed
  // round so the loop proceeds to Fix (which will run once the model is
  // reachable again) instead of throwing an unhandled null.
  if (!gate) {
    log('⚠ gate agent returned no result (model unavailable / usage limit); treating round as failed')
    gate = { green: false, results: [{ gate: '(all)', status: 'fail', detail: 'gate agent returned no result — model unavailable or usage limit reached' }] }
  }
  noteEnv(`gate:r${round}`, gate)
  const gateFails = gate.results.filter(r => r.status === 'fail')
  log(`Round ${round} gate: ${gate.results.map(r => `${r.gate}=${r.status}`).join(' ')}`)

  // -- Audit: close the "false done" hole (a green gate does NOT prove the
  // planned tests ran, nor that the change stayed in scope). --
  phase('Audit')
  audit = await agent(
    `Audit the current working tree against the plan. Use git (git diff HEAD --name-only, git status --porcelain to include untracked files) and read files as needed.

GATE RESULTS from this round (the "gate output" referenced below):
${JSON.stringify(gate.results, null, 2)}

1. TEST COVERAGE — for each planned test below, confirm the test FILE exists AND that it actually RAN in the gate output above (not reported NO-SOURCE / skipped). A test that exists but was reported NO-SOURCE never executed — that is an unmet test. If unsure it ran, run that module's specific test task (e.g. ./gradlew :feature:<module>:testDebugUnitTest) and check it executed real test cases.${WORKDIR_NOTE}
Planned tests:
${declaredTests.map(t => '- ' + t).join('\n') || '- (none declared — instead verify every acceptance criterion that mentions a test is backed by a real, executed test)'}

2. SCOPE — list every changed file (tracked + untracked) that is NOT within the plan's declared files/modules below. For each, judge justified=true only if it is a necessary, in-style incidental fix (e.g. a compile or snapshot-render fix); justified=false for unreviewed churn or scope creep — especially re-recorded snapshot/golden images in a module with NO matching source change. A changed file in a module or app area the plan never touches (e.g. a web/ file for an Android-only feature), or an untracked file unrelated to the feature's domain, is almost certainly the user's PRE-EXISTING uncommitted work — mark it justified=true and NEVER suggest reverting or deleting it.
IGNORE these paths entirely — do NOT report them (factory infrastructure / known pre-existing noise): ${scopeIgnore.join(', ')}
Declared files/modules:
${declaredFiles.map(f => '- ' + f).join('\n') || '- (none declared)'}

Report structured findings.`,
    withModel({ label: `audit:round-${round}`, phase: 'Audit', schema: AUDIT_SCHEMA }),
  )
  // Same null-on-terminal-error guard as the gate step: keep the last good audit
  // (initialized to empty) rather than crashing on `audit.unmetTests`.
  if (!audit) {
    log('⚠ audit agent returned no result (model unavailable / usage limit); skipping audit for this round')
    audit = { unmetTests: [], scopeIssues: [] }
  }
  auditBlockers = [
    ...audit.unmetTests.map(t => ({ kind: 'test', title: t.test, detail: t.reason })),
    ...audit.scopeIssues.filter(s => !s.justified).map(s => ({ kind: 'scope', title: s.file, detail: s.why })),
  ]
  if (auditBlockers.length) log(`Round ${round} audit: ${audit.unmetTests.length} unmet test(s), ${audit.scopeIssues.filter(s => !s.justified).length} out-of-scope change(s)`)

  // -- Acceptance: drive the running app through the PRD criteria (mobile-mcp).
  // Only when the code gates are green (no point driving a broken build) and
  // targets are configured. 'blocked' (no device / mobile-mcp not connected)
  // degrades gracefully like an E2E skip; only 'fail' blocks green. --
  acceptance = []
  acceptanceBlockers = []
  if (acceptanceTargets.length && gate.green) {
    phase('Acceptance')
    acceptance = (await parallel(acceptanceTargets.map(([platform, t]) => () =>
      agent(
        `Acceptance-verify the built feature by DRIVING THE RUNNING APP on the ${platform} ${platform === 'ios' ? 'simulator' : 'emulator'}. Judge pass/fail from what you OBSERVE on screen, NOT from reading source code.

SETUP (run from the repo root; commands may cd as needed):
1. Device check — ${platform === 'ios' ? 'run `xcrun simctl list devices booted`' : 'run `adb devices`'}. If none is ready, set deviceAvailable=false, mark every criterion "blocked" (reason: no ${platform} device), and stop.
2. Load mobile automation — call ToolSearch with query "mobile" to load the mobile-mcp tools (mobile_launch_app, mobile_list_elements_on_screen, mobile_click_on_screen_at_coordinates, mobile_type_keys, mobile_swipe_on_screen, mobile_take_screenshot, mobile_press_button). If no mobile_* tools load, the mobile-mcp server is not connected — set deviceAvailable=false, mark every criterion "blocked" (reason: mobile-mcp not connected), and stop.
3. Install the app: ${t.install}
4. Launch it: mobile_launch_app with ${platform === 'ios' ? `bundleId "${t.bundleId}"` : `appId "${t.appId}"`}.

VERIFY — for EACH criterion below, drive the UI (list elements → tap / type / swipe) to exercise it and OBSERVE the outcome. status=pass ONLY if you observe the expected on-screen state (record the exact element text/label you saw as evidence); status=fail if the observed state contradicts the criterion; status=blocked if that screen couldn't be reached.
CRITERIA:
${allAcceptance.map((a, i) => `  ${i + 1}. ${a}`).join('\n') || '  (none — report deviceAvailable and an empty results list)'}

Report structured results with platform="${platform}".`,
        withModel({ label: `accept:${platform}:r${round}`, phase: 'Acceptance', schema: ACCEPTANCE_SCHEMA })),
    ))).filter(Boolean)
    acceptanceBlockers = acceptance.flatMap(r => r.results.filter(x => x.status === 'fail').map(x => ({ platform: r.platform, title: x.criterion, detail: x.evidence })))
    log(`Round ${round} acceptance: ${acceptance.map(r => `${r.platform}=${r.deviceAvailable ? r.results.filter(x => x.status === 'pass').length + '/' + r.results.length : 'blocked'}`).join(' ')}`)
  } else if (acceptanceTargets.length) {
    log(`Round ${round}: skipping acceptance — code gates not green yet`)
  }

  // -- Review (parallel dimensions → verify each finding) --
  phase('Review')
  const reviews = (await parallel(reviewDimensions.map(d => () =>
    agent(`Adversarially review the UNCOMMITTED changes on this branch through the "${d.key}" lens.
Focus: ${d.ask}
CONVENTIONS:
${CONVENTIONS}
Inspect the diff with git and read the changed files. Report concrete findings with file paths. Do not invent problems; report an empty list if the code is clean on this dimension.`,
      withModel({ label: `review:${d.key}:r${round}`, phase: 'Review', schema: REVIEW_SCHEMA })),
  ))).filter(Boolean)

  const candidate = reviews.flatMap(r => r.findings.map(f => ({ ...f, dimension: r.dimension })))
  // Minor findings skip verification and the fix loop by design (not worth an
  // agent each), but they must not vanish: carry them into the result for the
  // human close-out instead of silently dropping them.
  minorFindings = candidate.filter(f => f.severity === 'minor')
  // Verify each non-minor finding with an independent skeptic; keep only the real ones.
  confirmed = (await parallel(candidate.filter(f => f.severity !== 'minor').map(f => () =>
    agent(`A reviewer claims this is a real problem in the current changes. Try to refute it by reading the actual code (for a visual finding, by looking at the rendered output the same way the reviewer could). Default to real=false if you cannot confirm it.
FINDING: [${f.severity}] ${f.title}
FILE: ${f.file}
WHY: ${f.why}`,
      withModel({ label: `verify:${f.file}:r${round}`, phase: 'Review', schema: VERDICT_SCHEMA }))
      .then(v => (v && v.real ? { ...f, reason: v.reason } : null)),
  ))).filter(Boolean)

  log(`Round ${round}: ${gateFails.length} gate failure(s), ${auditBlockers.length} audit blocker(s), ${acceptanceBlockers.length} acceptance failure(s), ${confirmed.length} confirmed finding(s), ${minorFindings.length} minor (unverified, surfaced in result)`)

  // -- Exit only if gates green AND nothing outstanding (audit + acceptance + review) --
  if (gate.green && auditBlockers.length === 0 && acceptanceBlockers.length === 0 && confirmed.length === 0) {
    log(`✅ Green: gates pass, planned tests ran, in scope, acceptance verified, no confirmed findings (round ${round})`)
    break
  }
  if (round >= MAX_ROUNDS) {
    log(`⏹ Reached maxRounds (${MAX_ROUNDS}); stopping with open items`)
    break
  }

  // -- Fix (serial: one coherent tree) --
  phase('Fix')
  const fixRes = await agent(
    `Fix the following in the current working tree, then leave the tree in a state where the fast gate passes. Keep changes minimal and in-style so nothing that already passed regresses.
This is fix round ${round} of at most ${MAX_ROUNDS - 1}; after round ${MAX_ROUNDS - 1} the next gate+review is final and anything still open goes to the human. Fix everything listed, highest-severity first.
CONVENTIONS:
${CONVENTIONS}${artBriefText ? `\n${artBriefText}` : ''}
GATE FAILURES:
${gateFails.map(r => `- ${r.gate}: ${r.detail}`).join('\n') || '(none)'}
UNMET / UNRUN TESTS (write the missing test, or make the existing one actually execute — a NO-SOURCE test is not done):
${auditBlockers.filter(b => b.kind === 'test').map(b => `- ${b.title} — ${b.detail}`).join('\n') || '(none)'}
OUT-OF-SCOPE CHANGES (files the FACTORY changed outside the plan. SAFETY: NEVER revert or delete a file — no 'git checkout', 'git restore', 'git stash', or 'rm' — unless YOU created it in THIS run. Untracked files and edits in modules the feature never touches are the USER'S pre-existing uncommitted work; leave them exactly as-is even if listed here. You may tidy churn the factory itself introduced, but do NOT re-record snapshot goldens without a matching source change):
${auditBlockers.filter(b => b.kind === 'scope').map(b => `- ${b.title} — ${b.detail}`).join('\n') || '(none)'}
ACCEPTANCE FAILURES (the running app did not behave as the criterion requires — fix the behavior, not the test):
${acceptanceBlockers.map(b => `- [${b.platform}] ${b.title} — observed: ${b.detail}`).join('\n') || '(none)'}
CONFIRMED REVIEW FINDINGS:
${confirmed.map(f => `- [${f.severity}][${f.dimension}] ${f.title} (${f.file}) — ${f.why}`).join('\n') || '(none)'}
After fixing, run "${gates.fast}" and get it green. Leave everything uncommitted: the next round's Review reads the uncommitted diff.${WORKDIR_NOTE}${ENV_NOTE}`,
    withModel({ label: `fix:round-${round}`, phase: 'Fix', schema: IMPL_SCHEMA }),
  )
  noteEnv(`fix:r${round}`, fixRes)
}
for (const r of implResults) noteEnv(`impl:${r.sliceId}`, r)

// ---- Result ---------------------------------------------------------------
return {
  prd: PRD,
  plan: hardenedPlan.summary,
  // Worktree slices produce an impl entry AND a merge entry with the same
  // sliceId — keep the LAST per id (the merge outcome supersedes the isolated
  // impl) so the report shows one row per slice.
  slices: [...new Map(implResults.map(r => [r.sliceId, r])).values()].map(r => ({ id: r.sliceId, status: r.status })),
  rounds: round,
  finalGate: gate ? gate.results : [],
  green: !!(gate && gate.green && auditBlockers.length === 0 && acceptanceBlockers.length === 0 && confirmed.length === 0),
  openFindings: confirmed,
  minorFindings,
  unmetTests: audit.unmetTests,
  outOfScopeChanges: audit.scopeIssues,
  acceptance,
  artDirection: artBrief,
  envProblems,
  procedures: cfg.procedures || {},
  note: 'Review any newly recorded snapshot baselines by eye. Run any gates this factory skipped (e.g. iOS, no-emulator E2E) before release.',
}
