import {
  formatDemoHelp,
  formatIncidentDemoReport,
  parseDemoCliArgs,
  runIncidentDemo,
} from "./demo.js";

function main(): void {
  const parsed = parseDemoCliArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(`${formatDemoHelp()}\n`);
    return;
  }

  const result = runIncidentDemo(parsed.options);
  process.stdout.write(`${formatIncidentDemoReport(result)}\n`);
}

try {
  main();
} catch (error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
}
