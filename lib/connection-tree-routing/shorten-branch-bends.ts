import { joinedSignalGeometryIsValid } from "./joined-signal-geometry"
import type {
  Connection,
  ConnectionName,
  PcbPortId,
  ConnectionTreeBoard,
  Trace,
  Wire,
} from "./types"
import { fixedCopper, VectorScene } from "./vector-scene"
import { connectors } from "./octilinear-connectors"
import type { BoardTrees } from "./connection-trees"

// A grid walk can double back where two search fronts meet. Try the
// existing octilinear connectors on one uninterrupted layer at a time.
function reconnectRun({
  input,
  trace,
  wires,
  scene,
}: {
  input: ConnectionTreeBoard
  trace: Trace
  wires: Wire[]
  scene: VectorScene
}): Wire[] {
  if (joinedSignalGeometryIsValid({ input, trace: { ...trace, route: wires } }))
    return wires
  for (let span = wires.length - 1; span >= 1; span--) {
    for (let i = 0; i + span < wires.length; i++) {
      const a = wires[i]!,
        b = wires[i + span]!
      for (const path of connectors(a, b)) {
        if (!scene.pathVisible(path)) continue
        const route = wires.slice()
        route.splice(i, span + 1, ...path.map(({ x, y }) => ({ ...a, x, y })))
        const candidate = { ...trace, route }
        if (joinedSignalGeometryIsValid({ input, trace: candidate }))
          return route
      }
    }
  }
  return wires
}

// Never alter a supplied trace or a drill. Full connectivity validation
// after shortening also checks branches that tapped a replaced segment.
export function shortenBranchBends({
  input,
  traces,
  fixedCount,
  treeByName,
  getCopperOwners,
}: {
  input: ConnectionTreeBoard
  traces: Trace[]
  fixedCount: number
  treeByName: BoardTrees["treeByName"]
  getCopperOwners: (connection: Connection) => Set<ConnectionName | PcbPortId>
}): void {
  for (let index = fixedCount; index < traces.length; index++) {
    const trace = traces[index]!
    if (joinedSignalGeometryIsValid({ input, trace })) continue
    const connection = input.connections.find(
      (c) => c.name === trace.connection_name,
    )
    if (!connection) continue
    // Branch names can differ on one electrical tree. Keep the same
    // ownership during bend cleanup as during the grid walk.
    const owner = treeByName.get(connection.name)
    if (!owner) continue
    const others = traces.filter(
      (t) => !t.connection_name || treeByName.get(t.connection_name) !== owner,
    )
    const copper = fixedCopper({ ...input, traces: others })
    const route: Trace["route"] = []
    let wires: Wire[] = []
    for (const p of [...trace.route, undefined]) {
      if (p?.route_type === "wire") {
        wires.push(p)
        continue
      }
      // A tap on a trimmed corner can leave just one off-axis segment
      // before a via. Keep both endpoints and reconnect it like any run.
      if (wires.length >= 2) {
        const wireRun = { ...connection, pointsToConnect: wires }
        const scene = new VectorScene(input, {
          connection: wireRun,
          width: wires[0]!.width,
          all: copper,
          owners: getCopperOwners(wireRun),
        })
        wires = reconnectRun({ input, trace, wires, scene })
      }
      route.push(...wires)
      wires = []
      if (p) route.push(p)
    }
    traces[index] = { ...trace, route }
  }
}
