// Ambient module declarations for asset imports used by ported React components.

declare module "*.module.css" {
  const classes: Record<string, string>;
  export default classes;
}

declare module "*.css";

declare module "prismjs/themes/*.css";

declare module "@syndatis-agent/core/state-machine.schema.json" {
  const schema: unknown;
  export default schema;
}
