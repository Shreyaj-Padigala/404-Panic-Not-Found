// Row shapes read from SpacetimeDB (column names camelCased by stdb.sql).
export type IncidentRow = {
  incidentId: number;
  code: string;
  incidentType: string;
  category: string;
  resourceId: string | null;
  title: string;
  originalWarning: string;
  priority: string;
  status: string;
  simulated: boolean;
  requiredSpecialty: string;
  assignedWorkerId: number | null;
};

export type TechnicianRow = {
  workerId: number;
  name: string;
  jobTitle: string;
  seniority: string;
  specialty: string;
  incidentsHandled: number;
  isOnDuty: boolean;
  isBusy: boolean;
  active: boolean;
  assignedIncidentId: number | null;
  assignedResourceId: string | null;
  shiftStartMinute: number;
  shiftEndMinute: number;
};

export type ComputeResourceRow = {
  resourceId: string;
  status: string;
  cpuPercent: number;
  memoryPercent: number;
  diskAvailablePercent: number;
  healthy: boolean;
  runningJobs: number;
  assignedWorkerId: number | null;
};
