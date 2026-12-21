import type { Cell } from "./board-grid"

// The two fronts repeatedly decrease the priority of boundary cells.
// Group costs by half a grid step. Within a bucket prefer the newest
// neighbor, retaining the exact cost for subsequent relaxations.
export class BranchQueue {
  private readonly before: Int32Array
  private readonly after: Int32Array
  private readonly bucket: Int32Array
  private heads = new Int32Array(1024)
  private lowest = Infinity
  private readonly touched: number[] = []
  length = 0
  id = 0
  g = 0

  constructor(
    private readonly distance: Float64Array,
    opposite?: BranchQueue,
  ) {
    const size = distance.length
    // A meeting ends expansion across that edge, so a cell can only
    // belong to one frontier. Each queue still owns its bucket heads.
    this.before = opposite?.before ?? new Int32Array(size)
    this.after = opposite?.after ?? new Int32Array(size)
    this.bucket = opposite?.bucket ?? new Int32Array(size)
  }

  clear(): void {
    for (const priority of this.touched) {
      let id = this.heads[priority]
      while (id) {
        this.bucket[id] = 0
        id = this.after[id]
      }
      this.heads[priority] = 0
    }
    this.touched.length = 0
    this.length = 0
    this.lowest = Infinity
  }

  private unlink(id: Cell, priority: number): void {
    const before = this.before[id]!
    const after = this.after[id]!
    if (before) this.after[before] = after
    else this.heads[priority] = after
    this.before[after] = before
  }

  push(id: Cell, cost: number, estimate: number): void {
    // Cell zero lies on the board edge and cannot carry copper. Bound
    // the last bucket so a high congestion penalty cannot grow the queue.
    const priority = Math.min(65535, 1 + Math.floor(2 * estimate))
    const old = this.bucket[id]
    this.distance[id] = cost
    if (old === priority) return
    if (old) this.unlink(id, old)
    else this.length++
    if (priority >= this.heads.length) {
      const heads = new Int32Array(
        Math.max(2 * this.heads.length, priority + 1),
      )
      heads.set(this.heads)
      this.heads = heads
    }
    const first = this.heads[priority]!
    if (!first) this.touched.push(priority)
    this.before[first] = id
    this.before[id] = 0
    this.after[id] = first
    this.bucket[id] = priority
    this.heads[priority] = id
    this.lowest = Math.min(this.lowest, priority)
  }

  pop(): void {
    while (!this.heads[this.lowest]) this.lowest++
    this.id = this.heads[this.lowest]!
    this.g = this.distance[this.id]!
    const next = this.after[this.id]!
    this.heads[this.lowest] = next
    this.before[next] = 0
    this.bucket[this.id] = 0
    this.length--
  }
}
