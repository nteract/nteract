// Successful same-origin /api/tools replies. The Project API renames space_id
// to project_id (worker/project-api); the Catalog retains this storage name.
type Space = ReturnType<typeof import("../worker/spaces.ts").publicSpace>;
type Project = Omit<Space, "space_id"> & { project_id: Space["space_id"] } & Record<
    string,
    unknown
  >;
type CatalogEntry = import("../worker/catalog.ts").CatalogEntry;
type PageRow = Pick<CatalogEntry, "page_id" | "title"> & Record<string, unknown>;
type ProjectAcl = ReturnType<typeof import("../worker/spaces.ts").publicProjectAccess>;
type ProjectSharing = Awaited<
  ReturnType<typeof import("../worker/sharing.ts").organizationSharing>
>;
type ProjectAccess = Pick<ProjectAcl, "revision" | "invites"> & {
  owner?: { principal?: string; imageUrl?: string | null };
  members: Record<
    string,
    Pick<import("../worker/access.ts").StoredMemberGrant, "role" | "displayName" | "email"> & {
      imageUrl?: string | null;
    }
  >;
} & Partial<
    Pick<
      ProjectSharing,
      "memberSearch" | "organizationOptions" | "organizationProof" | "emailInvitationsClaimable"
    >
  >;
export type ToolResponses = {
  list_pages: {
    pages?: readonly PageRow[];
    principal?: string;
    next_cursor?: string | null;
    [key: string]: unknown;
  };
  list_projects: {
    projects?: readonly (Pick<
      Project,
      "project_id" | "title" | "description" | "document_id" | "role"
    > & { page_count?: number })[];
    principal?: string;
    [key: string]: unknown;
  };
  get_project: Project;
  get_project_access: ProjectAccess;
  manage_project_access: ProjectAccess;
  create_page: Pick<CatalogEntry, "page_id"> & Record<string, unknown>;
  delete_page: import("../worker/operation-intent.ts").OperationReceipt &
    Pick<CatalogEntry, "state"> & { trashed?: boolean; applied?: boolean };
};
