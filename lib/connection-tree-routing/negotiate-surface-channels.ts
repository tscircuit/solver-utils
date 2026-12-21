import { GridHeap } from "./grid-heap"
import type { ChannelPath, SurfaceChannelGrid } from "./surface-channel-grid"
import type { Connection, Point, Terminal, Via } from "./types"

export interface Channel {
  connection: Connection
  carriers: number[]
  allowDirect: boolean
  maxLength: number
  /** Terminals and through holes already joined by fixed copper. */
  attached?: Terminal[]
  vias?: Via[]
  /** Reserve access after the requested terminals form a complete tree. */
  pending?: Terminal[]
  timing?: { target: number; slack: number }
}

export function octileDistance(a: Point, b: Point): number {
  const dx = Math.abs(a.x - b.x)
  const dy = Math.abs(a.y - b.y)
  return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy)
}

function gridDistance(a: number, b: number, columns: number): number {
  const dx = Math.abs((a % columns) - (b % columns))
  const dy = Math.abs(Math.floor(a / columns) - Math.floor(b / columns))
  return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy)
}

function squaredDistance(a: number, b: number, columns: number): number {
  return (
    ((a % columns) - (b % columns)) ** 2 +
    (Math.floor(a / columns) - Math.floor(b / columns)) ** 2
  )
}

interface SearchBuffers {
  directions: number[]
  heap: GridHeap
  closed: Uint32Array
  seen: Uint32Array
  firstVia: Int32Array
  parent: Int32Array
  length: Float64Array
  cost: Float64Array
  generation: number
  expansions: number
  profile: SearchProfile
}

interface SearchProfile {
  via: number
  inner: number
  distance: number
  increment: number
  maxRounds: number
  maxExpansions: number
}

const matched: SearchProfile = {
  via: 3,
  inner: 4,
  distance: 1.8,
  increment: 0.18,
  maxRounds: 220,
  maxExpansions: 60_000_000,
}

// Dense two-layer arrays need more freedom to leave the pad layer.
const array: SearchProfile = {
  ...matched,
  via: 1.5,
  distance: 1.65,
  // Allow five congestion cycles, still bounded by the expansion budget.
  maxRounds: 500,
  maxExpansions: 120_000_000,
}

// A branch can share a barrel already in its net. Prefer that handoff
// and keep inner layers affordable when several branches compete for space.
const branched: SearchProfile = {
  ...matched,
  via: 1.5,
  inner: 0.3,
  distance: 2,
  increment: 0.35,
}

function searchBuffers(
  grid: SurfaceChannelGrid,
  profile: SearchProfile,
): SearchBuffers {
  const { size, columns: w } = grid
  return {
    directions: [1, 1 + w, w, w - 1, -1, -1 - w, -w, 1 - w],
    heap: new GridHeap(size),
    closed: new Uint32Array(size),
    seen: new Uint32Array(size),
    firstVia: new Int32Array(size),
    parent: new Int32Array(size),
    length: new Float64Array(size),
    cost: new Float64Array(size),
    generation: 0,
    expansions: 0,
    profile,
  }
}

function tracePath({
  grid,
  parent,
  end,
  reverse,
  origin,
}: {
  grid: SurfaceChannelGrid
  parent: Int32Array
  end: number
  reverse: boolean
  origin: number
}): ChannelPath {
  const cells: number[] = []
  for (let id = end; id >= 0; id = parent[id]!) {
    cells.push(id < grid.drills ? id : id - grid.drills + origin)
  }
  if (!reverse) cells.reverse()
  return grid.path(cells)
}

/** The last search plane is a second view of the pad layer after landing.
 * It shares that layer's occupancy and cannot take a third via. */
function* searchChannel({
  grid,
  buffers,
  channel,
  index,
  penalty,
  reverse,
  from,
  to,
  tap,
  occupied,
}: {
  grid: SurfaceChannelGrid
  buffers: SearchBuffers
  channel: Channel
  index: number
  penalty: number
  reverse: boolean
  from?: number
  to?: number
  tap?: boolean
  occupied?: number[]
}): Generator<void, ChannelPath | null> {
  const { heap, parent, length, cost, closed, seen, firstVia, directions } =
    buffers
  const { columns, area, fixed, occupancy, history, drills, step } = grid
  const { timing, connection, carriers } = channel
  const pads = connection.pointsToConnect
  const start = from ?? grid.cell(pads[Number(reverse)]!)
  const origin = start - (start % area)
  const end = (to ?? grid.cell(pads[Number(!reverse)]!)) % area
  const targetPlane = (to ?? end) - end
  const finish = targetPlane === origin ? drills : targetPlane
  const mixed = origin !== targetPlane
  const outgoing = carriers.filter((layer) => layer * area !== origin)
  const generation = ++buffers.generation
  const span = Math.sqrt(squaredDistance(start % area, end, columns))
  const escapeLimit = span * (2 / 3)
  const limit = channel.maxLength / step
  const target = (timing?.target ?? 0) / step
  // Costs are expressed in cells. Untimed controls pay more for a via
  // because they may stay entirely on the pad layer.
  const launchCost = timing ? 1.5 / step : buffers.profile.via / step
  const returnLayer = [finish / area]
  const turnCost = 1.5
  const distanceWeight = buffers.profile.distance
  heap.clear()
  heap.push(start, 0, 0)
  parent[start] = -1
  seen[start] = generation
  length[start] = 0
  cost[start] = 0
  firstVia[start] = -1
  let expansions = 0
  while (heap.length && expansions < 170_000) {
    heap.pop()
    const id = heap.id
    closed[id] = generation
    buffers.expansions++
    if (++expansions % 512 === 0) yield
    const reached =
      id === end + finish || (channel.allowDirect && id === targetPlane + end)
    if (reached || (tap && id % area === end))
      return tracePath({ grid, parent, end: id, reverse, origin })
    const xy = id % area
    const landed = id >= finish && id < finish + area && !tap
    const onCarrier = !landed && (id < origin || id >= origin + area)
    const cell = id >= drills ? origin + xy : id
    const heading = id - parent[id]!
    const wireCost = timing && !onCarrier ? 1.6 : 1
    for (let j = 0; j < 8; j++) {
      const d = directions[j]!
      const next = id + d
      const key = cell + d
      if (
        closed[next] === generation ||
        (fixed[key] !== 0 && fixed[key] !== index + 1)
      )
        continue
      const travel = j % 2 ? Math.SQRT2 : 1
      const distance = length[id]! + travel
      if (timing && id < area && distance > escapeLimit) continue
      if (
        landed &&
        !mixed &&
        squaredDistance(xy + d, firstVia[id]!, columns) < grid.wireToVia ** 2
      )
        continue
      const congestion = occupancy[key]! * penalty + history[key]!
      const bend =
        heading === d || heading >= area || parent[id]! < 0 ? 0 : turnCost
      const score = cost[id]! + travel * (wireCost + congestion) + bend
      if (seen[next] === generation && cost[next]! <= score) continue
      const remaining = gridDistance(xy + d, end, columns)
      if (distance + remaining > limit) continue
      length[next] = distance
      cost[next] = score
      seen[next] = generation
      parent[next] = id
      firstVia[next] = firstVia[id]!
      heap.push(
        next,
        score,
        score + distanceWeight * remaining + (onCarrier ? launchCost : 0),
      )
    }

    const drill = drills + xy
    if (landed || fixed[drill] || (tap && onCarrier)) continue
    if (
      occupied?.some((p) => squaredDistance(p, xy, columns) < grid.pitch ** 2)
    )
      continue
    if (
      onCarrier &&
      squaredDistance(xy, firstVia[id]!, columns) < grid.pitch ** 2
    )
      continue
    const remaining = gridDistance(xy, end, columns)
    if (onCarrier && timing && remaining > escapeLimit) continue
    // A short landing must leave only a tunable deficit. The carrier and
    // its two barrels are budgeted before placing either transition.
    const deficit = onCarrier
      ? Math.max(0, target - length[id]! - remaining)
      : 0
    if (timing && deficit * step > timing.slack) continue
    const viaCongestion =
      (occupancy[drill]! * penalty + history[drill]!) * grid.pitch
    const destinations = onCarrier ? returnLayer : outgoing
    for (const layer of destinations) {
      const next = xy + layer * area
      if (closed[next] === generation) continue
      const innerCost =
        !onCarrier && layer > 1 ? buffers.profile.inner / step : 0
      const score =
        cost[id]! + launchCost + innerCost + viaCongestion + deficit * 6
      if (seen[next] === generation && cost[next]! <= score) continue
      length[next] = length[id]!
      cost[next] = score
      seen[next] = generation
      parent[next] = id
      firstVia[next] = onCarrier ? firstVia[id]! : xy
      heap.push(
        next,
        score,
        score + distanceWeight * remaining + (onCarrier ? 0 : launchCost),
      )
    }
  }
  return null
}

export interface ChannelBranch {
  from: Terminal
  to: Terminal
  path: ChannelPath
}

interface ChannelSearch {
  grid: SurfaceChannelGrid
  buffers: SearchBuffers
  index: number
  channel: Channel
  penalty: number
  reverse: boolean
}

/** Grow a tree from the nearest unconnected terminal. Reuse a barrel whenever
 * it is closer than an existing pad. A through hole is reachable on any legal
 * signal layer without adding another drill. */
function nearestAttachment({
  grid,
  remaining,
  attached,
  barrels,
}: {
  grid: SurfaceChannelGrid
  remaining: Terminal[]
  attached: Terminal[]
  barrels: number[]
}): { index: number; to: Terminal; tap: boolean } {
  let distance = Infinity
  let index = 0
  let to = attached[0]!
  let tap = false
  for (const [i, from] of remaining.entries()) {
    for (const pad of attached) {
      const span =
        octileDistance(from, pad) + (from.layer !== pad.layer ? 3 : 0)
      if (span >= distance) continue
      distance = span
      index = i
      to = { ...pad }
      tap = false
    }
    for (const barrel of barrels) {
      const point = grid.point(barrel)
      const span = octileDistance(from, point)
      if (span >= distance) continue
      distance = span
      index = i
      to = { ...point, layer: from.layer }
      tap = true
    }
  }
  return { index, to, tap }
}

function* routeLeg({
  search,
  from,
  to,
  tap,
  barrels,
}: {
  search: ChannelSearch
  from: Terminal
  to: Terminal
  tap: boolean
  barrels: number[]
}): Generator<void, ChannelBranch | null> {
  const { grid } = search
  const { layers, area } = grid
  if (!grid.contains(from) || !grid.contains(to)) return null
  if (!layers.includes(from.layer) || !layers.includes(to.layer)) return null
  const path = yield* searchChannel({
    ...search,
    from: grid.cell(from) + layers.indexOf(from.layer) * area,
    to: grid.cell(to) + layers.indexOf(to.layer) * area,
    reverse: false,
    tap,
    occupied: barrels,
  })
  if (!path) return null
  const layer = layers[Math.floor(path.cells.at(-1)! / area)]!
  return { from, to: { ...to, layer }, path }
}

function* attachTerminal({
  search,
  remaining,
  attached,
  barrels,
}: {
  search: ChannelSearch
  remaining: Terminal[]
  attached: Terminal[]
  barrels: number[]
}): Generator<void, ChannelBranch | null> {
  const { grid, channel } = search
  const { index, to, tap } = nearestAttachment({
    grid,
    remaining,
    attached,
    barrels,
  })
  const from = remaining.splice(index, 1)[0]!
  const via = tap
    ? channel.vias?.find(
        (v) => grid.contains(v) && grid.cell(v) === grid.cell(to),
      )
    : undefined
  // A barrel in preloaded copper need not be centred on a search cell.
  const endpoint = via ? { x: via.x, y: via.y, layer: from.layer } : to
  const preferred = yield* routeLeg({
    search,
    from,
    to: endpoint,
    tap,
    barrels,
  })
  if (preferred) return preferred
  for (const via of channel.vias ?? []) {
    const target = { x: via.x, y: via.y, layer: from.layer }
    const alternate = yield* routeLeg({
      search,
      from,
      to: target,
      tap: true,
      barrels,
    })
    if (alternate) return alternate
  }
  for (const pad of attached) {
    const alternate = yield* routeLeg({
      search,
      from,
      to: pad,
      tap: false,
      barrels,
    })
    if (alternate) return alternate
  }
  return null
}

function* searchBranches(
  search: ChannelSearch,
): Generator<void, ChannelBranch[] | null> {
  const { grid, channel } = search
  const remaining = channel.connection.pointsToConnect.filter(
    (p) => !channel.attached?.includes(p),
  )
  if (search.reverse) remaining.reverse()
  const attached = channel.attached?.slice() ?? [remaining.shift()!]
  if (!attached.length) return null
  const barrels =
    channel.vias?.filter((v) => grid.contains(v)).map((v) => grid.cell(v)) ?? []
  const result: ChannelBranch[] = []
  // Grow the requested tree first. Access to later terminals may use this
  // tree but must never form a necessary edge between requested terminals.
  for (const terminals of [remaining, channel.pending?.slice() ?? []]) {
    while (terminals.length) {
      const leg = yield* attachTerminal({
        search,
        remaining: terminals,
        attached,
        barrels,
      })
      if (!leg) return null
      result.push(leg)
      attached.push(leg.from)
      const { cells } = leg.path
      for (let i = 1; i < cells.length; i++) {
        if (Math.abs(cells[i]! - cells[i - 1]!) >= grid.area)
          barrels.push(cells[i]! % grid.area)
      }
    }
  }
  return result
}

function* searchNet(
  search: ChannelSearch,
): Generator<void, ChannelBranch[] | null> {
  if (search.buffers.profile === branched) return yield* searchBranches(search)
  const [from, to] = search.channel.connection.pointsToConnect
  if (search.channel.pending?.length) {
    // Branches grow toward the attached pad. Keep the main path oriented
    // from the first requested pad to the second on both search passes.
    const branches = yield* searchBranches({
      ...search,
      reverse: !search.reverse,
    })
    if (!branches?.length) return null
    const { path } = branches[0]!
    if (search.reverse) path.cells.reverse()
    branches[0] = { from: from!, to: to!, path }
    return branches
  }
  const path = yield* searchChannel(search)
  if (!path) return null
  return [{ from: from!, to: to!, path }]
}

export function* negotiateSurfaceChannels({
  grid,
  channels,
  dense = false,
}: {
  grid: SurfaceChannelGrid
  channels: Channel[]
  dense?: boolean
}): Generator<void, ChannelPath[] | null> {
  const result = yield* negotiateChannels({
    grid,
    channels,
    profile: dense ? array : matched,
  })
  return result?.map((branches) => branches[0]!.path) ?? null
}

export function* negotiateBranchChannels({
  grid,
  channels,
}: {
  grid: SurfaceChannelGrid
  channels: Channel[]
}): Generator<void, ChannelBranch[][] | null> {
  return yield* negotiateChannels({ grid, channels, profile: branched })
}

/** Remove all branches of one net before charging for conflicts. A tap is
 * part of its own tree and must never pay for touching its parent barrel. */
function* negotiateChannels({
  grid,
  channels,
  profile,
}: {
  grid: SurfaceChannelGrid
  channels: Channel[]
  profile: SearchProfile
}): Generator<void, ChannelBranch[][] | null> {
  const buffers = searchBuffers(grid, profile)
  const paths: ChannelBranch[][] = []
  let active = channels.map((_, index) => index)
  // Reserve scarce launch sites for required layer changes first. Later
  // rounds prioritize the channels with the most copper conflicts.
  if (profile === array) {
    active.sort(
      (a, b) =>
        Number(channels[a]!.allowDirect) - Number(channels[b]!.allowDirect),
    )
  }
  for (let round = 0; round < profile.maxRounds; round++) {
    // In a saturated two-layer array, let a signal cross temporarily
    // occupied cells again. Accumulated history continues to price them.
    const cycle = profile === array ? round % 100 : round
    const penalty = Math.min(
      profile === array ? 24 : 25,
      1.5 + cycle * profile.increment,
    )
    for (const index of active) {
      if (buffers.expansions >= profile.maxExpansions) return null
      const old = paths[index]
      if (old) for (const { path } of old) grid.mark(path, -1)
      const result = yield* searchNet({
        grid,
        buffers,
        index,
        channel: channels[index]!,
        penalty,
        reverse: round % 2 === 1,
      })
      if (!result && !old) return null
      paths[index] = result ?? old!
      for (const { path } of paths[index]!) grid.mark(path, 1)
    }
    for (let i = 0; i < grid.size; i++) grid.history[i]! *= 0.997
    const conflicts: number[] = []
    active = []
    for (const [index, branches] of paths.entries()) {
      for (const { path } of branches) grid.mark(path, -1)
      let hits = 0
      for (const { path } of branches)
        hits += grid.conflicts(path, profile !== matched)
      for (const { path } of branches) grid.mark(path, 1)
      conflicts[index] = hits
      if (hits) active.push(index)
    }
    if (!active.length) return paths
    active.sort((a, b) => conflicts[b]! - conflicts[a]!)
    yield
  }
  return null
}
