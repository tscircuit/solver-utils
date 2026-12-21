const INITIAL_CAPACITY = 1024

/**
 * Indexed A* queue. Each cell keeps a stable leaf until it is popped.
 * Internal nodes store the winner of their two children, so a change only
 * replays comparisons along one path. Zero denotes an empty slot.
 */
export class GridHeap {
  private readonly positions: Int32Array
  private ids = new Int32Array(INITIAL_CAPACITY + 1)
  private costs = new Float64Array(INITIAL_CAPACITY + 1)
  private priorities = new Float64Array(INITIAL_CAPACITY + 1)
  private sequences = new Float64Array(INITIAL_CAPACITY + 1)
  private winners = new Int32Array(2 * INITIAL_CAPACITY)
  private free = 0
  private last = 0
  private size = 0
  private sequence = 0
  id = 0
  g = 0

  constructor(cellCount: number) {
    this.positions = new Int32Array(cellCount)
    this.priorities[0] = Infinity
    this.costs[0] = -Infinity
    this.sequences[0] = Infinity
  }

  get length(): number {
    return this.size
  }
  get storageBytes(): number {
    return (
      this.positions.byteLength +
      this.ids.byteLength +
      this.costs.byteLength +
      this.priorities.byteLength +
      this.sequences.byteLength +
      this.winners.byteLength
    )
  }

  clear(): void {
    for (let slot = 1; slot <= this.last; slot++) {
      const id = this.ids[slot]!
      if (id >= 0) this.positions[id] = 0
    }
    // Reset only the occupied prefix at each level. A short search after a
    // wide one should not clear a full board or the previous peak capacity.
    let count = this.last
    for (let start = this.winners.length / 2; start >= 1; start /= 2) {
      this.winners.fill(0, start, start + count)
      count = (count + 1) >> 1
    }
    this.last = 0
    this.free = 0
    this.size = 0
    this.sequence = 0
    this.id = 0
    this.g = 0
  }

  private grow(): void {
    const capacity = this.winners.length
    const ids = new Int32Array(capacity + 1)
    const costs = new Float64Array(capacity + 1)
    const priorities = new Float64Array(capacity + 1)
    const sequences = new Float64Array(capacity + 1)
    ids.set(this.ids)
    costs.set(this.costs)
    priorities.set(this.priorities)
    sequences.set(this.sequences)
    // The old tree becomes the left half of the new tree.
    const winners = new Int32Array(2 * capacity)
    for (let level = 1; level < capacity; level *= 2) {
      winners.set(this.winners.subarray(level, 2 * level), 2 * level)
    }
    winners[1] = winners[2]!
    this.winners = winners
    this.ids = ids
    this.costs = costs
    this.priorities = priorities
    this.sequences = sequences
  }

  private allocate(): number {
    if (!this.free) {
      if (this.last + 1 === this.ids.length) this.grow()
      return ++this.last
    }
    const slot = this.free
    this.free = -this.ids[slot]! - 1
    return slot
  }

  push(id: number, g: number, f: number): void {
    let slot = this.positions[id]
    if (!slot) {
      slot = this.allocate()
      this.positions[id] = slot
      this.ids[slot] = id
      this.size++
    }
    this.costs[slot] = g
    this.priorities[slot] = f
    this.sequences[slot] = this.sequence++
    this.update(slot, slot)
  }

  pop(): void {
    const slot = this.winners[1]!
    this.id = this.ids[slot]!
    this.g = this.costs[slot]!
    this.positions[this.id] = 0
    this.size--
    // Grid IDs are nonnegative. Recycle vacant slots as a free list.
    this.ids[slot] = -this.free - 1
    this.free = slot
    this.update(slot, 0)
  }

  private update(slot: number, winner: number): void {
    const { winners, priorities, costs, sequences } = this
    let node = winners.length / 2 + slot - 1
    winners[node] = winner
    while (node > 1) {
      const other = winners[node ^ 1]!
      node >>= 1
      // Lowest f, then highest g, then earliest insertion.
      if (
        priorities[other]! < priorities[winner]! ||
        (priorities[other] === priorities[winner] &&
          (costs[other]! > costs[winner]! ||
            (costs[other] === costs[winner] &&
              sequences[other]! < sequences[winner]!)))
      )
        winner = other
      // A replacement can keep its slot but change its score. Stop only
      // if an unchanged competitor still wins this subtree.
      if (winner !== slot && winners[node] === winner) return
      winners[node] = winner
    }
  }
}
