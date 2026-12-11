// Synthetic CLI: the test releases the first answer by writing a file. Later answers are instant.
const fs = require('node:fs');
const readline = require('node:readline');
const [mode, dir] = process.argv.slice(2);
const file = (name) => require('node:path').join(dir, name);
const ready = async () => {
  while (!fs.existsSync(file('release'))) await new Promise(resolve => setTimeout(resolve, 20));
};
if (mode === 'once') {
  void (async () => {
    const warm = fs.existsSync(file('cache'));
    if (!warm) {
      await ready();
      fs.writeFileSync(file('cache'), 'ready');
    }
    console.log(JSON.stringify({ warm }));
  })();
} else {
  void (async () => {
    let count = 0;
    for await (const line of readline.createInterface({ input: process.stdin })) {
      const { id } = JSON.parse(line);
      if (++count === 1) await ready();
      process.stdout.write(JSON.stringify({ id, count }) + '\n');
      if (count === 1) fs.writeFileSync(file('answered'), 'yes');
    }
  })();
}
