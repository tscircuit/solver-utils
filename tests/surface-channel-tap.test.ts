import { expect, test } from "bun:test"
import {
  buildSurfaceChannelGrid,
  negotiateSurfaceChannels,
} from "../lib/connection-tree-routing/internals"

test("a future bottom-side tap reserves space without changing the requested endpoints", () => {
  const from = { x: -3, y: 0, layer: "top" }
  const to = { x: 3, y: 0, layer: "top" }
  const tap = { x: 2, y: 2, layer: "bottom" }
  const connection = { name: "CK", pointsToConnect: [from, to] }
  const grid = buildSurfaceChannelGrid({
    input: {
      layerCount: 2,
      minTraceWidth: 0.12,
      obstacles: [],
      connections: [connection],
      bounds: { minX: -10, maxX: 10, minY: -10, maxY: 10 },
    },
    connections: [connection],
  })!
  const routing = negotiateSurfaceChannels({
    grid,
    dense: true,
    channels: [
      {
        connection,
        carriers: [1],
        allowDirect: false,
        maxLength: 12,
        pending: [tap],
      },
    ],
  })
  let step = routing.next()
  while (!step.done) step = routing.next()
  expect(step.value).toHaveLength(1)
  const path = step.value![0]!
  expect(path.cells[0]).toBe(grid.cell(from))
  expect(path.cells.at(-1)).toBe(grid.cell(to))
  const reserved = grid.area + grid.cell(tap)
  expect(path.cells).not.toContain(reserved)
  expect(grid.occupancy[reserved]).toBeGreaterThan(0)
})
