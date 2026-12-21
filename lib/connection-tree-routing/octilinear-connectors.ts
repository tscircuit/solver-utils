import type { Point } from "./types"

/** Analytic octilinear connections: direct, two Ls, and the two possible
 * diagonal/axis tangencies. All bends are derived from endpoint coordinates. */
export function connectors(a: Point, b: Point): Point[][] {
  const dx = b.x - a.x,
    dy = b.y - a.y,
    sx = Math.sign(dx),
    sy = Math.sign(dy),
    d = Math.min(Math.abs(dx), Math.abs(dy))
  if (
    Math.min(Math.abs(dx), Math.abs(dy)) < 1e-10 ||
    Math.abs(Math.abs(dx) - Math.abs(dy)) < 1e-10
  )
    return [[a, b]]
  const lead = (Math.max(Math.abs(dx), Math.abs(dy)) - d) / 2
  const centered =
    Math.abs(dx) > Math.abs(dy)
      ? [a, { x: a.x + sx * lead, y: a.y }, { x: b.x - sx * lead, y: b.y }, b]
      : [a, { x: a.x, y: a.y + sy * lead }, { x: b.x, y: b.y - sy * lead }, b]
  return [
    centered,
    [a, { x: a.x + sx * d, y: a.y + sy * d }, b],
    [a, { x: b.x - sx * d, y: b.y - sy * d }, b],
    [a, { x: a.x, y: b.y }, b],
    [a, { x: b.x, y: a.y }, b],
  ]
}
