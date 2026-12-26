import type { DefaultFunctionArgs, FunctionReference } from "convex/server";
import type { GenericValidator, Infer, ObjectType, PropertyValidators } from "convex/values";
import { Record, type Option } from "effect";
import type { IdFormat, ParsedId } from "./ids";
import type {
  caller,
  connected,
  connection,
  connectionStatus,
  credentialRequest,
  disconnectArguments,
  disconnected,
  ensuredOf,
  exportedConnectionIfAny,
  grant,
  importedConnection,
  issued,
  job,
  listedOf,
  missing,
  noArguments,
  nothing,
  offer,
  organizationConnection,
  personNeeded,
  refused,
  requestArguments,
  resourceTypeRef,
  unavailable,
} from "./validators";

/**
 * A resource provider: one kind of outside system (a git host, an object store, an observability platform), with its
 * resource types (an organization, a repository, a bucket, a monitor). A resource provider package declares one with
 * Convex validators, and it is the single source of what its connectors implement.
 */

/** A value the type's functions take or answer, as a Convex object validator. */
export type Shape = Extract<GenericValidator, { readonly kind: "object" }>;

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
  /** Which permission each function needs: the grant the component checks before any call to the system. */
  readonly requires: {
    readonly create: Permission;
    readonly get: Permission;
    readonly list: Permission;
    readonly update: Permission;
    readonly remove: Permission;
  };
  /** The type's own functions, beyond the five every type has. */
  readonly operations: Operations;
}

/**
 * A function of a resource type that is none of `create`, `get`, `list`, `update` and `remove`. One acts on a resource and
 * names no other id unless it says so, so spread `OPERATION_DEFAULTS` first.
 */
export interface OperationDefinition<Permission extends string = string> {
  /** The operation's arguments beside `id`, which every operation takes. */
  readonly args: PropertyValidators;
  readonly returns: GenericValidator;
  readonly requires: Permission;
  /** What `id` names: a resource, or the place one is created in, where the operation needs a grant naming that exact place. */
  readonly authorizeOn: "resource" | "createdIn";
  /** The arguments that are ids, of this type or another: each needs its own permission, and the reach, as `id` does. */
  readonly idArguments: ReadonlyArray<{ readonly argument: string; readonly resourceType: string; readonly permission: string }>;
}

/** What most operations say: `id` names a resource, and no other argument is an id. */
export const OPERATION_DEFAULTS = { authorizeOn: "resource", idArguments: [] } as const satisfies Pick<OperationDefinition, "authorizeOn" | "idArguments">;

export interface ResourceProviderDefinition {
  /** The provider's name, e.g. "git-host", which a workflow names its resources by (`{ provider, type }`). */
  readonly kind: string;
  readonly resourceTypes: Readonly<Record<string, ResourceTypeDefinition>>;
}

/** Alias of {@link ResourceProviderDefinition} for ergonomic compatibility with connectors. */
export type ProviderDefinition = ResourceProviderDefinition;

/** Declares a resource provider, keeping the exact validators so the contract types come out of them. */
export const defineResourceProvider = <const Definition extends ResourceProviderDefinition>(definition: Definition): Definition => definition;

/** Alias of {@link defineResourceProvider}. */
export const defineProvider = defineResourceProvider;

/** Declares one of a provider's resource types, with its functions typed by its spec, parent, changes and ids. */
export const defineResourceType = <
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
>(
  type: ResourceTypeDefinition<Spec, Resource, Changes, Parent, Permission, Operations, IdParts, CreatedInParts, ListedInParts> & { readonly module: Module },
): ResourceTypeDefinition<Spec, Resource, Changes, Parent, Permission, Operations, IdParts, CreatedInParts, ListedInParts> & { readonly module: Module } =>
  type;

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

/** What every function of a resource type takes and answers. `caller` is who asks: its grant is checked first. */
export type ResourceTypeApi<Type extends ResourceTypeDefinition, Name extends ComponentName> = {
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
} & {
  [Operation in keyof Type["operations"]]: Action<
    Name,
    WireArgs<{ connection: Connection; caller: Caller; id: string } & OperationArgs<Type["operations"][Operation]>>,
    Infer<Type["operations"][Operation]["returns"]> | Infer<typeof refused>
  >;
};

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
  /** Every resource type a sign-in may request, with the words a connector's page shows for it. */
  offers: Query<Name, Infer<typeof noArguments>, Array<Infer<typeof offer>>>;
  status: Query<Name, { connection: Connection; organization: string }, Infer<typeof connectionStatus> | Infer<typeof missing>>;
  disconnect: Action<Name, Infer<typeof disconnectArguments>, Infer<typeof disconnected> | Infer<typeof refused> | Infer<typeof missing>>;
  ofOrganization: Query<
    Name,
    { organization: string },
    { status: "connected"; connection: Connection } | Infer<typeof missing> | Infer<typeof refused>
  >;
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
