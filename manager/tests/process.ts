import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

export async function start(command: string, args: string[], input?: unknown) {
  const process = spawn(command, args, { stdio: 'pipe' });
  process.stderr.resume();
  process.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  const stdout = createInterface({ input: process.stdout });
  const timer = setTimeout(() => process.kill(), 5000);
  let firstLine: IteratorResult<string>;
  try {
    firstLine = await stdout[Symbol.asyncIterator]().next();
  } finally {
    clearTimeout(timer);
    stdout.close();
  }
  if (!firstLine.value) throw new Error(`Process did not announce an address: ${command}`);
  return { address: firstLine.value, process };
}

export async function stop(process: ChildProcessWithoutNullStreams | undefined) {
  if (!process || process.exitCode !== null || process.signalCode !== null) return;
  const exited = once(process, 'exit');
  process.kill();
  await exited;
}
