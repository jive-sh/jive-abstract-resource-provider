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

/** How one kind of id is written. `null` is a refusal: the text is no name the system allows. */
export interface IdFormat<Part extends string = string> {
  parse(text: string): ParsedId<Part> | null;
  ofParts(parts: Readonly<Record<Part, string>>): ParsedId<Part> | null;
}

/** Structural metadata recorded on `segmentedId` formats for build-time validation and manifest serialization. */
export interface SegmentedIdMetadata {
  readonly parts: ReadonlyArray<IdPart>;
  readonly ignoresCase: boolean;
  readonly reach: string;
}

const SEGMENTED_ID_METADATA = Symbol.for("jive.resourceProvider.segmentedId");

/** Reads the `segmentedId` metadata attached to an `IdFormat`, when it was created by `segmentedId`. */
export const readSegmentedIdMetadata = (format: IdFormat<any>): SegmentedIdMetadata | undefined => {
  const value: unknown = Reflect.get(format, SEGMENTED_ID_METADATA);
  if (
    typeof value === "object"
    && value !== null
    && "parts" in value
    && Array.isArray(value.parts)
    && "ignoresCase" in value
    && typeof value.ignoresCase === "boolean"
    && "reach" in value
    && typeof value.reach === "string"
  ) {
    return value as SegmentedIdMetadata;
  }
  return undefined;
};

/**
 * What no id of any type may hold, whatever its format allows: the gate checks it again after every parse, since ids end
 * up in URLs. Printable ASCII only, so no two spellings fold into one. `*` is a grant on every resource and never an id.
 */
export const isSafeId = ({ id, reach, parts }: ParsedId): boolean => {
  const safeText = (text: string): boolean => /^[\x21-\x7e]+$/.test(text) && !/[\\%*?#]/.test(text);
  const safeSegments = (text: string): boolean => text.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
  return safeText(id) && safeSegments(id) && safeText(reach) && safeSegments(reach) && Object.values(parts).every((part) => safeText(part) && !part.includes("/"));
};

/** Ids of a fixed number of "/"-separated parts, each matching its own pattern: "acme/site". */
export const segmentedId = <const Part extends string>(format: {
  /** In order, each with the names the system allows: anchored, and never matching "/". */
  readonly parts: ReadonlyArray<IdPart<Part>>;
  /** Whether the system takes two spellings that differ only in case for one name. */
  readonly ignoresCase: boolean;
  /** The part a connection's reach names. */
  readonly reach: Part;
}): IdFormat<Part> => {
  for (const { name, allowed } of format.parts) {
    if (!allowed.source.startsWith("^") || !allowed.source.endsWith("$") || /[gymsuv]/.test(allowed.flags)) {
      throw new Error(`the pattern of the id part "${name}" must be ^…$ and have no flag but i`);
    }
  }
  const ofParts = (parts: Readonly<Record<Part, string>>): ParsedId<Part> | null => {
    const texts = format.parts.map(({ name }) => parts[name]);
    // The whole text is matched, whatever alternatives the pattern has.
    if (!format.parts.every(({ allowed }, index) => {
      const value = texts[index];
      return typeof value === "string" && allowed.exec(value)?.[0] === value;
    })) {
      return null;
    }
    const written = texts.join("/");
    const parsed: ParsedId<Part> = {
      id: format.ignoresCase ? written.toLowerCase() : written,
      reach: parts[format.reach].toLowerCase(),
      parts,
    };
    return isSafeId(parsed) ? parsed : null;
  };
  const idFormat: IdFormat<Part> = {
    ofParts,
    parse: (text) => {
      const texts = text.split("/");
      if (texts.length !== format.parts.length) return null;
      return ofParts(Object.fromEntries(format.parts.map(({ name }, index) => [name, texts[index]!])) as Record<Part, string>);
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
