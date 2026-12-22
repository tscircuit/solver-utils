import type {
  Connection,
  ConnectionTreeBoard,
  Point,
  Trace,
  Wire,
} from "./types"
import { connectors } from "./octilinear-connectors"
import {
  getCopperLayerNames,
  type SurfaceChannelGrid,
} from "./surface-channel-grid"
export function rawChannelTrace({
  input,
  grid,
  connection,
  cells,
}: {
  input: ConnectionTreeBoard
  grid: SurfaceChannelGrid
  connection: Connection
  cells: number[]
}): Trace {
  const { layers, area, width } = grid
  const physical = getCopperLayerNames(input.layerCount)
  const start = connection.pointsToConnect[0]!
  const end = connection.pointsToConnect[1]!
  const wire = (p: Point, layer: string): Wire => ({
    x: p.x,
    y: p.y,
    layer,
    route_type: "wire",
    width,
  })
  const route: Trace["route"] = connectors(
    start,
    grid.point(cells[0]!),
  )[0]!.map((p) => wire(p, start.layer))
  let layer = start.layer
  for (let i = 1; i < cells.length; i++) {
    const point = grid.point(cells[i]!)
    const next = layers[Math.floor(cells[i]! / area)]!
    if (next !== layer) {
      route.push({
        ...point,
        route_type: "via",
        from_layer: layer,
        to_layer: next,
        layers: physical,
        via_diameter: grid.diameter,
        via_hole_diameter: input.minViaHoleDiameter ?? 0.15,
      })
      layer = next
    }
    if (
      i === cells.length - 1 ||
      cells[i + 1]! - cells[i]! !== cells[i]! - cells[i - 1]!
    )
      route.push(wire(point, layer))
  }
  const tail = connectors(grid.point(cells.at(-1)!), end)[0]!
  for (const p of tail.slice(1)) route.push(wire(p, end.layer))
  return {
    type: "pcb_trace",
    pcb_trace_id: connection.name,
    connection_name: connection.name,
    route,
  }
}
