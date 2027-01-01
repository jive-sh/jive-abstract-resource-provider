import { Array as Arr, Option, Record, Schema } from "effect";

/**
 * Ids of an outside system's resources. An id is parsed into the parts it is made of or refused, and the grant, the
 * reach and the system's own call all come from the same parsed parts, so what is checked is what is acted on.
 */

/** One named segment of a `segmentedId` format, with its anchored regular expression. */
export interface IdPart<Part extends string = string> {
  readonly name: Part;
  readonly allowed: RegExp;
}

/** A parsed id: its one spelling, the part of a connection's reach it is in, and its parts as they were written. */
export interface ParsedId<Part extends string = string> {
  /** What grants are stored and compared by. */
  readonly id: string;
  readonly reach: string;
  readonly parts: Readonly<Record<Part, string>>;
}

/** How one kind of id is written. None is a refusal: the text is no name the system allows. */
export interface IdFormat<Part extends string = string> {
  parseId(text: string): Option.Option<ParsedId<Part>>;
  fromParts(parts: Readonly<Record<Part, string>>): Option.Option<ParsedId<Part>>;
}

const SegmentedIdMetadataSchema = Schema.Struct({
  parts: Schema.Array(Schema.Struct({ name: Schema.String, allowed: Schema.RegExp })),
  ignoresCase: Schema.Boolean,
  reach: Schema.String,
});
/** Structural metadata recorded on `segmentedId` formats for build-time validation and manifest serialization. */
export interface SegmentedIdMetadata extends Schema.Schema.Type<typeof SegmentedIdMetadataSchema> {}

const SEGMENTED_ID_METADATA = Symbol.for("jive.resourceProvider.segmentedId");

/** The metadata `segmentedId` attached to an `IdFormat`; none for a format made any other way. */
export const getSegmentedIdMetadata = (format: IdFormat): Option.Option<SegmentedIdMetadata> =>
  Option.liftPredicate(Reflect.get(format, SEGMENTED_ID_METADATA), Schema.is(SegmentedIdMetadataSchema));

/**
 * What no id of any type may hold, whatever its format allows: the gate checks it again after every parse, since ids end
 * up in URLs. Printable ASCII only, so no two spellings fold into one. `*` is a grant on every resource and never an id.
 */
export const isSafeId = ({ id, reach, parts }: ParsedId): boolean => {
  const safeText = (text: string): boolean => /^[\x21-\x7e]+$/.test(text) && !/[\\%*?#]/.test(text);
  const safeSegments = (text: string): boolean => text.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
  return (
    safeText(id) && safeSegments(id) && safeText(reach) && safeSegments(reach) && Object.values(parts).every((part) => safeText(part) && !part.includes("/"))
  );
};

/** Whether a pattern matches the whole text, whatever alternatives the pattern has. */
export const matchesWhole = (allowed: RegExp, text: string): boolean => Option.exists(Option.fromNullOr(allowed.exec(text)), ([matched]) => matched === text);

/** How ids of a fixed number of "/"-separated parts are written. */
export interface SegmentedIdInput<Part extends string> {
  /** In order, each with the names the system allows: anchored, and never matching "/". */
  readonly parts: ReadonlyArray<IdPart<Part>>;
  /** Whether the system takes two spellings that differ only in case for one name. */
  readonly ignoresCase: boolean;
  /** The part a connection's reach names. */
  readonly reach: Part;
}

/**
 * Ids of a fixed number of "/"-separated parts, each matching its own pattern: "acme/site". The build checks the format on
 * samples of its own, and refuses one whose pattern fits none of them: `segmentedIdWithExample` takes one that does.
 */
export const segmentedId = <const Part extends string>(format: SegmentedIdInput<Part>): IdFormat<Part> => {
  for (const { name, allowed } of format.parts) {
    if (!allowed.source.startsWith("^") || !allowed.source.endsWith("$") || /[gymsuv]/.test(allowed.flags)) {
      throw new Error(`the pattern of the id part "${name}" must be ^…$ and have no flag but i`);
    }
  }
  const hasAllowedParts = (texts: Readonly<Record<string, string>>): texts is Readonly<Record<Part, string>> =>
    format.parts.every(({ name, allowed }) => Option.exists(Record.get(texts, name), (text) => matchesWhole(allowed, text)));
  const fromParts = (texts: Readonly<Record<string, string>>): Option.Option<ParsedId<Part>> => {
    if (!hasAllowedParts(texts)) return Option.none();
    const parts: Readonly<Record<Part, string>> = texts;
    const written = format.parts.map(({ name }) => parts[name]).join("/");
    const parsed: ParsedId<Part> = {
      id: format.ignoresCase ? written.toLowerCase() : written,
      reach: format.ignoresCase ? parts[format.reach].toLowerCase() : parts[format.reach],
      parts,
    };
    return isSafeId(parsed) ? Option.some(parsed) : Option.none();
  };
  const idFormat: IdFormat<Part> = {
    fromParts,
    parseId: (text) => {
      const texts = text.split("/");
      if (texts.length !== format.parts.length) return Option.none();
      return fromParts(Object.fromEntries(Arr.zipWith(format.parts, texts, ({ name }, part) => [name, part] as const)));
    },
  };
  Object.defineProperty(idFormat, SEGMENTED_ID_METADATA, {
    value: {
      parts: format.parts.map(({ name, allowed }) => ({ name, allowed })),
      ignoresCase: format.ignoresCase,
      reach: format.reach,
    } satisfies SegmentedIdMetadata,
    enumerable: false,
  });
  return idFormat;
};

const SEGMENTED_ID_EXAMPLE = Symbol.for("jive.resourceProvider.segmentedIdExample");

/** The example `segmentedIdWithExample` was given, by part; none for a format made any other way. */
export const getSegmentedIdExample = (format: IdFormat): Option.Option<Readonly<Record<string, string>>> =>
  Option.liftPredicate(Reflect.get(format, SEGMENTED_ID_EXAMPLE), Schema.is(Schema.Record(Schema.String, Schema.String)));

/**
 * A `segmentedId` with an id of its kind, which the build checks it on in place of its own samples. For a part whose names
 * are none a sample could guess, such as one with a fixed prefix.
 */
export const segmentedIdWithExample = <const Part extends string>(
  input: SegmentedIdInput<Part> & { readonly example: Readonly<Record<NoInfer<Part>, string>> },
): IdFormat<Part> => {
  const { example, ...format } = input;
  const idFormat = segmentedId(format);
  if (Option.isNone(idFormat.fromParts(example))) throw new Error(`the example ${JSON.stringify(example)} is no id of its own format`);
  return Object.defineProperty(idFormat, SEGMENTED_ID_EXAMPLE, { value: example, enumerable: false });
};
