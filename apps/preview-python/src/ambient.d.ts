declare module "cloudflare:workers" {
  export class WorkerEntrypoint<Env = unknown> {
    protected readonly ctx: unknown;
    protected readonly env: Env;
  }
}

declare module "*/dist/packages.json" {
  const packages: { filename: string }[];
  export default packages;
}
