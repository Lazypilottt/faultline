import { Command } from 'commander';

const program = new Command('faultline').description(
  'A correctness lab for job queues and durable-execution engines.',
);

const planned: [string, string][] = [
  ['run', 'start a cluster, run a workload under faults, and check the history'],
  ['check', 're-run the checkers on a saved run'],
  ['shrink', 'reduce a failing fault schedule to a minimal one'],
  ['repro', 'rerun a saved run and report how often its finding recurs'],
  ['report', 'build the report for one system'],
  ['ci', "run a team's own workers under faults and fail on broken expectations"],
];
for (const [name, description] of planned) {
  program
    .command(name)
    .description(description)
    .action(() => {
      console.error(`"${name}" is planned but not built yet.`);
      process.exitCode = 2;
    });
}

await program.parseAsync();
