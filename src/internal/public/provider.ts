import type { DefaultFunctionArgs, FunctionReference } from "convex/server";
import { v, type GenericValidator, type Infer, type ObjectType, type PropertyValidators, type Validator } from "convex/values";
import { Option, Predicate, Record } from "effect";
import type { JSON_ONLY_INPUT, KebabCase, LEGACY_INFERENCE, StrictCamelCase } from "./cli-names";
import type { IdFormat, ParsedId } from "./ids";
import {
  resourceRefOf,
  type connected,
  type connection,
  type connectionStatus,
  type credentialRequest,
  type disconnectArguments,
  type disconnected,
  type ensuredOf,
  type exportedConnectionIfAny,
  type grant,
  type importedConnection,
  type issued,
  type job,
  type listedOf,
  type missing,
  type noArguments,
  type organizationConnection,
  type personNeeded,
  type refused,
  type requestArguments,
  type resourceRef,
  type resourceTypeRef,
  type unavailable,
} from "./validators";

/**
 * A resource provider: one kind of outside system (a git host, an object store, an observability platform), with its
 * resource types (an organization, a repository, a bucket, a monitor). A resource provider package declares one with
 * Convex validators, and it is the single source of what its connectors implement.
 */

/** A value the type's functions take or answer, as a Convex object validator. */
export type Shape = Extract<GenericValidator, { readonly kind: "object" }>;

/** Pattern for non-empty dot-separated resource event names (e.g. `"pull_request.opened"`, `"comment"`). */
export const EVENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9][A-Za-z0-9_-]*)*$/;

const UNSAFE_EVENT_NAMES = new Set(["__proto__", "constructor", "prototype"]);

/** Checks whether a value is a valid resource event name (non-empty dot/underscore/hyphen/alphanumeric identifier). */
export const isValidEventName = (value: unknown): value is string =>
  typeof value === "string" && EVENT_NAME_PATTERN.test(value) && !UNSAFE_EVENT_NAMES.has(value);

/** A typed event a connector may emit for an instance of a resource type. */
export interface EventDefinition<Payload extends Shape = Shape> {
  /** One-line description of when the event is emitted (e.g. "A pull request was opened"). */
  readonly description: string;
  /** Convex object validator describing the event's payload fields. */
  readonly payload: Payload;
}

/** Empty events map for a resource type that declares no events. */
type NoEvents = Readonly<Record<never, EventDefinition>>;

/** Canonical plain-English bulleted capabilities enabled by each permission on a resource type. */
export type PermissionCapabilities<Permission extends string = string> = Readonly<Record<Permission, ReadonlyArray<string>>>;

/** A resource event emitted by a connector for an instance of a provider's resource type. */
export interface ResourceEvent<Payload extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> {
  readonly provider: string;
  readonly resourceType: string;
  readonly instance: string;
  readonly eventType: string;
  readonly eventId: string;
  readonly occurredAt: number;
  readonly payload: Payload;
}

export interface ResourceTypeDefinition<
  Spec extends Shape = Shape,
  Resource extends Shape = Shape,
  Changes extends Shape = Shape,
  Parent extends Shape = Shape,
  Permission extends string = string,
  Operations extends Readonly<Record<string, OperationDefinition<Permission>>> = Readonly<Record<string, OperationDefinition<Permission>>>,
  /** The names of the parts of the type's own id, of the id `create` is decided on and of the id a listing is under. */
  IdParts extends string = string,
  CreatedInParts extends string = string,
  ListedInParts extends string = string,
  Setup extends SetupDefinition<Permission> = SetupDefinition<Permission>,
  Events extends Readonly<Record<string, EventDefinition>> = Readonly<Record<string, EventDefinition>>,
> {
  /** The component's module for the type, plural: "repositories". A module is a file, so it is a JavaScript identifier. */
  readonly module: string;
  /** What a person sees the type called, plural, on a connector's page: "Repositories". */
  readonly label: string;
  /** One line under the label saying what the type is: "Git repositories in the account's organizations". */
  readonly description: string;
  readonly spec: Spec;
  readonly resource: Resource;
  readonly changes: Changes;
  readonly parent: Parent;
  /** The resource name format used by `resolve`, for example "acme/site" for a repository. */
  readonly id: IdFormat<IdParts>;
  /**
   * What `create` is decided on: the id the resource will have, or the one it is made in where it has none before it
   * exists. `readId` takes it from the spec's own fields, none when they name no such place, and `write` puts the parsed
   * parts back, which is the spec the system gets. The gate checks both against `id`, the format that id has.
   */
  readonly createdIn: {
    readonly id: IdFormat<CreatedInParts>;
    readId(spec: Infer<Spec>): Option.Option<ParsedId<CreatedInParts>>;
    write(spec: Infer<Spec>, parsed: ParsedId<CreatedInParts>): Infer<Spec>;
  };
  /**
   * The part of the reach a listing under a parent is in, read and written as `createdIn`'s is; "everything" where a
   * listing is of all the system shows.
   */
  readonly listedIn:
    | "everything"
    | {
        readonly id: IdFormat<ListedInParts>;
        readId(parent: Infer<Parent>): Option.Option<ParsedId<ListedInParts>>;
        write(parent: Infer<Parent>, parsed: ParsedId<ListedInParts>): Infer<Parent>;
      };
  /**
   * The id the resource has once changed: `update` needs its permission and reach for that one too. None is a refusal: the
   * changes give it no id the system allows.
   */
  idAfterChanges(parsed: ParsedId<IdParts>, changes: Infer<Changes>): Option.Option<ParsedId<IdParts>> | "unchanged";
  /** The permissions a grant may name. */
  readonly permissions: ReadonlyArray<Permission>;
  /**
   * The organization binds these permissions to the resource's immutable ID so that reusing a name cannot
   * transfer them to another resource. An empty list means no permissions are pinned.
   */
  readonly pinnedPermissions: ReadonlyArray<Permission>;
  /**
   * Canonical plain-English bulleted capabilities enabled by each permission on this resource type (for example,
   * `{ publish: ["Create new packages", ...], administer: ["Unpublish packages"] }`). Empty (`{}`) when a type
   * declares none; a type a provider defined before 0.16.0 has no such field, which declares none either.
   */
  readonly permissionCapabilities: PermissionCapabilities;
  /** Which permission the organization checks before invoking each CRUD function. */
  readonly requires: {
    readonly create: Permission;
    readonly get: Permission;
    readonly list: Permission;
    readonly update: Permission;
    readonly remove: Permission;
  };
  /**
   * Optional idempotent deploy-time `setup` contract for wiring this resource with linked generic resources from other
   * providers (e.g. wiring `package-registry.package` to `git-host.repository`) when an organization deploys.
   */
  readonly setup: Option.Option<Setup>;
  /** The type's own functions, beyond CRUD, name resolution and optional `setup`. */
  readonly operations: Operations;
  /** Typed events a connector may emit for instances of this resource type (empty when the type emits none). */
  readonly events: Events;
}

/**
 * One linked generic resource (`<provider>.<resourceType>`) passed to a resource type's `setup` action when an
 * organization wires resources across providers.
 */
export interface SetupResourceArgument<
  Argument extends string = string,
  Provider extends string = string,
  ResourceType extends string = string,
  Optional extends boolean = boolean,
> {
  /** Argument name on the `setup` call (a valid non-reserved JavaScript identifier). */
  readonly argument: Argument;
  /** Generic resource provider kind in lowercase kebab-case (e.g. `"git-host"`). */
  readonly provider: Provider;
  /** Resource type name on that provider (e.g. `"repository"`). */
  readonly resourceType: ResourceType;
  /** Whether the linked resource may be omitted when calling `setup` (`false` means required). */
  readonly optional: Optional;
}

/**
 * Optional idempotent deploy-time `setup` contract declared on a resource type. One acts on a resource and takes no extra
 * non-resource arguments unless it says so, so spread `SETUP_DEFAULTS` first.
 */
export interface SetupDefinition<
  Permission extends string = string,
  ResourceArguments extends ReadonlyArray<SetupResourceArgument> = ReadonlyArray<SetupResourceArgument>,
  Args extends PropertyValidators = PropertyValidators,
  Returns extends GenericValidator = GenericValidator,
> {
  /** Which permission the caller needs on this resource to run `setup`. */
  readonly requires: Permission;
  /** What `id` names: a resource, or the place one is created in, where `setup` needs a grant naming that exact place. */
  readonly authorizeOn: "resource" | "createdIn";
  /** Linked generic resources (`<provider>.<resourceType>`) passed to `setup`. */
  readonly resourceArguments: ResourceArguments;
  /** Extra typed arguments beside `id` and `resourceArguments`. */
  readonly args: Args;
  /** What `setup` returns (for example, `ensuredOf(resource)` or a custom result union). */
  readonly returns: Returns;
}

/** What most `setup` contracts say: `id` names a resource, and there are no extra non-resource arguments. */
export const SETUP_DEFAULTS = { authorizeOn: "resource", args: {} } as const satisfies Pick<SetupDefinition, "authorizeOn" | "args">;

/** How a custom resource operation executes inside a Convex connector component. Defaults to `"action"` when omitted. */
export type OperationExecution = "action" | "mutation" | "query";

interface OperationCommon<Permission extends string = string> {
  /** The operation's arguments beside `id`, which every operation takes. */
  readonly args: PropertyValidators;
  readonly returns: GenericValidator;
  readonly requires: Permission;
  /** What `id` names: a resource, or the place one is created in, where the operation needs a grant naming that exact place. */
  readonly authorizeOn: "resource" | "createdIn";
  /** The arguments that are ids, of this type or another: each needs its own permission, and the reach, as `id` does. */
  readonly idArguments: ReadonlyArray<{ readonly argument: string; readonly resourceType: string; readonly permission: string }>;
}

/**
 * A custom function beyond CRUD, `resolve` and `setup`. One acts on a resource,
 * executes as a Convex `"action"`, and names no other id unless it says so, so spread `OPERATION_DEFAULTS` first.
 *
 * Set `execution: "mutation"` for ACID Convex database mutations, or `execution: "query"` (optionally with
 * `watchable: true` for live reactive subscriptions) for read-only Convex queries. `watchable` is only allowed when
 * `execution` is `"query"`.
 */
export type OperationDefinition<Permission extends string = string> =
  | OperationCommon<Permission>
  | (OperationCommon<Permission> & { readonly execution: "action" })
  | (OperationCommon<Permission> & { readonly execution: "mutation" })
  | (OperationCommon<Permission> & { readonly execution: "query" })
  | (OperationCommon<Permission> & { readonly execution: "query"; readonly watchable: boolean });

/** What most operations say: `id` names a resource, and no other argument is an id. `execution` defaults to `"action"`. */
export const OPERATION_DEFAULTS = { authorizeOn: "resource", idArguments: [] } as const satisfies Pick<OperationCommon, "authorizeOn" | "idArguments">;

const isOperationExecution = (value: unknown): value is OperationExecution => value === "action" || value === "mutation" || value === "query";

/** An operation's execution kind, defaulting to `"action"` when omitted. */
export const operationExecutionOf = (operation: OperationDefinition): OperationExecution =>
  Predicate.hasProperty(operation, "execution") && isOperationExecution(operation.execution) ? operation.execution : "action";

/** Whether an operation is a watchable query (eligible for reactive live subscriptions). */
export const isWatchableOperation = (operation: OperationDefinition): boolean =>
  operationExecutionOf(operation) === "query" && Predicate.hasProperty(operation, "watchable") && operation.watchable === true;

export interface ResourceProviderDefinition {
  /** The provider's name, e.g. "git-host", which a workflow names its resources by (`{ provider, type }`). */
  readonly kind: string;
  readonly resourceTypes: Readonly<Record<string, ResourceTypeDefinition>>;
}

/** Alias of {@link ResourceProviderDefinition} for ergonomic compatibility with connectors. */
export type ProviderDefinition = ResourceProviderDefinition;

type InvalidNames<Names extends PropertyKey> = Exclude<Names, Exclude<StrictCamelCase<Names & string>, "constructor" | "prototype">>;

type CheckedInputs<Spec extends Shape, Changes extends Shape, Parent extends Shape, Operations extends Readonly<Record<string, OperationDefinition>>> = {
  readonly spec: { readonly fields: Record<InvalidNames<keyof Spec["fields"]>, never> };
  readonly changes: { readonly fields: Record<InvalidNames<keyof Changes["fields"]>, never> };
  readonly parent: { readonly fields: Record<InvalidNames<keyof Parent["fields"]>, never> };
  readonly operations: {
    readonly [Name in keyof Operations]: Name extends InvalidNames<keyof Operations>
      ? never
      : { readonly args: Record<InvalidNames<keyof Operations[Name]["args"]>, never> };
  };
};

type CheckedSetup<Setup extends SetupDefinition> = {
  readonly args: Record<InvalidNames<keyof Setup["args"]>, never>;
  readonly resourceArguments: ReadonlyArray<{ readonly argument: StrictCamelCase<Setup["resourceArguments"][number]["argument"]> }>;
};

// Infer the entire setup first. Contextually typing its linked arguments with the name check widens their literal names.
type SetupNameCheck<Setup extends SetupDefinition> = [Setup] extends [CheckedSetup<Setup>] ? [] : [never];

// A declaration cannot override the generated names or supply setup to an overload that omits it.
type WithoutFields<Input, Keys extends string> = Record<Extract<keyof Input, Keys>, never>;

type CheckedResource<Type extends ResourceTypeDefinition> = CheckedInputs<Type["spec"], Type["changes"], Type["parent"], Type["operations"]> &
  WithoutFields<Type, "cli" | "cliName"> & {
    readonly setup: Option.Option<CheckedSetup<SetupOf<Type>>>;
  };

type LegacyResource<Kind extends string> = Kind extends typeof LEGACY_INFERENCE.kind ? typeof LEGACY_INFERENCE.name : never;

type InvalidResources<Definition extends ResourceProviderDefinition> = Exclude<
  InvalidNames<keyof Definition["resourceTypes"]>,
  LegacyResource<Definition["kind"]>
>;

type CheckedProvider<Definition extends ResourceProviderDefinition> = {
  readonly resourceTypes: {
    readonly [Name in keyof Definition["resourceTypes"]]: Name extends InvalidResources<Definition>
      ? never
      : CheckedResource<Definition["resourceTypes"][Name]>;
  };
};

/** Declares a resource provider, keeping the exact validators so the contract types come out of them. */
export const defineResourceProvider = <const Definition extends ResourceProviderDefinition>(
  definition: Definition & CheckedProvider<NoInfer<Definition>>,
): Definition => definition;

/** Alias of {@link defineResourceProvider}. */
export const defineProvider = defineResourceProvider;

type ResourceTypeInput<
  Spec extends Shape,
  Resource extends Shape,
  Changes extends Shape,
  Parent extends Shape,
  Permission extends string,
  Operations extends Readonly<Record<string, OperationDefinition<Permission>>>,
  IdParts extends string,
  CreatedInParts extends string,
  ListedInParts extends string,
  Module extends string,
> = Omit<
  ResourceTypeDefinition<Spec, Resource, Changes, Parent, Permission, Operations, IdParts, CreatedInParts, ListedInParts, never, NoEvents>,
  "setup" | "pinnedPermissions" | "permissionCapabilities" | "events"
> & {
  readonly module: Module;
} & NoInfer<CheckedInputs<Spec, Changes, Parent, Operations>> &
  PinnedPermissionsInput<Permission> &
  PermissionCapabilitiesInput<Permission>;

/** A type's pinned permissions as `defineResourceType` takes them: a type that names none pins none. */
type PinnedPermissionsInput<Permission extends string> =
  Record<never, never> | Pick<ResourceTypeDefinition<Shape, Shape, Shape, Shape, Permission>, "pinnedPermissions">;

/** A type's permission capabilities as `defineResourceType` takes them: omit to declare none, or describe every declared permission. */
type PermissionCapabilitiesInput<Permission extends string> =
  Record<never, never> | { readonly permissionCapabilities: PermissionCapabilities<NoInfer<Permission>> };

/**
 * Declares one of a provider's resource types, with its functions typed by its spec, parent, changes, ids, optional
 * `permissionCapabilities`, optional `setup`, and optional `events`.
 */
export function defineResourceType<
  Spec extends Shape,
  Resource extends Shape,
  Changes extends Shape,
  Parent extends Shape,
  const Permission extends string,
  const Operations extends Readonly<Record<string, OperationDefinition<Permission>>>,
  IdParts extends string,
  CreatedInParts extends string,
  ListedInParts extends string,
  const Module extends string,
  const Setup extends SetupDefinition<Permission>,
  const Events extends Readonly<Record<string, EventDefinition>>,
>(
  type: ResourceTypeInput<Spec, Resource, Changes, Parent, Permission, Operations, IdParts, CreatedInParts, ListedInParts, Module> & {
    readonly setup: Setup;
    readonly events: Events;
  },
  ...invalidSetup: SetupNameCheck<Setup>
): ResourceTypeDefinition<Spec, Resource, Changes, Parent, Permission, Operations, IdParts, CreatedInParts, ListedInParts, Setup, Events> & {
  readonly module: Module;
};
export function defineResourceType<
  Spec extends Shape,
  Resource extends Shape,
  Changes extends Shape,
  Parent extends Shape,
  const Permission extends string,
  const Operations extends Readonly<Record<string, OperationDefinition<Permission>>>,
  IdParts extends string,
  CreatedInParts extends string,
  ListedInParts extends string,
  const Module extends string,
  const Setup extends SetupDefinition<Permission>,
>(
  type: ResourceTypeInput<Spec, Resource, Changes, Parent, Permission, Operations, IdParts, CreatedInParts, ListedInParts, Module> & {
    readonly setup: Setup;
  },
  ...invalidSetup: SetupNameCheck<Setup>
): ResourceTypeDefinition<Spec, Resource, Changes, Parent, Permission, Operations, IdParts, CreatedInParts, ListedInParts, Setup, NoEvents> & {
  readonly module: Module;
};
export function defineResourceType<
  Spec extends Shape,
  Resource extends Shape,
  Changes extends Shape,
  Parent extends Shape,
  const Permission extends string,
  const Operations extends Readonly<Record<string, OperationDefinition<Permission>>>,
  IdParts extends string,
  CreatedInParts extends string,
  ListedInParts extends string,
  const Module extends string,
  const Input extends object,
  const Events extends Readonly<Record<string, EventDefinition>>,
>(
  type: ResourceTypeInput<Spec, Resource, Changes, Parent, Permission, Operations, IdParts, CreatedInParts, ListedInParts, Module> &
    Input &
    NoInfer<WithoutFields<Input, "setup">> & {
      readonly events: Events;
    },
): ResourceTypeDefinition<Spec, Resource, Changes, Parent, Permission, Operations, IdParts, CreatedInParts, ListedInParts, never, Events> & {
  readonly module: Module;
};
export function defineResourceType<
  Spec extends Shape,
  Resource extends Shape,
  Changes extends Shape,
  Parent extends Shape,
  const Permission extends string,
  const Operations extends Readonly<Record<string, OperationDefinition<Permission>>>,
  IdParts extends string,
  CreatedInParts extends string,
  ListedInParts extends string,
  const Module extends string,
  const Input extends object,
>(
  type: ResourceTypeInput<Spec, Resource, Changes, Parent, Permission, Operations, IdParts, CreatedInParts, ListedInParts, Module> &
    Input &
    NoInfer<WithoutFields<Input, "setup">>,
): ResourceTypeDefinition<Spec, Resource, Changes, Parent, Permission, Operations, IdParts, CreatedInParts, ListedInParts, never, NoEvents> & {
  readonly module: Module;
};
export function defineResourceType(
  type: Omit<ResourceTypeDefinition, "setup" | "pinnedPermissions" | "permissionCapabilities" | "events"> &
    PinnedPermissionsInput<string> &
    PermissionCapabilitiesInput<string> &
    (Record<never, never> | { readonly setup: SetupDefinition }) &
    (Record<never, never> | { readonly events: Readonly<Record<string, EventDefinition>> }),
): ResourceTypeDefinition {
  if (Predicate.isObject(type.operations)) {
    for (const [operationName, operation] of Object.entries<unknown>(type.operations)) {
      if (!Predicate.isObject(operation)) continue;
      let effectiveExecution: OperationExecution = "action";
      if (Predicate.hasProperty(operation, "execution")) {
        if (!isOperationExecution(operation.execution)) {
          throw new Error(
            `operation "${operationName}" of "${type.module}" has invalid execution ${JSON.stringify(operation.execution)}: expected "action", "mutation", or "query"`,
          );
        }
        effectiveExecution = operation.execution;
      }
      if (Predicate.hasProperty(operation, "watchable")) {
        if (typeof operation.watchable !== "boolean") {
          throw new Error(`operation "${operationName}" of "${type.module}" has non-boolean watchable (${JSON.stringify(operation.watchable)})`);
        }
        if (effectiveExecution !== "query") {
          throw new Error(
            `operation "${operationName}" of "${type.module}" sets watchable, which is only allowed when execution is "query" (got "${effectiveExecution}")`,
          );
        }
      }
    }
  }
  let events: Readonly<Record<string, EventDefinition>> = {};
  if ("events" in type) {
    if (!Predicate.isObject(type.events) || Array.isArray(type.events)) {
      throw new Error(`events of "${type.module}" must be a record of EventDefinition objects`);
    }
    for (const [eventName, event] of Object.entries<unknown>(type.events)) {
      if (!isValidEventName(eventName)) {
        throw new Error(
          `event ${JSON.stringify(eventName)} of "${type.module}" has invalid name: must be non-empty dot-separated alphanumeric/underscore/hyphen segments without whitespace`,
        );
      }
      if (!Predicate.isObject(event)) {
        throw new Error(`event "${eventName}" of "${type.module}" must be an EventDefinition object`);
      }
    }
    events = type.events;
  }
  const pinnedPermissions = "pinnedPermissions" in type ? type.pinnedPermissions : [];
  const permissionCapabilities: PermissionCapabilities = "permissionCapabilities" in type ? type.permissionCapabilities : {};
  if ("setup" in type) {
    return { ...type, pinnedPermissions, permissionCapabilities, events, setup: Option.some(type.setup) };
  }
  return { ...type, pinnedPermissions, permissionCapabilities, events, setup: Option.none() };
}

/** The event names declared on a {@link ResourceTypeDefinition}, or `never` when it declares none. */
export type EventNamesOf<Type extends ResourceTypeDefinition> = Extract<keyof Type["events"], string>;

/** The inferred payload value type for one event declared on a {@link ResourceTypeDefinition}. */
export type EventPayloadOf<Type extends ResourceTypeDefinition, EventName extends EventNamesOf<Type>> = EventName extends keyof Type["events"]
  ? Type["events"][EventName] extends EventDefinition<infer Payload>
    ? Infer<Payload>
    : never
  : never;

/** A reference to a specific linked resource instance of any provider, as passed to `setup`. */
export type ResourceRef = Infer<typeof resourceRef>;

/** A {@link ResourceRef} narrowed to one `<Provider>.<ResourceType>` pair. */
export type ResourceRefOf<Provider extends string = string, ResourceType extends string = string> = Infer<
  ReturnType<typeof resourceRefOf<Provider, ResourceType>>
>;

type SetupResourceArgEntry<Entry> = Entry extends {
  readonly argument: infer Arg extends string;
  readonly provider: infer Provider extends string;
  readonly resourceType: infer ResourceType extends string;
  readonly optional: infer Optional extends boolean;
}
  ? true extends Optional
    ? ObjectType<{ readonly [Key in Arg]: ReturnType<typeof v.optional<ReturnType<typeof resourceRefOf<Provider, ResourceType>>>> }>
    : ObjectType<{ readonly [Key in Arg]: ReturnType<typeof resourceRefOf<Provider, ResourceType>> }>
  : unknown;

type SetupResourceArgs<ResourceArguments extends ReadonlyArray<SetupResourceArgument>> = UnionToIntersection<SetupResourceArgEntry<ResourceArguments[number]>>;

/** A `setup` operation's own arguments by name (its linked `resourceArguments` plus its extra `args`), as its handler gets them. */
export type SetupArgs<Setup extends SetupDefinition> = [Setup["resourceArguments"][number]] extends [never]
  ? ObjectType<Setup["args"]>
  : WireArgs<SetupResourceArgs<Setup["resourceArguments"]> & ObjectType<Setup["args"]>>;

/**
 * Builds the Convex property validators for a `setup` operation's own arguments (combining its typed
 * `resourceArguments` with its extra `args`). Connectors spread this alongside `{ connection, organization, id }` so runtime
 * validation, `convex codegen`, and `ResourceTypeApi` share one single source of truth.
 */
export const setupArgValidators = (setup: SetupDefinition): PropertyValidators => {
  const validators: Record<string, GenericValidator> = { ...setup.args };
  for (const { argument, provider, resourceType, optional } of setup.resourceArguments) {
    const refValidator = resourceRefOf(provider, resourceType);
    validators[argument] = optional ? v.optional(refValidator) : refValidator;
  }
  return validators;
};

/** An operation's own arguments by name, as its handler gets them. */
export type OperationArgs<Operation extends OperationDefinition> = ObjectType<Operation["args"]>;

/**
 * What a contract type is generic over: the name an app mounts the component under, as the `ComponentApi` that Convex
 * generates is, or none said.
 */
export type ComponentName = FunctionReference<"query"> extends FunctionReference<"query", "public", infer _Args, infer _Returns, infer Name> ? Name : never;

type Connection = Infer<typeof connection>;
/** One resource type of one provider, as a sign-in requests it and a connection enables it. */
export type ResourceTypeRef = Infer<typeof resourceTypeRef>;

type WireArgs<T> = { -readonly [Field in keyof T]: T[Field] };
type ConnectionBinding = { connection: Connection; organization: string };

/** The organization supplies the binding after authorization. Provider arguments cannot redefine it or supply a caller. */
type BoundArgs<Args> = Extract<keyof Args, keyof ConnectionBinding | "caller"> extends never ? WireArgs<ConnectionBinding & Args> : never;

type SetupOf<Type extends ResourceTypeDefinition> = Type["setup"] extends Option.Option<infer Setup extends SetupDefinition> ? Setup : never;

type ActionArguments<Type extends ResourceTypeDefinition> = {
  create: keyof Type["spec"]["fields"];
  get: "id";
  list: keyof Type["parent"]["fields"];
  update: "id" | keyof Type["changes"]["fields"];
  remove: "id";
} & {
  [Name in keyof Type["operations"]]: "id" | keyof Type["operations"][Name]["args"];
} & ([SetupOf<Type>] extends [never] ? Record<never, never> : { setup: "id" | keyof SetupArgs<SetupOf<Type>> });

type FlagNames<
  Provider extends ResourceProviderDefinition,
  Resource extends keyof Provider["resourceTypes"] & string,
  Action extends keyof ActionArguments<Provider["resourceTypes"][Resource]> & string,
> = Exclude<
  ActionArguments<Provider["resourceTypes"][Resource]>[Action] & string,
  { kind: Provider["kind"]; resource: Resource; action: Action } extends Omit<typeof JSON_ONLY_INPUT, "argument"> ? typeof JSON_ONLY_INPUT.argument : never
>;

/** The CLI spellings published for each canonical resource, action and flag of a particular provider. */
export type CliNamesOf<Provider extends ResourceProviderDefinition> = {
  readonly [Resource in keyof Provider["resourceTypes"] & string]: {
    readonly name: KebabCase<Resource>;
    readonly actions: {
      readonly [Action in keyof ActionArguments<Provider["resourceTypes"][Resource]> & string]: {
        readonly name: KebabCase<Action>;
        readonly args: {
          readonly [Arg in FlagNames<Provider, Resource, Action>]: KebabCase<Arg>;
        };
      };
    };
  };
};

type Ensured<Type extends ResourceTypeDefinition> = Infer<ReturnType<typeof ensuredOf<Type["resource"]>>>;

type Operation<Execution extends OperationExecution, Args, Result, Watchable extends boolean = false> = {
  readonly execution: Execution;
  readonly watchable: Watchable;
  readonly args: Args;
  readonly result: Result;
};

type OperationExecutionOf<Op> = Op extends { readonly execution: infer Execution extends OperationExecution } ? Execution : "action";
type WatchableOf<Op> = Op extends { readonly execution: "query"; readonly watchable: infer Watchable extends boolean } ? Watchable : false;

type SetupEntry<Setup extends SetupDefinition> = SetupDefinition extends Setup
  ? Record<never, never>
  : { setup: Operation<"action", BoundArgs<{ id: string } & SetupArgs<Setup>>, Infer<Setup["returns"]> | Infer<typeof refused>> };

type SetupOperation<Setup extends SetupDefinition> = [Setup] extends [never] ? Record<never, never> : SetupEntry<Setup>;

type CrudOperations<Type extends ResourceTypeDefinition> = {
  create: Operation<"action", BoundArgs<{ spec: Infer<Type["spec"]> }>, Ensured<Type>>;
  get: Operation<"action", BoundArgs<{ id: string }>, { status: "found"; resource: Infer<Type["resource"]> } | Infer<typeof missing> | Infer<typeof refused>>;
  list: Operation<"action", BoundArgs<{ parent: Infer<Type["parent"]> }>, Infer<ReturnType<typeof listedOf<Type["resource"]>>> | Infer<typeof refused>>;
  update: Operation<"action", BoundArgs<{ id: string; changes: Infer<Type["changes"]> }>, Ensured<Type> | Infer<typeof missing>>;
  remove: Operation<"action", BoundArgs<{ id: string }>, { status: "removed" } | Infer<typeof missing> | Infer<typeof personNeeded> | Infer<typeof refused>>;
  resolve: Operation<"action", BoundArgs<{ name: string }>, { status: "resolved"; immutableId: string } | { status: "not_found" } | Infer<typeof refused>>;
};

type CustomOperations<Type extends ResourceTypeDefinition> = {
  [Key in keyof Type["operations"]]: Operation<
    OperationExecutionOf<Type["operations"][Key]>,
    BoundArgs<{ id: string } & OperationArgs<Type["operations"][Key]>>,
    Infer<Type["operations"][Key]["returns"]> | Infer<typeof refused>,
    WatchableOf<Type["operations"][Key]>
  >;
};

/** The organization supplies the connection binding after authorizing each resource operation. */
export type ResourceOperations<Type extends ResourceTypeDefinition> = CrudOperations<Type> & CustomOperations<Type> & SetupOperation<SetupOf<Type>>;

type ConnectedOrganization = { status: "connected"; connection: Connection };

/** The connector checks the organization's access to the connection. The organization owns caller permissions. */
export type ConnectionOperations = {
  connect: Operation<
    "action",
    { organization: string; reach: Array<string>; blob: string; requested: Array<ResourceTypeRef> },
    Infer<typeof connected> | Infer<typeof refused>
  >;
  request: Operation<"query", Infer<typeof requestArguments>, Infer<typeof credentialRequest> | Infer<typeof refused>>;
  status: Operation<"query", ConnectionBinding, Infer<typeof connectionStatus> | Infer<typeof missing>>;
  disconnect: Operation<"action", Infer<typeof disconnectArguments>, Infer<typeof disconnected> | Infer<typeof refused> | Infer<typeof missing>>;
  ofOrganization: Operation<"query", { organization: string }, ConnectedOrganization | Infer<typeof missing> | Infer<typeof refused>>;
  forOrganization: Operation<"query", { organization: string }, Array<Infer<typeof organizationConnection>>>;
  types: Operation<"query", Infer<typeof noArguments>, Array<{ provider: string; type: string; permissions: Array<string> }>>;
  /** This sealed connection is for import into another connector component of the same server. */
  exportSealed: Operation<"query", ConnectionBinding, Infer<typeof exportedConnectionIfAny>>;
  importSealed: Operation<"action", Infer<typeof importedConnection>, Infer<typeof connected> | Infer<typeof refused>>;
  /** A job receives a credential for one resource after the organization has authorized the grant. */
  issue: Operation<
    "action",
    BoundArgs<{ grant: Pick<Infer<typeof grant>, "resourceType" | "instance" | "permission">; job: Infer<typeof job> }>,
    Infer<typeof issued> | Infer<typeof unavailable> | Infer<typeof refused>
  >;
};

type ConvexFn<E, Args extends DefaultFunctionArgs, R, Name extends ComponentName> = E extends OperationExecution
  ? FunctionReference<E, "internal", Args, R, Name>
  : never;

type ConvexReference<Op, Name extends ComponentName> = Op extends Operation<infer E, infer Args extends DefaultFunctionArgs, infer R, boolean>
  ? ConvexFn<E, Args, R, Name>
  : never;

type ConvexModule<Operations, Name extends ComponentName> = { [Key in keyof Operations]: ConvexReference<Operations[Key], Name> };

export type ResourceTypeApi<Type extends ResourceTypeDefinition, Name extends ComponentName> = ConvexModule<ResourceOperations<Type>, Name>;
export type ConnectionApi<Name extends ComponentName> = ConvexModule<ConnectionOperations, Name>;

type UnionToIntersection<U> = (U extends unknown ? (value: U) => void : never) extends (value: infer I) => void ? I : never;

/** Every resource type of several providers, by name. Names are unique across them: `defineConnector` refuses a duplicate. */
export type TypesOf<Providers extends ReadonlyArray<ResourceProviderDefinition>> = UnionToIntersection<Providers[number]["resourceTypes"]>;

type ResourceModules<Types, Name extends ComponentName> = {
  [Type in keyof Types as Types[Type] extends ResourceTypeDefinition ? Types[Type]["module"] : never]: Types[Type] extends ResourceTypeDefinition
    ? ResourceTypeApi<Types[Type], Name>
    : never;
};

// Infer the gateway's context, mapping and outcome from its dispatcher without importing the connector package here.
type WorkerDispatchContext = { readonly target: object; readonly organization: string; readonly connection: Option.Option<string> };
type WorkerDispatchMapping = { readonly organizationUuid: string; readonly organizationSlug: string; readonly connector: string };
type WorkerDispatchOutcome = { readonly status: "ok" | "refused" | "failed"; readonly sideEffects: unknown };

interface WorkerDispatcher {
  dispatch(context: WorkerDispatchContext, args: Readonly<Record<string, unknown>>, mapping: WorkerDispatchMapping): Promise<WorkerDispatchOutcome>;
}

type Forbidden<Keys extends string> = ObjectType<{ readonly [Key in Keys]: Validator<never, "optional", never> }>;

type WorkerArgs<Args> = Omit<Args, keyof ConnectionBinding> & Forbidden<"caller" | "organization">;

type BoundContext<Context> = Context & { readonly connection: Option.Some<Connection> };

type ContextBoundDispatch<Context, Args, Mapping> = [context: BoundContext<Context>, args: WorkerArgs<Args> & Forbidden<"connection">, mapping: Mapping];
type ArgsBoundDispatch<Context, Args, Mapping> = [context: Context, args: WorkerArgs<Args> & Pick<ConnectionBinding, "connection">, mapping: Mapping];

// The dispatcher accepts the connection from either source and checks equality when both are present.
type DispatchParameters<Context, Args, Mapping> = ContextBoundDispatch<Context, Args, Mapping> | ArgsBoundDispatch<Context, Args, Mapping>;

type ValidatedOutcome<Outcome, Result> = Outcome extends { readonly status: "ok" }
  ? Omit<Outcome, "result"> & { readonly result: Exclude<Result, Infer<typeof refused>> }
  : Outcome;

type DispatchContext<Dispatcher extends WorkerDispatcher, Target> = Parameters<Dispatcher["dispatch"]>[0] & { readonly target: Target };

type WorkerCaseRecord<Dispatcher extends WorkerDispatcher, Target, Execution, Args, Result, Watchable> = {
  readonly target: Target;
  readonly execution: Execution;
  readonly watchable: Watchable;
  readonly parameters: DispatchParameters<DispatchContext<Dispatcher, Target>, Args, Parameters<Dispatcher["dispatch"]>[2]>;
  readonly outcome: ValidatedOutcome<Awaited<ReturnType<Dispatcher["dispatch"]>>, Result>;
};

type WorkerCaseForArgs<D extends WorkerDispatcher, Target, E, Args, R, W> = [Args] extends [never] ? never : WorkerCaseRecord<D, Target, E, Args, R, W>;

type WorkerCase<D extends WorkerDispatcher, Target, Op> = Op extends Operation<infer E, infer Args, infer R, infer W>
  ? WorkerCaseForArgs<D, Target, E, Args, R, W>
  : never;

type ResourceTarget<Resource extends string, Key extends string> = { readonly kind: "resource"; readonly resourceType: Resource; readonly operation: Key };

type WorkerResourceCaseMap<D extends WorkerDispatcher, R extends string, Ops> = { [K in keyof Ops & string]: WorkerCase<D, ResourceTarget<R, K>, Ops[K]> };
type WorkerResourceCases<D extends WorkerDispatcher, R extends string, Ops> = WorkerResourceCaseMap<D, R, Ops>[keyof Ops & string];

type WorkerResourceModuleMap<Types, D extends WorkerDispatcher> = {
  [Resource in keyof Types & string]: Types[Resource] extends ResourceTypeDefinition
    ? WorkerResourceCases<D, Resource, ResourceOperations<Types[Resource]>>
    : never;
};

type WorkerResourceModules<Types, D extends WorkerDispatcher> = WorkerResourceModuleMap<Types, D>[keyof Types & string];

type IssueTarget = { readonly kind: "connection"; readonly action: "issue" };

type WorkerCases<Types, D extends WorkerDispatcher> = WorkerCase<D, IssueTarget, ConnectionOperations["issue"]> | WorkerResourceModules<Types, D>;

type ProviderTuple = ReadonlyArray<ResourceProviderDefinition>;

/** Select a case by target. Its outcome describes a validated result, while raw dispatch still returns the gateway's own type. */
export type WorkerInvocation<Providers extends ProviderTuple, Dispatcher extends WorkerDispatcher> = WorkerCases<TypesOf<Providers>, Dispatcher>;

type Unmounted = Exclude<ComponentName, string>;
type RuntimeFor<Name extends ComponentName> = "convex" | ([Unmounted] extends [Name] ? WorkerDispatcher : never);

type ParametersOfCase<Case> = Case extends { readonly parameters: infer Params extends unknown[] } ? Params : never;

type ComponentApi<Types, Name extends ComponentName, Runtime extends RuntimeFor<Name>> = Runtime extends WorkerDispatcher
  ? { dispatch: (...call: ParametersOfCase<WorkerCases<Types, Runtime>>) => ReturnType<Runtime["dispatch"]> }
  : { connection: ConnectionApi<Name> } & ResourceModules<Types, Name>;

/** Omit the runtime for Convex. For a Worker, supply the existing dispatcher type with `ComponentName` for the mount. */
export type ProviderComponentApi<
  Provider extends ResourceProviderDefinition,
  Name extends ComponentName = ComponentName,
  Runtime extends RuntimeFor<Name> = "convex",
> = ComponentApi<Provider["resourceTypes"], Name, Runtime>;

/** The connector implements the resource operations of all its providers. */
export type ConnectorComponentApi<
  Providers extends ReadonlyArray<ResourceProviderDefinition>,
  Name extends ComponentName = ComponentName,
  Runtime extends RuntimeFor<Name> = "convex",
> = ComponentApi<TypesOf<Providers>, Name, Runtime>;

/** The provider's resource type of that name. */
export const getResourceType = (provider: ResourceProviderDefinition, name: string): Option.Option<ResourceTypeDefinition> =>
  Record.get(provider.resourceTypes, name);
