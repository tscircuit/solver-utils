import type {
  Connection,
  ConnectionName,
  PcbPortId,
  ConnectionTreeBoard,
} from "./types"

type CopperOwnerId = ConnectionName | PcbPortId

/** A named timing path and its siblings can belong to one electrical net. */
export function getConnectionCopperOwners({
  input,
  connection,
}: {
  input: ConnectionTreeBoard
  connection: Connection
}): Set<CopperOwnerId> {
  const netConnectionName = connection.netConnectionName ?? connection.name
  const siblings = input.connections.filter(
    (candidate) =>
      (candidate.netConnectionName ?? candidate.name) === netConnectionName,
  )
  return new Set(
    [connection, ...siblings]
      .flatMap((member) => [
        member.name,
        member.source_trace_id,
        member.netConnectionName,
        ...member.pointsToConnect.flatMap((point) => [
          point.pointId,
          point.pcb_port_id,
        ]),
      ])
      .filter((owner): owner is CopperOwnerId => owner !== undefined),
  )
}
