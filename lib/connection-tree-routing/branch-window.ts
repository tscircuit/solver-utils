import type { BoardGrid, Cell } from "./board-grid"
import type { BranchRoute } from "./connection-trees"

export interface BranchWindow {
  first: number
  last: number
}

// Anchor a repair on clear wire on either side of the conflict, never
// between the two ends of one drill. Widen the window on later retries.
export function conflictWindow({
  grid,
  path,
  occupancy,
  margin,
}: {
  grid: BoardGrid
  path: Cell[]
  occupancy: Int32Array
  margin: number
}): BranchWindow | undefined {
  const { area, vias } = grid
  let first = -1,
    last = -1
  for (let i = 0; i < path.length; i++) {
    const cell = path[i]!
    const via = Math.abs(cell - path[i - 1]!) === area
    if (!occupancy[cell] && !(via && occupancy[(cell % area) + vias])) continue
    if (first < 0) first = i
    last = i
  }
  if (first < 0) return
  first = Math.max(0, first - margin)
  last = Math.min(path.length - 1, last + margin)
  if (first === 0 && last === path.length - 1) return
  while (first > 0 && Math.abs(path[first - 1]! - path[first]!) === area)
    first--
  while (
    last < path.length - 1 &&
    Math.abs(path[last + 1]! - path[last]!) === area
  )
    last++
  return { first, last }
}

// Rejoining a preserved stub can form a loop. Remove it before counting
// layer changes so the wire path and drill reservations always agree.
export function spliceBranch({
  path,
  window,
  repair,
  grid,
  drillOffsets,
}: {
  path: Cell[]
  window: BranchWindow
  repair: BranchRoute
  grid: BoardGrid
  drillOffsets: number[]
}): BranchRoute | undefined {
  const { first, last } = window
  const prefix = repair.path[0] === path[first] ? path.slice(0, first) : []
  const positions = new Map<Cell, number>()
  const points: Cell[] = []
  for (const cell of [...prefix, ...repair.path, ...path.slice(last + 1)]) {
    const index = positions.get(cell)
    if (index === undefined) {
      positions.set(cell, points.length)
      points.push(cell)
      continue
    }
    while (points.length > index + 1) positions.delete(points.pop()!)
  }
  const samples = points.slice()
  const holes: Cell[] = []
  for (let i = 1; i < points.length; i++) {
    if (Math.abs(points[i]! - points[i - 1]!) !== grid.area) continue
    const site = points[i]! % grid.area
    if (holes.some((h) => drillOffsets.includes(site - h))) return
    holes.push(site)
    samples.push(grid.vias + site)
  }
  return { path: points, samples }
}
