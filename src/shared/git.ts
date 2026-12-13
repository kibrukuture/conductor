/**
 * Settings for every git command of Conductor. The project's own settings name
 * programs that git starts by itself, hooks and a file watcher; they would run
 * outside the sandbox, as the owner.
 */
export const GIT_SETTINGS: readonly string[] = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/** How every git command of Conductor begins. */
export const GIT: readonly string[] = ["git", ...GIT_SETTINGS];
