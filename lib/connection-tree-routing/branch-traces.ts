import type { Point, Trace, Wire } from "./types"
import type { BoardGrid, Cell } from "./board-grid"
import type { BoardTrees, BranchRoute } from "./connection-trees"

function trimToward(b: Wire, { a, trim }: { a: Wire; trim: number }): Wire {
  return {
    ...b,
    x: b.x + Math.sign(a.x - b.x) * trim,
    y: b.y + Math.sign(a.y - b.y) * trim,
  }
}

// Replace a right angle with two 45° bends before checking the actual
// copper. Only new branch segments are adjusted, never bus or via positions.
function chamfer(
  route: Trace["route"],
  {
    grid,
    junctions,
  }: { grid: BoardGrid; junctions: Map<Cell, [Point, Point]> },
): void {
  for (let i = 1; i < route.length - 1; i++) {
    const a = route[i - 1]!,
      b = route[i]!,
      c = route[i + 1]!
    if (
      a.route_type !== "wire" ||
      b.route_type !== "wire" ||
      c.route_type !== "wire"
    )
      continue
    const dot = (a.x - b.x) * (c.x - b.x) + (a.y - b.y) * (c.y - b.y)
    if (Math.abs(dot) > 1e-7) continue
    const trim =
      Math.min(
        b.width,
        Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)),
        Math.max(Math.abs(c.x - b.x), Math.abs(c.y - b.y)),
      ) / 2
    const first = trimToward(b, { a, trim })
    const second = trimToward(b, { a: c, trim })
    route.splice(i, 1, first, second)
    // A later branch can land on this bend. Keep its centerline on the
    // new copper even when the old corner is within one trace width.
    junctions.set(grid.cell(b), [first, second])
    i++
  }
}

// A branch continuing either leg meets its trimmed end. Moving that
// tap to the midpoint would change the heading of the new branch.
function tapOnChamfer({
  start,
  next,
  cut,
}: {
  start: Point
  next: Point
  cut: [Point, Point]
}): Point {
  const dx = next.x - start.x
  const dy = next.y - start.y
  for (const p of cut) {
    const cross = dx * (p.y - start.y) - dy * (p.x - start.x)
    if (Math.abs(cross) < 1e-8) return p
  }
  const [a, b] = cut
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
}

function branchRoute(grid: BoardGrid, path: Cell[]): Trace["route"] {
  const route: Trace["route"] = []
  for (const [index, p] of path.entries()) {
    const delta = p - path[index - 1]!
    if (delta === path[index + 1]! - p) continue
    if (Math.abs(delta) === grid.area) route.push(grid.via(p))
    route.push(grid.wire(p))
  }
  return route
}

// A branch with a single cell reached a terminal already on the tree.
// Keep that terminal as an endpoint when removing collinear grid points.
function* pathsBetweenTerminals(routes: BranchRoute[]): Generator<Cell[]> {
  const reached = new Set<Cell>()
  for (const { path } of routes) {
    if (path.length === 1) reached.add(path[0]!)
  }
  for (const { path } of routes) {
    if (path.length < 2) continue
    let start = 0
    for (let i = 1; reached.size && i < path.length - 1; i++) {
      if (!reached.delete(path[i]!)) continue
      yield path.slice(start, i + 1)
      start = i
    }
    yield start ? path.slice(start) : path
  }
}

export function branchTraces(
  grid: BoardGrid,
  board: BoardTrees,
): Trace[] | null {
  const result = [...board.fixed]
  for (const tree of board.trees) {
    const junctions = new Map<Cell, [Point, Point]>()
    for (const path of pathsBetweenTerminals(tree.routes)) {
      const connection = tree.terminals.get(path.at(-1)!)!
      const route = branchRoute(grid, path)
      const tap = junctions.get(path[0]!)
      if (tap) {
        if (route[1]!.route_type === "via") return null
        const { x, y } = tapOnChamfer({
          start: route[0]!,
          next: route[1]!,
          cut: tap,
        })
        Object.assign(route[0]!, { x, y })
      }
      chamfer(route, { grid, junctions })
      result.push({
        type: "pcb_trace",
        pcb_trace_id: "branch_" + result.length,
        connection_name: connection.name,
        source_trace_id: connection.source_trace_id,
        route,
      })
    }
  }
  return result
}

export function surfacePath(grid: BoardGrid, path: Cell[]): Point[] {
  const route = branchRoute(grid, path)
  chamfer(route, { grid, junctions: new Map() })
  return route.reverse()
}
