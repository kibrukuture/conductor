// Tests must not run the real repo gate recursively. Production defaults to
// `bun run gate`; the suite overrides it with a cheap command.
process.env["CONDUCTOR_REPO_GATE"] = "true";
