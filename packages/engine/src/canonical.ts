// Canonical serialization for content and query identities (DOMAIN_MODEL §6):
// object keys sorted recursively, array order kept, compact JSON, UTF-8.
// Wire numbers are safe integers only; financial values are strings.
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(value)) throw new Error('canonicalJson: only safe integers are allowed as numbers');
      return String(value);
    case 'object': {
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort();
      return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
    }
    default:
      throw new Error(`canonicalJson: unsupported type ${typeof value}`);
  }
}

/** Input to queryHash = SHA-256 of this string. Cursor/limit are pagination, not mathematics, so they are excluded. */
export function queryHashInput(args: {
  engineVersion: string;
  primarySnapshotId: string;
  inputSnapshotIds: readonly string[];
  operation: Record<string, unknown>;
}): string {
  const inputSnapshotIds = [...new Set(args.inputSnapshotIds)].sort();
  const { limit: _limit, cursor: _cursor, ...operation } = args.operation;
  return canonicalJson({
    engineVersion: args.engineVersion,
    primarySnapshotId: args.primarySnapshotId,
    inputSnapshotIds,
    operation,
  });
}

/** Input to a snapshot contentHash: complete metadata except contentHash, plus all frozen bars ascending. */
export function contentHashInput(snapshotMetaWithoutHash: Record<string, unknown>, bars: readonly unknown[]): string {
  const { contentHash: _ignored, ...snapshot } = snapshotMetaWithoutHash;
  return canonicalJson({ snapshot, bars });
}
