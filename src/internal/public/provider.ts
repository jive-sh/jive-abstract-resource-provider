import type { DefaultFunctionArgs, FunctionReference } from "convex/server";
import { v, type GenericValidator, type Infer, type ObjectType, type PropertyValidators } from "convex/values";
import { Option, Predicate, Record } from "effect";
import type { JSON_ONLY_INPUT, KebabCase, LEGACY_INFERENCE, StrictCamelCase } from "./cli-names";
import type { IdFormat, ParsedId } from "./ids";
import {
  resourceRefOf,
  type caller,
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
  type nothing,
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
  /** How an id is written, as a grant and every call name it: "acme/site" for a repository. */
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
   * The permissions whose grants an organization pins to the resource's immutable id when it binds one: the connector
   * then acts under such a grant only on that resource, and not on another that later has its name. Every connector of
   * the type compares the pin. A grant of any other permission stays on the name, so a call that sends no pin still
   * works under it. Empty for a type whose grants are never pinned; a type a provider defined before 0.11.0 has no such
   * field, which pins none either.
   */
  readonly pinnedPermissions: ReadonlyArray<Permission>;
  /**
   * Canonical plain-English bulleted capabilities enabled by each permission on this resource type (for example,
   * `{ publish: ["Create new packages", ...], administer: ["Unpublish packages"] }`). Empty (`{}`) when a type
   * declares none; a type a provider defined before 0.16.0 has no such field, which declares none either.
   */
  readonly permissionCapabilities: PermissionCapabilities;
  /** Which permission each function needs: the grant the component checks before any call to the system. */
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
  /** The type's own functions, beyond the five every type has (and optional `setup`). */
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
 * A function of a resource type that is none of `create`, `get`, `list`, `update` and `remove`. One acts on a resource,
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
 * `resourceArguments` with its extra `args`). Connectors spread this alongside `{ connection, caller, id }` so runtime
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

type Action<Name extends ComponentName, TArgs extends DefaultFunctionArgs, Returns> = FunctionReference<"action", "internal", TArgs, Returns, Name>;
type Mutation<Name extends ComponentName, TArgs extends DefaultFunctionArgs, Returns> = FunctionReference<"mutation", "internal", TArgs, Returns, Name>;
type Query<Name extends ComponentName, TArgs extends DefaultFunctionArgs, Returns> = FunctionReference<"query", "internal", TArgs, Returns, Name>;
type Connection = Infer<typeof connection>;
/** One resource type of one provider, as a sign-in requests it and a connection enables it. */
export type ResourceTypeRef = Infer<typeof resourceTypeRef>;
type Caller = Infer<typeof caller>;

type WireArgs<T> = { -readonly [Field in keyof T]: T[Field] };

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

type ResourceCrudApi<Type extends ResourceTypeDefinition, Name extends ComponentName> = {
  create: Action<Name, { connection: Connection; caller: Caller; spec: Infer<Type["spec"]> }, Infer<ReturnType<typeof ensuredOf<Type["resource"]>>>>;
  get: Action<
    Name,
    { connection: Connection; caller: Caller; id: string },
    { status: "found"; resource: Infer<Type["resource"]> } | Infer<typeof missing> | Infer<typeof refused>
  >;
  list: Action<
    Name,
    { connection: Connection; caller: Caller; parent: Infer<Type["parent"]> },
    Infer<ReturnType<typeof listedOf<Type["resource"]>>> | Infer<typeof refused>
  >;
  update: Action<
    Name,
    { connection: Connection; caller: Caller; id: string; changes: Infer<Type["changes"]> },
    Infer<ReturnType<typeof ensuredOf<Type["resource"]>>> | Infer<typeof missing>
  >;
  remove: Action<
    Name,
    { connection: Connection; caller: Caller; id: string },
    { status: "removed" } | Infer<typeof missing> | Infer<typeof personNeeded> | Infer<typeof refused>
  >;
};

type OperationExecutionOf<Operation> = Operation extends { readonly execution: infer Execution extends OperationExecution } ? Execution : "action";

type OperationFunction<
  Name extends ComponentName,
  Execution extends OperationExecution,
  TArgs extends DefaultFunctionArgs,
  Returns,
> = Execution extends "mutation" ? Mutation<Name, TArgs, Returns> : Execution extends "query" ? Query<Name, TArgs, Returns> : Action<Name, TArgs, Returns>;

type ResourceOperationsApi<Type extends ResourceTypeDefinition, Name extends ComponentName> = {
  [Operation in keyof Type["operations"]]: OperationFunction<
    Name,
    OperationExecutionOf<Type["operations"][Operation]>,
    WireArgs<{ connection: Connection; caller: Caller; id: string } & OperationArgs<Type["operations"][Operation]>>,
    Infer<Type["operations"][Operation]["returns"]> | Infer<typeof refused>
  >;
};

/** What every function of a resource type takes and answers. `caller` is who asks: its grant is checked first. */
export type ResourceTypeApi<Type extends ResourceTypeDefinition, Name extends ComponentName> = [SetupOf<Type>] extends [never]
  ? ResourceCrudApi<Type, Name> & ResourceOperationsApi<Type, Name>
  : SetupOf<Type> extends infer Setup extends SetupDefinition
    ? SetupDefinition extends Setup
      ? ResourceCrudApi<Type, Name> & ResourceOperationsApi<Type, Name>
      : ResourceCrudApi<Type, Name> & {
          setup: Action<
            Name,
            WireArgs<{ connection: Connection; caller: Caller; id: string } & SetupArgs<Setup>>,
            Infer<Setup["returns"]> | Infer<typeof refused>
          >;
        } & ResourceOperationsApi<Type, Name>
    : ResourceCrudApi<Type, Name> & ResourceOperationsApi<Type, Name>;

/**
 * The connection module every connector has. The component keeps each connection sealed and every grant, and no
 * function answers with what it seals. A credential reaches a connection only through `connect` (from connect code by
 * way of the server), and leaves it only for the outside system the connector acts on.
 */
export type ConnectionApi<Name extends ComponentName> = {
  /** Exchanges a sign-in that asked the system for `requested`, and refuses one whose credential doesn't cover it. */
  connect: Action<
    Name,
    { organization: string; reach: Array<string>; blob: string; requested: Array<ResourceTypeRef> },
    Infer<typeof connected> | Infer<typeof refused>
  >;
  /** What the system is asked for to cover `requested`, and what the credential it issues can do, before any sign-in. */
  request: Query<Name, Infer<typeof requestArguments>, Infer<typeof credentialRequest> | Infer<typeof refused>>;
  status: Query<Name, { connection: Connection; organization: string }, Infer<typeof connectionStatus> | Infer<typeof missing>>;
  disconnect: Action<Name, Infer<typeof disconnectArguments>, Infer<typeof disconnected> | Infer<typeof refused> | Infer<typeof missing>>;
  ofOrganization: Query<Name, { organization: string }, { status: "connected"; connection: Connection } | Infer<typeof missing> | Infer<typeof refused>>;
  /** `resources`: the resource types the connection's sign-in requested, which are the only ones its functions serve. */
  forOrganization: Query<Name, { organization: string }, Array<Infer<typeof organizationConnection>>>;
  types: Query<Name, Infer<typeof noArguments>, Array<{ provider: string; type: string; permissions: Array<string> }>>;
  /** A connection as it is sealed, for `importSealed` into another connector component of the same server. */
  exportSealed: Query<Name, { connection: Connection; organization: string }, Infer<typeof exportedConnectionIfAny>>;
  /** Stores a connection another connector component sealed, re-sealed for this one; the credential stays in component code. */
  importSealed: Action<Name, Infer<typeof importedConnection>, Infer<typeof connected> | Infer<typeof refused>>;
  /** Replaces every grant of one holder. */
  allow: Mutation<Name, { connection: Connection; organization: string; holder: string; grants: Array<Infer<typeof grant>> }, Infer<typeof nothing>>;
  /** Makes a credential for one job and one grant, or refuses; the token itself never leaves. */
  issue: Action<
    Name,
    { connection: Connection; caller: Caller; grant: Infer<typeof grant>; job: Infer<typeof job> },
    Infer<typeof issued> | Infer<typeof unavailable> | Infer<typeof refused>
  >;
};

type UnionToIntersection<U> = (U extends unknown ? (value: U) => void : never) extends (value: infer I) => void ? I : never;

/** Every resource type of several providers, by name. Names are unique across them: `defineConnector` refuses a duplicate. */
export type TypesOf<Providers extends ReadonlyArray<ResourceProviderDefinition>> = UnionToIntersection<Providers[number]["resourceTypes"]>;

type ResourceModules<Types, Name extends ComponentName> = {
  [Type in keyof Types as Types[Type] extends ResourceTypeDefinition ? Types[Type]["module"] : never]: Types[Type] extends ResourceTypeDefinition
    ? ResourceTypeApi<Types[Type], Name>
    : never;
};

/** A provider's contract: what the build checks a connector's generated `ComponentApi` against. */
export type ProviderComponentApi<Provider extends ResourceProviderDefinition, Name extends ComponentName = ComponentName> = {
  connection: ConnectionApi<Name>;
} & ResourceModules<Provider["resourceTypes"], Name>;

/** The generated component API must implement the contract of each provider the connector declares. */
export type ConnectorComponentApi<Providers extends ReadonlyArray<ResourceProviderDefinition>, Name extends ComponentName = ComponentName> = {
  connection: ConnectionApi<Name>;
} & ResourceModules<TypesOf<Providers>, Name>;

/** The provider's resource type of that name. */
export const getResourceType = (provider: ResourceProviderDefinition, name: string): Option.Option<ResourceTypeDefinition> =>
  Record.get(provider.resourceTypes, name);
