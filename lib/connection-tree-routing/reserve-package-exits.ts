import { ballLattice } from "./ball-lattice"
import { surfaceTree } from "./surface-tree"
import type { Point, ConnectionTreeBoard, Trace } from "./types"
import { BoardGrid, type Cell } from "./board-grid"
import { BranchSearch } from "./branch-search"
import { surfacePath } from "./branch-traces"
import type { BoardTrees } from "./connection-trees"
import {
  ARRAY_ACCESS_PASSES,
  negotiateArrayAccess,
  reserveFixed,
} from "./negotiate-branches"

// Subdividing a large board would exceed the search budget. Resolve just
// the array's exits at half pitch and resume on the normal board grid.
export function* reservePackageExits({
  grid,
  board,
  componentId,
}: {
  grid: BoardGrid
  board: BoardTrees
  componentId: string
}): Generator<void, boolean> {
  const balls = new Map<Cell, Point>()
  for (const pad of grid.input.obstacles) {
    if (pad.componentId !== componentId || pad.shape !== "circle") continue
    balls.set(grid.cell(pad.center), pad.center)
  }
  const local = packageGrid(grid.input, [...balls.values()])
  if (!local) return false
  local.reset(board.padOwners, true)
  reserveFixed(local, board)

  const targets = []
  for (const tree of board.trees) {
    if (tree.terminals.size < 2) continue
    for (const [start, connection] of tree.terminals) {
      const pad = balls.get(start)
      if (!pad || tree.fixed.has(start)) continue
      const exit = surfaceTree({ start: local.cell(pad), id: tree.id })
      targets.push({ tree, connection, start, exit })
    }
  }
  if (!targets.length) return false
  const search = new BranchSearch(local, { bidirectional: true })
  search.remainingExpansions = ARRAY_ACCESS_PASSES * local.area
  const trees = targets.map((t) => t.exit)
  if (!(yield* negotiateArrayAccess({ search, trees, certify: true })))
    return false

  for (const { tree, start, connection, exit } of targets) {
    const { path } = exit.routes[0]!
    const via = local.via(path[0]!)
    const bottom = grid.cell(via) + grid.area
    const wire = local.wire(path[0]!)
    const target = grid.wire(bottom)
    const trace: Trace = {
      type: "pcb_trace",
      pcb_trace_id: "grid_" + start,
      connection_name: connection.name,
      source_trace_id: connection.source_trace_id,
      route: [
        ...surfacePath(local, path.slice(1)).map((p) => ({
          ...grid.wire(start),
          ...p,
        })),
        via,
        wire,
      ],
    }
    // A half-step correction stays on the drill's annulus. Do not move
    // the actual drill or snap the top wire away from the checked site.
    if (wire.x !== target.x || wire.y !== target.y) trace.route.push(target)
    tree.terminals.delete(start)
    tree.terminals.set(bottom, connection)
    board.fixed.push(trace)
  }
  return true
}

export function packageGrid(
  board: ConnectionTreeBoard,
  points: Point[],
): BoardGrid | undefined {
  const lattice = ballLattice(points)
  if (!lattice) return
  const { bounds } = board
  const xs = points.map((p) => p.x)
  const ys = points.map((p) => p.y)
  const margin = 3 * lattice.pitch
  const input = {
    ...board,
    bounds: {
      minX: Math.max(bounds.minX, Math.floor(Math.min(...xs) - margin)),
      maxX: Math.min(bounds.maxX, Math.ceil(Math.max(...xs) + margin)),
      minY: Math.max(bounds.minY, Math.floor(Math.min(...ys) - margin)),
      maxY: Math.min(bounds.maxY, Math.ceil(Math.max(...ys) + margin)),
    },
  }
  if (!BoardGrid.canSubdivide(input)) return
  const local = new BoardGrid(input, { subdivide: true })
  local.exactWireGap = true
  local.checkTangents = true
  return local
}
