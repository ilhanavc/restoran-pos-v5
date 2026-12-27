export * from './connection.js';
export * from './kysely.js';
export { withTenant } from './withTenant.js';
export { RepositoryError, mapPgError, describePgError } from './errors.js';
export type { RepositoryErrorCause, PgErrorLogFields } from './errors.js';
export * from './repositories/index.js';
export * from './catalog-guard.js';
export { readCatalogSnapshot } from './catalog-snapshot.js';
export { checkOpsReadonly, readOpsReadonlyFacts, type OpsReadonlyFacts } from './ops-readonly.js';
export {
  TENANT_DATA_REGISTRY,
  TENANT_PURGE_ORDER,
  type ExportColumn,
  type ExportSheet,
  type TenantTableRule,
} from './tenant-data-registry.js';
export type { DB } from './generated.js';
