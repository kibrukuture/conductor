# The plan graph proof

Status: proof, first program. This is the live sequence the graph program exists
to make possible. Every line below is asserted by `test/graph-parallel.test.ts`
against a throwaway copy of the database and workspace.

## Sequence

1. Create five plans in one graph campaign: two independent roots, a join over
   both, and two dependents of the join.
2. The frontier is the two roots; the join and the dependents stay drafts.
3. Admit the frontier: two active plans, each on its own seat and worktree, with
   the disjoint claims `src/root-a.ts` and `src/root-b.ts`.
4. Add a sixth plan on `src/root-a.ts`. Admission is refused with `conflict` and
   names root A as the holder; the plan stays a draft. The command
   `conductor campaign graph admit --plan shared-surface` exits 1.
5. Merge root A. Its claim is released, the shared plan admits on the freed
   surface, and the join still waits for root B.
6. Merge root B. Its claim is released, and the join admits alone with its own
   claim held.
7. Restart the driver on the same database. It admits nothing twice, the roots
   keep one admission each, the claims are unchanged, and no draft is lost.
8. The status view and `conductor campaign graph status` agree on the frontier.

## Output

- Frontier: `["root-a", "root-b"]`.
- Admitted: `["root-a", "root-b"]`; worktrees: two distinct paths.
- Shared surface: `conflict`, holder `root-a`, shared plan `draft`.
- After the first merge: admitted `["shared"]`, join `draft`, root A claim released.
- After the second merge: admitted `["join"]`, join `active`, join claim held.
- Restart: admitted `[]`, roots active, one admission each, claims unchanged.
- Status and command line: identical frontier.
