'use strict';

const binary = require('../binary');
const send = require('../send');
const stdin = require('../stdin');
const tty = require('../tty');
const { VisendError } = require('../errors');

const TELEGRAM_TEXT_LIMIT = 4096;

// Truncate to the Telegram limit in UTF-16 code units without splitting a
// surrogate pair: a lone high surrogate would re-encode as U+FFFD and leave
// a mangled character at the end of the message.
function truncateToLimit(buf, limit) {
  const text = buf.toString('utf8');
  let cut = text.slice(0, limit);
  const tail = cut.charCodeAt(limit - 1);
  if (tail >= 0xd800 && tail <= 0xdbff) cut = cut.slice(0, limit - 1);
  return Buffer.from(cut, 'utf8');
}

async function run(args, flags) {
  const hasTextArg = args.length > 0;
  const textArg = args.join(' ');
  const hasStdin = stdin.isPiped();
  let buf = null;

  if (hasTextArg && !textArg.trim()) {
    throw new VisendError(
      'The text argument is empty. Pass the text to send: `visend text hello world`.'
    );
  }
  if (hasTextArg && hasStdin) {
    process.stderr.write('Warning: stdin ignored - the text argument takes priority.\n');
  }
  if (hasTextArg) {
    buf = Buffer.from(textArg, 'utf8');
  } else if (hasStdin) {
    buf = await stdin.readAll();
    if (!buf.length) {
      throw new VisendError(
        'Nothing to send - stdin is empty. Pipe something in (`cat notes.txt | visend text`)' +
        ' or pass the text as an argument (`visend text hello world`).'
      );
    }
  } else {
    throw new VisendError(
      'Nothing to send. Pipe something in (`cat notes.txt | visend text`)' +
      ' or pass the text as an argument (`visend text hello world`).'
    );
  }

  // Binary check runs before the length check.
  const detected = binary.inspect(buf);
  if (detected.binary) {
    process.stderr.write(
      'Warning: the input looks like binary data (' + detected.reason + ').\n' +
      'First bytes: ' + binary.preview(buf) + '\n'
    );
    const ok = await tty.confirm('Send it as text anyway?', flags.yes);
    if (!ok) {
      throw new VisendError('Aborted. Use `visend file` to send binary data as a file.');
    }
  }

  const charCount = buf.toString('utf8').length;

  if (flags.forceAsText) {
    if (charCount > TELEGRAM_TEXT_LIMIT) {
      process.stderr.write(
        'Warning: the input is ' + charCount + ' characters; Telegram cuts messages at ' +
        TELEGRAM_TEXT_LIMIT + ' characters. Sending the first ' + TELEGRAM_TEXT_LIMIT + ' (--force-as-text).\n'
      );
      const cut = truncateToLimit(buf, TELEGRAM_TEXT_LIMIT);
      process.stdout.write(await send.deliverText(send.requireConfig(), cut) + '\n');
      return;
    }
    process.stdout.write(await send.deliverText(send.requireConfig(), buf) + '\n');
    return;
  }

  if (charCount > TELEGRAM_TEXT_LIMIT) {
    process.stderr.write(
      'Warning: the input is ' + charCount + ' characters, but Telegram messages are capped at ' +
      TELEGRAM_TEXT_LIMIT + ' characters. Sending it as a file "visend.txt" instead.' +
      ' Use --force-as-text to send it as text anyway (it will be cut).\n'
    );
    process.stdout.write(await send.deliverFile(send.requireConfig(), buf, 'visend.txt') + '\n');
    return;
  }

  process.stdout.write(await send.deliverText(send.requireConfig(), buf) + '\n');
}

module.exports = { run: run };
