import type { Infer, ObjectType, Validator } from "convex/values";
import type { Option } from "effect";
import type {
  ComponentName,
  ConnectionApi,
  ConnectionBinding,
  ConnectionOperations,
  Operation,
  ResourceModules,
  ResourceOperations,
  ResourceProviderDefinition,
  ResourceTypeDefinition,
  TypesOf,
} from "./provider";
import type { connection, refused } from "./validators";

type Connection = Infer<typeof connection>;

// Infer the gateway's context, mapping and outcome from its dispatcher without importing the connector package here.
type WorkerDispatchContext = { readonly target: object; readonly organization: string; readonly connection: Option.Option<string> };
type WorkerDispatchMapping = { readonly organizationUuid: string; readonly organizationSlug: string; readonly connector: string };
type WorkerDispatchOutcome = { readonly status: "ok" | "refused" | "failed"; readonly sideEffects: unknown };

export interface WorkerDispatcher {
  dispatch(context: WorkerDispatchContext, args: Readonly<Record<string, unknown>>, mapping: WorkerDispatchMapping): Promise<WorkerDispatchOutcome>;
}

type Forbidden<Keys extends string> = ObjectType<{ readonly [Key in Keys]: Validator<never, "optional", never> }>;

type WorkerArgs<Args> = Omit<Args, keyof ConnectionBinding> & Forbidden<"caller" | "organization">;

type BoundContext<Context> = Context & { readonly connection: Option.Some<Connection> };

type ContextBoundDispatch<Context, Args, Mapping> = [context: BoundContext<Context>, args: WorkerArgs<Args> & Forbidden<"connection">, mapping: Mapping];
type ArgsBoundDispatch<Context, Args, Mapping> = [context: Context, args: WorkerArgs<Args> & Pick<ConnectionBinding, "connection">, mapping: Mapping];

// The dispatcher accepts the connection from either source and checks equality when both are present.
type DispatchParameters<Context, Args, Mapping> = ContextBoundDispatch<Context, Args, Mapping> | ArgsBoundDispatch<Context, Args, Mapping>;

type OkOutcome<Outcome, Result> = Omit<Outcome, "result"> & { readonly result: Exclude<Result, Infer<typeof refused>> };
type ValidatedOutcome<Outcome, Result> = Outcome extends { readonly status: "ok" } ? OkOutcome<Outcome, Result> : Outcome;

type DispatchContext<Dispatcher extends WorkerDispatcher, Target> = Parameters<Dispatcher["dispatch"]>[0] & { readonly target: Target };

type WorkerCaseRecord<Dispatcher extends WorkerDispatcher, Target, Execution, Args, Result, Watchable> = {
  readonly target: Target;
  readonly execution: Execution;
  readonly watchable: Watchable;
  readonly parameters: DispatchParameters<DispatchContext<Dispatcher, Target>, Args, Parameters<Dispatcher["dispatch"]>[2]>;
  readonly outcome: ValidatedOutcome<Awaited<ReturnType<Dispatcher["dispatch"]>>, Result>;
};

type CaseForArgs<D extends WorkerDispatcher, T, E, A, R, W> = [A] extends [never] ? never : WorkerCaseRecord<D, T, E, A, R, W>;
type WorkerCase<D extends WorkerDispatcher, T, Op> = Op extends Operation<infer E, infer A, infer R, infer W> ? CaseForArgs<D, T, E, A, R, W> : never;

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
export type RuntimeFor<Name extends ComponentName> = "convex" | ([Unmounted] extends [Name] ? WorkerDispatcher : never);

type ParametersOfCase<Case> = Case extends { readonly parameters: infer Params extends unknown[] } ? Params : never;

export type ComponentApi<Types, Name extends ComponentName, Runtime extends RuntimeFor<Name>> = Runtime extends WorkerDispatcher
  ? { dispatch: (...call: ParametersOfCase<WorkerCases<Types, Runtime>>) => ReturnType<Runtime["dispatch"]> }
  : { connection: ConnectionApi<Name> } & ResourceModules<Types, Name>;
