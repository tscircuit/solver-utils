import { expect, test } from "bun:test"
import {
  type ConnectionTreeBoard,
  type ConnectionTreeTrace,
  routeConnectionTrees,
} from "../lib/connection-tree-routing"

test("routeConnectionTrees connects an open pad from the nearer end of fixed copper", () => {
  const terminals = [
    { x: 0, y: 0, layer: "top", pcb_port_id: "left" },
    { x: 6, y: 0, layer: "top", pcb_port_id: "right" },
    { x: 6, y: 2, layer: "top", pcb_port_id: "tap" },
  ]
  const input: ConnectionTreeBoard = {
    layerCount: 2,
    minTraceWidth: 0.1,
    defaultObstacleMargin: 0.1,
    minViaPadDiameter: 0.3,
    minViaHoleDiameter: 0.2,
    bounds: { minX: -1, minY: -1, maxX: 7, maxY: 3 },
    connections: [
      { name: "lane", pointsToConnect: terminals.slice(0, 2).reverse() },
      { name: "branch", pointsToConnect: terminals },
    ],
    obstacles: terminals.map(({ x, y }) => ({
      type: "rect",
      layers: ["top"],
      center: { x, y },
      width: 0.4,
      height: 0.4,
      connectedTo: ["lane", "branch", "left", "right", "tap"],
    })),
  }
  const fixedTraces: ConnectionTreeTrace[] = [
    {
      type: "pcb_trace",
      pcb_trace_id: "existing",
      connection_name: "lane",
      connectsTo: ["right", "left"],
      route: [
        { route_type: "wire", x: 6, y: 0, width: 0.1, layer: "top" },
        { route_type: "wire", x: 0, y: 0, width: 0.1, layer: "top" },
      ],
    },
  ]
  const before = structuredClone(fixedTraces)
  const routing = routeConnectionTrees({
    input,
    fixedTraces,
    validateRoutes: (traces) => traces.length === 2,
  })
  expect(routing).toBeDefined()
  let step = routing!.next()
  while (!step.done) step = routing!.next()

  expect(fixedTraces).toEqual(before)
  expect(step.value?.[0]).toEqual(before[0])
  expect(step.value?.[1]?.route).toEqual([
    { route_type: "wire", x: 6, y: 0, width: 0.1, layer: "top" },
    { route_type: "wire", x: 6, y: 2, width: 0.1, layer: "top" },
  ])
})
