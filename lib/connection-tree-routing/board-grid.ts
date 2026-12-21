import { pointSegmentDistanceToPoints } from "./geometry"
import type { Point, ConnectionTreeBoard, Trace, Via, Wire } from "./types"
import { clearanceToRect } from "./vector-scene"

// Keep the dense search planes within 160 MiB. Per board cell we use
// 12 bytes for blocked cells, 36 for congestion, 16 for tree stamps,
// 34 for both wire layers, 24 for shared queue links and 12 for refresh.
// Round the 134-byte total up to a multiple of eight.
const GRID_BYTES_PER_CELL = 136
export const MAX_GRID_CELLS = Math.floor(
  (160 * 1024 * 1024) / GRID_BYTES_PER_CELL,
)

export type Cell = number
export type NetId = number

interface Keepout {
  low: Point
  high: Point
  radius: number
  segmentDistance?: (from: Point, to: Point) => number
  top: boolean
  bottom: boolean
  owner: NetId
  distance: (point: Point) => number
}

// Three consecutive planes hold top wire, bottom wire and through-drill
// occupancy. Cells have board coordinates in mm, +X right and +Y up.
export class BoardGrid {
  readonly step: number
  readonly width: number
  readonly height: number
  readonly area: number
  readonly vias: number
  readonly diameter: number
  readonly clearance: number
  // Relaxed planning may use the full pad gap. Certification restores
  // conservative pad and barrel clearance and checks actual segments.
  relaxedPads = false
  exactWireGap = false
  checkTangents = false
  readonly blocked: Int32Array

  constructor(
    readonly input: ConnectionTreeBoard,
    { subdivide = false } = {},
  ) {
    const { minX, minY, maxX, maxY } = input.bounds
    this.step = input.minTraceWidth / (subdivide ? 2 : 1)
    this.diameter = input.minViaPadDiameter!
    this.clearance = input.defaultObstacleMargin!
    this.width = Math.round((maxX - minX) / this.step) + 1
    this.height = Math.round((maxY - minY) / this.step) + 1
    this.area = this.width * this.height
    this.vias = 2 * this.area
    this.blocked = new Int32Array(3 * this.area)
  }

  // Keep the same board memory ceiling on the finer lattice. Subdivision
  // changes where a track can be placed, never its width or clearance.
  static canSubdivide(input: ConnectionTreeBoard): boolean {
    const { minX, minY, maxX, maxY } = input.bounds
    const step = input.minTraceWidth / 2
    return (
      (1 + Math.ceil((maxX - minX) / step)) *
        (1 + Math.ceil((maxY - minY) / step)) <=
      MAX_GRID_CELLS
    )
  }

  x(cell: Cell): number {
    return cell % this.width
  }
  y(cell: Cell): number {
    return Math.floor((cell % this.area) / this.width)
  }
  cell(point: Point & { layer?: string }): Cell {
    const { minX, minY } = this.input.bounds
    return (
      Math.round((point.x - minX) / this.step) +
      Math.round((point.y - minY) / this.step) * this.width +
      (point.layer === "bottom" ? this.area : 0)
    )
  }
  point(cell: Cell): Point {
    const { minX, minY } = this.input.bounds
    return {
      x: +(minX + this.x(cell) * this.step).toFixed(6),
      y: +(minY + this.y(cell) * this.step).toFixed(6),
    }
  }
  wire(cell: Cell): Wire {
    return {
      route_type: "wire",
      ...this.point(cell),
      layer: cell < this.area ? "top" : "bottom",
      width: this.input.minTraceWidth,
    }
  }
  via(cell: Cell): Via {
    return {
      route_type: "via",
      ...this.point(cell),
      from_layer: cell < this.area ? "bottom" : "top",
      to_layer: cell < this.area ? "top" : "bottom",
      layers: ["top", "bottom"],
      via_diameter: this.diameter,
      via_hole_diameter: this.input.minViaHoleDiameter,
    }
  }

  offsets(radius: number): number[] {
    const cells: number[] = []
    const reach = Math.ceil(radius / this.step)
    for (let dx = -reach; dx <= reach; dx++) {
      for (let dy = -reach; dy <= reach; dy++) {
        if (Math.hypot(dx, dy) * this.step < radius - 1e-7)
          cells.push(dy * this.width + dx)
      }
    }
    return cells
  }

  private block(cell: Cell, owner: NetId): void {
    if (!this.blocked[cell]) this.blocked[cell] = owner
    else if (this.blocked[cell] !== owner) this.blocked[cell] = -1
  }

  reserveLanding({
    site,
    owner,
    wireOnly,
  }: {
    site: Cell
    owner: NetId
    wireOnly?: boolean
  }): void {
    const gap =
      (wireOnly ? this.step : (this.diameter + this.step) / 2) + this.clearance
    for (const offset of this.offsets(gap)) this.block(site + offset, owner)
  }

  // Legal endpoints can still cut across the clearance at a corner.
  // Only check the band where the half-diagonal estimate is uncertain.
  private canFollowEdge({
    from,
    shape,
    gap,
  }: {
    from: Point
    shape: Keepout
    gap: number
  }): boolean {
    if (!shape.segmentDistance) return false
    const { step } = this
    for (const dx of [-step, 0, step]) {
      for (const dy of [-step, 0, step]) {
        if (!dx && !dy) continue
        const to = { x: from.x + dx, y: from.y + dy }
        // A blocked neighbor can never be traversed.
        if (shape.distance(to) < gap - 1e-7) continue
        if (shape.segmentDistance(from, to) < gap - 1e-7) return false
      }
    }
    return true
  }

  private reserve(shape: Keepout, tight = false): void {
    const { minX, minY } = this.input.bounds
    const { step, clearance, diameter, width } = this
    const { low, high, radius, top, bottom, owner } = shape
    const drillGap = radius + clearance + diameter / 2
    const extra = drillGap + step
    const left = Math.max(0, Math.floor((low.x - extra - minX) / step))
    const right = Math.min(width - 1, Math.ceil((high.x + extra - minX) / step))
    const lower = Math.max(0, Math.floor((low.y - extra - minY) / step))
    const upper = Math.min(
      this.height - 1,
      Math.ceil((high.y + extra - minY) / step),
    )
    // Reserve a half-diagonal for segments between adjacent cells. In a
    // narrow pad gap defer that last check to exact segment validation.
    const gap = radius + clearance + this.input.minTraceWidth / 2
    const wireGap =
      tight || this.relaxedPads ? gap : Math.hypot(gap, step * Math.SQRT1_2)
    for (let y = lower; y <= upper; y++) {
      for (let x = left; x <= right; x++) {
        const point = { x: minX + x * step, y: minY + y * step }
        const distance = shape.distance(point)
        const i = y * width + x
        if (distance < drillGap - 1e-7) this.block(i + this.vias, -1)
        if (distance >= wireGap - 1e-7) continue
        if (
          this.checkTangents &&
          distance >= gap - 1e-7 &&
          this.canFollowEdge({ from: point, shape, gap })
        )
          continue
        if (top) this.block(i, owner)
        if (bottom) this.block(i + this.area, owner)
      }
    }
  }

  reset(padOwners: NetId[], tight: boolean): void {
    const { step, width, height, area, clearance, diameter } = this
    const edgeGap = Math.max(clearance, this.input.minBoardEdgeClearance ?? 0)
    this.blocked.fill(0)
    for (let i = 0; i < area; i++) {
      const edge =
        Math.min(
          this.x(i),
          this.y(i),
          width - 1 - this.x(i),
          height - 1 - this.y(i),
        ) * step
      if (edge < this.input.minTraceWidth / 2 + edgeGap - 1e-7)
        this.blocked[i] = this.blocked[i + area] = -1
      if (edge < diameter / 2 + edgeGap - 1e-7) this.blocked[i + this.vias] = -1
    }
    for (const [index, pad] of this.input.obstacles.entries()) {
      const rotate = Math.abs((pad.ccwRotationDegrees ?? 0) % 180) === 90
      const w = (rotate ? pad.height : pad.width) / 2
      const h = (rotate ? pad.width : pad.height) / 2
      const { x, y } = pad.center
      const extra = pad.isNonPlatedHole
        ? Math.max(0, (this.input.minTraceToHoleEdgeClearance ?? 0) - clearance)
        : 0
      const rect = { minX: x - w, maxX: x + w, minY: y - h, maxY: y + h }
      this.reserve(
        {
          segmentDistance:
            this.step < this.input.minTraceWidth && pad.shape !== "circle"
              ? (a, b) => clearanceToRect([a, b], rect)
              : undefined,
          low: { x: x - w, y: y - h },
          high: { x: x + w, y: y + h },
          radius: extra,
          top: pad.layers.includes("top"),
          bottom: pad.layers.includes("bottom"),
          owner: padOwners[index]!,
          distance: (p) => {
            if (pad.shape === "circle") return Math.hypot(p.x - x, p.y - y) - w
            return Math.hypot(
              Math.max(0, Math.abs(p.x - x) - w),
              Math.max(0, Math.abs(p.y - y) - h),
            )
          },
        },
        tight && w === h && 2 * w < 2 * (diameter + clearance),
      )
    }
  }

  reserveTrace(trace: Trace, owner: NetId): void {
    for (const [index, a] of trace.route.entries()) {
      const via = a.route_type === "via"
      const b = via ? a : trace.route[index + 1]
      if (!b || (!via && b.route_type !== "wire")) continue
      this.reserve(
        {
          low: { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y) },
          high: { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y) },
          segmentDistance: via
            ? (from, to) => pointSegmentDistanceToPoints(a, from, to)
            : undefined,
          radius: via ? (a.via_diameter ?? this.diameter) / 2 : a.width / 2,
          top: via || a.layer === "top",
          bottom: via || a.layer === "bottom",
          owner,
          distance: (p) => pointSegmentDistanceToPoints(p, a, b),
        },
        this.exactWireGap && !via,
      )
    }
  }
}
