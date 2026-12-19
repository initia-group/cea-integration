/** The three CEA version kinds of the integration contract ("Tokens and claims"). */
export const versionKinds = ['access', 'availability', 'account'] as const;
export type VersionKind = (typeof versionKinds)[number];

/** The `cea_<kind>_version` claims of a token; a missing claim stays absent. */
export type CeaVersions = Partial<Record<VersionKind, number>>;

/**
 * What a local session keeps of its latest ID token (`CEA-SESSION-02`):
 * `sub`, `sid` when present and the three CEA version claims, plus the profile
 * claims an application may show.
 */
export interface SessionIdentity {
  readonly subject: string;
  /** Central session ID (`sid`), used to address back-channel logout. */
  readonly sessionId?: string;
  readonly email?: string;
  readonly name?: string;
  readonly username?: string;
  readonly versions: CeaVersions;
}

export const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** Reads the CEA version claims; values that are not safe integers are treated as missing. */
export function versionsOf(claims: Readonly<Record<string, unknown>>): CeaVersions {
  const versions: CeaVersions = {};
  for (const kind of versionKinds) {
    const version = claims[`cea_${kind}_version`];
    if (typeof version === 'number' && Number.isSafeInteger(version)) versions[kind] = version;
  }
  return versions;
}
