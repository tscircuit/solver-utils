import type { Connection, Point, Trace } from "./types"
import type { BoardGrid, Cell } from "./board-grid"
import type { BoardTrees, Tree } from "./connection-trees"

interface Escape {
  tree: Tree
  connection: Connection
  start: Cell
  rank: number
  sites: Cell[]
}

// Prefer the air side of each ball. Reassign a neighbor only if every
// alternative drill is already occupied.
function assign(
  escape: Escape,
  { assigned, seen }: { assigned: Map<Cell, Escape>; seen: Set<Cell> },
): boolean {
  for (const site of escape.sites) {
    if (seen.has(site) || assigned.has(site)) continue
    assigned.set(site, escape)
    return true
  }
  for (const site of escape.sites) {
    if (seen.has(site)) continue
    seen.add(site)
    const neighbor = assigned.get(site)
    if (neighbor && !assign(neighbor, { assigned, seen })) continue
    assigned.set(site, escape)
    return true
  }
  return false
}

function openSites(
  grid: BoardGrid,
  {
    center,
    midpoint,
    halfPitch,
  }: { center: Point; midpoint: Point; halfPitch: number },
): Cell[] {
  const options: { cell: Cell; score: number }[] = []
  const offsets = [-halfPitch, halfPitch]
  const sx = Math.sign(center.x - midpoint.x)
  const sy = Math.sign(center.y - midpoint.y)
  for (const dx of offsets) {
    for (const dy of offsets) {
      const cell = grid.cell({ x: center.x + dx, y: center.y + dy })
      if (!grid.blocked[cell + grid.vias])
        options.push({ cell, score: sx * dx + sy * dy })
    }
  }
  return options.sort((a, b) => b.score - a.score).map((option) => option.cell)
}

function gridAxis(coords: number[]): number[] {
  return [...new Set(coords)].sort((a, b) => a - b)
}

// On a complete top-side square array, leave the two outer rings for
// surface exits and allocate through vias for trapped inner terminals.
export function escapeInnerPads(grid: BoardGrid, board: BoardTrees): boolean {
  const pads = grid.input.obstacles.filter(
    (p) =>
      p.layers.length === 1 &&
      p.layers[0] === "top" &&
      p.width === p.height &&
      p.width <= grid.diameter + 2 * grid.clearance,
  )
  const xs = gridAxis(pads.map((p) => p.center.x))
  const ys = gridAxis(pads.map((p) => p.center.y))
  if (
    Math.min(xs.length, ys.length) < 5 ||
    pads.length !== xs.length * ys.length
  )
    return false
  const pitch = xs[1]! - xs[0]!
  for (const axis of [xs, ys]) {
    if (axis.some((v, i) => Math.abs(v - axis[0]! - pitch * i) > 1e-6))
      return false
  }
  const midpoint = {
    x: (xs[0]! + xs.at(-1)!) / 2,
    y: (ys[0]! + ys.at(-1)!) / 2,
  }
  const escapes: Escape[] = []
  const byId = new Map(board.trees.map((tree) => [tree.id, tree]))
  for (const pad of pads) {
    const { center } = pad
    const col = xs.indexOf(center.x)
    const row = ys.indexOf(center.y)
    const rank = Math.min(col, row, xs.length - 1 - col, ys.length - 1 - row)
    if (rank < 2) continue
    const tree = byId.get(board.padOwners[grid.input.obstacles.indexOf(pad)]!)
    const start = grid.cell(center)
    if (!tree || tree.terminals.size < 2 || tree.fixed.has(start)) continue
    const connection = tree.terminals.get(start)
    if (!connection) continue
    const sites = openSites(grid, { center, midpoint, halfPitch: pitch / 2 })
    escapes.push({ tree, connection, start, rank, sites })
  }
  escapes.sort((a, b) => b.rank - a.rank || a.sites.length - b.sites.length)
  const assigned = new Map<Cell, Escape>()
  for (const escape of escapes) assign(escape, { assigned, seen: new Set() })
  for (const [site, { start, connection, tree }] of assigned) {
    const bottom = site + grid.area
    const trace: Trace = {
      type: "pcb_trace",
      pcb_trace_id: "grid_" + site,
      connection_name: connection.name,
      source_trace_id: connection.source_trace_id,
      route: [
        grid.wire(start),
        grid.wire(site),
        grid.via(bottom),
        grid.wire(bottom),
      ],
    }
    tree.terminals.delete(start)
    tree.terminals.set(bottom, connection)
    grid.reserveTrace(trace, tree.id)
    board.fixed.push(trace)
  }
  return assigned.size > 0
}
