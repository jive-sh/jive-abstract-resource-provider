/**
 * The public surface of `jive-abstract-resource-provider`: what every `jive-resource-provider-<kind>` package and
 * `jive-abstract-connector` are written against.
 *
 * Safe to bundle into a Convex component or browser app: no CLI, Bun, or Node imports live here. The
 * `jive-resource-provider` CLI is compiled separately from `src/entrypoints/jive-resource-provider.ts`.
 */

export { getSegmentedIdMetadata, isSafeId, segmentedId, type IdFormat, type IdPart, type ParsedId, type SegmentedIdMetadata } from "./internal/public/ids";

export {
  defineProvider,
  defineResourceProvider,
  defineResourceType,
  getResourceType,
  OPERATION_DEFAULTS,
  SETUP_DEFAULTS,
  setupArgValidators,
  type ComponentName,
  type ConnectionApi,
  type ConnectorComponentApi,
  type OperationArgs,
  type OperationDefinition,
  type ProviderComponentApi,
  type ProviderDefinition,
  type ResourceProviderDefinition,
  type ResourceRef,
  type ResourceRefOf,
  type ResourceTypeApi,
  type ResourceTypeDefinition,
  type ResourceTypeRef,
  type SetupArgs,
  type SetupDefinition,
  type SetupResourceArgument,
  type Shape,
  type TypesOf,
} from "./internal/public/provider";

export {
  caller,
  connected,
  connection,
  credentialRequest,
  disconnected,
  ensuredOf,
  exportedConnection,
  grant,
  importedConnection,
  issued,
  job,
  listedOf,
  missing,
  offer,
  passkeyApproval,
  personNeeded,
  refused,
  resourceRef,
  resourceRefOf,
  resourceTypeRef,
  systemRequest,
  unavailable,
} from "./internal/public/validators";

export {
  isConvexValidator,
  SerializedObjectFieldSchema,
  SerializedValidatorSchema,
  serializeObjectField,
  serializePropertyValidators,
  serializeValidator,
  type SerializedObjectField,
  type SerializedValidator,
} from "./internal/public/serializer";

export {
  ArgumentNameSchema,
  expectedKindForPackageName,
  extractResourceProviderManifest,
  IdentifierSchema,
  isResourceProviderDefinition,
  isValidArgumentName,
  isValidResourceTypeName,
  KindSchema,
  RESERVED_OPERATION_ARGUMENTS,
  RESOURCE_PROVIDER_MANIFEST_KEY,
  RESOURCE_PROVIDER_PACKAGE_PREFIX,
  ResourceProviderManifestSchema,
  ResourceTypeNameSchema,
  SerializedIdArgumentSchema,
  SerializedOperationSchema,
  SerializedResourceArgumentSchema,
  SerializedResourceTypeSchema,
  SerializedSetupSchema,
  serializeSetup,
  SETUP_ACTION,
  STANDARD_CRUD_ACTIONS,
  validateResourceProvider,
  type ResourceProviderManifest,
  type SerializedIdArgument,
  type SerializedOperation,
  type SerializedResourceArgument,
  type SerializedResourceType,
  type SerializedSetup,
} from "./internal/public/resource-provider-manifest";
