// Days in SQL as UTC calendar days, so every admin sees the same "today" whatever their timezone.
export const TODAY = `(now() AT TIME ZONE 'UTC')::date`;
export const dayOf = (column: string) => `("${column}" AT TIME ZONE 'UTC')::date`;
