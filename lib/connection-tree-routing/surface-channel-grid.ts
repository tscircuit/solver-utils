import { getConnectionCopperOwners } from "./get-connection-copper-owners"

import type {
  Connection,
  Point,
  ConnectionTreeBoard,
  Obstacle,
  ConnectionName,
  PcbPortId,
} from "./types"
import { copperTooClose, fixedCopper } from "./vector-scene"

export interface ChannelPath {
  cells: number[]
  footprint: Int32Array
}

/** One occupancy plane per copper layer, plus one for through holes.
 * An occupancy count represents distinct signals, never adjacent samples
 * of the same wire. Exact vector clearance is checked after negotiation. */
export class SurfaceChannelGrid {
  readonly area: number
  readonly drills: number
  readonly size: number
  readonly fixed: Int32Array
  readonly occupancy: Int32Array
  readonly history: Float32Array
  readonly pitch: number
  readonly wireToVia: number
  private readonly visited: Uint32Array
  private generation = 0
  private readonly wireOffsets: Int32Array
  private readonly viaOffsets: Int32Array
  private readonly drillOffsets: Int32Array

  readonly layers: string[]
  readonly columns: number
  readonly origin: Point
  readonly step: number
  readonly width: number
  readonly diameter: number

  constructor({
    layers,
    columns,
    rows,
    origin,
    step,
    width,
    diameter,
    gap,
    viaGap = gap,
  }: {
    layers: string[]
    columns: number
    rows: number
    origin: Point
    step: number
    width: number
    diameter: number
    gap: number
    viaGap?: number
  }) {
    this.layers = layers
    this.columns = columns
    this.origin = origin
    this.step = step
    this.width = width
    this.diameter = diameter
    this.area = columns * rows
    this.drills = this.area * layers.length
    this.size = this.drills + this.area
    this.fixed = new Int32Array(this.size)
    this.occupancy = new Int32Array(this.size)
    this.history = new Float32Array(this.size)
    this.visited = new Uint32Array(this.size)
    this.pitch = (diameter + gap) / step
    this.wireToVia = ((width + diameter) / 2 + gap) / step
    this.wireOffsets = this.offsets((width + gap) / step)
    this.viaOffsets = this.offsets(this.wireToVia)
    this.drillOffsets = this.offsets((diameter + viaGap) / step)
  }

  /** Check both axes before flattening. A tap outside the cropped window
   * can otherwise alias a valid cell in an adjacent row. */
  contains(point: Point): boolean {
    const x = Math.round((point.x - this.origin.x) / this.step)
    const y = Math.round((point.y - this.origin.y) / this.step)
    return x >= 0 && x < this.columns && y >= 0 && y < this.area / this.columns
  }

  cell(point: Point): number {
    return (
      Math.round((point.x - this.origin.x) / this.step) +
      this.columns * Math.round((point.y - this.origin.y) / this.step)
    )
  }

  point(cell: number): Point {
    return {
      x: this.origin.x + (cell % this.columns) * this.step,
      y:
        this.origin.y +
        Math.floor((cell % this.area) / this.columns) * this.step,
    }
  }

  private offsets(radius: number): Int32Array {
    const result: number[] = []
    const limit = Math.ceil(radius)
    for (let dy = -limit; dy <= limit; dy++) {
      for (let dx = -limit; dx <= limit; dx++) {
        if (Math.hypot(dx, dy) < radius - 1e-8)
          result.push(dy * this.columns + dx)
      }
    }
    return Int32Array.from(result)
  }

  private stamp(indices: number[], center: number, offsets: Int32Array): void {
    for (const delta of offsets) {
      const key = center + delta
      if (this.visited[key] === this.generation) continue
      this.visited[key] = this.generation
      indices.push(key)
    }
  }

  path(cells: number[]): ChannelPath {
    const indices: number[] = []
    this.generation++
    let previous = -1
    for (const cell of cells) {
      const xy = cell % this.area
      this.stamp(indices, cell, this.wireOffsets)
      this.stamp(indices, this.drills + xy, this.viaOffsets)
      if (previous >= 0 && Math.abs(cell - previous) >= this.area) {
        for (let offset = 0; offset < this.drills; offset += this.area) {
          this.stamp(indices, offset + xy, this.viaOffsets)
        }
        this.stamp(indices, this.drills + xy, this.drillOffsets)
      }
      previous = cell
    }
    return { cells, footprint: Int32Array.from(indices) }
  }

  mark(path: ChannelPath, delta: 1 | -1): void {
    for (const index of path.footprint) this.occupancy[index]! += delta
  }

  /** Charge the history at the conflicting centerline, not its clearance halo. */
  conflicts(path: ChannelPath, spread = false): number {
    let hits = 0
    let previous = -1
    for (const cell of path.cells) {
      if (this.occupancy[cell]! > 0) {
        if (spread) {
          this.history[cell]! += 1
          for (const offset of this.wireOffsets)
            this.history[cell + offset]! += 0.05
        } else this.history[cell]! += 2
        hits++
      }
      if (previous >= 0 && Math.abs(cell - previous) >= this.area) {
        const key = this.drills + (cell % this.area)
        if (this.occupancy[key]! > 0) {
          if (spread) {
            this.history[key]! += 1
            for (const offset of this.drillOffsets)
              this.history[key + offset]! += 0.05
          } else this.history[key]! += 2
          hits += Math.floor(this.pitch)
        }
      }
      previous = cell
    }
    return hits
  }
}

interface ArrayOrigin extends Point {
  pitch: number
}

function distinctPositions(values: number[]): number[] {
  return Array.from(
    new Set(values.map((value) => Number(value.toFixed(6)))),
  ).sort((a, b) => a - b)
}

function getArrayOrigin(pads: Obstacle[]): ArrayOrigin | undefined {
  // A pair of peripheral fiducials does not define a row of balls.
  const rows = Map.groupBy(pads, (p) => p.center.y.toFixed(6))
  const cols = Map.groupBy(pads, (p) => p.center.x.toFixed(6))
  const core = pads.filter(
    (p) =>
      rows.get(p.center.y.toFixed(6))!.length > 2 &&
      cols.get(p.center.x.toFixed(6))!.length > 2,
  )
  if (core.length > pads.length / 2) pads = core
  const xs = distinctPositions(pads.map((pad) => pad.center.x))
  const ys = distinctPositions(pads.map((pad) => pad.center.y))
  if (xs.length < 2 || ys.length < 2) return
  let pitch = Infinity
  for (const axis of [xs, ys]) {
    for (let i = 1; i < axis.length; i++)
      pitch = Math.min(pitch, axis[i]! - axis[i - 1]!)
  }
  for (const axis of [xs, ys]) {
    for (const coordinate of axis) {
      const index = (coordinate - axis[0]!) / pitch
      if (Math.abs(index - Math.round(index)) > 1e-5) return
    }
  }
  return { pitch, x: xs[0]! + pitch / 2, y: ys[0]! + pitch / 2 }
}

/** Select the most constrained array with space for a through hole.
 * A raster wider than the free space at the center of four balls can
 * otherwise miss every legal launch in the middle of the package. */
function getTightArray(input: ConnectionTreeBoard): ArrayOrigin | undefined {
  const balls = input.obstacles.filter(
    (pad) => pad.shape === "circle" && pad.componentId,
  )
  const gap =
    input.minViaEdgeToPadEdgeClearance ?? input.defaultObstacleMargin ?? 0.075
  let best: ArrayOrigin | undefined
  let room = Infinity
  for (const pads of Map.groupBy(balls, (pad) => pad.componentId).values()) {
    // Fiducials and thermal pads need not follow the pitch of the balls.
    const sizes = Map.groupBy(pads, (p) => p.width)
    const matchingPads = Array.from(sizes.values()).sort(
      (a, b) => b.length - a.length,
    )[0]!
    const lattice = getArrayOrigin(matchingPads)
    if (!lattice) continue
    const width = matchingPads[0]!.width
    const free =
      lattice.pitch / Math.SQRT2 -
      (width + (input.minViaPadDiameter ?? 0.3)) / 2 -
      gap
    if (free < 0 || free >= room - 1e-6) continue
    best = lattice
    room = free
  }
  return best
}

export function buildSurfaceChannelGrid({
  input,
  connections,
  alignLaunches = false,
  signalLayers,
  traceWidth,
  fine = false,
}: {
  input: ConnectionTreeBoard
  connections: Connection[]
  alignLaunches?: boolean
  signalLayers?: ReadonlySet<string>
  traceWidth?: (connection: Connection) => number
  fine?: boolean
}): SurfaceChannelGrid | null {
  // Two-layer boards have to go around a blocked package. More planes
  // allow a tighter window and share the same total raster budget.
  const padding = signalLayers && input.layerCount > 2 ? 2.5 : 5
  const pads = connections.flatMap((c) => c.pointsToConnect)
  if (!pads.length || input.outline?.length) return null
  const [surface, ...inner] = getCopperLayerNames(input.layerCount)
  const opposite = inner.pop()
  if (!surface || !opposite) return null
  const layers = [surface, opposite, ...inner]
  if (pads[0]!.layer === opposite) layers.splice(0, 2, opposite, surface)
  if (signalLayers) {
    for (let i = layers.length - 1; i >= 0; i--) {
      if (!signalLayers.has(layers[i]!)) layers.splice(i, 1)
    }
    if (pads.some((p) => !signalLayers.has(p.layer))) return null
  } else if (pads.some((p) => p.layer !== layers[0]!)) return null
  const getWidth =
    traceWidth ??
    ((c: Connection) => c.nominalTraceWidth ?? c.width ?? input.minTraceWidth)
  const width = getWidth(connections[0]!)
  const gap =
    input.minTraceToPadEdgeClearance ?? input.defaultObstacleMargin ?? 0.075
  const diameter = input.minViaPadDiameter ?? 0.3
  if (
    width <= 0 ||
    diameter < width ||
    connections.some((c) => getWidth(c) !== width)
  )
    return null
  const edge = (input.minBoardEdgeClearance ?? 0) + diameter / 2

  let x = Math.max(
    input.bounds.minX + edge,
    Math.floor(Math.min(...pads.map((p) => p.x)) - padding),
  )
  let y = Math.max(
    input.bounds.minY + edge,
    Math.floor(Math.min(...pads.map((p) => p.y)) - padding),
  )
  const spanX =
    Math.min(
      input.bounds.maxX - edge,
      Math.max(...pads.map((p) => p.x)) + padding,
    ) - x
  const spanY =
    Math.min(
      input.bounds.maxY - edge,
      Math.max(...pads.map((p) => p.y)) + padding,
    ) - y
  // Keep narrow pad channels at three samples per wire, to micron precision.
  const requested = Math.floor((width * 1000) / 3) / 1000
  let step = surfaceBridgeGridStep(
    spanX,
    spanY,
    requested,
    Math.floor(2_000_000 / (layers.length + 1)),
  )
  if (spanX <= 0 || spanY <= 0) return null
  if (alignLaunches) {
    const lattice = getTightArray(input)
    if (!lattice) return null
    const { pitch } = lattice
    if (signalLayers) {
      // Keep pad centres and interstitial sites on the same raster.
      const samples = fine ? 3 : 2
      const divisions = 2 * Math.ceil((samples * pitch) / (2 * width))
      step = Number(pitch.toFixed(6)) / divisions
    } else step = pitch / Math.ceil((2 * pitch) / width)
    x = lattice.x - Math.floor((lattice.x - x) / step) * step
    y = lattice.y - Math.floor((lattice.y - y) / step) * step
    if (
      (1 + Math.ceil(spanX / step)) *
        (1 + Math.ceil(spanY / step)) *
        (layers.length + 1) >
      (signalLayers ? 4_000_000 : 2_000_000)
    )
      return null
  }
  if (
    !Number.isFinite(step) ||
    step > width / 2 ||
    step < (diameter + gap) / 64
  )
    return null
  const columns = Math.ceil(spanX / step) + 1
  const rows = Math.ceil(spanY / step) + 1
  const viaGap = Math.max(gap, input.minPadEdgeToPadEdgeClearance ?? gap)
  const margin = Math.ceil((diameter + viaGap) / step)
  const grid = new SurfaceChannelGrid({
    layers,
    columns,
    rows,
    origin: { x, y },
    step,
    width,
    diameter,
    gap,
    viaGap,
  })
  const { fixed, area, drills } = grid
  for (let id = 0; id < grid.size; id++) {
    if (
      id % columns < margin ||
      id % columns >= columns - margin ||
      id % area < columns * margin ||
      id % area >= area - columns * margin
    )
      fixed[id] = -1
  }
  // Retain the first matching channel when aliases refer to one net.
  const owners = new Map<ConnectionName | PcbPortId, number>()
  for (const [index, connection] of connections.entries()) {
    for (const id of getConnectionCopperOwners({ input, connection })) {
      if (!owners.has(id)) owners.set(id, index + 1)
    }
  }
  for (const item of fixedCopper(input)) {
    let owner = -1
    for (const id of item.owners) {
      const channel = owners.get(id)
      if (channel && (owner < 0 || channel < owner)) owner = channel
    }
    const offset = layers.indexOf(item.layer) * area
    const r = item.radius + diameter / 2 + gap
    const left = Math.max(
      0,
      Math.floor(
        ((item.rect?.minX ?? Math.min(item.a.x, item.b.x)) - r - x) / step,
      ),
    )
    const right = Math.min(
      columns - 1,
      Math.ceil(
        ((item.rect?.maxX ?? Math.max(item.a.x, item.b.x)) + r - x) / step,
      ),
    )
    const low = Math.max(
      0,
      Math.floor(
        ((item.rect?.minY ?? Math.min(item.a.y, item.b.y)) - r - y) / step,
      ),
    )
    const high = Math.min(
      rows - 1,
      Math.ceil(
        ((item.rect?.maxY ?? Math.max(item.a.y, item.b.y)) + r - y) / step,
      ),
    )
    // Cover the middle of a diagonal edge between adjacent samples.
    const wireRadius =
      Math.hypot(width / 2 + gap + item.radius, step / Math.SQRT2) - item.radius
    for (let row = low; row <= high; row++) {
      for (let col = left; col <= right; col++) {
        const id = row * columns + col
        const p = grid.point(id)
        if (copperTooClose(p, p, item, diameter / 2 + gap - 1e-8))
          fixed[id + drills] = -1
        if (offset < 0 || !copperTooClose(p, p, item, wireRadius - 1e-8))
          continue
        const prev = fixed[id + offset]
        fixed[id + offset] = prev && prev !== owner ? -1 : owner
      }
    }
  }
  for (const [index, c] of connections.entries()) {
    for (const pad of c.pointsToConnect) {
      if (pad.x < x || pad.y < y || pad.x > x + spanX || pad.y > y + spanY)
        return null
      const tag = fixed[grid.cell(pad) + layers.indexOf(pad.layer) * area]
      if (tag !== 0 && tag !== index + 1) return null
    }
  }
  return grid
}

export function getCopperLayerNames(layerCount: number): string[] {
  return Array.from({ length: layerCount }, (_, index) => {
    if (index === 0) return "top"
    if (index === layerCount - 1) return "bottom"
    return "inner" + index
  })
}
/** Retain the requested resolution while the whole raster fits the memory
 * budget. A long narrow envelope may need more rows than a square raster. */
export function surfaceBridgeGridStep(
  rangeX: number,
  rangeY: number,
  requested: number,
  maxCells = 1_000_000,
): number {
  if (
    !Number.isFinite(requested) ||
    requested <= 0 ||
    !Number.isFinite(rangeX) ||
    !Number.isFinite(rangeY) ||
    rangeX <= 0 ||
    rangeY <= 0 ||
    maxCells < 4
  )
    return NaN
  const cells = (step: number) =>
    (Math.floor(rangeX / step) + 1) * (Math.floor(rangeY / step) + 1)
  if (cells(requested) <= maxCells) return requested
  const sum = rangeX + rangeY,
    quadratic =
      (sum + Math.sqrt(sum * sum + 4 * (maxCells - 1) * rangeX * rangeY)) /
      (2 * (maxCells - 1)),
    coarse = Math.max(requested, quadratic)
  return cells(coarse) <= maxCells ? coarse : coarse * (1 + 1e-12)
}
