import fs from 'node:fs';

let known: string | undefined;
/**
 * The version in package.json (the one `agentctl version` prints); '0.0.0' when the file cannot be read. Read once per process
 * (BOARDIDLE0318: the board read it on every frame): the running code does not change under the process.
 */
export function packageVersion(): string {
  return known ??= readPackageVersion();
}
function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL(import.meta.url.endsWith('.ts') ? '../../package.json' : '../../../package.json', import.meta.url), 'utf8')) as { version: string };
    return pkg.version;
  } catch {
    return '0.0.0';
  }
}
