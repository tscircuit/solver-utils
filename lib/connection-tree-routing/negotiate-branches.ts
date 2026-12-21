import type { BoardGrid } from "./board-grid"
import { BranchSearch } from "./branch-search"
import type { BoardTrees, BranchRoute, Tree } from "./connection-trees"

export interface SurfaceTrial {
  passes: number
  conflicts: number
  avoidSiblingDrills?: boolean
  dense?: boolean
  rotate?: number
  heuristic?: number
  localRefresh?: boolean
}

interface BranchSweep {
  // Every few passes release both anchors and refresh the complete branch.
  period: number
  directionalCost: number
  drillCost: number
  pressure?: number
  certify?: boolean
  best: number
}

interface Phase {
  sweep?: BranchSweep
  trial?: SurfaceTrial
  passes: number
  heuristic: number
  viaLimit: number
  history: number
  increase: number
  initial?: number
  reach?: number
  ring?: number
  refreshAll?: boolean
  refresh?: number
  release?: number
  spread?: number
  push?: number
  spring?: number
}

// Start with conservative raster clearance. Open the narrow gaps only
// after the cheapest conflict set stabilizes. The final pass increases the
// cost of persistent conflicts, with less bias towards the nearest target.
const coarse: Phase = {
  passes: 150,
  heuristic: 1.36,
  viaLimit: 8,
  history: 3,
  increase: 1,
  refresh: 15,
}
const release: Phase = {
  passes: 220,
  heuristic: 1.34,
  viaLimit: 8,
  history: 4,
  initial: 25,
  increase: 1,
  reach: 0.9,
  spread: 0.08,
  release: 50,
  push: 2.5,
}
const resolve: Phase = {
  passes: 180,
  heuristic: 1.22,
  viaLimit: 12,
  history: 5,
  initial: 15,
  increase: 0.25,
  reach: 1,
  spread: 0.08,
  push: 2.5,
}
const gridSearch: Phase = {
  ...coarse,
  passes: 190,
  heuristic: 1.4,
  reach: 1.15,
  refresh: 19,
  spread: 0.03,
}
const gridRelease: Phase = {
  passes: 215,
  heuristic: 1.38,
  viaLimit: 10,
  history: 4,
  initial: 22,
  increase: 0.6,
  reach: 1.1,
  spread: 0.08,
  push: 2.2,
}

export function reserveFixed(grid: BoardGrid, board: BoardTrees): void {
  for (const trace of board.fixed)
    grid.reserveTrace(trace, board.treeByName.get(trace.connection_name!)!.id)
}

function reset(search: BranchSearch, board: BoardTrees, tight: boolean): void {
  search.history.fill(0)
  search.occupancy.fill(0)
  search.price.fill(1)
  search.grid.reset(board.padOwners, tight)
  reserveFixed(search.grid, board)
  for (const tree of board.trees) {
    search.mark(tree, 1)
    tree.retry = tree.routes.length !== tree.branches.length
  }
}

class Congestion {
  private readonly nearby: Uint32Array
  private readonly reach: number[]
  private readonly ring: number[]
  private readonly conflicts: number[] = []
  private pass = 0
  private releasing = false

  constructor(
    readonly search: BranchSearch,
    readonly phase: Phase,
  ) {
    const { grid } = search
    this.nearby = new Uint32Array(3 * grid.area)
    this.reach = grid.offsets(phase.reach ?? 0.82)
    this.ring = grid.offsets(phase.ring ?? grid.diameter + grid.step / 5)
  }

  private conflict(p: number): void {
    const { search, phase, nearby, reach, pass } = this
    const { history, price, grid } = search
    if (phase.spread !== undefined) {
      for (const off of reach) {
        const site = (p % grid.area) + off
        nearby[site] = nearby[site + grid.area] = pass + 1
        if (this.releasing)
          price[site] =
            price[site + grid.area] =
            price[site + grid.vias] =
              phase.spring ?? 0.25
      }
      for (const off of this.ring)
        history[p + off]! += phase.history * phase.spread
      // Let repeated conflicts spread outward beyond the drill radius.
      const pressure = phase.sweep?.pressure
      if (pressure) {
        for (const off of reach) history[p + off]! += phase.history * pressure
      }
      if (phase.push) this.conflicts.push(p)
    } else {
      for (const off of reach) {
        nearby[p + off] = pass + 1
        history[p + off]! += (phase.history * 0.08) / reach.length
      }
    }
    history[p]! += phase.history * (p >= grid.vias ? 3 : 1)
  }

  private inspect(tree: Tree): number {
    tree.retry = false
    let count = 0
    for (const route of tree.routes) {
      route.retry = false
      const { samples, ownOccupancy } = route
      if (!ownOccupancy) throw new Error("Inspecting an unmarked route")
      for (let i = 0; i < samples.length; i++) {
        const p = samples[i]!
        if (this.search.occupancy[p]! <= ownOccupancy[i]!) continue
        route.retry = tree.retry = true
        this.conflict(p)
        count++
      }
    }
    return count
  }

  measure(trees: Tree[], pass: number): number {
    const { search, phase } = this
    this.pass = pass
    this.conflicts.length = 0
    const release = phase.release ?? Infinity
    this.releasing = (pass + 1) % release === 0
    if (pass % release === 0) search.price.fill(1)
    let count = 0
    for (const tree of trees) count += this.inspect(tree)
    // Periodically let nearby branches move too. Otherwise two conflicting
    // branches may be boxed in by a third, perfectly clear one.
    if (
      pass > 1 &&
      (pass % (phase.refresh ?? Infinity) === 0 || this.releasing)
    ) {
      for (const tree of trees) {
        for (const route of tree.routes) {
          if (
            phase.refreshAll ||
            route.samples.some((p) => this.nearby[p]! >= pass - 1)
          )
            tree.retry = route.retry = true
        }
      }
    }
    for (const p of this.conflicts) {
      for (const off of search.offsets[Math.floor(p / search.grid.area)]!)
        search.price[p + off] = phase.push!
    }
    return count
  }
}

function* negotiate({
  trees,
  phase,
  search,
}: {
  trees: Tree[]
  phase: Phase
  search: BranchSearch
}): Generator<void, boolean> {
  const tight = phase.spread !== undefined
  search.viaLimit = phase.viaLimit
  search.heuristic = phase.heuristic
  const congestion = new Congestion(search, phase)
  let best = Infinity
  let checkpoint: BranchRoute[][] = []
  let lastImprovement = 0
  for (let pass = 0; pass < phase.passes; pass++) {
    if (phase.sweep) {
      const stale = pass - lastImprovement
      if (stale > phase.passes / 2) break
      if (!phase.sweep.certify && best <= 2) break
    }
    let ramp = Infinity
    if (tight) ramp = 70
    if (phase.sweep) {
      ramp = 120
      const age = pass % phase.sweep.period
      search.repairMargin = age === 0 ? 0 : 12 + 4 * age
    }
    search.penalty =
      (phase.initial ?? 2) + Math.min(pass, ramp) * phase.increase
    for (const tree of trees) {
      if (!tree.retry) continue
      yield
      if (!search.route(tree)) return false
    }
    let count = congestion.measure(trees, pass)
    if (phase.sweep?.certify) {
      count += recheckClearance(search.grid, trees)
    }
    if (phase.sweep) phase.sweep.best = Math.min(phase.sweep.best, count)
    if (phase.trial)
      phase.trial.conflicts = Math.min(phase.trial.conflicts, count)
    if (!count) return true
    if (count >= best) continue
    lastImprovement = pass
    best = count
    checkpoint = trees.map((tree) => tree.routes.slice())
  }
  for (const [index, tree] of trees.entries()) tree.routes = checkpoint[index]!
  return false
}

// Reopen a branch whose provisional path used a narrow corner. A blocked
// route costs at least one full via move until it clears the fixed copper.
function recheckClearance(grid: BoardGrid, trees: Tree[]): number {
  let penalty = 0
  for (const tree of trees) {
    for (const route of tree.routes) {
      const blocked = route.samples.some(
        (cell) => grid.blocked[cell] !== 0 && grid.blocked[cell] !== tree.id,
      )
      if (!blocked) continue
      route.retry = tree.retry = true
      penalty += 20
    }
  }
  return penalty
}

// On crowded boards, start with perpendicular preferred directions. Next
// let crossing branches take a longer detour, then restore full barrel and
// pad clearance and widen the congestion neighborhood for the last pass.
function* negotiateFixedBranches(
  grid: BoardGrid,
  board: BoardTrees,
): Generator<void, BranchSearch | null> {
  for (const tree of board.trees) tree.routes = []
  const search = new BranchSearch(grid, { bidirectional: true })
  search.closedSet = true
  grid.exactWireGap = true
  const initial: Phase = {
    passes: 450,
    heuristic: 2.6,
    initial: 12,
    increase: 1,
    viaLimit: 16,
    history: 6,
    refresh: 30,
    spread: 0.07,
    reach: 0.6,
    push: 3,
    sweep: { period: 7, directionalCost: 1, drillCost: 14, best: Infinity },
  }
  const detour: Phase = {
    passes: 320,
    heuristic: 2.2,
    initial: 230,
    increase: 0,
    viaLimit: 20,
    history: 7,
    refresh: 13,
    spread: 0.07,
    reach: 0.55,
    push: 3,
    sweep: {
      period: 6,
      directionalCost: 0,
      drillCost: 20,
      pressure: 0.08,
      best: Infinity,
    },
  }
  const certify: Phase = {
    ...detour,
    sweep: { ...detour.sweep!, certify: true },
  }
  const widen: Phase = {
    ...certify,
    passes: 300,
    heuristic: 1.8,
    initial: 160,
    refresh: 11,
    reach: 0.95,
    sweep: { ...certify.sweep!, period: 5, pressure: 0.04 },
  }
  const subdivided = grid.step < grid.input.minTraceWidth
  grid.relaxedPads = true
  for (const phase of [initial, detour]) {
    // A single pair of touching cells can go straight to clearance repair.
    if (phase === detour && initial.sweep!.best <= 2) break
    search.directionalCost = phase.sweep!.directionalCost
    search.drillCost = phase.sweep!.drillCost
    reset(search, board, subdivided)
    yield* negotiate({ search, trees: board.trees, phase })
    if (!Number.isFinite(phase.sweep!.best)) return null
  }

  // Prefer an extra raster margin around barrels. If that seals the last
  // channel, retry from the same proposal with exact via clearance.
  search.directionalCost = detour.sweep!.directionalCost
  search.drillCost = detour.sweep!.drillCost
  const proposed = board.trees.map((tree) => tree.routes.slice())
  grid.relaxedPads = false
  const tangentChecks = subdivided ? [true] : [false, true]
  for (const allowTangents of tangentChecks) {
    grid.checkTangents = allowTangents
    for (const [i, tree] of board.trees.entries())
      tree.routes = proposed[i]!.slice()
    for (const phase of [certify, widen]) {
      phase.sweep!.best = Infinity
      reset(search, board, subdivided)
      if (yield* negotiate({ search, trees: board.trees, phase })) return search
      if (!Number.isFinite(phase.sweep!.best)) break
    }
  }
  return null
}

export function* negotiateBranches({
  grid,
  board,
  hasEscapes,
  closedSet,
}: {
  grid: BoardGrid
  board: BoardTrees
  hasEscapes: boolean
  closedSet: boolean
}): Generator<void, BranchSearch | null> {
  // A fixed board can have a large unreachable region behind a via row.
  // Expand each cell at most once for a given branch in this search.
  // Cap forward search over fixed copper at one board walk.
  // Repeatedly expanding the same large pocket calls for two fronts.
  const fixedBoard = closedSet && !hasEscapes
  if (fixedBoard && grid.exactWireGap)
    return yield* negotiateFixedBranches(grid, board)
  const search = new BranchSearch(grid)
  search.closedSet = closedSet
  if (fixedBoard) search.remainingExpansions = grid.vias
  const phases = hasEscapes
    ? [gridSearch, gridRelease, resolve]
    : [coarse, release, resolve]
  for (const phase of phases) {
    reset(search, board, phase.spread !== undefined)
    if (yield* negotiate({ search, trees: board.trees, phase })) return search
    if (fixedBoard) return yield* negotiateFixedBranches(grid, board)
  }
  return null
}

export function* shortenBranches(
  search: BranchSearch,
  board: BoardTrees,
): Generator<void, void, void> {
  reset(search, board, !search.grid.exactWireGap)
  yield* shorten(search, board.trees)
}

function* shorten(search: BranchSearch, trees: Tree[]): Generator<void> {
  search.finishing = true
  if (!search.grid.exactWireGap) search.heuristic = 1.14
  const counts = new Int16Array(search.grid.area)
  for (let round = 0; round < 2; round++) {
    let updated = false
    for (const tree of trees) {
      if (!tree.routes.length) continue
      if (search.shorten(tree, counts)) updated = true
      yield
    }
    if (!updated) break
  }
}

// Each lane owns one reserved drill. Only the surface paths may move.
// A blocked run gets a second pass from the other end of the bank.
export function* negotiateSurface({
  search,
  trees,
  reverse,
  expansionLimit,
  trial,
}: {
  search: BranchSearch
  trees: Tree[]
  reverse: boolean
  trial?: SurfaceTrial
  expansionLimit?: number
}): Generator<void, boolean> {
  const phase: Phase = {
    passes: 45,
    heuristic: reverse ? 1.12 : 1.32,
    viaLimit: 0,
    history: 3,
    initial: 3,
    increase: 1.4,
    refresh: 9,
    refreshAll: true,
    ring: 2.5 * search.grid.step,
    spread: 0.04,
  }
  search.closedSet = Boolean(trial)
  if (trial) {
    phase.passes = trial.passes
    phase.trial = trial
    // A branch that must go around its sibling drills has few exits.
    // Discourage repeated crossings before raising the congestion penalty.
    if (
      trial.rotate ||
      (!reverse && trees.some((tree) => tree.branches[0]?.siblingKeepout))
    ) {
      if (trial.rotate) trees.push(...trees.splice(0, trial.rotate))
      phase.heuristic = trial.heuristic ?? phase.heuristic
      if (trial.localRefresh) phase.refreshAll = false
      phase.history = 3.5
      phase.refresh = 12
      phase.spread = 0.09
      phase.initial = 9
      phase.increase = 0.3
    } else {
      phase.heuristic = reverse ? 1.55 : 1.6
      phase.history = trial.dense ? 2 : 1.5
      phase.initial = 4
      phase.increase = trial.dense ? 1.5 : 0.6
    }
  }
  for (const tree of trees) {
    tree.retry = true
    tree.routes = []
  }
  search.history.fill(0)
  search.occupancy.fill(0)
  search.price.fill(1)
  search.finishing = false
  // Share the surface search budget across the bank. A crowded landing
  // should not spend one complete grid walk per lane on every retry.
  search.remainingExpansions = expansionLimit ?? phase.passes * search.grid.area
  if (!(yield* negotiate({ search, trees, phase }))) return false
  search.remainingExpansions = Infinity
  search.history.fill(0)
  yield* shorten(search, trees)
  return true
}

export const ARRAY_ACCESS_PASSES = 150

// In a packed array the outer approaches and inner ball escapes compete
// for the same narrow gaps. Move both, then retain only the bus approaches.
export function* negotiateArrayAccess({
  search,
  trees,
  certify,
}: {
  search: BranchSearch
  trees: Tree[]
  certify: boolean
}): Generator<void, boolean> {
  const phase: Phase = {
    passes: ARRAY_ACCESS_PASSES,
    viaLimit: 0,
    heuristic: 1.5,
    history: 5,
    initial: 20,
    increase: 0.9,
    spread: 0.07,
    refresh: 13,
    reach: 0.6,
    push: 2.5,
    ring: certify ? undefined : 2.5 * search.grid.step,
    sweep: {
      period: 7,
      pressure: 0.06,
      best: Infinity,
      certify,
      directionalCost: 0,
      drillCost: 0,
    },
  }
  if (!certify) trees.push(trees.shift()!)
  search.closedSet = true
  search.history.fill(0)
  search.price.fill(1)
  search.finishing = false
  if (!(yield* negotiate({ search, trees, phase }))) {
    if (certify || !Number.isFinite(phase.sweep!.best)) return false
    // A nearly clear fan can be trapped by the cost of its earlier
    // crossings. Reprice the best paths once, keeping the same work limit.
    search.occupancy.fill(0)
    search.history.fill(0)
    search.price.fill(1)
    for (const tree of trees) {
      search.mark(tree, 1)
      tree.retry = false
    }
    phase.sweep!.best = Infinity
    if (!(yield* negotiate({ search, trees, phase }))) return false
  }
  if (certify) {
    search.history.fill(0)
    yield* shorten(search, trees)
  }
  return true
}
