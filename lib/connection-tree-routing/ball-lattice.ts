import type { Point } from "./types"

export interface Lattice extends Point {
  pitch: number
}

export function ballLattice(pads: Point[]): Lattice | undefined {
  const xs = Array.from(new Set(pads.map((p) => +p.x.toFixed(6)))).sort(
    (a, b) => a - b,
  )
  const ys = Array.from(new Set(pads.map((p) => +p.y.toFixed(6)))).sort(
    (a, b) => a - b,
  )
  if (xs.length < 2 || ys.length < 2) return
  const pitch = +Math.min(
    ...xs.slice(1).map((x, i) => x - xs[i]!),
    ...ys.slice(1).map((y, i) => y - ys[i]!),
  ).toFixed(6)
  if (!pitch) return
  for (const axis of [xs, ys]) {
    if (
      axis.some(
        (x) =>
          Math.abs(
            (x - axis[0]!) / pitch - Math.round((x - axis[0]!) / pitch),
          ) > 1e-5,
      )
    )
      return
  }
  return {
    x: +(xs[0]! + pitch * (Math.round((xs.length - 1) / 2) - 0.5)).toFixed(6),
    y: +(ys[0]! + pitch * (Math.round((ys.length - 1) / 2) - 0.5)).toFixed(6),
    pitch,
  }
}
