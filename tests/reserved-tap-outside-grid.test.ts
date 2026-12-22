import { expect, test } from "bun:test"
import {
  buildSurfaceChannelGrid,
  negotiateBranchChannels,
} from "../lib/connection-tree-routing/internals"

test("a later pad beyond the search window cannot wrap into another row", () => {
  const a = { x: -1, y: 0, layer: "top" }
  const b = { x: 1, y: 0, layer: "top" }
  const connection = { name: "DQ", pointsToConnect: [a, b] }
  const grid = buildSurfaceChannelGrid({
    input: {
      layerCount: 2,
      minTraceWidth: 0.12,
      obstacles: [],
      connections: [connection],
      bounds: { minX: -20, maxX: 20, minY: -20, maxY: 20 },
    },
    connections: [connection],
  })!
  const tap = { ...b, x: b.x + grid.columns * grid.step }
  const routing = negotiateBranchChannels({
    grid,
    channels: [
      {
        connection,
        carriers: [0, 1],
        allowDirect: true,
        maxLength: 30,
        pending: [tap],
      },
    ],
  })
  let step = routing.next()
  while (!step.done) step = routing.next()
  expect(step.value).toBeNull()
})
