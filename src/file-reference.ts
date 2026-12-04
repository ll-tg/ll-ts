const marker = "__lazygram_file_reference__" as const;

/** Serializable representation of the DSL's explicit file("path") value. */
export type LocalFileReference = {
  readonly [marker]: true;
  readonly path: string;
};

export function fileReference(path: string): LocalFileReference {
  if (typeof path !== "string" || path.length === 0 || path.includes("\0"))
    throw new Error("file reference is empty or contains NUL");
  return { [marker]: true, path };
}

export function fileReferencePath(value: unknown): string | undefined {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !Object.hasOwn(value, marker)
  )
    return undefined;
  const reference = value as Partial<LocalFileReference>;
  return reference[marker] === true && typeof reference.path === "string"
    ? reference.path
    : undefined;
}

export function isLocalFileReference(value: unknown): boolean {
  const path = fileReferencePath(value);
  return path !== undefined && !isTelegramFileReference(path);
}

export function containsLocalFileReference(value: unknown): boolean {
  if (isLocalFileReference(value)) return true;
  if (Array.isArray(value)) return value.some(containsLocalFileReference);
  if (value !== null && typeof value === "object")
    return Object.values(value).some(containsLocalFileReference);
  return false;
}

/** Remove DSL metadata for remote IDs/URLs when no local multipart upload is needed. */
export function unwrapFileReferences<T>(value: T): T {
  const path = fileReferencePath(value);
  if (path !== undefined) return path as T;
  if (Array.isArray(value))
    return value.map((item) => unwrapFileReferences(item)) as T;
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        unwrapFileReferences(item),
      ]),
    ) as T;
  return value;
}

function isTelegramFileReference(path: string): boolean {
  return (
    path.startsWith("http://") ||
    path.startsWith("https://") ||
    path.startsWith("attach://") ||
    path.startsWith("file_id:")
  );
}
