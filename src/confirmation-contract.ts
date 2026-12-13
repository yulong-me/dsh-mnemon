/** Browser-visible draft fields. Source write parameters never come from the client. */
export type ConfirmationKind = 'add' | 'replace' | 'delete'
export interface ConfirmationEvidence {
  sessionId: string
  title: string
  quote: string
}
export interface ConfirmationCard {
  id: string
  version: number
  createdAt: string
  status: 'pending' | 'ignored'
  kind: ConfirmationKind
  body: string
  previous?: string
  inferred: boolean
  evidence: ConfirmationEvidence[]
  /** Absolute workspace identifier, or null for all projects. */
  workspaceId: string | null
  scopeLocked?: boolean
  comment?: string
  rewrite?: string
  selected?: 'original' | 'rewrite'
}
export type ConfirmationChange =
  | { action: 'edit'; body: string }
  | { action: 'scope'; workspaceId: string | null }
  | { action: 'comment'; comment: string }
  | { action: 'select'; selected: 'original' | 'rewrite' }
  | { action: 'ignore' | 'restore' }
  | { action: 'commit'; kind: ConfirmationKind }
export type ConfirmationRequest = { action: 'list' } | ({ id: string; version: number } & ConfirmationChange)
export interface ConfirmationSnapshot {
  cards: ConfirmationCard[]
  workspaces: { id: string; name: string }[]
  savedTo?: string
}
