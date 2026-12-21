import type {
  Connection,
  ConnectionName,
  PcbPortId,
  ConnectionTreeBoard,
  Trace,
} from "./types"
import { BoardGrid, MAX_GRID_CELLS } from "./board-grid"
import { branchTraces } from "./branch-traces"
import { type BoardTrees, collectTrees, spanTree } from "./connection-trees"
import { reservePackageExits } from "./reserve-package-exits"
import {
  blockedPackages,
  needsFinerEscapes,
  reserveForcedExits,
} from "./forced-grid-exits"
import { escapeInnerPads } from "./grid-escapes"
import {
  negotiateBranches,
  reserveFixed,
  shortenBranches,
} from "./negotiate-branches"
import { shortenBranchBends } from "./shorten-branch-bends"

import { joinedSignalGeometryIsValid } from "./joined-signal-geometry"
import { getConnectionCopperOwners } from "./get-connection-copper-owners"

export interface RouteConnectionTreesOptions {
  input: ConnectionTreeBoard
  fixedTraces: Trace[]
  /** Verify physical connectivity and manufacturing clearance before accepting candidate copper. */
  validateRoutes: (traces: Trace[]) => boolean
  /** Disable package access planning when routing branches with newly planned lanes. */
  preservePackageAccess?: boolean
  getTraceWidth?: (connection: Connection) => number
  getCopperOwners?: (connection: Connection) => Set<ConnectionName | PcbPortId>
}

export function supportsConnectionTreeRouting(
  input: ConnectionTreeBoard,
  {
    searchBounds = input.bounds,
    getTraceWidth = (connection) =>
      connection.nominalTraceWidth ?? connection.width ?? input.minTraceWidth,
  }: {
    searchBounds?: ConnectionTreeBoard["bounds"]
    getTraceWidth?: RouteConnectionTreesOptions["getTraceWidth"]
  } = {},
): boolean {
  const {
    bounds,
    outline,
    minTraceWidth: step,
    defaultObstacleMargin: margin,
  } = input
  if (input.layerCount !== 2) return false
  if (
    !margin ||
    !input.minViaPadDiameter ||
    !(step > 0) ||
    margin < step / 2 ||
    input.minViaPadDiameter + margin > 32 * step
  )
    return false
  if (
    input.connections.some(
      (connection) =>
        !connection.pointsToConnect.length ||
        getTraceWidth(connection) !== step,
    )
  )
    return false
  if (
    [input.minTraceToPadEdgeClearance, input.minViaEdgeToPadEdgeClearance].some(
      (gap) => gap !== undefined && gap > margin,
    )
  )
    return false
  if (
    input.obstacles.some(
      (p) =>
        (p.type !== "rect" && p.type !== "oval") ||
        ((p.type === "oval" || p.shape === "circle") && p.width !== p.height) ||
        (p.shape !== undefined && p.shape !== "circle") ||
        (p.ccwRotationDegrees ?? 0) % 90 !== 0,
    )
  )
    return false
  const { minX, maxX, minY, maxY } = bounds
  if (
    input.connections.some((c) =>
      c.pointsToConnect.some(
        (p) =>
          p.layer !== "top" ||
          p.x < minX ||
          p.x > maxX ||
          p.y < minY ||
          p.y > maxY,
      ),
    )
  )
    return false
  if (
    outline &&
    (outline.length !== 4 ||
      outline.some(
        (p) => (p.x !== minX && p.x !== maxX) || (p.y !== minY && p.y !== maxY),
      ))
  )
    return false
  // Bound the dense search workspace before allocating the three planes.
  const cells =
    (Math.ceil((searchBounds.maxX - searchBounds.minX) / step) + 1) *
    (Math.ceil((searchBounds.maxY - searchBounds.minY) / step) + 1)
  return cells > 0 && cells <= MAX_GRID_CELLS
}

/** Route the open branches of each net. A supplied pad-to-pad trace is an
 * existing edge of the tree, including when a different branch owns the net. */
export function routeConnectionTrees({
  input,
  fixedTraces,
  getTraceWidth,
  ...options
}: RouteConnectionTreesOptions): Generator<void, Trace[] | null> | undefined {
  if (!supportsConnectionTreeRouting(input, { getTraceWidth })) return
  const remaining = new Set(
    input.connections
      .filter((c) => c.pointsToConnect.length === 2)
      .map((c) => c.name),
  )
  for (const trace of fixedTraces) {
    if (!trace.connection_name || !remaining.delete(trace.connection_name))
      return
  }
  const grid = new BoardGrid(input)
  const board = collectTrees(grid, fixedTraces.slice())
  if (!board) return
  return routeBranches({ grid, board, ...options })
}

function* routeBranches({
  grid,
  board,
  validateRoutes,
  getCopperOwners = (connection) =>
    getConnectionCopperOwners({ input: grid.input, connection }),
  preservePackageAccess = true,
}: Pick<
  RouteConnectionTreesOptions,
  "validateRoutes" | "getCopperOwners" | "preservePackageAccess"
> & {
  grid: BoardGrid
  board: BoardTrees
}): Generator<void, Trace[] | null> {
  const { input } = grid
  grid.reset(board.padOwners, false)
  reserveFixed(grid, board)
  if (preservePackageAccess && needsFinerEscapes(grid, board)) {
    grid = new BoardGrid(input, { subdivide: true })
    const finer = collectTrees(grid, board.fixed)
    if (!finer) return null
    board = finer
    grid.exactWireGap = true
    grid.relaxedPads = true
    grid.reset(board.padOwners, true)
    reserveFixed(grid, board)
    reserveForcedExits(grid, board)
  }
  if (preservePackageAccess && !BoardGrid.canSubdivide(input)) {
    for (const componentId of blockedPackages(grid, board)) {
      if (yield* reservePackageExits({ grid, board, componentId }))
        grid.exactWireGap = true
    }
  }
  const hasEscapes = !grid.exactWireGap && escapeInnerPads(grid, board)
  board.trees = board.trees.filter((tree) => tree.terminals.size > 1)
  for (const tree of board.trees) spanTree(tree, grid)
  board.trees.sort((a, b) => b.branches.length - a.branches.length)
  const search = yield* negotiateBranches({
    grid,
    board,
    hasEscapes,
    closedSet: preservePackageAccess,
  })
  if (!search) return null
  const routed = branchTraces(grid, board)
  yield* shortenBranches(search, board)
  const shorter = branchTraces(grid, board)
  if (shorter && grid.exactWireGap)
    shortenBranchBends({
      input,
      traces: shorter,
      fixedCount: board.fixed.length,
      treeByName: board.treeByName,
      getCopperOwners,
    })
  if (shorter && acceptsRoutes({ input, traces: shorter }, validateRoutes))
    return shorter
  if (routed && acceptsRoutes({ input, traces: routed }, validateRoutes))
    return routed
  return null
}

function acceptsRoutes(
  { input, traces }: { input: ConnectionTreeBoard; traces: Trace[] },
  validateRoutes: RouteConnectionTreesOptions["validateRoutes"],
): boolean {
  return (
    traces.every((trace) => joinedSignalGeometryIsValid({ input, trace })) &&
    validateRoutes(traces)
  )
}
