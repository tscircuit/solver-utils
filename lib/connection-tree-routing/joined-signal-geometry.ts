import { routedPathIsSelfClear } from "./path-self-clearance"
import { traceStaysInsideOutline } from "./board-outline"
import { nativeSignalGeometryIsValid } from "./native-signal-geometry"
import type { ConnectionTreeBoard, Trace, Wire } from "./types"

/** Validate the actual pad-to-pad wire runs after generated approaches join.
 * Vias separate planar runs; neither a repeated point nor a layer handoff may
 * hide a returning arm. Smooth routing also checks native headings and turns;
 * explicitly unsmoothed routing retains its existing ordinary-angle contract. */
export function joinedSignalGeometryIsValid(params: {
  input: ConnectionTreeBoard
  trace: Trace
  smoothTuning?: boolean
}): boolean {
  const { input, trace } = params
  if (!traceStaysInsideOutline(input, trace)) return false
  if (params.smoothTuning !== false && !nativeSignalGeometryIsValid(trace))
    return false
  const clearance =
    input.minTraceToPadEdgeClearance ?? input.defaultObstacleMargin ?? 0.075
  let run: Wire[] = []
  for (const point of trace.route) {
    if (
      point.route_type !== "wire" ||
      (run.length > 0 && run[0]!.layer !== point.layer)
    ) {
      if (
        run.length > 1 &&
        !routedPathIsSelfClear(
          run,
          run.reduce((width, point) => Math.max(width, point.width), 0) +
            clearance,
        )
      )
        return false
      run = []
    }
    if (point.route_type === "wire") run.push(point)
  }
  return (
    run.length < 2 ||
    routedPathIsSelfClear(
      run,
      run.reduce((width, point) => Math.max(width, point.width), 0) + clearance,
    )
  )
}
