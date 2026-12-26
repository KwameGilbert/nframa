// SOS alert statuses, in the order operations moves an alert through them.

export const SOS_INCIDENT_STATUSES = [
  "triggered",
  "underReview",
  "servicesContacted",
  "resolved",
  "cancelledByUser",
  "cancelledByAdmin",
] as const;
export type SosIncidentStatus = (typeof SOS_INCIDENT_STATUSES)[number];

// In play: the person is still waiting for help. Only one of these per person (sosIncidents_one_active_per_user).
export const ACTIVE_STATUSES: SosIncidentStatus[] = [
  "triggered",
  "underReview",
  "servicesContacted",
];
// The person can still call it off. Once emergency services have been contacted only operations can close it.
export const USER_CANCELLABLE_STATUSES: SosIncidentStatus[] = ["triggered", "underReview"];
