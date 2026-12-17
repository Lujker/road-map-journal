// Owner terminal or a private pipe opened by the built-in chat client. Never start a listener.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { taskDialog } from '../examples/observe/rmj.mjs';

const file = join(homedir(), '.config/road-map-journal/atlas/local.json');
const pipe = process.argv[2] === '--chat' && process.argv.length === 4;
const read = () => {
  const stat = lstatSync(file), dir = lstatSync(dirname(file));
  if (realpathSync(file) !== file || !stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
      dir.uid !== process.getuid() || (stat.mode | dir.mode) & 0o077) throw Error();
  const config = JSON.parse(readFileSync(file, 'utf8'));
  if (!config.tasksProject || config.behavior?.role !== 'employee' ||
      (pipe && config.projects[config.tasksProject]?.root !== process.argv[3])) throw Error();
  return config;
};

function authorize() {
  if (process.env.ROADCTL_UNATTENDED || process.env.ROADCTL_RUN_ID) throw Error();
}

try {
  if (!pipe && process.argv.length !== 2) throw Error();
  authorize();
  const dialog = taskDialog(read);
  async function reply(line) {
    try {
      return (await dialog(line.trim().replace(/^\/tasks(?:\s+|$)/, ''), 'local', authorize)).text;
    } catch { return 'Проверьте доступ и состояние доски перед повтором. /tasks'; }
  }
  if (!pipe) console.log(await reply(''));
  const input = createInterface({ input: process.stdin, prompt: '> ' });
  if (input.terminal) input.prompt();
  for await (const line of input) {
    if (!pipe && ['/exit', 'выход'].includes(line.trim())) break;
    const text = await reply(pipe ? JSON.parse(line) : line);
    console.log(pipe ? JSON.stringify(text) : text);
    if (input.terminal) input.prompt();
  }
} catch {
  console.error('Проверьте ./atlas doctor и настройку --tasks-project для сотрудника.');
  process.exitCode = 1;
}
