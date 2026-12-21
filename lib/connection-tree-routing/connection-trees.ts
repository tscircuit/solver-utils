import type { Connection, ConnectionName, PcbPortId, Trace } from "./types"
import type { BoardGrid, Cell, NetId } from "./board-grid"

export interface Branch {
  /** Reserve an exit to any free drill site, without committing a new trace. */
  escape?: boolean
  siblingKeepout?: Cell[]
  start: Cell
  target: Cell
  attached: Cell[]
}
export interface BranchRoute {
  path: Cell[]
  samples: Cell[]
  ownOccupancy?: Int32Array
  retry?: boolean
}
export interface Tree {
  separateEnds?: boolean
  id: NetId
  terminals: Map<Cell, Connection>
  fixed: Map<Cell, Cell[]>
  viaTaps?: Map<Cell, Cell[]>
  seed: Cell[]
  branches: Branch[]
  routes: BranchRoute[]
  retry: boolean
}
export interface BoardTrees {
  trees: Tree[]
  treeByName: Map<ConnectionName, Tree>
  padOwners: NetId[]
  fixed: Trace[]
}

// A pad's connectedTo lists all electrically equivalent ports. A branch
// may attach to an existing tree even when its trace has another name.
export function collectTrees(
  grid: BoardGrid,
  fixed: Trace[],
): BoardTrees | undefined {
  const trees: Tree[] = []
  const padOwners: NetId[] = []
  const treeByName = new Map<ConnectionName, Tree>()
  const byPort = new Map<PcbPortId, Tree>()
  const ports = new Map<PcbPortId, Cell>()
  for (const c of grid.input.connections) {
    for (const p of c.pointsToConnect) {
      if (!p.pcb_port_id) return
      // A net can list all of its pads as aliases. A specific terminal
      // must still occupy the same cell in both the fixed and open paths.
      const cell = grid.cell(p)
      const previous = ports.get(p.pcb_port_id)
      if (previous !== undefined && previous !== cell) return
      ports.set(p.pcb_port_id, cell)
    }
  }
  for (const pad of grid.input.obstacles) {
    const ids = pad.connectedTo.filter((id) => ports.has(id))
    if (!ids.length) {
      padOwners.push(-1)
      continue
    }
    let tree = byPort.get(ids[0]!)
    if (!tree) {
      tree = {
        id: trees.length + 1,
        terminals: new Map(),
        fixed: new Map(),
        seed: [],
        branches: [],
        routes: [],
        retry: true,
      }
      trees.push(tree)
    }
    for (const id of ids) {
      if (byPort.has(id) && byPort.get(id) !== tree) return
      byPort.set(id, tree)
    }
    padOwners.push(tree.id)
  }
  const routed = new Map<ConnectionName, Trace>()
  for (const trace of fixed) {
    if (!trace.connection_name) return
    routed.set(trace.connection_name, trace)
  }
  for (const c of grid.input.connections) {
    const tree = byPort.get(c.pointsToConnect[0]?.pcb_port_id!)
    if (!tree) return
    treeByName.set(c.name, tree)
    const cells: Cell[] = []
    for (const p of c.pointsToConnect) {
      if (byPort.get(p.pcb_port_id!) !== tree) return
      const cell = grid.cell(p)
      cells.push(cell)
      tree.terminals.set(cell, c)
    }
    const trace = routed.get(c.name)
    if (!trace) continue
    const [a, b] = cells
    if (a === undefined || b === undefined) return
    tree.fixed.set(a, [...(tree.fixed.get(a) ?? []), b])
    tree.fixed.set(b, [...(tree.fixed.get(b) ?? []), a])
    // On the fine escape grid a branch can join either side of a
    // through drill instead of having to squeeze back to a ball.
    if (grid.step >= grid.input.minTraceWidth) continue
    tree.viaTaps ??= new Map<Cell, Cell[]>()
    const taps = tree.viaTaps.get(a) ?? []
    for (const p of trace.route) {
      if (p.route_type !== "via") continue
      const site = grid.cell(p)
      taps.push(site, site + grid.area)
    }
    tree.viaTaps.set(a, taps)
  }
  return { trees, padOwners, treeByName, fixed }
}

function connectedCells(
  start: Cell,
  {
    remaining,
    fixed,
    viaTaps,
  }: { remaining: Set<Cell> } & Pick<Tree, "fixed" | "viaTaps">,
): Cell[] {
  const cells: Cell[] = []
  const stack = [start]
  while (stack.length) {
    const cell = stack.pop()!
    if (!remaining.delete(cell)) continue
    cells.push(cell)
    const neighbors = fixed.get(cell)
    if (neighbors) stack.push(...neighbors.toReversed())
  }
  // Taps join the tree only when their fixed branch does. They are
  // available attachment points, never additional routing requests.
  if (viaTaps) {
    const taps = cells.flatMap((cell) => viaTaps.get(cell) ?? [])
    cells.push(...taps)
  }
  return cells
}

// If several fixed branches belong to one net, start with its first
// declared fixed pad. Bus placement order can change with congestion and
// should not decide which disconnected part of the net grows first.
function firstTerminal(tree: Tree, grid: BoardGrid): Cell {
  const [first, connection] = tree.terminals.entries().next().value!
  if (!tree.fixed.has(first) || tree.fixed.size <= 2) return first
  for (const pad of connection.pointsToConnect) {
    const cell = grid.cell(pad)
    if (tree.fixed.has(cell)) return cell
  }
  return first
}

// Prim order gives the search a nearby target. It may stop at any point
// on the live tree. Crossing a completed bus also connects its other end.
export function spanTree(tree: Tree, grid: BoardGrid): void {
  const remaining = new Set(tree.terminals.keys())
  const state = { remaining, fixed: tree.fixed, viaTaps: tree.viaTaps }
  tree.seed = connectedCells(firstTerminal(tree, grid), state)
  let added = tree.seed
  const nearest = new Map<Cell, { distance: number; target: Cell }>()
  while (remaining.size) {
    let best = Infinity
    let start = 0
    let target = 0
    for (const cell of remaining) {
      for (const next of added) {
        const distance =
          (grid.x(cell) - grid.x(next)) ** 2 +
          (grid.y(cell) - grid.y(next)) ** 2
        if (distance < (nearest.get(cell)?.distance ?? Infinity))
          nearest.set(cell, { distance, target: next })
      }
      const hit = nearest.get(cell)!
      if (hit.distance >= best) continue
      best = hit.distance
      start = cell
      target = hit.target
    }
    added = connectedCells(start, state)
    tree.branches.push({ start, target, attached: added })
  }
}
