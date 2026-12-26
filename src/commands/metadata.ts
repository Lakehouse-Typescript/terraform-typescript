import { cliName } from '../cli-name.js';
import { functionMetadata } from '../runtime/function-metadata.js';

const usage = `Usage: ${cliName} metadata functions -json\n`;

export function metadataCommand(args: readonly string[]): number {
  const [command, ...options] = args;
  if (command === '-help' || command === '--help' || command === 'help') {
    process.stdout.write(`Usage: ${cliName} metadata <command> [options]\n\nCommands:\n  functions  Show function signatures and descriptions\n`);
    return 0;
  }
  if (command !== 'functions') {
    process.stderr.write(command ? `Unknown metadata command ${JSON.stringify(command)}.\n` : 'A metadata command is required.\n');
    process.stderr.write(`Usage: ${cliName} metadata <command> [options]\n`);
    return 1;
  }
  let json = false;
  for (const option of options) {
    if (option === '-help' || option === '--help' || option === '-h') {
      process.stdout.write(usage + '\n  Prints function signatures and descriptions as JSON.\n');
      return 0;
    }
    if (option === '-no-color' || option === '--no-color') continue;
    const match = /^--?json(?:=(.*))?$/.exec(option);
    if (match) {
      const value = match[1] ?? 'true';
      if (!/^(?:1|t|T|TRUE|true|True|0|f|F|FALSE|false|False)$/.test(value)) {
        process.stderr.write(`Invalid value ${JSON.stringify(value)} for -json.\n${usage}`);
        return 1;
      }
      json = ['1', 't', 'T', 'TRUE', 'true', 'True'].includes(value);
    } else if (option.startsWith('-')) {
      process.stderr.write(`Unknown option ${JSON.stringify(option)}.\n${usage}`);
      return 1;
    } else break;
  }
  if (!json) {
    process.stderr.write('The metadata functions command requires the -json flag.\n\n' + usage);
    return 1;
  }
  process.stdout.write(JSON.stringify(functionMetadata()) + '\n');
  return 0;
}
