import { GridHeap } from "./grid-heap"
import type { BoardGrid, Cell, NetId } from "./board-grid"
import { BranchQueue } from "./branch-queue"
import { conflictWindow, spliceBranch } from "./branch-window"
import type { Branch, BranchRoute, Tree } from "./connection-trees"

const BEND_COST = 1.75
const DIAGONAL_COST = 1.414213562

// The tree and search stamps allow successive branches to reuse the same
// workspace without clearing a board-sized array for each terminal.
export class BranchSearch {
  readonly occupancy: Int32Array
  readonly history: Float32Array
  readonly price: Float32Array
  readonly offsets: number[][]
  readonly drillOffsets: number[]
  private readonly tree: Uint32Array
  private readonly drills: Uint32Array
  private readonly previous: Int32Array
  private readonly seen: Int32Array
  private readonly distance: Float64Array
  private readonly viaCount: Uint8Array
  private readonly heap: GridHeap | BranchQueue
  private readonly reverse?: BranchQueue
  repairMargin = 0
  directionalCost = 0
  drillCost = 25
  private readonly directions: number[]
  private treeId = 0
  private searchId = 0
  remainingExpansions = Infinity
  penalty = 0
  heuristic = 1
  viaLimit = 0
  closedSet = false
  finishing = false

  constructor(
    readonly grid: BoardGrid,
    { bidirectional = false } = {},
  ) {
    const { width, area, vias, diameter, clearance } = grid
    this.history = new Float32Array(3 * area)
    this.price = new Float32Array(3 * area)
    this.occupancy = new Int32Array(3 * area)
    this.tree = new Uint32Array(3 * area)
    this.drills = new Uint32Array(area)
    this.previous = new Int32Array(vias)
    this.seen = new Int32Array(vias)
    this.distance = new Float64Array(vias)
    this.viaCount = new Uint8Array(vias)
    if (bidirectional) {
      this.heap = new BranchQueue(this.distance)
      this.reverse = new BranchQueue(this.distance, this.heap)
    } else this.heap = new GridHeap(vias)
    this.directions = [
      1,
      width,
      -1,
      -width,
      1 + width,
      width - 1,
      -width - 1,
      1 - width,
    ]
    const wire = grid.offsets(clearance + grid.input.minTraceWidth)
    const mixed = grid.offsets(
      clearance + (diameter + grid.input.minTraceWidth) / 2,
    )
    this.drillOffsets = grid.offsets(clearance + diameter)
    this.offsets = [
      wire.concat(mixed.map((d) => d + vias)),
      wire.concat(mixed.map((d) => d + area)),
      this.drillOffsets.concat(
        mixed.map((d) => d - area),
        mixed.map((d) => d - vias),
      ),
    ]
  }

  startTree(seed: Cell[]): void {
    this.treeId++
    this.attach(seed)
  }

  attach(cells: Cell[]): void {
    for (const cell of cells) this.tree[cell] = this.treeId
  }

  mark(tree: Tree, change: 1 | -1): void {
    const { area } = this.grid
    // Record the whole tree's contribution at each sample when it moves.
    // Overlapping clearances from sibling branches count as our own.
    const measure = change === 1
    if (measure) {
      for (const route of tree.routes) {
        const { samples } = route
        route.ownOccupancy ??= new Int32Array(samples.length)
        for (let i = 0; i < samples.length; i++)
          route.ownOccupancy[i] = this.occupancy[samples[i]!]!
      }
    }
    for (const route of tree.routes) {
      for (const cell of route.samples) {
        for (const offset of this.offsets[Math.floor(cell / area)]!)
          this.occupancy[cell + offset]! += change
      }
    }
    if (!measure) return
    for (const { samples, ownOccupancy } of tree.routes) {
      if (!ownOccupancy) throw new Error("Missing occupancy before marking")
      for (let i = 0; i < samples.length; i++)
        ownOccupancy[i] = this.occupancy[samples[i]!]!! - ownOccupancy[i]!
    }
  }

  private drillConflict(route: BranchRoute): boolean {
    const { vias } = this.grid
    return route.samples.some(
      (p) => p >= vias && this.drills[p - vias] === this.treeId,
    )
  }

  private accept(route: BranchRoute): void {
    this.attach(route.path)
    const { vias } = this.grid
    for (const p of route.samples) {
      if (p < vias) continue
      for (const offset of this.drillOffsets)
        this.drills[p - vias + offset] = this.treeId
    }
  }

  private backtrack(end: Cell): BranchRoute {
    const path: Cell[] = []
    const samples: Cell[] = []
    const { area, vias } = this.grid
    for (let j = end; j >= 0; j = this.previous[j]!) {
      const prev = path.at(-1)
      path.push(j)
      samples.push(j)
      if (prev !== undefined && Math.abs(prev - j) === area)
        samples.push((j % area) + vias)
    }
    return { path, samples }
  }

  private get viaCost(): number {
    return this.finishing ? 45 : this.drillCost
  }

  // Shared branches may overlap on the surface, but the pad owner also
  // owns the drill reservations. Hide the other drills for this walk.
  private find(branch: Branch, owner: NetId): BranchRoute | undefined {
    const cells = branch.siblingKeepout
    if (!cells) return this.walk(branch, owner)
    for (const cell of cells) this.grid.blocked[cell] = -1
    try {
      return this.walk(branch, owner)
    } finally {
      for (const cell of cells) this.grid.blocked[cell] = owner
    }
  }

  // Reverse the search from the destination up to the meeting edge.
  // Both fronts now form the same parent chain as a single-ended walk.
  private joinFronts(from: Cell, meet: Cell): BranchRoute {
    while (meet >= 0) {
      const next = this.previous[meet]!
      this.previous[meet] = from
      from = meet
      meet = next
    }
    return this.backtrack(from)
  }

  private walk(
    { start, target, escape: seekDrill }: Branch,
    owner: NetId,
  ): BranchRoute | undefined {
    const {
      grid,
      heap: forward,
      distance,
      seen,
      viaCount,
      previous,
      tree,
      history,
      occupancy,
      price,
      directions,
    } = this
    const { area, vias, blocked } = grid
    if (blocked[start] && blocked[start] !== owner) return
    const reverse =
      this.finishing || seekDrill || start === target ? undefined : this.reverse
    let heap = forward
    const endX = grid.x(target)
    const endY = grid.y(target)
    const startX = grid.x(start)
    const startY = grid.y(start)
    let targetX = endX
    let targetY = endY
    // Positive and negative stamps identify the two open fronts.
    // The next stamp in either direction marks the closed cells.
    this.searchId += 2
    let stamp = this.searchId
    // Release both sets of links before either front claims a new seed.
    forward.clear()
    this.reverse?.clear()
    if (reverse) {
      reverse.push(target, 0, 0)
      previous[target] = -1
      seen[target] = -stamp
      distance[target] = 0
      viaCount[target] = 0
    }
    const viaCost = this.viaCost
    heap.push(start, 0, 0)
    previous[start] = -1
    distance[start] = 0
    seen[start] = stamp
    viaCount[start] = 0
    const limit = Math.min(2 * vias, this.remainingExpansions)
    let budget = limit
    let best = Infinity,
      meet = -1,
      from = -1,
      lookahead = 0
    while (forward.length && budget > 0) {
      if (meet >= 0 && lookahead-- <= 0) break
      budget--
      if (reverse) {
        const backward = budget % 2 !== 0 && reverse.length > 0
        heap = backward ? reverse : forward
        stamp = backward ? -this.searchId : this.searchId
        targetX = backward ? startX : endX
        targetY = backward ? startY : endY
      }
      heap.pop()
      const i = heap.id
      const closed = stamp > 0 ? stamp + 1 : stamp - 1
      if (this.closedSet) seen[i] = closed
      if (stamp > 0 && ((seekDrill && i >= area) || tree[i] === this.treeId)) {
        this.remainingExpansions -= limit - budget
        return this.backtrack(i)
      }
      const before = previous[i]!
      const direction = i - before
      const site = i < area ? i : i - area
      for (let n = 0; n <= directions.length; n++) {
        const via = n === directions.length
        if (via && !seekDrill && viaCount[i]! >= this.viaLimit) continue
        let j: number
        let cost: number
        if (via) {
          if (blocked[site + vias] || this.drills[site] === this.treeId)
            continue
          j = i < area ? i + area : i - area
          cost = seekDrill ? 0 : viaCost
        } else {
          j = i + directions[n]!
          cost = n >= 4 ? DIAGONAL_COST : 1
          // Favor horizontal wires above vertical ones to prevent long
          // routes from converging on the same narrow crossing.
          if (n >= 4) cost += this.directionalCost / 2
          else if ((n % 2 === 0) !== i < area) cost += this.directionalCost
        }
        if (
          (this.closedSet && seen[j] === closed) ||
          j === before ||
          (blocked[j] && blocked[j] !== owner)
        )
          continue
        if (reverse && (seen[j] === -stamp || seen[j] === -closed)) {
          if (viaCount[i]! + viaCount[j]! + Number(via) > this.viaLimit)
            continue
          let score = distance[i]! + distance[j]! + cost
          if (via) {
            const drill = site + vias
            score +=
              history[drill]! +
              (occupancy[drill] ? this.penalty * 3 * price[drill]! : 0)
          }
          if (score >= best) continue
          // The first bridge can land in occupied copper. Compare nearby
          // alternatives without restarting the search.
          if (meet < 0)
            lookahead = Math.min(260, Math.floor((limit - budget) * 0.12) + 8)
          best = score
          from = stamp > 0 ? i : j
          meet = stamp > 0 ? j : i
          continue
        }
        if (this.finishing && (occupancy[j] || (via && occupancy[site + vias])))
          continue
        cost += heap.g
        if (
          !via &&
          before >= 0 &&
          direction !== directions[n] &&
          Math.abs(direction) !== area
        )
          cost += BEND_COST
        if (seen[j] === stamp && distance[j]! <= cost) continue
        if (via) {
          const hole = site + vias
          cost +=
            history[hole]! +
            (occupancy[hole]! > 0 ? this.penalty * 3 * price[hole]! : 0)
        }
        cost += history[j]! + (occupancy[j]! > 0 ? this.penalty * price[j]! : 0)
        if (seen[j] === stamp && distance[j]! <= cost) continue
        seen[j] = stamp
        distance[j] = cost
        previous[j] = i
        viaCount[j] = viaCount[i]! + Number(via)
        const pos = j < area ? j : j - area
        const dx = Math.abs((pos % grid.width) - targetX)
        const dy = Math.abs(Math.floor(pos / grid.width) - targetY)
        let estimate = Math.max(dx, dy) + 0.414213562 * Math.min(dx, dy)
        if (seekDrill) estimate = 0
        else if (this.reverse) estimate = dx + dy
        heap.push(j, cost, cost + this.heuristic * estimate)
      }
    }
    // Two fronts often meet before either reaches the starting tree.
    // Charge these expansions to the same budget as a one-sided walk.
    this.remainingExpansions -= limit - budget
    if (meet >= 0) return this.joinFronts(from, meet)
  }

  private repair(route: BranchRoute, owner: NetId): BranchRoute | undefined {
    const { path } = route
    const window = conflictWindow({
      grid: this.grid,
      path,
      occupancy: this.occupancy,
      margin: this.repairMargin,
    })
    if (!window) return
    const target = path[window.first]!
    const start = path[window.last]!
    const seed = this.tree[target]!
    this.tree[target] = this.treeId
    const repair = this.walk({ start, target, attached: [] }, owner)
    this.tree[target] = seed
    if (!repair) return
    const fresh = spliceBranch({
      path,
      window,
      repair,
      grid: this.grid,
      drillOffsets: this.drillOffsets,
    })
    if (!fresh || this.drillConflict(fresh)) return
    if (fresh.samples.length - fresh.path.length <= this.viaLimit) return fresh
  }

  route(tree: Tree): boolean {
    this.mark(tree, -1)
    this.startTree(tree.seed)
    for (const [index, branch] of tree.branches.entries()) {
      let route = tree.routes[index]!
      if (
        !route ||
        route.retry ||
        (!branch.escape && this.tree[route.path[0]!] !== this.treeId) ||
        this.drillConflict(route)
      ) {
        if (tree.separateEnds) this.startTree([branch.target])
        let fresh: BranchRoute | undefined
        if (
          this.repairMargin &&
          route &&
          !branch.escape &&
          this.tree[route.path[0]!] === this.treeId &&
          !this.drillConflict(route)
        )
          fresh = this.repair(route, tree.id)
        fresh ??= this.find(branch, tree.id)
        if (!fresh) return false
        route = fresh
        tree.routes[index] = route
      }
      this.accept(route)
      this.attach(branch.attached)
    }
    this.mark(tree, 1)
    return true
  }

  private cost({ path }: BranchRoute): number {
    let value = 0
    for (let i = 1; i < path.length; i++) {
      const dir = path[i]! - path[i - 1]!
      if (Math.abs(dir) === this.grid.area) value += this.viaCost
      else
        value +=
          Math.abs(dir) === 1 || Math.abs(dir) === this.grid.width
            ? 1
            : Math.SQRT2
      if (i > 1 && dir !== path[i - 1]! - path[i - 2]!) value += BEND_COST
    }
    return value
  }

  private countDrills(
    { samples }: BranchRoute,
    { counts, change }: { counts: Int16Array; change: number },
  ): void {
    const { vias } = this.grid
    for (const p of samples) {
      if (p < vias) continue
      for (const off of this.drillOffsets) {
        const site = p - vias + off
        counts[site]! += change
        this.drills[site] = counts[site]! > 0 ? this.treeId : 0
      }
    }
  }

  // A cheaper branch must leave every existing tap connected. Keep all
  // other drill sites occupied and never add a via during this pass.
  shorten(tree: Tree, counts: Int16Array): boolean {
    this.mark(tree, -1)
    this.startTree(tree.seed)
    const taps = new Set(tree.routes.map((route) => route.path[0]))
    counts.fill(0)
    for (const route of tree.routes)
      this.countDrills(route, { counts, change: 1 })
    let changed = false
    for (const [i, branch] of tree.branches.entries()) {
      const route = tree.routes[i]!
      const hasTap = route.path.some(
        (cell, j) => j > 0 && taps.has(cell) && cell !== branch.start,
      )
      if (route.path.length > 1 && !hasTap) {
        this.countDrills(route, { counts, change: -1 })
        this.viaLimit = route.samples.length - route.path.length
        if (tree.separateEnds) this.startTree([branch.target])
        const fresh = this.find(branch, tree.id)
        if (fresh && this.cost(fresh) < this.cost(route) - 1e-5) {
          tree.routes[i] = fresh
          changed = true
        }
        this.countDrills(tree.routes[i]!, { counts, change: 1 })
      }
      this.attach(tree.routes[i]!.path)
      this.attach(branch.attached)
    }
    this.mark(tree, 1)
    return changed
  }
}
