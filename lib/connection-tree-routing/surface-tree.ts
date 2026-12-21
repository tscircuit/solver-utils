import type { Cell, NetId } from "./board-grid"
import type { Tree } from "./connection-trees"

export function surfaceTree(
  { id, start }: { id: NetId; start: Cell },
  target?: Cell,
): Tree {
  const end = target ?? start
  return {
    id,
    seed: target === undefined ? [] : [target],
    terminals: new Map(),
    fixed: new Map(),
    branches: [
      { start, target: end, escape: target === undefined, attached: [] },
    ],
    routes: [],
    retry: true,
  }
}
