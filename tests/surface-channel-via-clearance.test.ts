import { expect, test } from "bun:test"
import { SurfaceChannelGrid } from "../lib/connection-tree-routing/internals"

test("pad clearance enlarges the drill exclusion without widening the wire clearance", () => {
  const grid = new SurfaceChannelGrid({
    origin: { x: 0, y: 0 },
    columns: 128,
    rows: 128,
    layers: ["top", "bottom"],
    step: 0.01,
    width: 0.1,
    diameter: 0.4,
    gap: 0.08,
    viaGap: 0.1,
  })
  const center = grid.cell({ x: 0.64, y: 0.64 })
  const path = grid.path([center, center + grid.area])
  grid.mark(path, 1)
  expect(grid.occupancy[grid.drills + center + 49]).toBe(1)
  expect(grid.occupancy[grid.drills + center + 50]).toBe(0)
  expect(grid.occupancy[center + 34]).toBe(0)
  grid.mark(path, -1)
  expect(grid.occupancy.some(Boolean)).toBe(false)
})
