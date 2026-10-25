'use strict';

const { VisendError } = require('./errors');
const stdin = require('./stdin');

const commands = {
  setup: require('./commands/setup'),
  text: require('./commands/text'),
  file: require('./commands/file'),
  forget: require('./commands/forget'),
  server: require('./commands/server'),
  settings: require('./commands/settings'),
  help: require('./commands/help'),
};

const VALID_COMMANDS = ['setup', 'text', 'file', 'forget', 'server', 'settings', 'help'];

const VERSION = require('../package.json').version;

function usageError(argv) {
  throw new VisendError(
    'Unknown command "' + argv[0] + '". Run `visend help` to see the available commands.'
  );
}

function parseArgs(argv) {
  const positionals = [];
  const flags = { yes: false, forceAsText: false, name: null, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      for (let j = i + 1; j < argv.length; j++) positionals.push(argv[j]);
      break;
    }
    if (a === '-y' || a === '--yes') {
      flags.yes = true;
    } else if (a === '--force-as-text') {
      flags.forceAsText = true;
    } else if (a === '-h' || a === '--help') {
      flags.help = true;
    } else if (a === '-v' || a === '--version') {
      flags.version = true;
    } else if (a === '--name') {
      if (i + 1 >= argv.length) throw new VisendError('--name requires a value: --name <name>');
      const next = argv[i + 1];
      // A following flag is almost certainly a mistake ("--name --yes")
      // rather than a file name that starts with a dash; use --name=<value>.
      if (next.length > 1 && next.indexOf('-') === 0) {
        throw new VisendError('--name requires a value: --name <name> (for a name starting with "-", use --name=<name>)');
      }
      flags.name = next;
      i++;
    } else if (a.indexOf('--') === 0 && a.indexOf('=') !== -1) {
      const eq = a.indexOf('=');
      const key = a.slice(2, eq);
      const value = a.slice(eq + 1);
      if (key === 'name') flags.name = value;
      else if (key === 'yes') {
        if (value !== 'true') throw new VisendError('--yes does not take a value (use -y / --yes on its own).');
        flags.yes = true;
      } else if (key === 'force-as-text') {
        if (value !== 'true') throw new VisendError('--force-as-text does not take a value (use it on its own).');
        flags.forceAsText = true;
      } else throw new VisendError('Unknown flag "--' + key + '". Run `visend help`.');
    } else if (a.indexOf('-') === 0 && a.length > 1 && !(a === '-')) {
      throw new VisendError('Unknown flag "' + a + '". Run `visend help`.');
    } else {
      positionals.push(a);
    }
  }
  return { positionals: positionals, flags: flags };
}

async function main() {
  const argv = process.argv.slice(2);
  const parsed = parseArgs(argv);
  const positionals = parsed.positionals;
  const flags = parsed.flags;

  if (flags.version) {
    process.stdout.write('visend ' + VERSION + '\n');
    return;
  }

  let cmd = positionals.shift();
  if (cmd === undefined) {
    // Bare `visend`: piped data means `text`, otherwise `help`.
    cmd = stdin.isPiped() ? 'text' : 'help';
  }
  if (cmd === 'help' || flags.help) {
    cmd = 'help';
  } else if (VALID_COMMANDS.indexOf(cmd) === -1) {
    usageError([cmd]);
  }

  await commands[cmd].run(positionals, flags);
}

function entry() {
  // A closed downstream pipe (`visend help | head`) must not crash the
  // process with an unhandled EPIPE on stdout.
  process.stdout.on('error', function (err) {
    if (err && err.code === 'EPIPE') process.exit(0);
    throw err;
  });
  process.stderr.on('error', function (err) {
    if (err && err.code === 'EPIPE') process.exit(0);
    throw err;
  });
  main().then(
    function () {
      // Not process.exit(): pending async stdout writes (pipes on macOS,
      // TTY on Windows) would be dropped on a hard exit.
      process.exitCode = 0;
    },
    function (err) {
      const msg = err && err.name === 'VisendError'
        ? err.message
        : (err && err.stack ? err.stack : String(err));
      process.stderr.write('Error: ' + msg + '\n');
      process.exitCode = 1;
    }
  );
}

module.exports = { main: entry };
