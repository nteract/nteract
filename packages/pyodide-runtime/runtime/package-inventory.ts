export interface IncludedWheelSpec {
  name: string;
  version: string;
}

/** Confirm the shipped wheel closure against the interpreter before tenant use. */
export function includedPackageInventory(
  wheels: readonly IncludedWheelSpec[],
  installed: Iterable<string>,
): string[] {
  const observed = new Set(installed);
  for (const { name, version } of wheels) {
    const spec = `${name.toLowerCase().replace(/[-_.]+/g, "-")}==${version}`;
    if (!version || !observed.has(spec))
      throw new Error(`Included package inventory mismatch: ${name}`);
  }
  return [...observed].sort();
}
