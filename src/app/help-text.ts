/** Everything Conductor can do, in the words of whoever uses it. */
export const HELP_TEXT = `Conductor judges code. It never writes any.

  conduct check [folder]      Judge the last commit, from zero
      --work                  Judge what lies in the folder now, saved or not
      --ref <commit>          Judge this commit
      --base <commit>         Also find tests that were there and are gone
      --tests                 Also run the project's tests, in a closed box
      --proofs                Also ask the code what its proofs want, in a closed box
      --quick                 Take answers for unchanged files from last time
      --json                  For programs
      --github                Also as notes next to the lines of a pull request
  conduct next [folder]       Where the project stands: broken, unsaved, not joined, wished for
  conduct job "<line>"        What was agreed, told first to whoever goes on; "job done" ends it
  conduct seal <name>         Hide some cases of proofs/<name>.json from whoever mends the code
  conduct watch [folder]      Stay open and say what is wrong as soon as it is saved
  conduct connect [folder]    Plug it into a repository, for all its branches; --yes writes
  conduct prove [folder]      Break the code on purpose and show what no test notices
      --work                  Only what is not committed yet
      --base <commit>         Only what changed since then
      --limit <number>        How many places to try (60)
  conduct learn [folder]      Turn a bug into a rule of this project; --yes writes
  conduct fix [folder]        Write the settings, import paths and layout Conductor asks for
  conduct rules               Every rule, and what to write instead
  conduct version             Which Conductor this is

Created by Kibru Kuture | github.com/kibrukuture`;
