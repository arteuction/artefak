import { Money } from './money';

/** Exactly the settlement_lines.recipient_type enum; the database rejects anything else. */
export type RecipientType = 'artist' | 'fund' | 'ops' | 'author' | 'co_author';

export interface RecipientLine {
  type:            RecipientType;
  legalEntityId:   number | null;
  userId:          number | null;
  entityName:      string | null;
  entityEik:       string | null;
  entityRole:      string | null;
  stripeAccountId: string | null;
  amount:          Money;
  weight:          number;
}
