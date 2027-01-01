import { Schema } from "effect";

// Workflow bindings and grants already use this exact wire identifier (provider issue #3).
export const LEGACY_INFERENCE = { kind: "agentic", name: "generative-inference" } as const;

// --workflow selects a routing binding. Only this task input must travel inside --input or --spec JSON.
export const JSON_ONLY_INPUT = { kind: "workpool", resource: "task", action: "create", argument: "workflow" } as const;

type Letter =
  | "a"
  | "b"
  | "c"
  | "d"
  | "e"
  | "f"
  | "g"
  | "h"
  | "i"
  | "j"
  | "k"
  | "l"
  | "m"
  | "n"
  | "o"
  | "p"
  | "q"
  | "r"
  | "s"
  | "t"
  | "u"
  | "v"
  | "w"
  | "x"
  | "y"
  | "z";
type Digit = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9";

type ValidTail<S extends string> = S extends `${infer Head}${infer Rest}`
  ? Head extends Letter | Digit
    ? ValidTail<Rest>
    : Head extends Uppercase<Letter>
      ? Rest extends `${Letter | Digit}${infer Tail}`
        ? ValidTail<Tail>
        : false
      : false
  : true;

/** A lowercase ASCII initial, with at least one lowercase letter or digit after each capital. */
export type StrictCamelCase<S extends string> = S extends `${Letter}${infer Rest}` ? (ValidTail<Rest> extends true ? S : never) : never;

type AppendKebab<S extends string, Prefix extends string> = S extends `${infer Head}${infer Rest}`
  ? AppendKebab<Rest, `${Prefix}${Head extends Uppercase<Letter> ? `-${Lowercase<Head>}` : Head}`>
  : Prefix;

export type KebabCase<S extends string> = string extends S ? string : AppendKebab<S, "">;

export type CamelCase<S extends string> = string extends S
  ? string
  : S extends `${infer Head}-${infer Rest}`
    ? Rest extends `${Letter}${string}`
      ? `${Head}${Capitalize<CamelCase<Rest>>}`
      : `${Head}-${CamelCase<Rest>}`
    : S;

export const StrictCamelCaseSchema = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]+)*$/));
export const isStrictCamelCase = Schema.is(StrictCamelCaseSchema);

export function toKebabCase<const S extends string>(name: S): KebabCase<S>;
export function toKebabCase(name: string): string {
  return name.replace(/[A-Z]/g, (capital) => `-${capital.toLowerCase()}`);
}

export function toCamelCase<const S extends string>(name: S): CamelCase<S>;
export function toCamelCase(name: string): string {
  return name.replace(/-[a-z]/g, (segment) => segment.slice(1).toUpperCase());
}
