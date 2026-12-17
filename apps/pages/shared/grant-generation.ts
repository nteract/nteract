import { isPageId, isProjectId } from "./routes.ts";

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const decimal = (value: string | undefined): value is string =>
  value !== undefined && /^(0|[1-9][0-9]*)$/.test(value) && count(Number(value));

export type DirectGrantGeneration = {
  source: "direct";
  direct: number;
  project?: undefined;
  ancestor?: undefined;
  member?: undefined;
};
export type ProjectGrantGeneration = {
  source: "project";
  project: string;
  ancestor?: undefined;
  member: number;
  direct: number;
};
export type AncestorGrantGeneration = {
  source: "ancestor";
  ancestor: string;
  project?: undefined;
  member: number;
  direct: number;
};
export type ParsedGrantGeneration =
  | DirectGrantGeneration
  | ProjectGrantGeneration
  | AncestorGrantGeneration;

/**
 * Grant identities come from host policy. Parsing validates their wire shape,
 * not the caller's authority. Direct generations retain their persisted number.
 */
export function parseGrantGeneration(value: unknown): ParsedGrantGeneration | null {
  if (count(value)) return { source: "direct", direct: value };
  if (typeof value !== "string" || value.length > 100) return null;
  const parts = value.split(":");
  if (parts.length !== 4 || !decimal(parts[2]) || !decimal(parts[3])) return null;
  if (parts[0] === "project" && isProjectId(parts[1])) {
    return {
      source: "project",
      project: parts[1],
      member: Number(parts[2]),
      direct: Number(parts[3]),
    };
  }
  if (parts[0] === "ancestor" && isPageId(parts[1])) {
    return {
      source: "ancestor",
      ancestor: parts[1],
      member: Number(parts[2]),
      direct: Number(parts[3]),
    };
  }
  return null;
}

export function projectGrantGeneration(project: string, member: number, direct: number): string {
  if (!isProjectId(project) || !count(member) || !count(direct))
    throw Error("Invalid Project grant generation");
  return `project:${project}:${member}:${direct}`;
}

export function ancestorGrantGeneration(ancestor: string, member: number, direct: number): string {
  if (!isPageId(ancestor) || !count(member) || !count(direct))
    throw Error("Invalid ancestor grant generation");
  return `ancestor:${ancestor}:${member}:${direct}`;
}

/**
 * -1/0/1 orders only counters owned by the same source. Different Projects or
 * ancestors, direct/inherited transitions and conflicting component advances
 * are unordered.
 */
export function compareGrantGenerations(left: unknown, right: unknown): -1 | 0 | 1 | null {
  const a = parseGrantGeneration(left),
    b = parseGrantGeneration(right);
  if (!a || !b || a.source !== b.source || a.project !== b.project || a.ancestor !== b.ancestor)
    return null;
  const signs = [Math.sign(a.direct - b.direct)];
  if (
    (a.source === "project" && b.source === "project") ||
    (a.source === "ancestor" && b.source === "ancestor")
  )
    signs.push(Math.sign(a.member - b.member));
  if (signs.includes(1) && signs.includes(-1)) return null;
  return signs.includes(1) ? 1 : signs.includes(-1) ? -1 : 0;
}

export function replicaGrantGeneration(key: unknown): string | number | undefined {
  if (typeof key !== "string") return undefined;
  const match = /^(.*):(writer|commenter|reader)$/.exec(key);
  if (!match) return undefined;
  const value = decimal(match[1]) ? Number(match[1]) : match[1];
  return parseGrantGeneration(value) ? value : undefined;
}
