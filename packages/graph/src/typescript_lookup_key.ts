import {Array as EffectArray} from 'effect';

const TYPESCRIPT_PATH_LOOKUP_KEY_FORMS = [
  'name',
  'qualified',
  'namespace-relative',
  'member:instance',
  'member:static',
] as const;

/** A key form that names a declaration in one file: `typescript:[<scope>:]path:<path>:<form>:<name>[<suffix>]`. */
export type TypeScriptPathLookupKeyForm = (typeof TYPESCRIPT_PATH_LOOKUP_KEY_FORMS)[number];

export interface TypeScriptPathLookupKey {
  /** The workspace project scope, or undefined for an unscoped key. */
  readonly scope: string | undefined;
  readonly path: string;
  readonly form: TypeScriptPathLookupKeyForm;
  readonly name: string;
  /** The optional discriminator with its leading colon, for example `:arity:2`, or the empty string. */
  readonly suffix: string;
}

const TYPESCRIPT_PATH_LOOKUP_KEY = new RegExp(
  `^typescript:(?:([^:]+):)?path:([^:]+):(${EffectArray.join(TYPESCRIPT_PATH_LOOKUP_KEY_FORMS, '|')}):([^:]+)((?::(?:arity:\\d+|implementation|merge-canonical))?)$`,
  'u',
);

const FORM_SET: ReadonlySet<string> = new Set(TYPESCRIPT_PATH_LOOKUP_KEY_FORMS);

function isTypeScriptPathLookupKeyForm(value: string): value is TypeScriptPathLookupKeyForm {
  return FORM_SET.has(value);
}

/** Parses a path lookup key and decodes its path and name; returns undefined for any other key. */
export function parseTypeScriptPathLookupKey(key: string): TypeScriptPathLookupKey | undefined {
  const match = TYPESCRIPT_PATH_LOOKUP_KEY.exec(key);
  if (!match || !isTypeScriptPathLookupKeyForm(match[3])) return undefined;
  const form = match[3];
  try {
    return {
      scope: match[1],
      path: decodeURIComponent(match[2]),
      form,
      name: decodeURIComponent(match[4]),
      suffix: match[5],
    };
  } catch {
    return undefined;
  }
}
