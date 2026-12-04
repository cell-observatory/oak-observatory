// Preloaded into a CLI under test: this machine's own VS Code-family installs at the fixed Linux places the CLI looks
// (/usr/share/<name>/bin, /usr/bin, /snap/bin) and in /bin, which is /usr/bin on most systems now, are not there. A test
// of which launcher is found would otherwise find, and run, the developer's own editor.
const fs = require('fs');
const hidden = /^\/(usr\/share\/[^/]+\/bin|usr\/bin|bin|snap\/bin)\/(code|code-insiders|cursor|codium|windsurf)$/;
const gone = (p) => Object.assign(new Error(`ENOENT: no such file or directory, '${p}'`), { code: 'ENOENT' });
for (const name of ['existsSync', 'accessSync', 'statSync']) {
  const real = fs[name];
  fs[name] = function (p, ...rest) {
    if (!hidden.test(String(p))) return real.call(this, p, ...rest);
    if (name === 'existsSync') return false;
    throw gone(p);
  };
}
