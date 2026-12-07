module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "no-orphans",
      severity: "error",
      from: { orphan: true },
      to: {},
    },
    {
      name: "no-ancestor",
      severity: "error",
      from: {},
      to: { ancestor: true },
    },
    {
      name: "domain-imports-nothing",
      severity: "error",
      from: { path: "^src/capabilities/[^/]+/domain/" },
      to: { pathNot: "^src/capabilities/[^/]+/domain/" },
    },
    {
      name: "application-does-not-import-adapters",
      severity: "error",
      from: { path: "^src/capabilities/[^/]+/application/" },
      to: { path: "^src/capabilities/[^/]+/adapters/" },
    },
    {
      name: "no-cross-capability-internals",
      severity: "error",
      from: { path: "^src/capabilities/([^/]+)/" },
      to: {
        path: "^src/capabilities/([^/]+)/",
        pathNot: "^src/capabilities/$1/|^src/capabilities/[^/]+/index\\.ts$",
      },
    },
    {
      name: "production-does-not-import-tests",
      severity: "error",
      from: { path: "^src/" },
      to: { path: "(^test/|\\.test\\.ts$)" },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "(^|/)node_modules/|(^|/)\\.conductor/" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default"],
    },
  },
};
