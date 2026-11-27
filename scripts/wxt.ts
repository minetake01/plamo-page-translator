import { dirname } from 'node:path';
import { build, prepare, zip } from 'wxt';

const BROWSERS = ['firefox', 'chrome'] as const;
type Browser = (typeof BROWSERS)[number];

const root = dirname(import.meta.dirname);
const [command, browserArg] = process.argv.slice(2);

function parseBrowser(value: string | undefined): Browser {
  if (value === undefined || !BROWSERS.includes(value as Browser)) {
    throw new Error(`unknown browser: ${value ?? '(none)'}; expected one of ${BROWSERS.join(', ')}`);
  }
  return value as Browser;
}

switch (command) {
  case 'prepare':
    await prepare({ root });
    break;
  case 'build':
    await build({ root, browser: parseBrowser(browserArg) });
    break;
  case 'zip':
    await zip({ root, browser: parseBrowser(browserArg) });
    break;
  default:
    throw new Error(`unknown command: ${command ?? '(none)'}; expected one of prepare, build, zip`);
}

// WXT 0.21 keeps a live handle after a one-shot command, so the process has to end itself.
process.exit(0);
