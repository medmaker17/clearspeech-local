import fs from 'node:fs';

const CANDIDATE_PATHS = [
  '/opt/brave-origin-bin/brave',
  '/usr/bin/brave-origin',
  '/opt/brave-bin/brave',
  '/usr/bin/brave',
];

export function resolveBravePath(argv = process.argv) {
  const cliArg = argv.find((a) => a.startsWith('--brave-path='));
  if (cliArg) {
    const p = cliArg.slice('--brave-path='.length);
    if (!fs.existsSync(p)) {
      throw new Error(`Specified --brave-path does not exist: ${p}`);
    }
    return p;
  }

  if (process.env.BRAVE_PATH) {
    if (!fs.existsSync(process.env.BRAVE_PATH)) {
      throw new Error(`BRAVE_PATH does not exist: ${process.env.BRAVE_PATH}`);
    }
    return process.env.BRAVE_PATH;
  }

  for (const candidate of CANDIDATE_PATHS) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `No Brave executable found (checked: ${CANDIDATE_PATHS.join(', ')}). Set BRAVE_PATH or pass --brave-path=<path>.`
  );
}
