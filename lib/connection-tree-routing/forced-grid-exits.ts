import type { Trace } from "./types"
import { BoardGrid, type Cell, type NetId } from "./board-grid"
import { surfacePath } from "./branch-traces"
import type { BoardTrees, Tree } from "./connection-trees"

// Stop at the second available drill. A large open search region
// does not establish that a particular drill must be reserved.
function soleExitPath({
  grid,
  start,
  id,
  budget,
}: {
  grid: BoardGrid
  start: Cell
  id: NetId
  budget: { remaining: number }
}): Cell[] | undefined {
  const w = grid.width
  const steps = [1, -1, w, -w, w + 1, w - 1, 1 - w, -w - 1]
  const parents = new Map<Cell, Cell>([[start, -1]])
  let site: Cell | undefined
  for (const cell of parents.keys()) {
    if (!grid.blocked[grid.vias + cell]) {
      if (site !== undefined) return
      site = cell
    }
    if (--budget.remaining < 0) return
    for (const step of steps) {
      const next = cell + step
      const owner = grid.blocked[next]
      if (parents.has(next) || (owner !== 0 && owner !== id)) continue
      parents.set(next, cell)
    }
  }
  if (site === undefined) return []
  const path: Cell[] = []
  for (let cell = site; cell >= 0; cell = parents.get(cell)!) path.push(cell)
  return path
}

function arrayBalls(grid: BoardGrid): Set<Cell> {
  return new Set(
    grid.input.obstacles
      .filter(
        (p) =>
          p.shape === "circle" &&
          p.layers.length === 1 &&
          p.layers[0] === "top",
      )
      .map((p) => grid.cell(p.center)),
  )
}

// Bound the total flood work by one traversal of the board. A cut-off
// flood says nothing about reachability, so it cannot force a via.
function* confinedBalls(
  grid: BoardGrid,
  board: BoardTrees,
): Generator<{ tree: Tree; start: Cell; path: Cell[] }> {
  const balls = arrayBalls(grid)
  const budget = { remaining: grid.area }
  for (const tree of board.trees) {
    if (tree.terminals.size < 2) continue
    for (const start of tree.terminals.keys()) {
      if (budget.remaining <= 0) return
      if (tree.fixed.has(start) || !balls.has(start)) continue
      const path = soleExitPath({ grid, start, id: tree.id, budget })
      if (path) yield { tree, start, path }
    }
  }
}

export function blockedPackages(
  grid: BoardGrid,
  board: BoardTrees,
): Set<string> {
  const blocked = new Set<Cell>()
  for (const { start, path } of confinedBalls(grid, board)) {
    if (!path.length) blocked.add(start)
  }
  const packages = new Set<string>()
  for (const pad of grid.input.obstacles) {
    if (
      pad.componentId &&
      pad.shape === "circle" &&
      blocked.has(grid.cell(pad.center))
    )
      packages.add(pad.componentId)
  }
  return packages
}

export function needsFinerEscapes(grid: BoardGrid, board: BoardTrees): boolean {
  if (!BoardGrid.canSubdivide(grid.input)) return false
  for (const { path } of confinedBalls(grid, board)) {
    if (!path.length) return true
  }
  return false
}

// Claim forced exits before spanning the rest of the net. A neighbor
// with several possible drills must not consume the only one here.
export function reserveForcedExits(grid: BoardGrid, board: BoardTrees): void {
  const exits = [...confinedBalls(grid, board)]
  for (const { tree, start, path } of exits) {
    const c = tree.terminals.get(start)
    if (!c || !path.length) continue
    const bottom = path[0]! + grid.area
    const trace: Trace = {
      type: "pcb_trace",
      pcb_trace_id: "grid_" + path[0],
      connection_name: c.name,
      source_trace_id: c.source_trace_id,
      route: [
        ...surfacePath(grid, path).map((p) => ({
          ...grid.wire(start),
          ...p,
        })),
        grid.via(bottom),
        grid.wire(bottom),
      ],
    }
    tree.terminals.delete(start)
    tree.terminals.set(bottom, c)
    grid.reserveTrace(trace, tree.id)
    board.fixed.push(trace)
  }
}
